// Command output from the computer is cut to its last part.
// The cut must never leave half an emoji at the start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outputTail, resultText } from './macchannel.ts';

const halfEmoji = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

test('outputTail keeps whole emojis at the cut', () => {
  const out = `${'x'.repeat(10)}🚀${'y'.repeat(1499)}`;
  assert.equal(halfEmoji(out.slice(-1500)), true);
  assert.equal(outputTail(out, 1500), 'y'.repeat(1499));
  assert.equal(outputTail(`x🚀${'y'.repeat(1498)}`, 1500), `🚀${'y'.repeat(1498)}`);
  assert.equal(outputTail('done 🚀', 1500), 'done 🚀');
  assert.equal(outputTail('', 1500), '');
});

test('the tool result never starts the output on half an emoji', () => {
  const output = `${'x'.repeat(10)}🚀${'y'.repeat(7999)}`;
  const text = resultText({ command: 'echo' }, { exitCode: 0, output } as Parameters<typeof resultText>[1], 'approved');
  assert.equal(halfEmoji(text), false);
  assert.match(text, /```\ny{7999}\n```$/);
});
