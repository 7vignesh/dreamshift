// Project text files (routes/settings.ts): a long file name keeps whole characters at its limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-project-file-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });

const { sidebarOf } = await import('../web/sidesort.ts');
const { saveSettings } = await import('./settings.ts');
const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

test('a project file name keeps whole characters at 120', async () => {
  const sidebar = sidebarOf({ folders: ['Launch'] });
  saveSettings({ sidebar }, null);
  const url = `/api/projects/${sidebar.projects[0].id}/files`;
  const r = await callApi(LOCAL_CTX, 'POST', url, { name: `${'f'.repeat(119)}\u{1F600}tail`, text: 'x' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const list = r.body as { name: string }[];
  assert.equal(list.at(-1)?.name, 'f'.repeat(119));
});
