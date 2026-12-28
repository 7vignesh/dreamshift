// Markdown marks out of a line of text, for one-line previews: a folded card's title (dock.ts) and the hover peek
// (Peek.tsx). Pure; the cases of headline.cases.json, which the iPhone and Android run too.

// A code span stays as it is; a link (or an image) becomes its text, which may hold code: [`user_id`](url).
const LINK_OR_CODE = /(`[^`\n]*`)|!?\[((?:[^\[\]`\n]|`[^`\n]*`)*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g;

// Emphasis: a pair of `_`/`__` around text, not inside a word, or of `*`/`**`/`***` around text (inside a word too, as
// in Markdown), longest first, so "*a **b** c*" pairs as written. A `*` of the text itself ("*.tmp", "s3:*",
// "0 9 * * 1-5", "src/**/*.ts", "2 * 3") has no pair and stays.
const UNDER = /(^|[^\p{L}\p{N}_])(__?)(?=\S)(.+?)(?<=\S)\2(?![\p{L}\p{N}_])/gu;
const STARS = [3, 2, 1].map((n) => new RegExp(String.raw`(^|[^*])(\*{${n}})(?=[^\s*])(.+?)(?<=[^\s*])\*{${n}}`, "gu"));
const unpair = (s: string, re: RegExp): string => {
  const t = s.replace(re, "$1$3");
  return t === s ? s : unpair(t, re);
};
// Code spans stand in as \0<n>\0 while the pairs go, so a pair around code ("**`npm test`**") goes too.
const CODE = /`[^`\n]*`/g;
const HELD = /\0(\d+)\0/g;

/** `text` without `*`/`_` emphasis, a list's mark (`*`, `-`, `+`), lone backticks, and a link as its text. An underscore inside a name
 *  (`parse_date`, `MAX_RETRIES`) and a `*` without its pair (`*.tmp`) are not marks, as in Markdown itself, and stay.
 *  Inline code keeps every sign it holds, only its backticks go: `` `__init__.py` `` reads "__init__.py",
 *  `` `**kwargs` `` "**kwargs". */
export function noMarks(text: string): string {
  const code: string[] = [];
  const held = text
    .replace(/^[ \t]*[*+-][ \t]+/gm, "")
    .replace(LINK_OR_CODE, "$1$2")
    .replace(CODE, (c) => `\0${code.push(c.slice(1, -1)) - 1}\0`);
  return STARS.reduce(unpair, unpair(held, UNDER))
    .replace(/`/g, "")
    .replace(HELD, (all, n: string) => code[Number(n)] ?? all);
}

/** Each line of a Markdown text with text in it, plain: heading and quote marks only at a line's start ("#4512" and
 *  "a > b" keep theirs), emphasis and backticks out (`noMarks`). "## Ship **it**" reads "Ship it". */
export function plainLines(md: string): string[] {
  return md
    .split("\n")
    .map((l) => noMarks(l.replace(/^\s*(?:>\s*|#{1,6}(?:\s+|$))*/, "")).trim())
    .filter(Boolean);
}
