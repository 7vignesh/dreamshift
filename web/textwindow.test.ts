// The window of a box's text around the cursor (textwindow.ts): the nearest part, never half an emoji.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textWindow } from './textwindow.ts';

const halfEmoji = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

test('a window keeps the part nearest the cursor', () => {
  assert.deepEqual(textWindow('abcdef', '', 3), { before: 'def', after: '' });
  assert.deepEqual(textWindow('', 'abcdef', 3), { before: '', after: 'abc' });
  assert.deepEqual(textWindow('ab', 'cd', 5), { before: 'ab', after: 'cd' });
  assert.deepEqual(textWindow('ab', 'cd', 0), { before: '', after: '' });
});

test('a cut inside an emoji leaves it out, on either side', () => {
  // The window of 1500 starts on the second half of the emoji.
  const before = textWindow(`${'a'.repeat(10)}🚀${'b'.repeat(1499)}`, '', 1500);
  assert.equal(before.before, 'b'.repeat(1499));
  // The window of 1500 ends on the first half.
  const after = textWindow('', `${'b'.repeat(1499)}🚀${'a'.repeat(10)}`, 1500);
  assert.equal(after.after, 'b'.repeat(1499));
  for (const s of [before.before, after.after]) assert.equal(halfEmoji(s), false, JSON.stringify(s.slice(-3)));
});

test('a cursor between an emoji’s two halves leaves both halves out', () => {
  const text = 'hello 🚀 world';
  const at = text.indexOf('🚀') + 1; // between the high and the low half
  const w = textWindow(text.slice(0, at), text.slice(at), 1500);
  assert.deepEqual(w, { before: 'hello ', after: ' world' });
  assert.equal(halfEmoji(w.before + w.after), false);
});
