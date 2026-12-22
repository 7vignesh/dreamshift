// The Claude sign-in of the welcome tour and the account switcher (accounts.ts accountLoginCommand): each method starts
// its own Claude Code login flow; the subscription one stays taskdesk's `account add`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-login-'));
const fake = path.join(dir, 'claude');
fs.writeFileSync(fake, '#!/bin/sh\n', { mode: 0o755 });
process.env.TASKDESK_CLAUDE = fake;
// The command is for a computer (a server signs in another way); CI also runs the suite in server mode.
delete process.env.TASKDESK_MODE;
// A home without the link install.sh makes (~/.local/bin/dreamshift): a checkout run from source (#7147).
process.env.HOME = dir;
const kitCmd = path.resolve(import.meta.dirname, '..', 'kit', 'bin', 'dreamshift');
const { accountLoginCommand } = await import('./accounts.ts');

test('console and SSO run Claude Code\'s own sign-in with their flag, by the installed binary', () => {
  assert.equal(accountLoginCommand('', 'console'), `'${fake}' auth login --console`);
  assert.equal(accountLoginCommand('', 'sso'), `'${fake}' auth login --sso`);
  assert.equal(accountLoginCommand('Ann@Example.com', 'sso'), `'${fake}' auth login --sso --email 'ann@example.com'`);
});

test('the subscription sign-in stays the kit\'s account add (dreamshift, or the taskdesk link of an older install)', () => {
  assert.match(accountLoginCommand('', 'subscription'), /(?:taskdesk|dreamshift)'? account add$/);
  assert.match(accountLoginCommand('ann@example.com'), /(?:taskdesk|dreamshift)'? account add --email 'ann@example.com'$/);
  // The kit's sign-in runs the same Claude Code the resolver found (also one only on the PATH: nvm, volta, bun).
  assert.ok(accountLoginCommand('', 'subscription').startsWith(`TASKDESK_CLAUDE='${fake}' `));
});

test('without the link install.sh makes, the subscription sign-in runs the kit by its full path, not a bare command (#7147)', () => {
  assert.equal(accountLoginCommand('', 'subscription'), `TASKDESK_CLAUDE='${fake}' '${kitCmd}' account add`);
});

test('an unknown method or a bad email is refused', () => {
  assert.throws(() => accountLoginCommand('', 'bare'), /sign-in method/);
  assert.throws(() => accountLoginCommand('not an email', 'console'), /email address/);
});

test('no sign-in before Claude Code is installed (it could only end in "Login did not finish")', () => {
  process.env.TASKDESK_CLAUDE = path.join(dir, 'missing-claude');
  try {
    assert.throws(() => accountLoginCommand('', 'subscription'), /not installed/);
    assert.throws(() => accountLoginCommand('', 'console'), /not installed/);
  } finally {
    process.env.TASKDESK_CLAUDE = fake;
  }
});
