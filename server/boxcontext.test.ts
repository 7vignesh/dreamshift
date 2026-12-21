import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxContext, boxDraftOf } from './dictate.ts';
const halfEmoji = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
test('box context', () => {
  assert.equal(boxContext(null), '');
  assert.equal(boxDraftOf('  ', ''), null);
  const c = boxContext({ before: 'Deploy on Hetzner via Coolify. ', after: '' });
  assert.match(c, /<box_before>\nDeploy on Hetzner via Coolify. \n<\/box_before>/);
  assert.equal(boxDraftOf('x'.repeat(3000), 'y')!.before.length, 1500);
});
test('box context never holds half an emoji', () => {
  // A cut at 1500 through an emoji, on either side.
  const d = boxDraftOf(`${'a'.repeat(10)}🚀${'b'.repeat(1499)}`, `${'c'.repeat(1499)}🚀${'d'.repeat(10)}`)!;
  assert.equal(d.before, 'b'.repeat(1499));
  assert.equal(d.after, 'c'.repeat(1499));
  assert.equal(halfEmoji(boxContext(d)), false);
  // A cursor between an emoji's two halves: neither side gets one.
  const text = 'hello 🚀 world';
  const at = text.indexOf('🚀') + 1;
  assert.deepEqual(boxDraftOf(text.slice(0, at), text.slice(at)), { before: 'hello ', after: ' world' });
});
