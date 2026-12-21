// Switch account (the phone apps' sheet, POST /api/accounts/switch) after "Use for new chats" picked another account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-switchpin-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
process.env.TASKDESK_DATA = dir;
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
for (const k of Object.keys(process.env)) if (k.startsWith('TASKDESK_ACCOUNT_') && k !== 'TASKDESK_ACCOUNT_USAGE') delete process.env[k];
for (const l of ['A', 'B']) {
  process.env[`TASKDESK_ACCOUNT_${l}_TOKEN`] = `tok-${l}`;
  process.env[`TASKDESK_ACCOUNT_${l}_OWNER`] = 'company';
}
const person = (id: string, admin: boolean) => ({ id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin, git: { name: id, email: `${id}@example.com` }, gateway: { port: 1 }, accountOrder: [], allowAgentWake: 'notify' });
fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify({ people: [person('sam', true), person('kim', false)] }));

const { loginFor, useAccountFirst } = await import('./accounts.ts');
const { saveSettings } = await import('./settings.ts');

test('Switch account after Use for new chats: new chats use the account switched to', async () => {
  saveSettings({ preferredAccount: { agent: 'claude', account: 'a' } }, 'kim');
  assert.equal((await loginFor('kim'))?.accountId, 'a');
  useAccountFirst({ person: 'kim', actor: { kind: 'person', person: 'kim' } }, 'b');
  assert.equal((await loginFor('kim'))?.accountId, 'b');
});
