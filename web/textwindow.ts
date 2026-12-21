// The text around an insertion point, for a dictation's clean-up (around in voicetext.ts, boxContext and boxDraftOf
// in server/dictate.ts). A lone surrogate is not text, and strict model APIs refuse it: a cut at a limit, or a cursor
// between an emoji's two halves, never leaves half of one.

const high = (c: number) => c >= 0xd800 && c <= 0xdbff;
const low = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** `before` and `after` (the box's text on each side of the cursor), at most `max` units of each, the nearest to the
 *  cursor kept, and never half an emoji on either side. */
export function textWindow(before: string, after: string, max: number): { before: string; after: string } {
  if (!(max > 0)) return { before: "", after: "" };
  // The cursor itself between the two halves of one emoji: neither side gets a lone half.
  if (high(before.charCodeAt(before.length - 1)) && low(after.charCodeAt(0))) {
    before = before.slice(0, -1);
    after = after.slice(1);
  }
  before = before.slice(-max);
  after = after.slice(0, max);
  // The window's own cuts.
  if (low(before.charCodeAt(0))) before = before.slice(1);
  if (high(after.charCodeAt(after.length - 1))) after = after.slice(0, -1);
  return { before, after };
}
