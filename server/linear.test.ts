import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-lin-'));
process.env.TASKDESK_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-lin-store-'));
process.env.TASKDESK_KIT_SECRETS = 'file';
delete process.env.LINEAR_API_KEY;

const { putSecret } = await import('./secrets.ts');
const { linearIssues } = await import('./linear.ts');

test('the Linear tile uses the key saved in Settings › Passwords and keys', async () => {
  const KEY = ['lin', 'api', 'saved', 'in', 'settings'].join('_');
  putSecret('', { name: 'LINEAR_API_KEY', value: KEY });
  const seen: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    seen.push(String((init.headers as Record<string, string>).authorization));
    return Response.json({ data: { issues: { nodes: [{ identifier: 'ENG-1', title: 'Fix it', url: 'https://linear.app/x/issue/ENG-1', state: { name: 'Todo', type: 'unstarted', color: '#fff' }, assignee: null }] } } });
  }) as typeof fetch;
  const r = await linearIssues(['ENG-1'], null);
  assert.deepEqual(r.issues.map((i) => i.identifier), ['ENG-1']);
  assert.deepEqual(seen, [KEY]);
});
