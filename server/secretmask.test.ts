import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubSecrets } from './secretmask.ts';
import { stderrTail } from './stderrtail.ts';

test('keys by their prefix and a Bearer value are hidden, other text stays', () => {
  const slack = ['xoxb', '1234-abcd'].join('-');
  const google = `AIza${'x'.repeat(35)}`;
  assert.equal(
    scrubSecrets(`key sk-ant-api03-abc and ${slack} and ${google}, Authorization: Bearer abcdefgh123 for run t_abc12345`),
    'key [hidden] and [hidden] and [hidden], Authorization: Bearer [hidden] for run t_abc12345',
  );
});

test('a stderr tail hides the same keys as a handover transcript', () => {
  const t = stderrTail();
  t.add(`Error: invalid token ${['xoxp', '99-zz'].join('-')}\n`);
  assert.equal(t.text(), 'Error: invalid token [hidden]');
});
