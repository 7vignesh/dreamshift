// The welcome tour's hello step (routes/setup.ts): a long first name keeps whole characters at its limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-onboarding-name-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.GH_CONFIG_DIR = path.join(dir, 'gh');

const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { getSettings } = await import('./settings.ts');
const agent = { ...LOCAL_CTX, via: 'task-1' };

test('the hello step keeps a long name whole at 40 characters', async () => {
  const r = await callApi(agent, 'POST', '/api/onboarding', { step: 'hello', action: 'done', value: `${'n'.repeat(39)}\u{1F600}tail` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(getSettings(null).name, 'n'.repeat(39));
});
