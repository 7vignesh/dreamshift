// clipboard_set (tools.ts): an agent puts text into the person's clipboard without computer use (TAS-225). The text goes
// to the device the person uses right now:
// - a desktop app window (Mac, Windows, Linux) they typed or clicked in lately: Electron's clipboard, at once;
// - a browser window: a one-tap Copy toast (browsers write the clipboard only inside a click);
// - the phone app (iPhone, Android) while it is open: its own clipboard, on its next poll (GET /api/clipboard);
// - none of these: a push to the phones with a Copy action (opening it copies), and every window that shows up later
//   offers the same Copy toast.
// Text only, at most CLIP_MAX bytes, never a secret Dreamshift holds for the person (vault logins, cards, SMS codes) nor
// text that looks like a key; the person's switch in Settings › Behavior (`clipboard`, on by default) turns it off.
// Clips live in memory only (never on disk) and end after CLIP_TTL.
import { randomUUID } from 'node:crypto';
import { clip } from '../web/imagerefs.ts';

export const CLIP_MAX = 32 * 1024;
export const CLIP_TTL = 15 * 60_000;
/** A window counts as the one in use when the person typed or clicked in it this recently. */
export const WINDOW_NOW = 30_000;
export const WINDOW_RECENT = 2 * 60_000;
/** The phone app polls every few seconds while it is open (and not at all in the background). */
export const PHONE_OPEN = 15_000;
/** A clip for the open phone app that it did not take by then goes out as a push. */
export const PHONE_GRACE = 20_000;

export type Seen = { client: string; device: 'desktop' | 'web'; person: string | null; at: number };
export type Target = { kind: 'window'; client: string; device: 'desktop' | 'web' } | { kind: 'phone' } | { kind: 'push' };
export type Clip = { id: string; person: string | null; taskId: string; text: string; note?: string; at: number; target: Target; copied?: { at: number; on: string }; row?: string };

/** Why the text may not go to the clipboard, or null. `held`: the secrets Dreamshift holds right now. */
export function clipProblem(text: unknown, held: string[], looksSecret: (t: string) => string | null): string | null {
  if (typeof text !== 'string' || !text.length) return 'text is empty: give the text to copy.';
  if (Buffer.byteLength(text) > CLIP_MAX) return `The text is ${Buffer.byteLength(text)} bytes; the clipboard takes at most ${CLIP_MAX} (32 KB). Put longer text into a file and give its path instead.`;
  // Plain text only: tabs and line breaks are fine, other control characters (and NUL) are not.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return 'Only plain text goes to the clipboard (no control characters or binary data).';
  const t = text.trim();
  if (held.some((s) => s.length >= 4 && (t === s.trim() || (s.length >= 8 && text.includes(s))))) return 'This is a secret from the vault (a password, code or card). Dreamshift never puts vault secrets into the clipboard: use login_fill or card_fill, which fill the page without showing the secret.';
  const secret = looksSecret(text);
  if (secret) return `The text looks like ${secret}. Dreamshift never puts secrets into the clipboard: the person copies it from where it is kept.`;
  return null;
}

/** What the chat shows of a clip: never the text itself. "Copied to your clipboard: Hel… (42 characters)". */
export function maskClip(text: string): string {
  const n = [...text].length;
  const count = `${n} character${n === 1 ? '' : 's'}`;
  const first = text.trim().split('\n')[0] ?? '';
  // Short text shows nothing (it may be a code); longer text its first few characters.
  if (n <= 12) return `••• (${count})`;
  return `${[...first].slice(0, 4).join('')}… (${count})`;
}

/** The device the person uses right now. A window typed or clicked in within WINDOW_NOW wins; else the open phone app;
 *  else a window used within WINDOW_RECENT; else a push to the phones. */
export function pickTarget(windows: Seen[], phoneAt: number | undefined, now = Date.now()): Target {
  const newest = [...windows].sort((a, b) => b.at - a.at)[0];
  const win = (w: Seen): Target => ({ kind: 'window', client: w.client, device: w.device });
  if (newest && now - newest.at <= WINDOW_NOW) return win(newest);
  if (phoneAt !== undefined && now - phoneAt <= PHONE_OPEN) return { kind: 'phone' };
  if (newest && now - newest.at <= WINDOW_RECENT) return win(newest);
  return { kind: 'push' };
}

const DEVICE: Record<string, string> = { desktop: 'the desktop app', web: 'the browser', iphone: 'the iPhone', android: 'the Android phone' };
export const deviceWords = (on: string) => DEVICE[on] ?? 'your device';

/** The chat's activity row of a clip: what was copied (masked) and where it is. */
export function clipRow(c: Pick<Clip, 'text' | 'note' | 'target' | 'copied'>): string {
  const what = `${c.note?.trim() ? `${clip(c.note.trim(), 80)}: ` : ''}${maskClip(c.text)}`;
  if (c.copied) return `Copied to your clipboard on ${deviceWords(c.copied.on)}: ${what}`;
  if (c.target.kind === 'window' && c.target.device === 'web') return `Clipboard: Copy waits in your browser: ${what}`;
  if (c.target.kind === 'phone') return `Clipboard: sent to your phone: ${what}`;
  if (c.target.kind === 'push') return `Clipboard: Copy waits in a notification: ${what}`;
  return `Clipboard: sent to the desktop app: ${what}`;
}

/** Where the tool's answer says it went. */
export function targetWords(t: Target, name: string): string {
  if (t.kind === 'window') return t.device === 'desktop' ? `Copied into ${name}'s clipboard on their computer (the desktop app).` : `${name}'s browser window shows a Copy button; one tap puts the text into the clipboard (browsers allow it only after a click).`;
  if (t.kind === 'phone') return `Sent to the phone app ${name} has open; it copies the text there. If it does not take it within ${PHONE_GRACE / 1000} s, a notification with Copy goes out.`;
  return `${name} is not using Dreamshift right now: a notification with a Copy action went to their phone, and the next Dreamshift window they open offers Copy.`;
}

// ---------- state (memory only) ----------

const seen = new Map<string, Seen>();
const phones = new Map<string, number>();
const clips = new Map<string, Clip>();
const key = (p: string | null) => p ?? '';
const mine = (person: string | null, p: string | null) => person === null || p === null || p === person;

function sweep(now = Date.now()) {
  for (const [id, c] of clips) if (now - c.at > CLIP_TTL) clips.delete(id);
  for (const [id, s] of seen) if (now - s.at > WINDOW_RECENT) seen.delete(id);
}

/** A window of the person was used (a click or a key, POST /api/clipboard/here). */
export function noteWindowUse(client: string, device: 'desktop' | 'web', person: string | null, now = Date.now()) {
  if (!client || client.length > 64) return;
  seen.set(client, { client, device, person, at: now });
}
/** The phone app made a request (mobile.ts): it is open right now. */
export function notePhoneOpen(person: string | null, now = Date.now()) {
  phones.set(key(person), now);
}
export function windowsOf(person: string | null): Seen[] {
  sweep();
  return [...seen.values()].filter((s) => mine(person, s.person));
}
export function phoneOpenAt(person: string | null): number | undefined {
  if (person === null) return Math.max(0, ...phones.values()) || undefined;
  return phones.get(key(person)) ?? phones.get('');
}

export function addClip(c: Omit<Clip, 'id' | 'at'>, now = Date.now()): Clip {
  sweep(now);
  const clip: Clip = { ...c, id: randomUUID(), at: now };
  clips.set(clip.id, clip);
  return clip;
}
export function getClip(id: string, person: string | null, now = Date.now()): Clip | null {
  sweep(now);
  const c = clips.get(id);
  return c && mine(person, c.person) ? c : null;
}
/** A clip sent to one window stays that window's for this long before others may offer it (it writes or offers it). */
export const WINDOW_OWN = 10_000;
/** The newest clip of the person that no device copied yet (a window that shows up, the phone's poll). */
export function pendingClip(person: string | null, now = Date.now()): Clip | null {
  sweep(now);
  const open = (c: Clip) => !c.copied && mine(person, c.person) && (c.target.kind !== 'window' || now - c.at >= WINDOW_OWN);
  return [...clips.values()].filter(open).sort((a, b) => b.at - a.at)[0] ?? null;
}
export function markCopied(id: string, person: string | null, on: string, now = Date.now()): Clip | null {
  const c = getClip(id, person, now);
  if (!c) return null;
  c.copied ??= { at: now, on };
  return c;
}
/** For tests. */
export function resetClipboard() {
  seen.clear();
  phones.clear();
  clips.clear();
}
