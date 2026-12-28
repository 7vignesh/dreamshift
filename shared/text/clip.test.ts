import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clip, clipDots, clipEnd } from './clip.ts';

test('clip never cuts an emoji in half', () => {
  assert.equal(clip('ab\u{1F600}c', 3), 'ab');
  assert.equal(clip('ab\u{1F600}c', 4), 'ab\u{1F600}');
  assert.equal(clip('short', 10), 'short');
});

test('clipEnd keeps whole emojis at the cut', () => {
  const out = `${'x'.repeat(10)}🚀${'y'.repeat(1499)}`;
  assert.equal(clipEnd(out, 1500), 'y'.repeat(1499));
  assert.equal(clipEnd(`x🚀${'y'.repeat(1498)}`, 1500), `🚀${'y'.repeat(1498)}`);
  assert.equal(clipEnd('done 🚀', 1500), 'done 🚀');
  assert.equal(clipEnd('', 1500), '');
  assert.equal(clipEnd('abc', 0), '');
});

test('clipDots: at most max characters, "…" last when cut, never half an emoji', () => {
  assert.equal(clipDots('hello', 5), 'hello');
  assert.equal(clipDots('hello world', 6), 'hello…');
  assert.equal(clipDots('abcd🚀efg', 6), 'abcd…');
  assert.equal(clipDots('🚀🚀🚀', 4), '🚀…');
  assert.equal(clipDots('hello world', 7), 'hello…');
});
