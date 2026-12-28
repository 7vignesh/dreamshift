// Settings › Profile on the phone apps: the person's own name and "Task names in the app's language" (routes/settings.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-profileroutes-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

const { getSettings } = await import('./settings.ts');
const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

test('POST /api/settings/name saves the person\'s own name; never an agent, never a bad name', async () => {
  const r = await callApi(LOCAL_CTX, 'POST', '/api/settings/name', { name: 'Kim' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { name: 'Kim' });
  assert.equal(getSettings(null).name, 'Kim');
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/name', { name: 'two\nlines' })).status, 400);
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/name', {})).status, 400);
  // A computer of one person: its agent may set the name (the setup chat saves it from its card); a shared server never.
  assert.equal((await callApi({ ...LOCAL_CTX, via: 'task-1' }, 'POST', '/api/settings/name', { name: 'Kim' })).status, 200);
  assert.equal(getSettings(null).name, 'Kim');
});

test('name, language and the rebrand reveal: the phone path and POST /api/settings are one entry with one check', async () => {
  const agent = { ...LOCAL_CTX, via: 'task-1' };
  for (const [phone, field, key, value] of [['name', 'name', 'name', 'Robin'], ['language', 'language', 'language', 'de'], ['brand-revealed', 'revealed', 'brandRevealed', true]] as const) {
    assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/settings/${phone}`, { [field]: value })).status, 200, phone);
    assert.equal(getSettings(null)[key], value, phone);
    assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings', { [key]: value })).status, 200, key);
  }
  // Agents on a computer of one person: the name is theirs to set on every way (the routes, the tour's end, the setup's
  // hello step); the rebrand reveal never.
  assert.equal((await callApi(agent, 'POST', '/api/settings', { name: 'Robin' })).status, 200);
  assert.equal((await callApi(agent, 'POST', '/api/settings', { name: 'Robin', onboarded: true })).status, 200);
  assert.equal((await callApi(agent, 'POST', '/api/onboarding', { step: 'hello', action: 'done', value: 'Robin' })).status, 200);
  assert.equal((await callApi(agent, 'POST', '/api/settings/brand-revealed', { revealed: false })).status, 403);
  assert.equal((await callApi(agent, 'POST', '/api/settings', { brandRevealed: false })).status, 403);
  assert.equal(getSettings(null).name, 'Robin');
  assert.equal(getSettings(null).brandRevealed, true);
  // The hello step refuses a bad name with the settings' rule.
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/onboarding', { step: 'hello', action: 'done', value: 'two\nlines' })).status, 400);
  // The phone path names its own field.
  assert.match(((await callApi(LOCAL_CTX, 'POST', '/api/settings/brand-revealed', { revealed: 'yes' })).body as { error: string }).error, /^revealed must be/);
  // The same refusals: a language outside the list on both routes.
  const web = await callApi(LOCAL_CTX, 'POST', '/api/settings', { language: 'xx' });
  const phone = await callApi(LOCAL_CTX, 'POST', '/api/settings/language', { language: 'xx' });
  assert.deepEqual([web.status, web.body], [phone.status, phone.body]);
  await callApi(LOCAL_CTX, 'POST', '/api/settings/language', { language: 'en' });
});

test('POST /api/settings/names-in-app-language toggles namesInAppLanguage; /api/me reports it', async () => {
  const on = await callApi(LOCAL_CTX, 'POST', '/api/settings/names-in-app-language', { on: true });
  assert.deepEqual(on.body, { on: true });
  assert.equal(getSettings(null).namesInAppLanguage, true);
  assert.equal(((await callApi(LOCAL_CTX, 'GET', '/api/me')).body as { namesInAppLanguage?: boolean }).namesInAppLanguage, true);
  const off = await callApi(LOCAL_CTX, 'POST', '/api/settings/names-in-app-language', { on: false });
  assert.deepEqual(off.body, { on: false });
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/names-in-app-language', { on: 'yes' })).status, 400);
});
