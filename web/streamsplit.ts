// The agent's streamed text, split where its finished part ends (web/md.tsx StreamMd). While an agent writes, its whole
// text was parsed as markdown again on every frame (marked, DOMPurify and the copy buttons over all of it): a long
// answer got slower with each word. The finished part (every paragraph that ended with a blank line, outside a code
// fence) is parsed once each time a paragraph ends; only the paragraph being written is parsed on each frame. The
// phones do the same (ios AgentText.swift, the `Markdown.blocks` cache).

const FENCE = /^[ \t]*(`{3,}|~{3,})/;

/** `done`: the text up to and including its last blank line outside a code fence; `tail`: the rest. `done + tail` is
 *  always `text`. */
export function splitStreamed(text: string): { done: string; tail: string } {
  let open: string | null = null;
  let cut = 0;
  let start = 0;
  let blank = false;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(start, end);
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1];
      const rest = line.slice(fence[0].length);
      if (open === null) {
        if (mark[0] !== '`' || !rest.includes('`')) open = mark;
      } else if (mark[0] === open[0] && mark.length >= open.length && !rest.trim()) open = null;
    }
    const isBlank = !line.trim();
    // A blank line after text, outside a fence, with a line after it: what came before is a finished block.
    if (nl !== -1 && isBlank && !blank && open === null && start > 0) cut = nl + 1;
    blank = isBlank;
    if (nl === -1) break;
    start = nl + 1;
  }
  return { done: text.slice(0, cut), tail: text.slice(cut) };
}
