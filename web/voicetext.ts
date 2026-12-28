// Dictation into a box (the reply box, New task): the mic records, the text comes into the box to edit, and Send while
// it is still being transcribed sends the text once it is ready. The speech goes the way the person picked
// (Settings › Voice): through Dreamshift (the service transcribes the uploaded recording and cleans it up, server/voice.ts)
// or Apple Speech on this Mac (the desktop app, electron/dictation.cjs `appleTest`, with the same clean-up).
// The jobs live here, not in a box: leaving the task (or closing the box) keeps them. A text nobody shows goes into that
// box's saved draft; a send waits for it in the background (with Dreamshift transcribing, the service does the wait, so
// even closing the app loses nothing once the upload is done).
import { api } from "./api.ts";
import { getLang, translate } from "./i18n.ts";
import { joinTranscript } from "./imagerefs.ts";
import { UNSPACED_SCRIPTS } from "./textin.ts";
import { textWindow } from "./textwindow.ts";
import { isLost } from "./unsent.ts";
import type { Recording } from "./voice.ts";

/** The pure parts (tested in voicetext.test.ts). */

/** Text the words follow without a space: whitespace, an opening bracket or quote in any script ("(", "「", "„", "¿",
 *  a `"` that starts a word). */
const JOINS_BEFORE = /(?:\s|[\p{Ps}¿¡«]|(?:^|[\s([{])["'“‘])$/u;
/** Text that follows the words without a space: whitespace, or punctuation and closing marks that end there (never the
 *  dot of ".env" or the quote that opens the next word). Other punctuation outside ASCII (Chinese and Japanese "，。、！）」",
 *  the Devanagari danda) has no space before it, except an opening bracket or quote and the Spanish "¿¡". */
const JOINS_AFTER = /^(?:\s|[.,;:!?…)\]}»"'”“’‘]+(?=\s|$)|(?![\x00-\x7f¿¡])[\p{Po}\p{Pe}])/u;

/** Chinese, Japanese, Thai, … are written without spaces (web/textin.ts): words in one of them that meet a letter of
 *  one of them, or the punctuation such text ends with ("。", "，", "」"), go in without a space. */
const UNSPACED_START = new RegExp(`^[${UNSPACED_SCRIPTS}]`, "u");
const UNSPACED_END = new RegExp(`[${UNSPACED_SCRIPTS}]$`, "u");
const UNSPACED_OR_SIGN_END = new RegExp(`(?:[${UNSPACED_SCRIPTS}]|(?![\\x00-\\x7f])\\p{P})$`, "u");

/** `said` put into `text` at the cursor, with a space on each side where the text around it needs one. */
export function insertAt(text: string, at: number, said: string): { text: string; caret: number } {
  const s = said.trim();
  if (!s) return { text, caret: at };
  const i = Math.max(0, Math.min(at, text.length));
  const before = text.slice(0, i);
  const after = text.slice(i);
  const pre = before && !JOINS_BEFORE.test(before) && !(UNSPACED_START.test(s) && UNSPACED_OR_SIGN_END.test(before)) ? " " : "";
  const post = after && !JOINS_AFTER.test(after) && !(UNSPACED_END.test(s) && UNSPACED_START.test(after)) ? " " : "";
  const out = before + pre + s + post + after;
  return { text: out, caret: (before + pre + s).length };
}

/** The box's text around where dictated text goes in (the cursor of a focused box, else the end): the clean-up reads it
 *  to write names and terms the way the box does (server/dictate.ts boxContext). */
export type BoxDraft = { before: string; after: string };
export function around(el: { value: string; selectionStart: number | null } | null | undefined, focused: boolean): BoxDraft {
  const text = el?.value ?? "";
  const at = focused && el?.selectionStart != null ? el.selectionStart : text.length;
  return textWindow(text.slice(0, at), text.slice(at), 1500);
}

/** Typed text and dictated text as one message, the dictated text before the picked elements and the file list (as
 *  server/voice.ts joinVoice): Apple Speech here, or several recordings, join it in the app. */
export const joinSaid = joinTranscript;

/** A box's saved text with dictated text added at its end. */
export const appendSaid = (saved: string, said: string) => (saved.trim() ? `${saved.replace(/\s+$/, "")} ${said.trim()}` : said.trim());

type Job = {
  recording: Recording;
  draft?: BoxDraft;
  /** the service's recording (Dreamshift transcribes), null for Apple Speech on this Mac */
  rec: Promise<string | null>;
  text: Promise<string>;
  /** the recording's length, for the sent message's wave while it is written down */
  seconds: number;
  /** live on-device preview heard while recording (shown in grey until the final cleaned text replaces it) */
  preview: string;
  /** Ready, but an earlier recording in the same box may still be pending. */
  result?: { said: string; error?: string };
};

type Failed = { error: string; recording: Recording; draft?: BoxDraft };

/** Recording order per box (a task id, or "new"). Transcriptions run in parallel. */
const jobs = new Map<string, Job[]>();
const watchers = new Set<() => void>();
/** The box that shows a text now (its cursor); else the text goes into the box's saved draft. */
const boxes = new Map<string, (said: string) => void>();
/** Failed recordings per box, shown until retried or closed. */
const errors = new Map<string, Failed[]>();

const changed = () => watchers.forEach((w) => w());

/** Where a box keeps its text when it is not open (Chat.tsx `draft:<id>`, NewSession.tsx `new-draft`). */
export const draftKey = (box: string) => (box === "new" ? "new-draft" : `draft:${box}`);

type DesktopSpeech = { appleSpeech?: () => Promise<{ on: boolean }>; appleSpeechTest?: (wav: ArrayBuffer) => Promise<{ raw: string; text: string }> };
const desktop = () => (typeof window === "undefined" ? undefined : (window as Window & { dreamshiftApp?: DesktopSpeech }).dreamshiftApp);

/** Apple Speech on this Mac is on (Settings › Voice, the desktop app showing a server): asked once per recording. */
async function appleHere(): Promise<boolean> {
  const d = desktop();
  if (!d?.appleSpeech || !d.appleSpeechTest) return false;
  return d.appleSpeech().then((s) => !!s?.on, () => false);
}

/** The service's text of a recording: asks until it is ready (each ask waits up to 50 s there). */
async function serverText(id: string): Promise<string> {
  for (let tries = 0; tries < 30; tries++) {
    const r = await api.voiceText(id);
    if (r.state === "done") return r.text;
    if (r.state === "empty") return "";
    if (r.state === "failed") throw new Error(r.error || translate(getLang(), "The transcription failed."));
  }
  throw new Error(translate(getLang(), "The transcription takes too long."));
}

/** Starts writing down a recording for a box. */
function transcribe(recording: Recording, draft?: BoxDraft): Job {
  let resolveRec: (id: string | null) => void = () => {};
  const rec = new Promise<string | null>((ok) => (resolveRec = ok));
  const text = (async () => {
    if (await appleHere()) {
      resolveRec(null);
      await recording.liveStopped;
      const r = await desktop()!.appleSpeechTest!(await recording.wav.arrayBuffer());
      // With text in the box, the clean-up runs again with it (the desktop app's own clean-up does not see the box).
      if (r.raw && draft && (draft.before.trim() || draft.after.trim())) return (await api.cleanupDictated(r.raw, draft).catch(() => r.text || r.raw)).trim();
      return (r.text || r.raw || "").trim();
    }
    let id: string;
    try {
      id = (await api.voice(recording.wav, draft)).id;
    } catch (e) {
      resolveRec(null);
      throw e;
    }
    resolveRec(id);
    return (await serverText(id)).trim();
  })();
  return { recording, draft, rec, text, seconds: recording.seconds, preview: (recording.live ?? "").trim() };
}

export function dictate(box: string, recording: Recording, draft?: BoxDraft): void {
  const job = transcribe(recording, draft);
  const { text } = job;
  const queue = jobs.get(box) ?? [];
  queue.push(job);
  jobs.set(box, queue);
  changed();
  void text.then(
    (said) => finish(box, job, said),
    (e: unknown) => finish(box, job, "", e instanceof Error ? e.message : translate(getLang(), "The transcription failed.")),
  );
}

/** Release only the ready words up to the first gap, in one insertion at the cursor. */
function finish(box: string, job: Job, said: string, error?: string) {
  job.result = { said, error };
  const queue = jobs.get(box);
  if (queue?.[0] !== job) return; // An earlier recording is pending, or Send or Drop already took this job.
  const parts: string[] = [];
  while (queue[0]?.result) {
    const finished = queue.shift()!;
    const result = finished.result!;
    if (result.error) {
      const failed = errors.get(box) ?? [];
      failed.push({ error: result.error, recording: finished.recording, draft: finished.draft });
      errors.set(box, failed);
    }
    if (result.said) parts.push(result.said);
  }
  if (!queue.length) jobs.delete(box);
  if (parts.length) deliver(box, parts.join(" "));
  changed();
}

/** A text for a box: into the open box at its cursor, else at the end of its saved draft. */
function deliver(box: string, said: string) {
  const open = boxes.get(box);
  if (open) return open(said);
  try {
    const k = draftKey(box);
    localStorage.setItem(k, appendSaid(localStorage.getItem(k) ?? "", said));
  } catch {
    // storage blocked
  }
}

/** Dictated text a Send took along before it was ready. */
export type Dictated = { rec: Promise<string | null>; text: () => Promise<string>; /** all the recordings' length */ seconds: number };

/** Texts of this box still being written down (not sent). */
export const working = (box: string) => jobs.get(box)?.length ?? 0;
/** Combined live preview of pending jobs for this box (shown in grey until the final cleaned text replaces it). */
export const previewOf = (box: string) => (jobs.get(box) ?? []).map((j) => j.preview).filter(Boolean).join(" ");
export const errorOf = (box: string) => errors.get(box)?.[0]?.error ?? null;
export const clearError = (box: string) => {
  const failed = errors.get(box);
  if (!failed?.length) return;
  failed.shift();
  if (!failed.length) errors.delete(box);
  changed();
};

/** Try the oldest failed recording again; the same audio is kept if it fails once more. */
export function retryFailed(box: string): boolean {
  const pending = errors.get(box);
  const failed = pending?.shift();
  if (!failed) return false;
  if (!pending?.length) errors.delete(box);
  dictate(box, failed.recording, failed.draft);
  return true;
}

/** Drops the box's texts still being written down (the box's ×). */
export function dropWorking(box: string) {
  if (jobs.delete(box)) changed();
}

/** What Send does while the box's text is still being written down: the service's recording when it is the only one
 *  and Dreamshift transcribes it (the service then waits for the text, also when the app closes), else a promise of the
 *  text (Apple Speech here, or several recordings). Null when nothing is being written down. The jobs are taken: their
 *  text no longer comes into the box. */
export function takeWorking(box: string): Dictated | null {
  const mine = jobs.get(box);
  if (!mine) return null;
  dropWorking(box);
  // The pending message owns the audio until it is sent or deleted. A retry must not replay
  // a rejected promise. Upload only the recordings that failed, keeping their original order.
  let retry = new Set<number>();
  const all = async () => {
    for (const i of retry) mine[i] = transcribe(mine[i].recording, mine[i].draft);
    const got = await Promise.allSettled(mine.map((j) => j.text));
    retry = new Set(got.flatMap((g, i) => g.status === "rejected" && isLost(g.reason) ? [i] : []));
    const failed = got.find((g): g is PromiseRejectedResult => g.status === "rejected" && isLost(g.reason));
    if (failed) throw failed.reason;
    const texts = got.flatMap((g) => (g.status === "fulfilled" && g.value ? [g.value] : []));
    const error = got.find((g): g is PromiseRejectedResult => g.status === "rejected");
    if (!texts.length && error) throw error.reason;
    return texts.join(" ");
  };
  return { rec: mine.length === 1 ? mine[0].rec : Promise.resolve(null), text: all, seconds: Math.round(mine.reduce((s, j) => s + j.seconds, 0) * 10) / 10 };
}

/** A box that shows texts: `put` gets the next words in recording order while it is open. */
export function showBox(box: string, put: (said: string) => void): () => void {
  boxes.set(box, put);
  return () => {
    if (boxes.get(box) === put) boxes.delete(box);
  };
}

export function watch(w: () => void): () => void {
  watchers.add(w);
  return () => void watchers.delete(w);
}

/** Tests. */
export function _reset() {
  jobs.clear();
  boxes.clear();
  errors.clear();
  watchers.clear();
}
