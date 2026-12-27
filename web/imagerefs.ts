// "[image #2]" in a message's text names the second image attached to it, like Conductor's image chips. The composer
// puts the label in at the cursor when an image is added; the file list after the text says which file it is
// ("- /path/x.png (image #2)"), so the agent knows exactly which image the text means. Pure, tested.
import { pickedHeadAt, splitPicks } from './picker.ts';
import { splitQuote } from './quote.ts';

// In the reply box the label's space is a no-break space, so the box never wraps a label over two lines (its chip could
// not be drawn there); a sent message has a plain space again (plainRefs). Every pattern takes both.
export const imageRef = (n: number) => `[image\u00A0#${n}]`;
const REF = /\[image[ \u00A0]#(\d+)\]/g;

/** The text with every label's no-break space made a plain one again, for sending. */
export const plainRefs = (text: string) => text.replace(/\[image\u00A0#(\d+)\]/g, '[image #$1]');

/** First non-empty line of a prompt with inline `[image #n]` labels removed, for optimistic titles and labels. */
export function promptFirstLine(text: string): string {
  return (
    text
      .replace(REF, ' ')
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .find(Boolean) ?? ''
  );
}

/** The first `max` characters of `text`, never through an emoji: half a surrogate pair is invalid JSON for the phone
 *  apps' decoders. One character fewer when `max` would split a pair. Names with a length limit use it. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const c = text.charCodeAt(max - 1);
  return text.slice(0, max > 0 && c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/** The last `max` characters of `text`, never from the middle of an emoji: a low surrogate left at the start by the
 *  cut goes. The server keeps output, stderr and log tails with it. */
export const clipEnd = (text: string, max: number) => text.slice(-max).replace(/^[\uDC00-\uDFFF]/, '');

/** A line cut to `max` characters with "…", never through an emoji (clip). The server's first title (`promptTitle`
 *  in server/firsttitle.ts) uses it too, so both agree. */
export function cutLine(line: string, max: number): string {
  if (line.length <= max) return line;
  return `${clip(line, max - 3)}…`;
}

/** The text with the label of image `n` put in at `at` (spaces around it where needed); `caret` is right after it. */
export function insertRef(text: string, at: number, n: number): { text: string; caret: number } {
  const i = Math.max(0, Math.min(at, text.length));
  const before = text.slice(0, i);
  const after = text.slice(i);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const tail = after.startsWith(' ') ? '' : ' ';
  const put = `${lead}${imageRef(n)}${tail}`;
  return { text: before + put + after, caret: before.length + put.length };
}

/** The text after image `n` was removed: its label goes (with one space after it), later labels move down by one. */
export function dropRef(text: string, n: number): string {
  return text
    .replace(new RegExp(`\\[image[ \\u00A0]#${n}\\] ?`, 'g'), '')
    .replace(REF, (all, k: string) => (Number(k) > n ? imageRef(Number(k) - 1) : all));
}

/** The image numbers a text names with a label. */
export const refNumbers = (text: string): Set<number> => new Set(Array.from(text.matchAll(REF), (m) => Number(m[1])));

/** The numbers whose label was in `prev` and is gone from `cur` (deleted by hand), highest first. */
export function goneRefs(prev: string, cur: string): number[] {
  const now = refNumbers(cur);
  return [...refNumbers(prev)].filter((n) => !now.has(n)).sort((a, b) => b - a);
}

/** One line of the file list: the path, and for an image its label. */
export const fileLine = (path: string, n?: number) => `- ${path}${n ? ` (image #${n})` : ''}`;

/** A line of the file list read back: the path and the image number when it has one. */
export function parseFileLine(line: string): { path: string; n?: number } {
  const l = line.trim().replace(/^- /, '').trim();
  const m = /^(.*\S)\s+\(image #(\d+)\)$/.exec(l);
  return m ? { path: m[1], n: Number(m[2]) } : { path: l };
}

/** The head of the file list the composer appends to a message (server/voice.ts puts a transcript before it). */
export const ATTACHED = 'Attached files (open them with the Read tool):';

/** Typed text and dictated text as one message (what the chat shows and the agent reads). The dictated text goes before
 *  the blocks the composer appends (picked elements, then the file list), so every client's parser (splitPicks,
 *  splitAttachments and their iPhone and Android ports) still reads them, and the spoken words show as text, not as file
 *  names (#2503). One rule for the service (server/voice.ts joinVoice) and the app (voicetext.ts joinSaid). */
export function joinTranscript(typed: string, said: string): string {
  const at = [pickedHeadAt(typed)?.at ?? -1, typed.indexOf(ATTACHED)].filter((i) => i >= 0);
  if (!at.length) return [typed.trim(), said.trim()].filter(Boolean).join('\n\n');
  const i = Math.min(...at);
  return [typed.slice(0, i).trim(), said.trim(), typed.slice(i).trim()].filter(Boolean).join('\n\n');
}

/** Splits the file list the composer appends ("Attached files ...") off a message; `refs`: image number → its file. */
export function splitAttachments(text: string): { body: string; files: string[]; refs: Map<number, string> } {
  const i = text.indexOf(ATTACHED);
  if (i < 0) return { body: text, files: [], refs: new Map() };
  const lines = text
    .slice(i + ATTACHED.length)
    .split('\n')
    .map(parseFileLine)
    .filter((l) => l.path);
  const refs = new Map(lines.filter((l) => l.n).map((l) => [l.n!, l.path] as [number, string]));
  return { body: text.slice(0, i).trim(), files: lines.map((l) => l.path), refs };
}

function splitKept(raw: string) {
  const { body: typed, files, refs } = splitAttachments(raw);
  const { quote, body } = splitQuote(splitPicks(typed).body || typed);
  const images = new Set(refs.values());
  const kept = files.map((path) => {
    const name = path.split('/').pop() || path;
    return { name, size: 0, image: images.has(path), upload: { path, name, size: 0 } };
  });
  return { body: body.trim(), quote, kept };
}

/** Puts a sent message into the reply box of a chat that is not open yet (a fork): its text, its quote and its files as
 *  tiles, stored where the box looks when it opens (`readKept` in Attach.tsx). Picked elements stay out, as after Rewind. */
export function keepMessage(taskId: string, raw: string) {
  const { body, quote, kept } = splitKept(raw);
  try {
    localStorage.setItem(`draft:${taskId}`, body.replace(REF, (_, n: string) => imageRef(Number(n))));
    // No id: the fork's copy of the quoted message gets a new one.
    if (quote) localStorage.setItem(`quote:${taskId}`, JSON.stringify({ ...quote, id: '' }));
    if (kept.length) localStorage.setItem(`files:${taskId}`, JSON.stringify(kept));
  } catch {
    // storage blocked
  }
}

/** Whether the queued message the service stored is the one just sent: when files were still uploading at Send, the
 *  stored text has the composer's picked-elements and attached-files blocks after the typed text. */
export function sentQueuedText(eventText: string, typed: string): boolean {
  const { body } = splitAttachments(eventText);
  return splitPicks(body).body.trim() === typed.trim();
}

/** Takes a sent message back into the reply box (Undo / Z): puts its text in front of any stored draft, keeps its quote,
 *  and appends its files to `files:<task>` with image labels numbered after the images already kept. */
export function takeBackSent(taskId: string, raw: string) {
  const { body, quote, kept } = splitKept(raw);
  try {
    const prevFiles = JSON.parse(localStorage.getItem(`files:${taskId}`) ?? '[]') as Array<{ image?: boolean }>;
    const before = kept.length ? prevFiles.filter((f) => f.image).length : 0;
    const text = body.replace(REF, (_, n: string) => imageRef(Number(n) + before));
    const k = `draft:${taskId}`;
    const now = localStorage.getItem(k)?.trim();
    if (text && !now?.includes(text)) localStorage.setItem(k, now ? `${text}\n\n${now}` : text);
    if (quote) localStorage.setItem(`quote:${taskId}`, JSON.stringify({ ...quote, id: '' }));
    if (kept.length) localStorage.setItem(`files:${taskId}`, JSON.stringify([...prevFiles, ...kept]));
  } catch {
    // storage blocked
  }
}

/** The text split into plain parts and image labels, for showing the labels as chips. */
export function refParts(text: string): Array<string | { n: number; raw: string }> {
  const out: Array<string | { n: number; raw: string }> = [];
  let last = 0;
  for (const m of text.matchAll(REF)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ n: Number(m[1]), raw: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The label right before the cursor (Backspace, `back`) or right after it (Delete), as [start, end]: that key takes the
 *  whole label, like a chip. Null: a normal key press. */
export function refNextTo(text: string, caret: number, back: boolean): [number, number] | null {
  if (back) {
    const m = /\[image[ \u00A0]#\d+\]$/.exec(text.slice(0, caret));
    return m ? [m.index, caret] : null;
  }
  const m = /^\[image[ \u00A0]#\d+\]/.exec(text.slice(caret));
  return m ? [caret, caret + m[0].length] : null;
}

/** Where a dragged label lands in `text` near `at`: never inside a word or another label (the nearer edge wins). */
export function dropSpot(text: string, at: number): number {
  let i = Math.max(0, Math.min(at, text.length));
  for (const m of text.matchAll(REF)) {
    const a = m.index;
    const b = a + m[0].length;
    if (i > a && i < b) return i - a <= b - i ? a : b;
  }
  if (i === 0 || i === text.length || /\s/.test(text[i - 1]) || /\s/.test(text[i])) return i;
  let a = i;
  let b = i;
  while (a > 0 && !/\s/.test(text[a - 1])) a--;
  while (b < text.length && !/\s/.test(text[b])) b++;
  i = i - a <= b - i ? a : b;
  // That edge can itself lie inside a label (the label's own space ended the scan): step out of it.
  const r = labelAround(text, i);
  return r ? (i - r[0] <= r[1] - i ? r[0] : r[1]) : i;
}

/**
 * The text with the label that starts at `from` moved to `to` (both offsets in `text`, `to` from before the move): the
 * label leaves with one space next to it, lands on a word edge (dropSpot) with spaces around it, like insertRef.
 * `caret` is right after the label. Null when nothing changes (no label at `from`, a drop onto itself or next to it).
 */
export function moveRef(text: string, from: number, to: number): { text: string; caret: number } | null {
  const m = /^\[image[ \u00A0]#(\d+)\]/.exec(text.slice(from));
  if (!m) return null;
  const end = from + m[0].length;
  const spot = dropSpot(text, to);
  let a = from;
  let b = end;
  if (text[b] === ' ') b++;
  else if (a > 0 && text[a - 1] === ' ') a--;
  if (spot >= a && spot <= b) return null;
  const rest = text.slice(0, a) + text.slice(b);
  const at = spot >= b ? spot - (b - a) : Math.min(spot, a);
  const r = insertRef(rest, at, Number(m[1]));
  return plainRefs(r.text) === plainRefs(text) ? null : r;
}

/** The label around `pos` when `pos` lies strictly inside it (the cursor never may), else null. */
function labelAround(text: string, pos: number): [number, number] | null {
  for (const m of text.matchAll(REF)) {
    const a = m.index;
    const b = a + m[0].length;
    if (pos > a && pos < b) return [a, b];
    if (a >= pos) break;
  }
  return null;
}

/**
 * A chip is one unit for the cursor: a selection end inside a label moves out of it. `focus` is the end that moved
 * (`backward`: the start), `prev` where it was before: a key that moved it left (or up) lands before the label, right
 * (or down) after it. Without `prev` (a mouse click or drag) a cursor goes to the nearer edge and a selection grows to
 * hold the whole label. Null when nothing changes.
 */
export function snapSelection(text: string, start: number, end: number, backward: boolean, prev: number | null): { start: number; end: number } | null {
  const snap = (pos: number, isFocus: boolean, grow: 'start' | 'end' | 'near') => {
    const r = labelAround(text, pos);
    if (!r) return pos;
    const [a, b] = r;
    if (isFocus && prev !== null && prev !== pos) return pos < prev ? a : b;
    if (grow === 'start') return a;
    if (grow === 'end') return b;
    return pos - a <= b - pos ? a : b;
  };
  let s: number;
  let e: number;
  if (start === end) s = e = snap(start, true, 'near');
  else {
    s = snap(start, backward, 'start');
    e = snap(end, !backward, 'end');
  }
  return s === start && e === end ? null : { start: s, end: e };
}

/** The text without its "[image #n]" labels (the images show as tiles, not in the text), spaces and empty lines tidied. */
export function stripRefs(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (!/\[image[ \u00A0]#\d+\]/.test(line)) return line;
      const out = line.replace(/[ \t]*\[image[ \u00A0]#\d+\][ \t]*/g, ' ').replace(/ +([.,;:!?])/g, '$1').trim();
      return out || null;
    })
    .filter((line): line is string => line !== null)
    .join('\n')
    .trim();
}
