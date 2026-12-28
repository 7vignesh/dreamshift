// clipboard_set in the window (server/clipboard.ts): which window acts, and what the toast says. Pure, tested.
import { clip, clipDots } from '../shared/text/clip.ts';

export const CLIP_EVENT = 'taskdesk:clipboard';
/** How often a used window tells the server (a click or a key starts it; quiet windows send nothing). */
export const HERE_EVERY = 15_000;

/** This window's id: one per window (sessionStorage), so the server can name the one window in use. */
export function windowClient(store: Pick<Storage, 'getItem' | 'setItem'> | null, make: () => string): string {
  try {
    const had = store?.getItem('clipboard-client');
    if (had) return had;
    const id = make().slice(0, 36);
    store?.setItem('clipboard-client', id);
    return id;
  } catch {
    return make().slice(0, 36);
  }
}

export type ClipMsg = { id: string; text: string; note?: string; taskId?: string; client?: string };

/** What a window does with a live clip: the desktop app writes it (Electron's clipboard), a browser offers Copy (a
 *  browser writes only inside a click). A clip for another window: nothing. */
export function clipAction(msg: ClipMsg, me: string, canWrite: boolean): 'write' | 'offer' | 'ignore' {
  if (!msg.id || typeof msg.text !== 'string' || !msg.text) return 'ignore';
  if (msg.client && msg.client !== me) return 'ignore';
  // A clip without a window (it waited for the person): offer it; never write the clipboard unasked.
  if (!msg.client) return 'offer';
  return canWrite ? 'write' : 'offer';
}

/** A send of "this window is in use": at most every HERE_EVERY. */
export const hereDue = (last: number, now: number) => now - last >= HERE_EVERY;

/** The toast's line: the note, else the first words (never the whole text, it may be long). */
export function clipLine(c: { text: string; note?: string }): string {
  const note = c.note?.trim();
  if (note) return clip(note, 80);
  const first = c.text.trim().split('\n')[0] ?? '';
  return clipDots(first, 40);
}
