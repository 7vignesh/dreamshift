import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-lin-'));
process.env.TASKDESK_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-lin-store-'));
process.env.TASKDESK_KIT_SECRETS = 'file';
// The kit's own store of this test, never the user's (~/.config/…/secrets.json).
process.env.TASKDESK_KIT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'td-lin-kit-'));
delete process.env.LINEAR_API_KEY;

const { putSecret, removeSecret } = await import('./secrets.ts');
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

test('the server key stands in only where it may: a person without their own key gets no-key and Linear is not asked', async () => {
  const SERVER = ['lin', 'api', 'server', 'wide'].join('_');
  const OWN = ['lin', 'api', 'own', 'key'].join('_');
  removeSecret('', 'LINEAR_API_KEY');
  process.env.LINEAR_API_KEY = SERVER;
  const seen: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    seen.push(String((init.headers as Record<string, string>).authorization));
    return Response.json({ data: { issues: { nodes: [{ identifier: 'SEC-7', title: 'Private', url: 'https://linear.app/x/issue/SEC-7', state: { name: 'Todo', type: 'unstarted', color: '#fff' }, assignee: null }] } } });
  }) as typeof fetch;
  // linearKey() keeps what it read first; a fresh import reads the server key set above.
  const { linearIssues: lookUp } = await import(`./linear.ts?server-key=${Date.now()}`);
  assert.deepEqual(await lookUp(['SEC-7'], null, false), { issues: [], error: 'no-key' });
  assert.deepEqual(seen, []);
  // An admin (or one person alone) reads with the server's key.
  assert.deepEqual((await lookUp(['SEC-7'], null, true)).issues.map((i: { identifier: string }) => i.identifier), ['SEC-7']);
  assert.deepEqual(seen, [SERVER]);
  // Their own key always reads, and an answer read with one key is not served to another.
  putSecret('', { name: 'LINEAR_API_KEY', value: OWN });
  assert.deepEqual((await lookUp(['SEC-7'], null, false)).issues.map((i: { identifier: string }) => i.identifier), ['SEC-7']);
  assert.deepEqual(seen, [SERVER, OWN]);
  delete process.env.LINEAR_API_KEY;
});
