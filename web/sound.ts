// The sound when a task newly lands in Needs you (Settings › Notifications › "Sound when a chat needs you", this device, off
// by default: most people mute app sounds, and this one plays even when the system's notification sounds are off; see
// soundOnAt). Built-in sounds are made with Web Audio; shared sounds are audio files
// anyone on this Dreamshift added once (server/sounds.ts), so everyone here can pick them. Which sound plays is this
// device's choice. The desktop app may play any time (Electron needs no click first); a browser only after the person
// clicked or typed in the page once, so the context is made, or resumed, at the first gesture. The phone apps play the
// same built-ins (soundtones.ts) from WAV files on a task's push (soundwav.ts; ios PushSound.swift, android NeedsYouSound.kt).
import { plainApi, type SharedSound } from "./api.ts";
import { t } from "./i18n.ts";
import { BUILTIN, type SoundTone } from "./soundtones.ts";

export const SOUND_OFF_KEY = "needsYouSoundOff";
const PICK_KEY = "needsYouSound";
/** Keys earlier starts of the app wrote (App.tsx: the list tab on every start, the open chat): one of them means this
 *  device used Dreamshift before. */
const USED_KEYS = ["tab", "selected", "widgetSince"];

/** Whether the Needs you sound plays on this device, from its saved choice. "0" on, "1" off; no choice: off for a new
 *  device, on for one that used Dreamshift while the sound was on by default (until 16.12.2026), so nobody loses a sound
 *  they had. `keep` is the value to save, so the answer stays the same after this start wrote USED_KEYS too. */
export function soundOnAt(get: (k: string) => string | null): { on: boolean; keep?: "0" | "1" } {
  const v = get(SOUND_OFF_KEY);
  if (v === "1") return { on: false };
  if (v === "0") return { on: true };
  return USED_KEYS.some((k) => get(k) !== null) ? { on: true, keep: "0" } : { on: false, keep: "1" };
}
/** Largest shared sound file (bytes), as the server allows (server/sounds.ts). */
export const OWN_MAX = 1_000_000;

export type SoundChoice = { id: string; name: string; own: boolean; mine?: boolean; removable?: boolean };

type Tone = SoundTone;

let ctx: AudioContext | null = null;

function context(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null;
  if (!ctx) {
    try {
      ctx = new AudioContext();
    } catch {
      return null;
    }
  }
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  return ctx;
}

type SoundBridge = { soundAllowed?: () => Promise<boolean> };

/** The desktop app's sound gate, also when this page runs inside a same-origin iframe of the desktop app
 *  (such as the welcome tour's practice frame, web/Practice.tsx, where Electron preload does not expose dreamshiftApp). */
export function desktopSoundBridge(win: Window | undefined = typeof window === "undefined" ? undefined : window): SoundBridge | undefined {
  if (!win) return undefined;
  const own = (win as Window & { dreamshiftApp?: SoundBridge }).dreamshiftApp;
  if (own) return own;
  try {
    if (win.parent && win.parent !== win) return (win.parent as Window & { dreamshiftApp?: SoundBridge }).dreamshiftApp;
  } catch {
    // cross-origin parent: not the desktop app's own window
  }
  return undefined;
}

/** True inside the Electron desktop app, including its subframes (#5179). */
export function isDesktopAudioHost(
  win: Window | undefined = typeof window === "undefined" ? undefined : window,
  nav: Pick<Navigator, "userAgent"> | undefined = typeof navigator === "undefined" ? undefined : navigator,
): boolean {
  return !!desktopSoundBridge(win) || /\bElectron\//.test(nav?.userAgent ?? "");
}

function isMacAudioHost(nav: Pick<Navigator, "platform" | "userAgent"> | undefined = typeof navigator === "undefined" ? undefined : navigator): boolean {
  return /Mac/i.test(nav?.platform || nav?.userAgent || "");
}

// A browser lets audio start only after a gesture: wake the context on the first one, so a later sound plays.
// Not in the desktop app (including subframes like the practice iframe): it plays without a gesture, and on some Macs
// (a VM's audio device that is also an input) opening audio at the first click made macOS ask for the microphone in the
// middle of the first-start tour (#1374, #5179). There the context is made only when a sound really plays.
const desktopApp = isDesktopAudioHost();
if (typeof window !== "undefined" && !desktopApp) {
  const wake = () => {
    if (context()?.state === "running") for (const k of ["pointerdown", "keydown"]) window.removeEventListener(k, wake, true);
  };
  for (const k of ["pointerdown", "keydown"]) window.addEventListener(k, wake, true);
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

let shared: SharedSound[] = [];

/** Load the shared sounds of this Dreamshift (Settings shows them; the picked one plays from the server). */
export async function loadSharedSounds(): Promise<SharedSound[]> {
  try {
    shared = await plainApi.sounds();
    // A shared sound someone removed is no longer a choice: the chime, as on the phones (PushSound.swift, NeedsYouSoundRules.kt).
    const pick = pickedSound();
    if (!BUILTIN.some((b) => b.id === pick) && !shared.some((s) => s.id === pick)) pickSound("chime");
  } catch {
    // an older service without shared sounds: only the built-ins
  }
  return shared;
}

/** Every sound to pick from: the built-ins, then the shared ones. */
export function soundChoices(): SoundChoice[] {
  return [...BUILTIN.map((b) => ({ id: b.id, name: b.name, own: false })), ...shared.map((s) => ({ id: s.id, name: s.name, own: true, mine: s.mine, removable: s.removable }))];
}

/** The picked sound: a built-in, or a shared one (its list may not be loaded yet); else the chime. */
export function pickedSound(): string {
  const id = storage()?.getItem(PICK_KEY) ?? "";
  return BUILTIN.some((b) => b.id === id) || /^s-[a-z0-9]+$/.test(id) ? id : "chime";
}

export function pickSound(id: string) {
  storage()?.setItem(PICK_KEY, id);
}

/** Share a sound file with everyone on this Dreamshift; it becomes this device's pick. Throws with a reason to show. */
export async function addOwnSound(file: File): Promise<SharedSound> {
  if (file.size > OWN_MAX) throw new Error(t("That file is {size} KB; a sound can be at most {max} KB.", { size: Math.round(file.size / 1000), max: OWN_MAX / 1000 }));
  // Only what this browser can play.
  const c = context();
  if (c) {
    try {
      await c.decodeAudioData(await file.arrayBuffer());
    } catch {
      throw new Error(t("That file is not a sound this app can play (try MP3, WAV or M4A)."));
    }
  }
  const sound = await plainApi.addSound(file);
  shared = [...shared, sound];
  pickSound(sound.id);
  return sound;
}

export async function removeOwnSound(id: string) {
  await plainApi.removeSound(id);
  shared = shared.filter((s) => s.id !== id);
  buffers.delete(id);
  if (storage()?.getItem(PICK_KEY) === id) pickSound("chime");
}

const buffers = new Map<string, Promise<AudioBuffer>>();

function playTones(c: AudioContext, tones: Tone[]) {
  const t0 = c.currentTime + 0.02;
  for (const t of tones) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = t.type ?? "sine";
    const start = t0 + t.at;
    osc.frequency.setValueAtTime(t.freq, start);
    if (t.to) osc.frequency.exponentialRampToValueAtTime(t.to, start + t.dur);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(t.vol ?? 0.25, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + t.dur);
    osc.connect(gain).connect(c.destination);
    osc.start(start);
    osc.stop(start + t.dur + 0.05);
  }
}

/** Play one sound now (a preview in Settings, or the Needs you sound). The desktop app may say no first: on a Mac
 *  whose output device is also an input, any sound makes macOS ask for the microphone until it is granted (#1374). */
export function playSound(id: string) {
  const ask = desktopSoundBridge()?.soundAllowed;
  if (!ask) {
    // Inside an Electron frame on macOS without a reachable sound gate, fail closed rather than opening AudioContext unasked (#5179).
    if (isDesktopAudioHost() && isMacAudioHost()) return;
    return playNow(id);
  }
  void ask().then(
    (ok) => ok && playNow(id),
    () => {
      if (isMacAudioHost()) return;
      playNow(id);
    },
  );
}

function playNow(id: string) {
  const c = context();
  if (!c) return;
  const b = BUILTIN.find((x) => x.id === id);
  if (b) return playTones(c, b.tones);
  let buf = buffers.get(id);
  if (!buf) {
    buf = plainApi.soundBytes(id).then((bytes) => c.decodeAudioData(bytes));
    buffers.set(id, buf);
  }
  void buf.then(
    (audio) => {
      const src = c.createBufferSource();
      src.buffer = audio;
      src.connect(c.destination);
      src.start();
    },
    // Gone (removed by its owner) or unreadable: the chime instead, and try again next time.
    () => {
      buffers.delete(id);
      playTones(c, BUILTIN[0].tones);
    },
  );
}

let last = 0;

/** The Needs you sound: the picked one, at most once every 2 s, so a burst of tasks gives one sound. */
export function chime() {
  const now = Date.now();
  if (now - last < 2000) return;
  last = now;
  playSound(pickedSound());
}
