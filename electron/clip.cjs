// The desktop app's text cuts: the CommonJS port of kit/lib/clip.mjs (the app ships only electron/; the phone apps'
// Create my server bundle carries this file too, scripts/phonesetup-bundle.mjs). electron/clip.test.cjs checks that
// both give the same answers. A text cut by UTF-16 units in electron/ uses it instead of slice.

/** The first `n` UTF-16 units of `s`, one fewer when `n` would split a surrogate pair. */
const clip = (s, n) => {
  if (s.length <= n) return s;
  const c = s.charCodeAt(n - 1);
  return s.slice(0, n > 0 && c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
};

/** The last `n` UTF-16 units of `s` ('' for 0): a low surrogate left at the start by the cut goes. */
const clipEnd = (s, n) => (n > 0 ? s.slice(-n).replace(/^[\uDC00-\uDFFF]/, '') : '');

/** `s` cut to at most `n` units with "…" as the last one when it was longer (no space left before the "…"). */
const clipDots = (s, n) => (s.length <= n ? s : `${clip(s, n - 1).trimEnd()}…`);

module.exports = { clip, clipEnd, clipDots };
