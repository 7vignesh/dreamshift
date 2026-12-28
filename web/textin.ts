// Typed text as the app reads it (.claude/rules/cjk-input.md). A Chinese, Japanese or Korean
// keyboard (IME) types full-width signs (１２３ ，；：／＠！？ and the ideographic space), its own list comma and full stop
// (、。) and, on the Japanese one, the long vowel mark ー on the minus key. What the person wrote is kept and shown as
// typed; only a copy is made plain where the app understands text: a time, a command, a code, a number, a pick.
//
// The same rule runs on the server (it imports this file), the iPhone (TextIn.swift) and Android (TextIn.kt), all
// three over web/textin.cases.json. Change them together.

/** The ASCII form of what was typed, for parsing only: Unicode NFKC (full-width letters, digits and signs, half-width
 *  katakana, the ideographic space), then what NFKC leaves: the list comma 、 as ",", the full stop 。 as "." and the
 *  long vowel mark ー between two ASCII signs as "-" (a code typed as ABCDーEFGH). Never store or show the result. */
export function plainInput(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/、/g, ",")
    .replace(/。/g, ".")
    .replace(/(?<=[!-~])ー(?=[!-~])/g, "-");
}

/** A number typed in a field (a port, minutes, a cap, an amount): "80", "８０", " 12.5 ", "１２．５"; null when it is no
 *  plain decimal number. A comma is no decimal sign here (it would be a thousands separator in English). */
export function parseNumber(s: string): number | null {
  const t = plainInput(s).trim();
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Scripts written without spaces between words (Chinese, Japanese, Thai, Lao, Khmer, Burmese), as the inside of a
 *  character class (for `u` and `v` patterns): a sign after one of their letters starts a word as it would after a
 *  space, and each of their letters counts as a word where words are counted. Script_Extensions, so the marks those
 *  scripts share (ー, 々) belong to them. */
export const UNSPACED_SCRIPTS = String.raw`\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}`;
/** One letter of a script written without spaces (UNSPACED_SCRIPTS). */
export const UNSPACED = new RegExp(`[${UNSPACED_SCRIPTS}]`, "u");

/** The signs that end a sentence, in any script, and the colon an intro ends with ("Here it is:"), as the inside of a
 *  character class: Unicode's Sentence_Terminal (. ! ? and 。！？, the Devanagari danda, the Arabic question mark, …)
 *  and the colon as an ASCII and a Chinese or Japanese keyboard types it. */
export const SENTENCE_END = String.raw`\p{Sentence_Terminal}:：`;

/** Whether a run of signs is one or more full stops in any script (".", "。", "．", "｡", "..."): what NFKC and plainInput
 *  read as ".". */
export const fullStops = (s: string): boolean => /^\.+$/.test(plainInput(s));

/** Whether `text[i]` stands at the start of a word: the start of the text, or after a space, a punctuation sign or a
 *  letter of a script without spaces ("你好;anrede" starts a word at ";"; "name@example.com" does not at "@"). */
export function wordStart(text: string, i: number): boolean {
  if (i <= 0) return true;
  const low = text.charCodeAt(i - 1);
  const prev = low >= 0xdc00 && low <= 0xdfff && i >= 2 ? text.slice(i - 2, i) : text[i - 1];
  return /[\s\p{P}]/u.test(prev) || UNSPACED.test(prev);
}

/** The letters of a name typed after a trigger sign (a snippet's ";name"): letters, marks, digits, the invisible
 *  joiners inside a word, "_" and "-". */
const NAME = String.raw`[\p{L}\p{M}\p{N}\u200c\u200d_-]`;

/** A trigger sign typed right before `caret` at the start of a word ("@" for a folder, ";" for a snippet), as any
 *  keyboard types it ("＠", "；"), with up to `max` name letters after it: where the sign is and what is typed after
 *  it, or null. A pick replaces the sign with what it inserts, so the text ends up with the ASCII sign. */
export function triggerAt(text: string, caret: number, sign: "@" | ";", max = 40): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const query = max > 0 ? (new RegExp(`${NAME}{0,${max}}$`, "u").exec(before)?.[0] ?? "") : "";
  const start = caret - query.length - 1;
  if (start < 0 || plainInput(before[start]) !== sign || !wordStart(before, start)) return null;
  return { start, query };
}

/** The reply box's text as a command draft: when it starts with a slash as any keyboard types it ("/", "／", or "・" and
 *  "、", which Japanese and Chinese keyboards put on the slash key, then only before an ASCII name or nothing yet), the
 *  text with "/" there and the name plain ("／ｍｏｄｅｌ" → "/model", "・comp" → "/comp"); else null. The rest of the
 *  text stays as typed. */
export function slashDraft(draft: string): string | null {
  const head = /^\S*/u.exec(draft)![0];
  if (!head) return null;
  const sign = String.fromCodePoint(head.codePointAt(0)!);
  const name = plainInput(head.slice(sign.length));
  const lead = plainInput(sign);
  if (lead === "/" || ((lead === "・" || sign === "、") && /^[!-~]*$/.test(name))) return `/${name}${draft.slice(head.length)}`;
  return null;
}
