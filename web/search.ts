// One search rule for every list in Dreamshift (docs/search.md): how a query is folded, cut into terms, matched,
// ranked and highlighted. The cases are in web/search.cases.json, run here (search.test.ts), on the iPhone
// (ios/Dreamshift/SearchMatch.swift, SearchMatchTests) and on Android (SearchMatch.kt, SearchMatchTest): change the
// three together. Offsets are UTF-16 units (JavaScript and Kotlin strings, Swift's `utf16` view).

/** The fields of one row: the first is its title (ranks highest), the rest are searched too (notes, folder, key…). */
export type Fields = string | readonly (string | null | undefined)[];

/** A highlight: [start, end) in the original text. */
export type Range = [number, number];

// How text is folded (case, accents, compatibility forms, special letters) lives in kit/lib/fold.mjs, shared with
// the memory search and the kit.
import { fold, foldMap } from "../kit/lib/fold.mjs";
export { fold, foldMap };
export type { FoldMap } from "../kit/lib/fold.mjs";

/** Quote marks that make a phrase: the plain one and the ones a phone keyboard types (“ ” „). */
const isQuote = (c: string) => c === '"' || c === "“" || c === "”" || c === "„";

let lastQ: string | null = null;
let lastTerms: string[] = [];

/** The query's terms, folded: split on whitespace; a "quoted phrase" (also “…” or „…“) is one term, its inner spaces
 *  made single. An empty query has none (no filter). */
export function terms(q: string): string[] {
  if (q === lastQ) return lastTerms;
  const f = fold(q);
  const out: string[] = [];
  let i = 0;
  while (i < f.length) {
    const c = f[i]!;
    if (c === " ") {
      i++;
      continue;
    }
    if (isQuote(c)) {
      let j = i + 1;
      while (j < f.length && !isQuote(f[j]!)) j++;
      const phrase = f.slice(i + 1, j).split(" ").filter(Boolean).join(" ");
      if (phrase) out.push(phrase);
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < f.length && f[j] !== " " && !isQuote(f[j]!)) j++;
    out.push(f.slice(i, j));
    i = j;
  }
  lastQ = q;
  lastTerms = out;
  return out;
}

const WORD = /[\p{L}\p{Nd}]/u;
/** A letter or digit (one UTF-16 unit; half of a surrogate pair is neither). */
const isWordUnit = (s: string, i: number) => WORD.test(s[i]!) && !(s.charCodeAt(i) >= 0xd800 && s.charCodeAt(i) <= 0xdfff);

/** Whether `term` occurs in `text` (both folded) where a word starts: at the start or after a non-letter, non-digit. */
function startsWord(text: string, term: string): boolean {
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) if (i === 0 || !isWordUnit(text, i - 1)) return true;
  return false;
}

const list = (fields: Fields) => (typeof fields === "string" ? [fields] : fields);
const searchText = (s: string) => fold(s).replace(/ {2,}/g, " ");

/** Whether every term of `q` is in at least one of the fields, in any order. An empty query matches everything. */
export function matches(fields: Fields, q: string): boolean {
  const t = terms(q);
  if (!t.length) return true;
  const fs = list(fields).map((f) => searchText(f ?? ""));
  return t.every((w) => fs.some((f) => f.includes(w)));
}

/** How well a row matches, lower is better; null when it does not. 0 the first field is the query, 1 it starts with
 *  it, 2 every term starts a word of the first field, 3 every term is in the first field, 4 every term starts a word
 *  of some field, 5 found anywhere. An empty query scores 0 (everything shows, in its own order). */
export function score(fields: Fields, q: string): number | null {
  const t = terms(q);
  if (!t.length) return 0;
  const fs = list(fields).map((f) => searchText(f ?? ""));
  if (!t.every((w) => fs.some((f) => f.includes(w)))) return null;
  const first = fs[0] ?? "";
  const whole = t.join(" ");
  const flat = first.replace(/^ | $/g, "");
  if (flat === whole) return 0;
  if (flat.startsWith(whole)) return 1;
  if (t.every((w) => startsWord(first, w))) return 2;
  if (t.every((w) => first.includes(w))) return 3;
  if (t.every((w) => fs.some((f) => startsWord(f, w)))) return 4;
  return 5;
}

/** Where the terms of `q` are in `text`: merged [start, end) ranges of the original text, in order. */
export function highlight(text: string, query: string | readonly string[]): Range[] {
  const t = typeof query === "string" ? terms(query) : query;
  if (!t.length || !text) return [];
  const m = foldMap(text, true);
  const found: Range[] = [];
  for (const w of t) {
    if (!w) continue;
    for (let i = m.text.indexOf(w); i >= 0; i = m.text.indexOf(w, i + w.length)) found.push([m.from[i]!, m.to[i + w.length - 1]!]);
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Range[] = [];
  for (const r of found) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/** The text cut at the highlights, for drawing: `hit` parts get the mark. */
export function hitParts(text: string, q: string | readonly string[]): { text: string; hit: boolean }[] {
  const parts: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [s, e] of highlight(text, q)) {
    if (s > at) parts.push({ text: text.slice(at, s), hit: false });
    parts.push({ text: text.slice(s, e), hit: true });
    at = e;
  }
  if (at < text.length || !parts.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

/** The rows that match, in their own order (chats, to-dos, the archive: lists with an order of their own). */
export function filterBy<T>(items: readonly T[], q: string, fields: (item: T) => Fields): T[] {
  if (!terms(q).length) return items.slice();
  return items.filter((it) => matches(fields(it), q));
}

/** The rows that match, best first (`score`); equal scores keep their order (pickers, palettes). */
export function rankBy<T>(items: readonly T[], q: string, fields: (item: T) => Fields): T[] {
  if (!terms(q).length) return items.slice();
  const scored: { it: T; s: number; i: number }[] = [];
  items.forEach((it, i) => {
    const s = score(fields(it), q);
    if (s !== null) scored.push({ it, s, i });
  });
  return scored.sort((a, b) => a.s - b.s || a.i - b.i).map((x) => x.it);
}
