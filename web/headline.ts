// Markdown marks out of a line of text, for one-line previews: a folded card's title (dock.ts) and the hover peek
// (Peek.tsx). Pure; the cases of headline.cases.json, which the iPhone and Android run too.

// A code span stays as it is; a link (or an image) becomes its text, which may hold code: [`user_id`](url).
const LINK_OR_CODE = /(`[^`\n]*`)|!?\[((?:[^\[\]`\n]|`[^`\n]*`)*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g;

/** `text` without `*`, backticks and `_`/`__` emphasis, and a link as its text. An underscore inside a name
 *  (`parse_date`, `MAX_RETRIES`) is not a mark, as in Markdown itself, and stays. Inline code keeps every sign it
 *  holds, only its backticks go: `` `__init__.py` `` reads "__init__.py", `` `**kwargs` `` "**kwargs". */
export function noMarks(text: string): string {
  return text
    .replace(LINK_OR_CODE, "$1$2")
    .split(/(`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part.slice(1, -1) : part.replace(/(^|[^\p{L}\p{N}_])(__?)(?=\S)(.+?)(?<=\S)\2(?![\p{L}\p{N}_])/gu, "$1$3").replace(/[*`]/g, "")))
    .join("");
}

/** Each line of a Markdown text with text in it, plain: heading and quote marks only at a line's start ("#4512" and
 *  "a > b" keep theirs), emphasis and backticks out (`noMarks`). "## Ship **it**" reads "Ship it". */
export function plainLines(md: string): string[] {
  return md
    .split("\n")
    .map((l) => noMarks(l.replace(/^\s*(?:>\s*|#{1,6}(?:\s+|$))*/, "")).trim())
    .filter(Boolean);
}
