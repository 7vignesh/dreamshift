// Voice messages, as in WhatsApp: the person records and sends at once; Dreamshift transcribes afterwards.
// The app uploads the WAV (POST /api/voice) and sends the reply or the new task with its id at once. The chat shows a
// voice bubble ("Transcribing…") until the text is ready; the agent reads the message only then (runner.ts `send`).
// The audio stays in <data>/voice, so a restart of the service transcribes a pending message again.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './store.ts';
import { cleanup, transcribe, type BoxDraft } from './dictate.ts';
import { applySnippets } from './dictformat.ts';
import { speechPrefs } from './speech/prefs.ts';
import { uploadPaths } from './uploadpaths.ts';
import { clip, joinTranscript } from '../web/imagerefs.ts';

const DIR = path.join(DATA_DIR, 'voice');

export type VoiceState = 'pending' | 'done' | 'empty' | 'failed';
/** What a user event carries for a voice message. `text`: the transcript (event.text is the typed text plus it). */
export type VoiceMeta = { id: string; seconds: number; state: VoiceState; text?: string; error?: string; /** dictated into the reply box and sent before its text was ready: the chat shows it as a plain message, no audio */ asText?: boolean };
/** A recording a reply or a new task carries (`asText`: the person sent dictated text before it was ready). */
export type VoiceRef = { id: string; seconds: number; asText?: boolean };
export type VoiceResult = { state: Exclude<VoiceState, 'pending'>; text: string; error?: string };

type Saved = { id: string; seconds: number; person: string | null; lang: string; /** the task it was sent to */ used?: string; /** the box's text around the cursor (dictation into a box): the clean-up reads it */ draft?: BoxDraft };

const results = new Map<string, Promise<VoiceResult>>();
/** The transcriptions running now, by recording: Cancel (cancelVoice) aborts one. */
const running = new Map<string, AbortController>();
/** The error a cancelled transcription is saved with (the bubble and the agent's note tell it apart). */
export const CANCELLED = 'Cancelled';
/** The error of a transcription ended by the task's Stop (runner.ts `stop`): the agent gets nothing, as for any
 *  message a stop leaves unread (#1301); Transcribe again sends it. */
export const STOPPED = 'Stopped';

const isId = (id: string) => /^[a-f0-9-]{36}$/.test(id);
const wavPath = (id: string) => path.join(DIR, `${id}.wav`);
const metaPath = (id: string) => path.join(DIR, `${id}.json`);

/** Seconds of audio in a PCM WAV (0 when the header cannot be read). */
export function wavSeconds(wav: Buffer): number {
  let i = 12;
  let rate = 16000;
  let bits = 16;
  let channels = 1;
  while (i + 8 <= wav.length) {
    const id = wav.toString('ascii', i, i + 4);
    const size = wav.readUInt32LE(i + 4);
    if (id === 'fmt ' && i + 24 <= wav.length) {
      channels = wav.readUInt16LE(i + 10) || 1;
      rate = wav.readUInt32LE(i + 12) || 16000;
      bits = wav.readUInt16LE(i + 22) || 16;
    } else if (id === 'data') {
      // A header written before the end (size 0 or too big): the rest of the file is the audio.
      const bytes = size > 0 && size <= wav.length - i - 8 ? size : wav.length - i - 8;
      return Math.round((bytes / (rate * channels * (bits / 8))) * 10) / 10;
    }
    i += 8 + size + (size % 2);
  }
  return 0;
}

function readSaved(id: string): (Saved & Partial<VoiceResult>) | null {
  try {
    return JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
  } catch {
    return null;
  }
}

/** Saves the recording and starts its transcription at once. */
export function saveVoice(wav: Buffer, person: string | null, lang = 'auto', draft?: BoxDraft | null): { id: string; seconds: number } {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Send a WAV recording.');
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const seconds = wavSeconds(wav);
  fs.writeFileSync(wavPath(id), wav, { mode: 0o600 });
  const saved: Saved = { id, seconds, person, lang: /^(auto|de|en)$/.test(lang) ? lang : 'auto', ...(draft ? { draft } : {}) };
  fs.writeFileSync(metaPath(id), JSON.stringify(saved), { mode: 0o600 });
  voiceResult(id);
  return { id, seconds };
}

/** The recording of this person (null: single-user), or null when there is none. */
export function voiceOf(id: unknown, person: string | null): { id: string; seconds: number } | null {
  if (typeof id !== 'string' || !isId(id)) return null;
  const s = readSaved(id);
  if (!s || (s.person ?? null) !== person) return null;
  return { id: s.id, seconds: s.seconds };
}

/** Marks the recording as sent to a task. False when it was sent already (the app sent it again after a lost answer). */
export function claimVoice(id: string, taskId: string): boolean {
  const s = readSaved(id);
  if (!s || s.used) return false;
  fs.writeFileSync(metaPath(id), JSON.stringify({ ...s, used: taskId }));
  return true;
}

/** The task a recording was sent to, if any. */
export const voiceTask = (id: string): string | undefined => readSaved(id)?.used;

/** The recording's file to play it back, or null when there is none (a wrong or unknown id). */
export function voiceAudio(id: string): string | null {
  if (!isId(id)) return null;
  return fs.existsSync(wavPath(id)) ? wavPath(id) : null;
}

/** Where the audio is (for the agent when the transcription failed). */
export const voiceFile = (id: string) => wavPath(id);

/**
 * The recordings a message to this task names (voiceForAgent's path after a failed transcription). <data>/voice is the
 * service's own (0700), so a session that runs as another user (multiplayer, the Mac) gets them copied like dropped
 * files (runner.ts shareUploads, macplace.ts sendUploadsToMac). Only a recording sent to this very task: a path to
 * another task's recording, written into a message, shares nothing.
 */
export function taskVoiceFiles(message: string, taskId: string): string[] {
  return uploadPaths(message, DIR + path.sep, (p) => {
    const m = /^([a-f0-9-]{36})\.wav$/.exec(path.relative(DIR, path.resolve(p)));
    return !!m && voiceTask(m[1]) === taskId && !!fs.statSync(wavPath(m[1]), { throwIfNoEntry: false })?.isFile();
  });
}

/** The transcript for the person's own reply box (GET /api/voice/<id>/text): the result, or pending when it is not
 *  ready within `ms` (the app asks again). */
export async function voiceText(id: string, ms = 50_000): Promise<{ state: VoiceState; text: string; error?: string }> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((ok) => (timer = setTimeout(() => ok(null), ms)));
  const r = await Promise.race([voiceResult(id), late]);
  clearTimeout(timer);
  return r ?? { state: 'pending', text: '' };
}

/** The transcript (cleaned up like dictation). Transcribes once; later calls and a restart get the saved result. */
export function voiceResult(id: string): Promise<VoiceResult> {
  const known = results.get(id);
  if (known) return known;
  const p = (async (): Promise<VoiceResult> => {
    const s = readSaved(id);
    if (s?.state) return { state: s.state, text: s.text ?? '', ...(s.error ? { error: s.error } : {}) };
    let wav: Buffer;
    try {
      wav = fs.readFileSync(wavPath(id));
    } catch {
      return { state: 'failed', text: '', error: 'The recording is gone.' };
    }
    let r: VoiceResult = { state: 'failed', text: '', error: '' };
    const ctrl = new AbortController();
    running.set(id, ctrl);
    const why = () => (ctrl.signal.reason instanceof Error && ctrl.signal.reason.message === STOPPED ? STOPPED : CANCELLED);
    // Cancel ends the wait at once, also for an engine that cannot be stopped halfway (its answer is dropped).
    const cancelled = new Promise<never>((_, fail) => ctrl.signal.addEventListener('abort', () => fail(new Error(why())), { once: true }));
    cancelled.catch(() => {});
    try {
      // A network hiccup or a busy model: try again a few times before giving up.
      for (let attempt = 0; attempt < 3 && !ctrl.signal.aborted; attempt++) {
        try {
          const text = (await Promise.race([runner(wav, s?.lang ?? 'auto', s?.person ?? null, ctrl.signal, s?.draft), cancelled])).trim();
          r = text ? { state: 'done', text } : { state: 'empty', text: '' };
          break;
        } catch (e) {
          r = { state: 'failed', text: '', error: ctrl.signal.aborted ? why() : clip((e as Error).message, 200) };
          if (ctrl.signal.aborted) break;
          if (attempt < 2) await Promise.race([new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1))), cancelled.catch(() => {})]);
        }
      }
      if (ctrl.signal.aborted) r = { state: 'failed', text: '', error: why() };
    } finally {
      running.delete(id);
    }
    fs.writeFileSync(metaPath(id), JSON.stringify({ ...(readSaved(id) ?? s), ...r }));
    return r;
  })();
  results.set(id, p);
  return p;
}

/** Cancel on a voice bubble that is still transcribing: the engine stops (whisper-server or the speech worker ends, a
 *  cloud call is aborted), the message counts as failed (the agent gets the audio's path) and the messages behind it
 *  in the task go on. `STOPPED` (the task's Stop): the same, but the agent gets nothing. False when nothing is running
 *  for this recording. */
export function cancelVoice(id: string, why: typeof CANCELLED | typeof STOPPED = CANCELLED): boolean {
  const c = running.get(id);
  if (!c || c.signal.aborted) return false;
  c.abort(new Error(why));
  return true;
}

/** "Transcribe again" (the chat's failed voice bubble): forgets a failed or empty result so the next voiceResult
 *  transcribes the saved recording once more. False when there is nothing to do: no recording, not finished yet
 *  (a second click while it runs) or already transcribed. */
export function retryVoice(id: string): boolean {
  if (!isId(id) || !fs.existsSync(wavPath(id))) return false;
  const s = readSaved(id);
  if (!s || (s.state !== 'failed' && s.state !== 'empty')) return false;
  const { state: _state, text: _text, error: _error, ...rest } = s;
  fs.writeFileSync(metaPath(id), JSON.stringify(rest));
  results.delete(id);
  return true;
}

/** What the agent reads when "Transcribe again" worked. `told`: it already read this message (the note that the
 *  transcription failed, or the typed part), so it gets the transcript as a follow-up. */
export function retriedForAgent(typed: string, r: VoiceResult, id: string, told: boolean): string {
  if (r.state !== 'done') return '';
  if (!told) return voiceForAgent(typed, r, id);
  return `[Dreamshift: the voice message whose transcription failed was transcribed again. It says:]\n\n${r.text.trim()}\n\n[Transcribed automatically; a word may be misheard.]`;
}

type Run = (wav: Buffer, lang: string, person: string | null, signal: AbortSignal, draft?: BoxDraft | null) => Promise<string>;
let runner: Run = defaultRun;
async function defaultRun(wav: Buffer, lang: string, person: string | null, signal: AbortSignal, draft?: BoxDraft | null): Promise<string> {
  const raw = await transcribe(wav, lang, { person, voice: true, signal });
  if (!raw) return '';
  return cleanup(raw, person, draft).catch(() => {
    const snips = speechPrefs(person).snippets;
    return snips.length ? applySnippets(raw, snips).text : raw;
  });
}

/** The event's voice field for a result. */
export function voiceMeta(v: VoiceRef, r?: VoiceResult): VoiceMeta {
  const as = v.asText ? { asText: true } : {};
  if (!r) return { id: v.id, seconds: v.seconds, state: 'pending', ...as };
  return { id: v.id, seconds: v.seconds, state: r.state, ...(r.text ? { text: r.text } : {}), ...(r.error ? { error: r.error } : {}), ...as };
}

/** Typed text and transcript as one message (what the chat shows and the agent reads): the transcript goes before the
 *  picked elements and the file list (web/imagerefs.ts joinTranscript, the same rule as the app's dictated sends). */
export const joinVoice = joinTranscript;

/** What the agent reads for a voice message. `asText`: dictated text the person sent before it was ready. */
export function voiceForAgent(typed: string, r: VoiceResult, id: string, asText = false): string {
  if (r.state === 'done' && asText) return `${joinVoice(typed, r.text)}\n\n[Dreamshift: dictated and sent before the person read it; a word may be misheard.]`;
  if (r.state === 'done') return `${joinVoice(typed, r.text)}\n\n[Dreamshift: this came as a voice message, transcribed automatically; a word may be misheard.]`;
  // Ended by the task's Stop: the agent reads none of it (runner.ts `send` and `resumeVoice` deliver nothing then).
  if (r.state === 'failed' && r.error === STOPPED) return '';
  if (r.state === 'failed' && r.error === CANCELLED) return `${typed.trim() ? `${typed.trim()}\n\n` : ''}[Dreamshift: a voice message came with this, but its transcription was cancelled. The audio is ${voiceFile(id)} (16 kHz WAV).]`;
  if (r.state === 'failed') return `${typed.trim() ? `${typed.trim()}\n\n` : ''}[Dreamshift: a voice message came with this, but its transcription failed (${r.error || 'unknown error'}). The audio is ${voiceFile(id)} (16 kHz WAV).]`;
  return typed.trim();
}

// One task's messages reach the agent in the order they were sent: a message waits for the voice messages before it,
// and for a first message Dreamshift still holds back (`hold`: the folder or place of a new task is being chosen).
const gates = new Map<string, Promise<void>>();

/** Call when a message to the task is sent. Returns what to await before the agent reads it, and (voice) the result.
 *  `hold`: this message itself waits for it too (and so does every message sent after it). */
export function voiceGate(taskId: string, voiceId?: string, hold?: Promise<unknown>): { before: Promise<void> | undefined; result: Promise<VoiceResult> | undefined } {
  const prev = gates.get(taskId);
  if (!voiceId && !hold) return { before: prev, result: undefined };
  const settle = (p: Promise<unknown>) => p.then(() => undefined, () => undefined);
  const before = hold ? settle(Promise.all([prev, hold])) : prev;
  const result = voiceId ? voiceResult(voiceId) : undefined;
  const g: Promise<void> = settle(Promise.all([before, result]));
  gates.set(taskId, g);
  void g.then(() => {
    if (gates.get(taskId) === g) gates.delete(taskId);
  });
  return { before, result };
}

/** Tests: forget what is in memory; `run` stands in for the transcription. */
export function _resetVoice(run: Run = defaultRun) {
  runner = run;
  results.clear();
  running.clear();
  gates.clear();
}
