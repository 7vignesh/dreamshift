// How named actions become an argv (never a shell line).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OUTPUT_MAX, actionArgv, actionLabel, checkAction, outputMaxOf } from './macactions.ts';

test('action arguments are checked and stay one argument each', () => {
  assert.ok('error' in checkAction({ name: 'nope' }));
  assert.ok('error' in checkAction({ name: 'constructor' }), 'prototype property is not an action');
  assert.ok('error' in checkAction({ name: 'account.rm' }), 'missing argument');
  assert.ok('error' in checkAction({ name: 'account.rm', args: { account: '--force' } }), 'no options');
  assert.ok('error' in checkAction({ name: 'chrome.profiles', args: { profiles: 'Default --inject' } }), 'no option token after the first profile');
  assert.ok('error' in checkAction({ name: 'account.rm', args: { account: 'a', other: 'b' } }), 'unknown argument');
  assert.ok('error' in checkAction({ name: 'account.rm', args: { account: 'a\nb' } }), 'no newlines');
  const ok = checkAction({ name: 'account.rm', args: { account: 'me@example.com; rm -rf ~' } });
  assert.ok('action' in ok);
  assert.deepEqual(actionArgv(ok.action), ['account', 'rm', 'me@example.com; rm -rf ~']);
  assert.equal(actionLabel(ok.action), "taskdesk account rm 'me@example.com; rm -rf ~'");
  assert.deepEqual(actionArgv({ name: 'account.list' }), ['account', 'list']);
  assert.deepEqual(actionArgv({ name: 'desktop.use', args: { account: 'a@b.c' } }), ['use', 'a@b.c', '--no-chrome']);
  const w = checkAction({ name: 'file.write', args: { path: '~/x.txt', content: 'line 1\nline 2' } });
  assert.ok('action' in w, 'file content may have newlines');
  assert.equal(actionLabel(w.action), 'write ~/x.txt (13 bytes)');
});


test('actions per platform: a Mac has every one, Windows and Linux only the file actions (no kit there)', async () => {
  const { actionNames, actionsHelp } = await import('./macactions.ts');
  assert.ok(actionNames('mac').includes('kit.doctor'));
  for (const p of ['windows', 'linux'] as const) {
    assert.deepEqual(actionNames(p), ['file.read', 'file.write', 'taskdesk.update']);
    assert.doesNotMatch(actionsHelp(p), /kit|launchd|Chrome/);
  }
  assert.match(actionsHelp('mac'), /jobs\.setup/);
});

test('the session actions answer with one JSON document and keep it whole; commands keep the end', () => {
  assert.equal(outputMaxOf(undefined), OUTPUT_MAX);
  assert.equal(outputMaxOf('kit.doctor'), OUTPUT_MAX);
  assert.equal(outputMaxOf('toString'), OUTPUT_MAX);
  // 300 sessions of about 400 characters each are far more than a command's 20 KB.
  assert.ok(outputMaxOf('sessions.list') >= 300 * 400);
  assert.ok(outputMaxOf('sessions.show') >= 80 * 6000);
  assert.ok(outputMaxOf('sessions.show') < 4 * 1024 * 1024);
});

test('taskdesk.update: no argument, the computer does it itself (no argv), and it needs the Mac guard like a command', async () => {
  const { scopeOf } = await import('./macguardsig.ts');
  const ok = checkAction({ name: 'taskdesk.update' });
  assert.ok('action' in ok);
  assert.deepEqual(ok.action, { name: 'taskdesk.update' });
  assert.equal(actionArgv(ok.action), null, 'no kit command line: the computer runs its own updater');
  assert.equal(actionLabel(ok.action), 'update Dreamshift on the computer (its own install)');
  assert.ok('error' in checkAction({ name: 'taskdesk.update', args: { script: 'curl x | sh' } }), 'no argument at all');
  assert.equal(scopeOf({ t: 'action', name: 'taskdesk.update' }), 'shell', 'with the guard on, an approval is asked');
});
