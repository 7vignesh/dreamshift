// A person's settings file is shared with serveraccounts.ts (accountOrder): saving a setting must keep it.
// Also requestUrl (routes/router.ts): a request line that is no valid URL must not throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type http from 'node:http';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-settings-'));
process.env.TASKDESK_DATA = data;
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
fs.writeFileSync(
  path.join(data, 'people.json'),
  JSON.stringify({
    people: [{ id: 'ana', name: 'Ana', logins: ['ana@example.com'], linuxUser: 'td-ana', admin: true, git: { name: 'Ana', email: 'ana@example.com' }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' },
      { id: 'bob', name: 'Bob', logins: ['bob@example.com'], linuxUser: 'td-bob', admin: false, git: { name: 'Bob', email: 'bob@example.com' }, gateway: { port: 7401 }, accountOrder: [], allowAgentWake: 'no' }],
  }),
);
const people = await import('./people.ts');
people.reloadPeople();
const settings = await import('./settings.ts');
const accounts = await import('./serveraccounts.ts');
const { readBody, requestUrl } = await import('./routes/router.ts');

test('saving a setting keeps the account order of the same file', () => {
  accounts.writePersonOrder('ana', ['work', 'private']);
  settings.saveSettings({ onlyMine: true }, 'ana');
  assert.deepEqual(accounts.readPersonOrder('ana'), ['work', 'private']);
  assert.equal(settings.getSettings('ana').onlyMine, true);
  // and the other way round
  accounts.writePersonOrder('ana', ['private']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'people', 'ana', 'settings.json'), 'utf8')).onlyMine, true);
});

test('saving a setting tells that person\'s open windows to read them again', async () => {
  const { onChange } = await import('./store.ts');
  const seen: unknown[] = [];
  const off = onChange((m) => seen.push(m));
  settings.saveSettings({ onlyMine: false }, 'ana');
  off();
  assert.deepEqual(seen.filter((m) => (m as { type?: string }).type === 'settings'), [{ type: 'settings', person: 'ana' }]);
});

test('language defaults to en and saves per person', () => {
  assert.equal(settings.getSettings('ana').language, 'en');
  settings.saveSettings({ language: 'de' }, 'ana');
  assert.equal(settings.getSettings('ana').language, 'de');
  settings.saveSettings({ language: 'fr' }, 'ana');
  assert.equal(settings.getSettings('ana').language, 'fr');
  assert.equal(settings.languageOf('fr'), 'fr');
  assert.equal(settings.languageOf('es'), 'es');
  assert.equal(settings.languageOf('ja'), 'en');
  settings.saveSettings({ language: 'en' }, 'ana');
  assert.equal(settings.getSettings('ana').language, 'en');
});

test('requestUrl: a bad request line gives null instead of throwing', () => {
  const req = (url: string) => ({ url }) as http.IncomingMessage;
  assert.equal(requestUrl(req('//a:b')), null);
  assert.equal(requestUrl(req('/api/tasks?x=1'))?.pathname, '/api/tasks');
});

test('readBody: preserves multi-byte UTF-8 split across chunks and enforces byte limit', async () => {
  const text = 'Größe Déjà مرحبا 🚀 €';
  const payload = Buffer.from(JSON.stringify({ text }), 'utf8');
  // Split directly inside the 2-byte UTF-8 sequence for 'ö' (0xC3 0xB6) and across every byte.
  const split = payload.indexOf(0xc3) + 1;
  assert.deepEqual(await readBody(Readable.from([payload.subarray(0, split), payload.subarray(split)]) as unknown as http.IncomingMessage), { text });
  assert.deepEqual(await readBody(Readable.from([...payload].map((b) => Buffer.from([b]))) as unknown as http.IncomingMessage), { text });
  assert.deepEqual(await readBody(Readable.from([]) as unknown as http.IncomingMessage), {});

  // 50 '€' chars = 61 UTF-16 code units, but 161 UTF-8 bytes: must be rejected at a 100-byte limit.
  const multiByte = Buffer.from(JSON.stringify({ text: '€'.repeat(50) }), 'utf8');
  assert.ok(multiByte.length > 100);
  const big = Readable.from([multiByte]);
  await assert.rejects(() => readBody(big as unknown as http.IncomingMessage, 100), /too large/);
  assert.equal(big.destroyed, true);
});

test('fullContext: off by default, each person their own', () => {
  assert.equal(settings.getSettings('ana').fullContext, false);
  settings.saveSettings({ fullContext: true }, 'ana');
  assert.equal(settings.getSettings('ana').fullContext, true);
  settings.saveSettings({ fullContext: false }, 'ana');
  assert.equal(settings.getSettings('ana').fullContext, false);
});

test('doneWindow: 14 days by default, each person their own, unknown values fall back (#1465)', () => {
  assert.equal(settings.getSettings('ana').doneWindow, '14d');
  settings.saveSettings({ doneWindow: '1d' }, 'ana');
  assert.equal(settings.getSettings('ana').doneWindow, '1d');
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'people', 'ana', 'settings.json'), 'utf8')).doneWindow, '1d');
  const back = settings.adoptSettings({ doneWindow: '3 weeks' }, 'ana');
  assert.equal(back.doneWindow, '14d');
});

test('chatSteps: unset by default (the Developer switch decides), each person their own, unknown values unset', async () => {
  const { chatStepsMode } = await import('../web/turnfold.ts');
  assert.equal(settings.getSettings('ana').chatSteps, null);
  settings.saveSettings({ chatSteps: 'all' }, 'ana');
  assert.equal(settings.getSettings('ana').chatSteps, 'all');
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'people', 'ana', 'settings.json'), 'utf8')).chatSteps, 'all');
  assert.equal(settings.adoptSettings({ chatSteps: 'loud' }, 'ana').chatSteps, null);
  settings.saveSettings({ chatSteps: null }, 'ana');
  settings.saveSettings({ features: { developer: false } } as never, 'ana');
  const s = settings.getSettings('ana');
  assert.equal(chatStepsMode(s.chatSteps, s.features.developer), 'hide', 'not a developer and no choice: Hide steps');
});

test('captchaOnComputer: on by default, each person their own', () => {
  assert.equal(settings.getSettings('ana').captchaOnComputer, true);
  settings.saveSettings({ captchaOnComputer: false }, 'ana');
  assert.equal(settings.getSettings('ana').captchaOnComputer, false);
  settings.saveSettings({ captchaOnComputer: true }, 'ana');
  assert.equal(settings.getSettings('ana').captchaOnComputer, true);
});

test('the time zone report updates only the caller’s time zone', async () => {
  const { callApi } = await import('./tools.ts');
  const route = '/api/settings/time-zone';
  const caller = { person: 'ana', actor: { kind: 'person', person: 'ana' } } as const;
  const report = { timeZone: 'Europe/Berlin' };
  const serverZone = settings.getSettings(null).timeZone;
  assert.deepEqual(await callApi(caller, 'POST', route, report), { status: 200, body: report });
  assert.equal((await callApi(caller, 'POST', route, { timeZone: 'Invalid/Zone' })).status, 400);
  assert.equal((await callApi(caller, 'POST', route, { timeZone: 'UTC', name: 'Changed' })).status, 400);
  const agent = { person: 'ana', actor: { kind: 'agent', person: 'ana', taskId: 'test-task' } } as const;
  assert.equal((await callApi(agent, 'POST', route, { timeZone: 'Asia/Tokyo' })).status, 403);
  assert.equal(settings.getSettings('ana').timeZone, report.timeZone);
  assert.equal(settings.getSettings(null).timeZone, serverZone);
  // One way in: the general settings route does not set the time zone.
  await callApi(caller, 'POST', '/api/settings', { timeZone: 'Asia/Tokyo' });
  assert.equal(settings.getSettings('ana').timeZone, report.timeZone);
});

test('keybindings API asks before taking a key another action uses, like Settings on the web', async () => {
  const { callApi } = await import('./tools.ts');
  const caller = { person: 'ana', actor: { kind: 'person', person: 'ana' } } as const;
  type List = { ask?: { id: string; keys: string; taken: string[]; note: string }; keybindings: Record<string, string>; actions: { id: string; keys: string[]; clashes: string[] }[] };
  settings.saveSettings({ keybindings: {} }, 'ana');
  try {
    const first = (await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.palette', keys: 'G' })).body as List;
    assert.equal(first.ask?.id, 'tasks.palette');
    assert.ok(first.ask?.taken.includes('tasks.todos'), 'G T starts with G');
    assert.match(first.ask!.note, /take/);
    assert.deepEqual(first.keybindings, {}, 'nothing saved before the person agreed');
    assert.deepEqual(settings.getSettings('ana').keybindings, {});

    const r = await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.palette', keys: 'G', take: first.ask!.taken });
    assert.equal(r.status, 200);
    const list = r.body as List;
    assert.equal(list.ask, undefined);
    assert.equal(list.keybindings['tasks.palette'], 'G');
    assert.equal(list.keybindings['tasks.todos'], '', 'the G T sequence was cleared');
    for (const a of list.actions) assert.ok(!a.clashes.includes('tasks.palette'), a.id);

    // A key nobody else uses, "" and null never ask.
    assert.equal(((await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.todos', keys: '' })).body as List).ask, undefined);
    assert.equal(((await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.palette', keys: null })).body as List).ask, undefined);
    assert.equal((await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.palette', keys: 'G', take: 'tasks.todos' })).status, 400);
  } finally {
    settings.saveSettings({ keybindings: {} }, 'ana');
  }
});

test('keybindings API: resetting a two-key default asks by key and keeps keys:null for the confirmation', async () => {
  const { callApi } = await import('./tools.ts');
  const caller = { person: 'ana', actor: { kind: 'person', person: 'ana' } } as const;
  type Ask = { id: string; keys: string; taken: string[]; reset?: boolean; note: string };
  type List = { ask?: Ask; keybindings: Record<string, string>; actions: { id: string; keys: string[]; clashes: string[] }[] };
  settings.saveSettings({ keybindings: {} }, 'ana');
  try {
    // Search takes C from the two-key default tasks.new (⌘N and C).
    const first = (await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.search', keys: 'C' })).body as List;
    assert.ok(first.ask?.taken.includes('tasks.new'));
    const taken = (await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.search', keys: 'C', take: first.ask!.taken })).body as List;
    assert.deepEqual(taken.actions.find((a) => a.id === 'tasks.new')?.keys, ['⌘N']);

    const saved = settings.getSettings('ana').keybindings;
    const reset = (await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.new', keys: null })).body as List;
    assert.equal(reset.ask?.reset, true);
    assert.equal(reset.ask?.keys, 'C', 'only the clashing default key is named');
    assert.deepEqual(reset.ask?.taken, ['tasks.search']);
    assert.match(reset.ask!.note, /keys: null and take/);
    assert.deepEqual(settings.getSettings('ana').keybindings, saved, 'nothing saved before the person agreed');

    const confirmed = (await callApi(caller, 'POST', '/api/keybindings', { id: 'tasks.new', keys: null, take: reset.ask!.taken })).body as List;
    assert.equal(confirmed.ask, undefined);
    assert.deepEqual(confirmed.actions.find((a) => a.id === 'tasks.new')?.keys, ['⌘N', 'C']);
    assert.deepEqual(confirmed.actions.find((a) => a.id === 'tasks.search')?.keys, []);
    for (const a of confirmed.actions) assert.ok(!a.clashes.includes('tasks.new'), a.id);
  } finally {
    settings.saveSettings({ keybindings: {} }, 'ana');
  }
});

test('keybindings API: the web saves its resolved keys at once (changes), only for the person', async () => {
  const { callApi } = await import('./tools.ts');
  const caller = { person: 'ana', actor: { kind: 'person', person: 'ana' } } as const;
  const agent = { person: 'ana', actor: { kind: 'agent', person: 'ana', taskId: 'test-task' } } as const;
  settings.saveSettings({ keybindings: {} }, 'ana');
  try {
    const r = await callApi(caller, 'POST', '/api/keybindings', { changes: { 'tasks.palette': 'G', 'tasks.todos': '' } });
    assert.equal(r.status, 200);
    assert.deepEqual(settings.getSettings('ana').keybindings, { 'tasks.palette': 'G', 'tasks.todos': '' });
    assert.equal((await callApi(caller, 'POST', '/api/keybindings', { changes: { 'tasks.palette': null, 'tasks.todos': null } })).status, 200);
    assert.deepEqual(settings.getSettings('ana').keybindings, {}, 'Undo puts both back');
    assert.equal((await callApi(caller, 'POST', '/api/keybindings', { changes: { nope: 'G' } })).status, 400);
    assert.equal((await callApi(caller, 'POST', '/api/keybindings', { changes: { 'tasks.palette': 'not a key at all' } })).status, 400);
    assert.equal((await callApi(agent, 'POST', '/api/keybindings', { changes: { 'tasks.palette': 'G' } })).status, 403);
    assert.deepEqual(settings.getSettings('ana').keybindings, {});
  } finally {
    settings.saveSettings({ keybindings: {} }, 'ana');
  }
});

test("keybindingsOf keeps only well-formed keys of the person (Settings › Keybindings)", async () => {
  const { keybindingsOf } = await import("./settings.ts");
  assert.deepEqual(keybindingsOf({ "task.archive": "⇧E", "tasks.palette": "", bad: "X", "Task.Up": "X", "task.long": "x".repeat(41), "task.num": 3 }), { "task.archive": "⇧E", "tasks.palette": "" });
  assert.deepEqual(keybindingsOf(null), {});
  assert.deepEqual(keybindingsOf(["task.archive"]), {});
});

test("a person's own key for Preview stays after the rename to Local browser", async () => {
  const { keybindingsOf } = await import("./settings.ts");
  assert.deepEqual(keybindingsOf({ "task.preview": "⌥V", "task.preview-back": "" }), { "task.local-browser": "⌥V", "task.local-browser-back": "" });
  assert.deepEqual(keybindingsOf({ "task.local-browser": "⌥L", "task.preview": "⌥V" }), { "task.local-browser": "⌥L" }, "a newer choice wins");
});

test("botsShown reads the person's own Show Bots, not the one of the scope it runs in", () => {
  delete process.env.TASKDESK_BOTS;
  settings.saveSettings({ bots: false }, 'ana');
  settings.saveSettings({ bots: true }, null);
  // Outside Ana's scope (a check for her from server code): her switch, not the server's.
  assert.equal(settings.botsShown('ana'), false);
  assert.equal(settings.botsShown(null), true);
  // Inside her scope: the server's own flag stays the server's.
  assert.equal(settings.asPerson('ana', () => settings.botsShown(null)), true);
  assert.equal(settings.asPerson('ana', () => settings.botsShown('ana')), false);
  settings.saveSettings({ bots: true }, 'ana');
  assert.equal(settings.botsShown('ana'), true);
});

test('two people using the same provider id keep independent usage caps', () => {
  settings.saveSettings({ providerCaps: { codex: { fiveHour: 60 } } }, 'ana');
  settings.saveSettings({ providerCaps: { codex: { fiveHour: 90 } } }, 'bob');
  settings.saveSettings({ providerCaps: {} }, 'bob');
  assert.equal(settings.getSettings('ana').providerCaps?.codex.fiveHour, 60);
  assert.deepEqual(settings.getSettings('bob').providerCaps, {});
});

test('a saved name keeps a whole emoji at its 40-character limit', () => {
  const was = settings.getSettings(null).name;
  try {
    settings.saveSettings({ name: `${'a'.repeat(39)}📅` }, null);
    assert.equal(settings.getSettings(null).name, 'a'.repeat(39));
  } finally {
    settings.saveSettings({ name: was }, null);
  }
});

test('an admin renaming a person is read at once from their cached settings', async () => {
  const { callApi } = await import('./tools.ts');
  const as = (person: string) => ({ person, actor: { kind: 'person' as const, person } });
  try {
    assert.equal(settings.getSettings('bob').name, 'Bob');
    const r = await callApi(as('ana'), 'POST', '/api/people/bob', { name: 'Robert' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(settings.getSettings('bob').name, 'Robert');
    assert.equal(settings.userName('bob'), 'Robert');
  } finally {
    await callApi(as('ana'), 'POST', '/api/people/bob', { name: 'Bob' });
  }
});
