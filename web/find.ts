// ⌘F in a task: find text in its chat. Pure parts (tested in find.test.ts); the bar is ChatFind.tsx.
import { fold as searchFold, foldMap } from "./search.ts";

/** The event App sends on ⌘F (or Ctrl+F) while a task is open. */
export const OPEN_FIND = "taskdesk:find";

/** Case- and accent-insensitive, the one rule of every search (web/search.ts `fold`): "strasse" finds "Straße",
 *  "istanbul" finds "İstanbul", "cafe" finds "Café". */
export const fold = searchFold;

/** Whether `text` contains `query` (already folded, see `fold`): the sidebar's task search. */
export const hasFolded = (text: string, q: string) => fold(text).includes(q);

/** Where `query` occurs in `text`: [start, end) of the original text, folded (`fold`), no overlaps. The end can lie
 *  further than start + query.length ("ss" covers one "ß"). An empty query finds nothing. */
export function matchRanges(text: string, query: string): [number, number][] {
  const q = fold(query);
  if (!q.trim()) return [];
  const m = foldMap(text);
  const out: [number, number][] = [];
  for (let i = m.text.indexOf(q); i >= 0; i = m.text.indexOf(q, i + q.length)) {
    const start = m.from[i]!;
    if (start >= (out.at(-1)?.[1] ?? 0)) out.push([start, m.to[i + q.length - 1]!]);
  }
  return out;
}

/** Where `query` occurs in `text`: start offsets (see `matchRanges`). */
export const matchesIn = (text: string, query: string): number[] => matchRanges(text, query).map((r) => r[0]);

/** Where `query` occurs in a text drawn in pieces (the text nodes of one paragraph or code block: bold, a link, inline
 *  code and a shell block's colored words are pieces of their own), as the browser's own find sees it: each match's
 *  start and end as [piece, offset], so a match may start in one piece and end in another. */
export function pieceRanges(pieces: readonly string[], query: string): { start: [number, number]; end: [number, number] }[] {
  const ends: number[] = [];
  let len = 0;
  for (const p of pieces) ends.push((len += p.length));
  // The piece that holds the character at `at`; a match ends right after its last character, in that character's
  // piece. Matches come in order, so the piece only moves on.
  let i = 0;
  const where = (at: number): [number, number] => {
    while (ends[i]! <= at) i++;
    return [i, at - ends[i]! + pieces[i]!.length];
  };
  return matchRanges(pieces.join(""), query).map(([start, end]) => {
    const s = where(start);
    const [p, o] = where(end - 1);
    return { start: s, end: [p, o + 1] };
  });
}

/** The next match index after a step (↵ = +1, ⇧↵ = -1), wrapping around; -1 when there is none. */
export function stepMatch(current: number, count: number, step: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0) return step === 1 ? 0 : count - 1;
  return (current + step + count) % count;
}

/** Keeps the user's current match anchored when new matches arrive in front (older pages) or at the end (live events).
 *  Starts at the newest match when none was selected yet; returns -1 when `next` is empty. */
export function keepMatch<T>(prev: readonly T[], prevCurrent: number, next: readonly T[], same: (a: T, b: T) => boolean): number {
  if (next.length === 0) return -1;
  if (prevCurrent < 0) return next.length - 1;
  const cur = prev[prevCurrent];
  if (cur !== undefined) {
    const idx = next.findIndex((item) => same(cur, item));
    if (idx >= 0) return idx;
  }
  return Math.min(prevCurrent, next.length - 1);
}

/** The counter text: "3 of 12", "3 of 12…", "Searching…", "Loading…", "No results", or nothing while idle and empty. */
export function findCount(current: number, count: number, query: string, loading = false): string {
  if (!query.trim()) return loading ? "Loading…" : "";
  if (count === 0) return loading ? "Searching…" : "No results";
  return loading ? `${current + 1} of ${count}…` : `${current + 1} of ${count}`;
}
