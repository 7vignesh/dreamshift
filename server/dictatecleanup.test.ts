// Dictation clean-up route (routes/system.ts): a long text keeps whole characters at the 20,000 limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-dictate-cleanup-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });

const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

test('the dictate cleanup route keeps a long text whole at 20,000 characters', async () => {
  const r = await callApi(LOCAL_CTX, 'POST', '/api/dictate/cleanup', { text: `${'a'.repeat(19999)}\u{1F600}tail`, polish: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((r.body as { text: string }).text, 'a'.repeat(19999));
});
