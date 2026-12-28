// Text cuts at a length limit, never through an emoji: half a surrogate pair is broken text (a mail, Slack and the
// apps show a broken character; strict JSON readers refuse it). The one place of the rule: shared/text/clip.ts passes
// it on to server/, web/ and shared/, the kit imports it from here. The desktop app ships only electron/, so
// electron/clip.cjs is its CommonJS port; electron/clip.test.cjs checks that both give the same answers.
// A text cut by UTF-16 units uses these instead of slice; a cut by characters ([...s].slice) and slice(0, N) on a list
// need none. Pure, no dependencies.

/** The first `n` UTF-16 units of `s`, one fewer when `n` would split a surrogate pair. */
export function clip(s, n) {
  if (s.length <= n) return s
  const c = s.charCodeAt(n - 1)
  return s.slice(0, n > 0 && c >= 0xd800 && c <= 0xdbff ? n - 1 : n)
}

/** The last `n` UTF-16 units of `s` ('' for 0): a low surrogate left at the start by the cut goes. Output, stderr and log tails. */
export const clipEnd = (s, n) => (n > 0 ? s.slice(-n).replace(/^[\uDC00-\uDFFF]/, '') : '')

/** `s` cut to at most `n` units with "…" as the last one when it was longer (no space left before the "…"). */
export const clipDots = (s, n) => (s.length <= n ? s : `${clip(s, n - 1).trimEnd()}…`)
