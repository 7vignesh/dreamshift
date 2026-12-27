// The one voice recorder of the app (web and desktop app). A recording belongs to a box (a task's reply box, New task,
// a decision stack's field, Hire a Bot), but it lives here, outside every component: a card that opens or is replaced,
// a turn that ends, the reply box closing or remounting, another task, a page or the preview never stop it. Only the
// person stops it (✓, ↵, Send, the mic key) or deletes it (×, esc). The boxes are views on it (useVoice in Voice.tsx),
// and while no box shows it, App shows a recording pill (RecordingPill in Voice.tsx). Tests: web/recorder.test.ts.
import { micProblem, type MicProblem, type Recording } from './voice.ts';

/** What the store needs of a microphone recorder (web/voice.ts Recorder; a fake in the tests). */
export type Mic = {
  readonly track?: MediaStreamTrack;
  started: number;
  start(): Promise<void>;
  stop(): Promise<Recording>;
  cancel(): void;
};
export type MicFactory = (onLevel: (l: number) => void, onPcm?: (pcm: ArrayBuffer) => void) => Mic;

/** Live on-device speech while recording (the desktop app's Apple Speech). */
export type LiveSpeech = {
  start(): Promise<{ id: number } | null>;
  chunk(id: number, pcm: ArrayBuffer): void;
  stop(id: number): Promise<unknown>;
};

/** What a stopped recording goes to: the box's own handler while it is shown, else the one given at the start. */
export type Deliver = (rec: Recording | null) => void;

export type RecordingState = {
  box: string;
  /** A name for the pill while the box is not shown (the task's title). */
  label: string;
  /** 0 while the microphone still opens. */
  started: number;
  levels: number[];
  live: string;
};

type Preview = (track: MediaStreamTrack, onText: (text: string) => void) => (() => void) | void;
let preview: Preview | undefined;
type Session = RecordingState & { stopPreview?: (() => void) | void; mic: Mic; fallback: Deliver; liveId: number | null; liveGen: number; liveBuf: ArrayBuffer[] };

let mic: MicFactory | null = null;
let speech: () => LiveSpeech | null = () => null;
let current: Session | null = null;
const errors = new Map<string, string>();
const errorProblems = new Map<string, MicProblem>();
/** Each box's own handler while it is mounted (useVoice): it knows the cursor. */
const handlers = new Map<string, Deliver>();
/** How many recording bars show each box's recording: none, and App shows the pill. */
const shown = new Map<string, number>();
const listeners = new Set<() => void>();
let snapshot: { rec: RecordingState | null; errors: ReadonlyMap<string, string>; errorProblems: ReadonlyMap<string, MicProblem>; shown: ReadonlyMap<string, number> } = { rec: null, errors, errorProblems, shown };

function changed() {
  snapshot = { rec: current && current.started ? { box: current.box, label: current.label, started: current.started, levels: current.levels, live: current.live } : null, errors: new Map(errors), errorProblems: new Map(errorProblems), shown: new Map(shown) };
  for (const l of [...listeners]) l();
}

/** Set once by Voice.tsx (and by the tests). */
export function setup(factory: MicFactory, live: () => LiveSpeech | null = () => null, browserPreview?: Preview) {
  preview = browserPreview;
  mic = factory;
  speech = live;
}

export const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const getSnapshot = () => snapshot;

/** The recording in progress (started: the microphone is open), wherever it belongs. */
export const active = (): RecordingState | null => snapshot.rec;
/** Whether this box records (also while its microphone still opens). */
export const recordingIn = (box: string) => current?.box === box;
/** Another box records: this one's mic waits (one microphone). */
export const busyElsewhere = (box: string) => !!current && current.box !== box;
export const errorOf = (box: string) => errors.get(box) ?? null;
export const errorProblemOf = (box: string) => errorProblems.get(box) ?? null;
export function clearError(box: string) {
  if (!errors.has(box) && !errorProblems.has(box)) return;
  errors.delete(box);
  errorProblems.delete(box);
  changed();
}
/** The recording runs and no box shows it: App shows the pill. */
export const needsPill = () => !!snapshot.rec && !(shown.get(snapshot.rec.box) ?? 0);

/** A box is mounted: its handler takes its stopped recordings (it puts the text at its cursor). */
export function attach(box: string, deliver: Deliver): () => void {
  handlers.set(box, deliver);
  return () => {
    if (handlers.get(box) === deliver) handlers.delete(box);
  };
}

/** A recording bar shows this box's recording (VoiceBar mounted). */
export function show(box: string): () => void {
  shown.set(box, (shown.get(box) ?? 0) + 1);
  changed();
  return () => {
    const n = (shown.get(box) ?? 1) - 1;
    if (n > 0) shown.set(box, n);
    else shown.delete(box);
    changed();
  };
}

/** Starts recording for a box. `fallback` takes the recording when the person stops it while the box is not mounted.
 *  Nothing happens while another box records (one microphone). */
export async function start(box: string, opts: { label?: string; fallback: Deliver; micError: (e: unknown) => string }): Promise<void> {
  if (current || !mic) return;
  errors.delete(box);
  errorProblems.delete(box);
  const live = speech();
  const s: Session = { box, label: opts.label ?? '', started: 0, levels: [], live: '', mic: null as unknown as Mic, fallback: opts.fallback, liveId: null, liveGen: 0, liveBuf: [] };
  s.mic = mic(
    (l) => {
      if (current !== s) return;
      s.levels = [...s.levels.slice(-119), l];
      changed();
    },
    live
      ? (pcm) => {
          if (current !== s) return;
          if (s.liveId != null) live.chunk(s.liveId, pcm);
          else if (s.liveBuf.length < 30) s.liveBuf.push(pcm);
        }
      : undefined,
  );
  current = s;
  changed();
  try {
    await s.mic.start();
    // Deleted while the microphone opened: the recorder closed it again.
    if (current !== s) return;
    s.started = s.mic.started || Date.now();
    changed();
    if (live) {
      const gen = ++s.liveGen;
      void live
        .start()
        .then((res) => {
          if (!res) return;
          if (current !== s || s.liveGen !== gen) return void live.stop(res.id).catch(() => {});
          s.liveId = res.id;
          for (const buf of s.liveBuf) live.chunk(res.id, buf);
          s.liveBuf = [];
        })
        .catch(() => {});
    } else if (s.mic.track && preview) {
      s.stopPreview = preview(s.mic.track, (text) => {
        if (current !== s) return;
        s.live = text;
        changed();
      });
    }
  } catch (e) {
    s.mic.cancel();
    if (current !== s) return;
    current = null;
    errors.set(box, opts.micError(e));
    errorProblems.set(box, micProblem(e));
    changed();
  }
}

/** Live on-device text heard so far (Apple Speech in the desktop app). */
export function setLive(id: number, text: string) {
  if (!current || current.liveId !== id) return;
  current.live = text;
  changed();
}

function endLive(s: Session): Promise<void> {
  s.stopPreview?.();
  s.liveGen += 1;
  const id = s.liveId;
  s.liveId = null;
  s.liveBuf = [];
  const live = speech();
  return id != null && live ? Promise.resolve(live.stop(id)).then(() => {}, () => {}) : Promise.resolve();
}

/** The person stops the box's recording: the recording, or null when nothing was said. Only for the person's own
 *  action (✓, ↵, Send, the mic key). */
export async function stop(box: string): Promise<Recording | null> {
  const s = current;
  if (!s || s.box !== box) return null;
  current = null;
  changed();
  const heardLive = s.live.trim();
  const liveStopped = endLive(s);
  const out = await s.mic.stop();
  if (!out.heard && !heardLive) return null;
  return { ...out, live: heardLive || undefined, liveStopped };
}

/** Stops the box's recording and gives it to the box (its handler, else the fallback from the start). */
export async function finish(box: string): Promise<void> {
  const s = current;
  if (!s || s.box !== box) return;
  const rec = await stop(box);
  (handlers.get(box) ?? s.fallback)(rec);
}

/** The person deletes the box's recording (×, esc). Never called for anything else. */
export function cancel(box: string) {
  const s = current;
  if (!s || s.box !== box) return;
  current = null;
  s.mic.cancel();
  void endLive(s);
  changed();
}

/** Tests: back to the start. */
export function resetForTests() {
  current?.mic.cancel();
  current = null;
  errors.clear();
  errorProblems.clear();
  handlers.clear();
  shown.clear();
  changed();
}
