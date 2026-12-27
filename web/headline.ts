// Markdown marks out of a line of text, for one-line previews: the folded done card (Chat.tsx), the hover peek
// (Peek.tsx) and the dock's card titles (dock.ts). Pure, tested in headline.test.ts.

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

/** A Markdown text as one plain line, for a folded card: heading and quote marks at a line's start, emphasis and
 *  backticks out (`noMarks`), line breaks as spaces. "## Ship **it**?" reads "Ship it?". */
export function plainLine(md: string): string {
  return plainLines(md).join(" ");
}

/** Each line of a Markdown text with text in it, plain as in `plainLine`: heading and quote marks only at a line's
 *  start ("#4512" and "a > b" keep theirs), emphasis and backticks out. */
export function plainLines(md: string): string[] {
  return md
    .split("\n")
    .map((l) => noMarks(l.replace(/^\s*(?:>\s*|#{1,6}(?:\s+|$))*/, "")).trim())
    .filter(Boolean);
}

/** The first sentence of a summary as plain text, for a one-line preview. A list mark ahead of it (`-`, `+`, `1.`, `2)`)
 *  goes with the heading and quote marks: "1. Fixed the bug." reads "Fixed the bug.", not "1.". A sign that is no mark
 *  stays ("#4512 is fixed.", "--force works now."); a rule (`---`) is no text. */
export function headline(md: string): string {
  const line = md.split("\n").map((l) => noMarks(l.replace(/^\s*(?:>\s*|(?:#{1,6}|[-*+])(?:\s+|$)|-{3,}\s*$)*/, "").replace(/^\d{1,9}[.)]\s+/, "")).trim()).find(Boolean) ?? "";
  const m = /^(.+?[.!?])(\s|$)/.exec(line);
  return m ? m[1] : line;
}
