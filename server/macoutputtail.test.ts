// Command output from the computer is cut to its last part.
// The cut must never leave half an emoji at the start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resultText } from './macchannel.ts';

const halfEmoji = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

test('the tool result never starts the output on half an emoji', () => {
  const output = `${'x'.repeat(10)}🚀${'y'.repeat(7999)}`;
  const text = resultText({ command: 'echo' }, { exitCode: 0, output } as Parameters<typeof resultText>[1], 'approved');
  assert.equal(halfEmoji(text), false);
  assert.match(text, /```\ny{7999}\n```$/);
});
