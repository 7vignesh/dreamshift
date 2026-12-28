/** The first `n` UTF-16 units of `s`, one fewer when `n` would split a surrogate pair. */
export function clip(s: string, n: number): string;
/** The last `n` UTF-16 units of `s` ('' for 0): a low surrogate left at the start by the cut goes. */
export function clipEnd(s: string, n: number): string;
/** `s` cut to at most `n` units with "…" as the last one when it was longer (no space left before the "…"). */
export function clipDots(s: string, n: number): string;
