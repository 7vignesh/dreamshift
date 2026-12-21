import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stderrTail, withStderrTail } from './stderrtail.ts';

test('a bare exit of a session Dreamshift spawned gets its stderr, in the SDK format', () => {
  const t = stderrTail();
  t.add('\x1b[31mError: EACCES: permission denied, open \'/x/.claude.json\'\x1b[0m\n');
  assert.equal(
    withStderrTail('Claude Code process exited with code 1', t.text()),
    "Claude Code process exited with code 1. stderr: Error: EACCES: permission denied, open '/x/.claude.json'",
  );
  assert.equal(withStderrTail('Claude Code process terminated by signal SIGKILL', 'Killed'), 'Claude Code process terminated by signal SIGKILL. stderr: Killed');
});

test('the reason between two window titles stays, the titles go', () => {
  const t = stderrTail();
  t.add('\x1b]0;claude\x1b\\Error: no space left on device\n\x1b]0;shell\x1b\\');
  assert.equal(t.text(), 'Error: no space left on device');
});

test('nothing changes without stderr or when the error already names its cause', () => {
  assert.equal(withStderrTail('Claude Code process exited with code 1', ''), 'Claude Code process exited with code 1');
  assert.equal(withStderrTail('Claude Code process exited with code 1', undefined), 'Claude Code process exited with code 1');
  const sdk = 'Claude Code process exited with code 1. stderr: boom';
  assert.equal(withStderrTail(sdk, 'other'), sdk, 'the SDK already added its own');
  const refused = 'Claude Code process exited with code 2: the server\'s run-as wrapper refused to start it (no home).';
  assert.equal(withStderrTail(refused, 'taskdesk-as: no home'), refused);
  assert.equal(withStderrTail('API Error: 500', 'x'), 'API Error: 500');
});

test('the tail keeps the last part and never a key', () => {
  const t = stderrTail(50);
  t.add('a'.repeat(500) + ' ');
  t.add('the last words count here. ');
  t.add('token sk-ant-oat01-abcdefghijklmnop and Bearer abc.def.ghi123 and ghp_' + 'Z'.repeat(36));
  const text = t.text();
  assert.ok(text.length <= 51, text);
  assert.ok(text.startsWith('…'));
  assert.doesNotMatch(text, /sk-ant-oat01|abc\.def|ghp_Z/);
  assert.match(text, /\[hidden\]/);
});

test('an emoji across the tail cut drops its half instead of keeping a lone surrogate', () => {
  const t = stderrTail(10);
  t.add('a'.repeat(10) + '😀' + 'b'.repeat(9));
  assert.equal(t.text(), '…bbbbbbbbb');
});
