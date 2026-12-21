// A single computer (no server mode, no people.json): the app, also the phone, adds a Claude account with setup-token
// and saves a provider key through the API (accounts.ts startAddAccountLocal, providers.ts setLocalKey). The token
// stays out of the terminal's login; Dreamshift's sessions get it once the person switches to that account.
// A fake `security` first on PATH keeps the test off a Mac's real Keychain (#3466), as keychainreads.test.ts does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-local-'));
const fakeBin = path.join(root, 'bin');
const securityCalls = path.join(root, 'security-calls');
fs.mkdirSync(fakeBin);
fs.writeFileSync(path.join(fakeBin, 'security'), '#!/bin/sh\necho "$@" >> "$SECURITY_CALLS"\nexit 44\n', { mode: 0o755 });
process.env.SECURITY_CALLS = securityCalls;
process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`;
assert.equal(
  spawnSync('/bin/sh', ['-c', 'command -v security'], { encoding: 'utf8' }).stdout.trim(),
  path.join(fakeBin, 'security'),
  'the fake security is first on PATH so the test never reads the real Keychain',
);
delete process.env.TASKDESK_MODE;
process.env.HOME = path.join(root, 'home');
process.env.TASKDESK_DATA = path.join(root, 'data');
process.env.TASKDESK_KIT_HOME = path.join(root, 'kit');
process.env.TASKDESK_KIT_SECRETS = 'file';
process.env.TASKDESK_SETUP_TMP = root;
process.env.TASKDESK_ACCOUNT_USAGE = 'off'; // no calls to Anthropic with the fake token
fs.mkdirSync(process.env.HOME, { recursive: true });

const TOKEN = 'sk-ant-oat01-LocalLocalLocalLocal0123456789_-abcdef'; // private-scan: allow fake token
const TOKEN2 = 'sk-ant-oat01-SecondSecondSecond0123456789_-abcdef'; // private-scan: allow fake token
const bin = path.join(root, 'fake-claude');
fs.writeFileSync(
  bin,
  `#!${process.execPath}
if (process.argv[2] === 'auth' && process.argv[3] === 'status' && process.env.FAKE_AUTH_OUT) { process.stdout.write(process.env.FAKE_AUTH_OUT); process.exit(0); }
if (process.argv[2] !== 'setup-token') process.exit(9);
process.stdout.write('Use the url below\\r\\nhttps://claude.ai/oauth/authorize?client_id=x&state=s\\r\\nPaste code here if prompted > ');
process.stdin.setRawMode?.(true);
let buf = '';
process.stdin.on('data', (d) => {
  const s = String(d);
  if (s !== '\\r') { buf += s; return; }
  if (buf.trim() === 'good#code-1') { process.stdout.write('\\r\\nToken: ${TOKEN}\\r\\n'); setTimeout(() => process.exit(0), 50); }
  else if (buf.trim() === 'good#code-2') { process.stdout.write('\\r\\nToken: ${TOKEN2}\\r\\n'); setTimeout(() => process.exit(0), 50); }
  else process.stdout.write('\\r\\nOAuth error: That code wasn\\'t accepted.\\r\\n');
});
`,
  { mode: 0o755 },
);
process.env.TASKDESK_CLAUDE = bin;

const accounts = await import('./accounts.ts');
const providers = await import('./providers.ts');
const { invalidateClaudeLogin } = await import('./modelready.ts');
const { allowed } = await import('./mobile.ts');
const { readAuthEvents } = await import('./authevents.ts');

test.after(() => {
  const calls = fs.existsSync(securityCalls) ? fs.readFileSync(securityCalls, 'utf8') : '';
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(calls, '', 'the tests never ran security');
});

const waitFor = async (id: string, states: string[]) => {
  for (let i = 0; i < 200; i++) {
    const v = accounts.addAccountStatusLocal(id);
    if (states.includes(v.state)) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`flow stuck in ${accounts.addAccountStatusLocal(id).state}`);
};

test('a Claude account added on a single computer: link, code, token kept by Dreamshift, never in a response', async () => {
  await assert.rejects(() => accounts.startAddAccountLocal({ email: 'not-an-email' }));
  const v0 = await accounts.startAddAccountLocal({ email: 'Alex@Example.com' });
  const v1 = await waitFor(v0.id, ['url', 'failed']);
  assert.equal(v1.state, 'url', v1.message);
  accounts.addAccountCodeLocal(v0.id, 'good#code-1');
  const v2 = await waitFor(v0.id, ['done', 'failed']);
  assert.equal(v2.state, 'done', v2.message);
  assert.equal(v2.accountId, 'alex@example.com');
  assert.ok(!JSON.stringify(v2).includes('sk-ant-'));
  const rows = readAuthEvents(Date.now() - 864e5, Date.now() + 1, null).filter((r) => r.kind === 'signed_in');
  assert.deepEqual(rows.map((r) => [r.provider, r.account, r.person, r.detail?.how]), [['claude', 'alex@example.com', null, 'setup-token']], 'the sign-in is in the sign-in log');
  // A new account is the one new tasks use.
  const list = await accounts.listAccounts();
  assert.equal(list.length, 1);
  assert.equal(list[0].email, 'alex@example.com');
  assert.equal(list[0].active, true);
  assert.equal(list[0].token, true);
  assert.ok(!JSON.stringify(list).includes('sk-ant-'));
  assert.deepEqual(accounts.claudeLogin(), { env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, account: 'alex@example.com' });
  assert.equal(await accounts.placeClaudeToken(), TOKEN);
  assert.equal(accounts.activeAccount()?.email, 'alex@example.com');
  // The token is in the kit's store (the Keychain on a Mac), not in the list file.
  assert.ok(!fs.readFileSync(path.join(process.env.TASKDESK_DATA!, 'claude-tokens.json'), 'utf8').includes('sk-ant-'));
  // Added twice: refused; signing it in again is the way.
  await assert.rejects(() => accounts.startAddAccountLocal({ email: 'alex@example.com' }), /added already/);
  await assert.rejects(() => accounts.startAddAccountLocal({ account: 'nobody@example.com' }), /No such account/);
});

test('another flow id, a wrong code, cancel', async () => {
  assert.throws(() => accounts.addAccountStatusLocal('nope'), /No such sign-in/);
  const v0 = await accounts.startAddAccountLocal({ email: 'second@example.com' });
  await waitFor(v0.id, ['url', 'failed']);
  accounts.addAccountCodeLocal(v0.id, 'wrong#code');
  const v1 = await waitFor(v0.id, ['done', 'failed']);
  assert.equal(v1.state, 'failed');
  const v2 = await accounts.startAddAccountLocal({ email: 'second@example.com' });
  await waitFor(v2.id, ['url', 'failed']);
  assert.equal(accounts.addAccountCancelLocal(v2.id)?.state, 'cancelled');
  assert.equal((await accounts.listAccounts()).length, 1);
});

test('switching and removing: the newest account is active, switching goes back', async () => {
  // Reusing the first account's token under a second email is refused.
  const dup = await accounts.startAddAccountLocal({ email: 'second@example.com', plan: 'Max' });
  await waitFor(dup.id, ['url', 'failed']);
  accounts.addAccountCodeLocal(dup.id, 'good#code-1');
  const dupEnd = await waitFor(dup.id, ['done', 'failed']);
  assert.equal(dupEnd.state, 'failed');
  assert.match(dupEnd.message ?? '', /already used by alex@example\.com/);

  const v0 = await accounts.startAddAccountLocal({ email: 'second@example.com', plan: 'Max' });
  await waitFor(v0.id, ['url', 'failed']);
  accounts.addAccountCodeLocal(v0.id, 'good#code-2');
  assert.equal((await waitFor(v0.id, ['done', 'failed'])).state, 'done');
  let list = await accounts.listAccounts();
  assert.deepEqual(list.map((a) => [a.email, a.active, a.plan]), [['alex@example.com', false, ''], ['second@example.com', true, 'Max']]);
  assert.equal(accounts.claudeLogin().account, 'second@example.com');
  let r = await accounts.switchAccount('alex@example.com', false);
  assert.equal(r.ok, true, r.message);
  assert.equal(accounts.claudeLogin().account, 'alex@example.com');
  r = await accounts.switchAccount('second@example.com', false);
  assert.equal(accounts.claudeLogin().account, 'second@example.com');
  assert.throws(() => accounts.removeAccountLocal('someone@example.com'));
  accounts.removeAccountLocal('second@example.com');
  list = await accounts.listAccounts();
  assert.deepEqual(list.map((a) => a.email), ['alex@example.com']);
  // The active one was removed: tasks use the computer's own login again.
  assert.deepEqual(accounts.claudeLogin(), { env: {}, account: null });
});

test('without saved logins of the kit, switching to the computer\'s own login ends the setup-token account', async () => {
  fs.writeFileSync(path.join(process.env.HOME!, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'me@example.com', organizationName: 'Me' } }));
  assert.equal((await accounts.switchAccount('alex@example.com', false)).ok, true);
  assert.equal(accounts.claudeLogin().account, 'alex@example.com');
  // The CLI is logged out, so the list has no live login to read from the Keychain.
  process.env.FAKE_AUTH_OUT = '{"loggedIn":false}';
  invalidateClaudeLogin();
  let list;
  try {
    list = await accounts.listAccounts();
  } finally {
    delete process.env.FAKE_AUTH_OUT;
    invalidateClaudeLogin();
  }
  assert.deepEqual(list.map((a) => [a.email, a.active]), [['me@example.com', false], ['alex@example.com', true]]);
  const r = await accounts.switchAccount('me@example.com', false);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(accounts.claudeLogin(), { env: {}, account: null });
  assert.equal(accounts.activeAccount()?.email, 'me@example.com');
  fs.rmSync(path.join(process.env.HOME!, '.claude.json'));
});

test('a provider key typed in the app goes where readKey reads it; empty removes it', () => {
  assert.equal(providers.readKey('OPENROUTER_API_KEY'), null);
  providers.setLocalKey('OPENROUTER_API_KEY', '  sk-or-v1-abc123  ');
  assert.equal(providers.readKey('OPENROUTER_API_KEY'), 'sk-or-v1-abc123');
  assert.throws(() => providers.setLocalKey('OPENROUTER_API_KEY', 'two words'));
  assert.throws(() => providers.setLocalKey('bad name', 'x'));
  providers.setLocalKey('OPENROUTER_API_KEY', '');
  assert.equal(providers.readKey('OPENROUTER_API_KEY'), null);
});

test('the phone may set a provider key on a single computer', () => {
  assert.equal(allowed('POST', ['api', 'providers', 'openrouter', 'key']), true);
  assert.equal(allowed('POST', ['api', 'accounts', 'login']), false);
});

test('a stale CLI login stays visible but is expired and not ready', async () => {
  const file = path.join(process.env.HOME!, '.claude.json');
  fs.writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'stale@example.com' } }));
  process.env.FAKE_AUTH_OUT = '{"loggedIn":false}';
  invalidateClaudeLogin();
  try {
    assert.equal((await accounts.listAccounts()).find((a) => a.email === 'stale@example.com')?.expired, true);
    const status = await providers.providerStatus(providers.getProvider('claude'));
    assert.equal(status.ready, false);
    assert.match(status.status, /Login expired/);
  } finally {
    delete process.env.FAKE_AUTH_OUT;
    invalidateClaudeLogin();
    fs.rmSync(file);
  }
});

test('a stale active CLI login is expired also when the kit has saved logins', async () => {
  const index = path.join(process.env.HOME!, '.config/taskdesk/accounts.json');
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.writeFileSync(index, JSON.stringify({ active: 'stale@example.com', accounts: [{ email: 'stale@example.com' }] }));
  fs.rmSync(path.join(process.env.TASKDESK_DATA!, 'claude-tokens.json'), { force: true });
  process.env.FAKE_AUTH_OUT = '{"loggedIn":false}';
  invalidateClaudeLogin();
  assert.equal((await accounts.listAccounts()).find((a) => a.email === 'stale@example.com')?.expired, true);
});
