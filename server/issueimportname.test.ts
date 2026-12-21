// The CSV to-do import route (routes/issues.ts): the file name kept with the import run keeps whole characters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-issueimport-name-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });

const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

test('a CSV import keeps a long file name whole at 120 characters', async () => {
  const name = `${'n'.repeat(119)}\u{1F600}tail`;
  const imported = await callApi(LOCAL_CTX, 'POST', '/api/issues/import/csv', { csv: 'Title\nPlan\n', name });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const status = (await callApi(LOCAL_CTX, 'GET', '/api/issues/import')).body as { csv: { runs: { what: string[] }[] } };
  assert.equal(status.csv.runs[0]?.what[0], 'n'.repeat(119));
});
