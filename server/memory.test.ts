// Dreamshift memory on the server (memory.ts, memoryday.ts, routes/memory.ts, the retro's prompt): the mode, what a Claude
// Code session gets, the index for other engines, the API as the person, the curator's day and the retro's new step.
// The store itself is tested in kit/test/memstore.test.mjs. No Claude Code runs.
import type { ChatEvent } from './store.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-memory-')));
process.env.TASKDESK_DATA = path.join(dir, '.taskdesk'); // where an installed Dreamshift keeps it: not a test instance
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
delete process.env.TASKDESK_MEMORY;
delete process.env.TASKDESK_MEMORY_DIR;
fs.mkdirSync(path.join(dir, '.taskdesk', 'events'), { recursive: true });

const store = await import('./store.ts');
const settings = await import('./settings.ts');
const mem = await import('./memory.ts');
const { dayMessages } = await import('./memoryday.ts');
const prompts = await import('./prompts.ts');
const retro = await import('./retro.ts');
const who = { person: null };

test('taskdesk memory is the default; TASKDESK_MEMORY forces another mode for everyone', () => {
  assert.equal(mem.memoryMode(null), 'taskdesk');
  settings.saveSettings({ memory: 'native' });
  assert.equal(mem.memoryMode(null), 'native');
  assert.equal(mem.claudeMemorySettings(who), null);
  settings.saveSettings({ memory: 'taskdesk' });
  assert.equal(mem.memoryMode(null, { TASKDESK_MEMORY: 'off' }), 'off');
  assert.equal(settings.memoryModeOf('nonsense'), 'taskdesk');
});

test('Claude Code gets the store as its auto memory; off does not', () => {
  assert.deepEqual(mem.claudeMemorySettings(who), { autoMemoryDirectory: '~/.taskdesk/memory' });
  assert.deepEqual(mem.claudeMemoryEnv(who), {});
  settings.saveSettings({ memory: 'off' });
  assert.deepEqual(mem.claudeMemoryEnv(who), { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  settings.saveSettings({ memory: 'taskdesk' });
});

test('a save shows in the next index for other engines, and their prompt explains the tools', async () => {
  const empty = await mem.memoryBrief(who, '/x');
  assert.equal(empty?.total, 0);
  await mem.memoryOp(who, 'save', { type: 'user', description: 'Tim prefers short English answers', body: 'Short, English.' });
  mem.memoryChanged(who);
  const b = (await mem.memoryBrief(who, '/x'))!;
  assert.equal(b.total, 1);
  assert.match(b.text, /tim-prefers-short-english-answers\.md/);
  const note = prompts.memoryNote('Tim', b);
  assert.match(note, /memory_search/);
  assert.match(note, /1 of 1 notes/);
  assert.ok(fs.existsSync(path.join(dir, '.taskdesk', 'memory', 'tim-prefers-short-english-answers.md')));
  settings.saveSettings({ memory: 'native' });
  mem.memoryChanged(who);
  assert.equal(await mem.memoryBrief(who, '/x'), null, 'native: no Dreamshift index');
  settings.saveSettings({ memory: 'taskdesk' });
});

test('a save writes the day where the person is (Settings time zone), not the server\'s UTC day', async () => {
  // A zone whose day is not the UTC day right now: 11 hours behind before 10:00 UTC, 14 hours ahead from then on.
  const tz = new Date().getUTCHours() < 10 ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
  settings.saveSettings({ timeZone: tz });
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
  const r = await mem.memoryOp(who, 'save', { type: 'user', description: 'Tim reads mail in the morning', body: 'Mornings.' });
  assert.equal((await mem.memoryOp(who, 'get', { name: r.name }))?.updated, day);
  settings.saveSettings({ timeZone: null });
});

test('import brings Claude Code memory in and points Claude Code at the store', async () => {
  const legacy = path.join(dir, '.claude', 'memory');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'tado.md'), '---\nname: tado\ndescription: tado CLI controls the heating\nmetadata:\n  type: reference\n---\nx\n');
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ autoMemoryDirectory: '~/.claude/memory' }));
  await mem.importAll();
  assert.ok((await mem.memoryOp(who, 'get', { name: 'tado' }))?.body);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).autoMemoryDirectory, '~/.taskdesk/memory');
});

test('a test instance imports but never rewrites the developer\'s ~/.claude/settings.json (#2964)', async () => {
  const { testInstance } = await import('./mode.ts');
  assert.equal(testInstance({}, '/home/a'), false, 'Mac service: no TASKDESK_DATA');
  assert.equal(testInstance({ TASKDESK_DATA: '/home/a/.taskdesk' }, '/home/a'), false, 'desktop app');
  assert.equal(testInstance({ TASKDESK_DATA: '/srv/taskdesk/data', TASKDESK_MODE: 'server' }, '/home/taskdesk'), false, 'server');
  assert.equal(testInstance({ TASKDESK_DATA: '/tmp/td-dev' }, '/home/a'), true, 'CONTRIBUTING.md');
  assert.equal(testInstance({ TASKDESK_DATA: '/tmp/td-test', TASKDESK_MODE: 'server' }, '/home/a'), true);
  const real = process.env.TASKDESK_DATA;
  const file = path.join(dir, '.claude', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ autoMemoryDirectory: '~/.claude/memory' }));
  process.env.TASKDESK_DATA = path.join(dir, 'td-dev');
  try {
    await mem.importAll();
  } finally {
    process.env.TASKDESK_DATA = real;
  }
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).autoMemoryDirectory, '~/.claude/memory');
});

test('manual memory import imports notes but only adopts in a real taskdesk instance', async () => {
  const { Readable } = await import('node:stream');
  const { LOCAL_CTX } = await import('./ctx.ts');
  const { Router } = await import('./routes/router.ts');
  const { register } = await import('./routes/memory.ts');
  const router = new Router();
  register(router);
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TASKDESK_DATA: process.env.TASKDESK_DATA, TASKDESK_MEMORY: process.env.TASKDESK_MEMORY };
  const originalMemory = settings.getSettings().memory;
  const root = path.join(dir, 'manual-import');
  const cases: { id: string; testInstance: boolean; setting: 'taskdesk' | 'native' | 'off'; env?: 'native' | 'off'; adopt: boolean }[] = [
    { id: 'test-instance-taskdesk', testInstance: true, setting: 'taskdesk', adopt: false },
    { id: 'normal-native', testInstance: false, setting: 'native', adopt: false },
    { id: 'normal-off', testInstance: false, setting: 'off', adopt: false },
    { id: 'env-native', testInstance: false, setting: 'taskdesk', env: 'native', adopt: false },
    { id: 'env-off', testInstance: false, setting: 'taskdesk', env: 'off', adopt: false },
    { id: 'normal-taskdesk', testInstance: false, setting: 'taskdesk', adopt: true },
  ];
  try {
    for (const c of cases) {
      const home = path.join(root, c.id);
      const legacy = path.join(home, '.claude', 'memory');
      const file = path.join(home, '.claude', 'settings.json');
      fs.mkdirSync(legacy, { recursive: true });
      const before = `${JSON.stringify({ model: 'opus', autoMemoryDirectory: '~/.claude/memory' }, null, 2)}\n`;
      fs.writeFileSync(file, before);
      fs.writeFileSync(path.join(legacy, 'imported.md'), '---\nname: imported\ndescription: Imported note\nmetadata:\n  type: user\n---\nBody.\n');
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.TASKDESK_DATA = c.testInstance ? path.join(home, 'td-dev') : path.join(home, '.taskdesk');
      if (c.env) process.env.TASKDESK_MEMORY = c.env;
      else delete process.env.TASKDESK_MEMORY;
      settings.saveSettings({ memory: c.setting });
      let status = 0;
      let text = '';
      const req = Object.assign(Readable.from([]), { method: 'POST', url: '/api/memory/import', headers: {}, socket: { remoteAddress: '127.0.0.1' } });
      const res = { headersSent: false, writeHead(s: number) { status = s; }, end(chunk?: unknown) { if (chunk) text += String(chunk); } };
      await router.handle(LOCAL_CTX, req as never, res as never, new URL('http://127.0.0.1/api/memory/import'));
      const body = JSON.parse(text) as { imported: string[]; adopt?: { changed: boolean } };
      assert.equal(status, 200, c.id);
      assert.deepEqual(body.imported, ['imported'], c.id);
      assert.ok(fs.existsSync(path.join(home, '.taskdesk', 'memory', 'imported.md')), c.id);
      const backup = `${file}.before-taskdesk-memory`;
      if (c.adopt) {
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).autoMemoryDirectory, '~/.taskdesk/memory', c.id);
        assert.ok(fs.existsSync(backup), c.id);
        assert.equal(body.adopt?.changed, true, c.id);
      } else {
        assert.equal(fs.readFileSync(file, 'utf8'), before, c.id);
        assert.equal(fs.existsSync(backup), false, c.id);
      }
    }
  } finally {
    settings.saveSettings({ memory: originalMemory });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual({ HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TASKDESK_DATA: process.env.TASKDESK_DATA, TASKDESK_MEMORY: process.env.TASKDESK_MEMORY }, saved);
  assert.equal(settings.getSettings().memory, originalMemory);
});

test('the day: the person\'s messages with the agent text before them, newest kept over the limit', () => {
  const t = store.createTask({ prompt: 'go', cwd: dir, model: 'opus', title: 'Deploy' });
  const since = Date.now() - 1000;
  store.addEvent(t.id, { kind: 'assistant', text: 'I will push to main.' });
  store.addEvent(t.id, { kind: 'user', text: 'No, never push to main. Always a PR.', by: 'person', mode: 'continue' });
  store.addEvent(t.id, { kind: 'user', text: 'orchestrator words', by: 'orchestrator', mode: 'continue' });
  store.updateTask(t.id, {});
  const d = dayMessages(store.listTasks(), store.getEvents, null, since);
  const task = d.tasks.find((x) => x.id === t.id)!;
  assert.equal(task.messages.length, 1);
  assert.equal(task.messages[0].before, 'I will push to main.');
  assert.match(task.messages[0].text, /never push to main/);
  assert.equal(dayMessages(store.listTasks(), store.getEvents, 'someone-else', since).messages, 0);
  store.addEvent(t.id, { kind: 'user', text: 'second', by: 'person', mode: 'continue' });
  const cut = dayMessages(store.listTasks(), store.getEvents, null, since, { max: 1 });
  assert.equal(cut.messages, 1);
  assert.equal(cut.tasks.flatMap((x) => x.messages)[0].text, 'second');
});

test("the day leaves out a teammate's message in the person's task", () => {
  const task = store.createTask({ prompt: 'go', cwd: dir, model: 'opus', title: 'Shared' });
  const tasks = [{ ...task, id: 'a', owner: 'alice' }];
  const user = (at: number, person: string): ChatEvent => ({ id: String(at), kind: 'user', by: 'person', mode: 'continue', at, text: `from ${person}`, person });
  const events = () => [user(1, 'alice'), user(2, 'bob')];
  const day = dayMessages(tasks, events, 'alice', 0);
  assert.deepEqual(day.tasks.flatMap((t) => t.messages.map((m) => m.text)), ['from alice']);
  assert.equal(day.messages, 1);
});

test('the day keeps the newest messages across tasks with their own context', () => {
  const task = store.createTask({ prompt: 'go', cwd: dir, model: 'opus', title: 'A' });
  const tasks = [{ ...task, id: 'a' }, { ...task, id: 'b' }];
  const user = (at: number) => ({ id: String(at), kind: 'user', by: 'person', mode: 'continue', at, text: String(at) } as const);
  const events = (id: string): ChatEvent[] => id === 'a'
    ? [user(1), { id: 'reply', kind: 'assistant', at: 99, text: 'Before A' }, user(100)]
    : [user(50), user(60)];
  const day = dayMessages(tasks, events, null, 0, { max: 3 });
  assert.equal(day.messages, 3);
  assert.deepEqual(day.tasks.map(t => [t.id, t.messages.map(m => m.at)]), [['b', [50, 60]], ['a', [100]]]);
  assert.equal(day.tasks[1].messages[0].before, 'Before A');
  assert.equal(dayMessages(tasks, events, null, 0, { max: 4 }).messages, 4);
  assert.deepEqual(dayMessages(tasks, events, null, 0, { max: 0 }), { tasks: [], messages: 0 });
  const tied = dayMessages(tasks, () => [user(1)], null, 0, { max: 1 });
  assert.deepEqual(tied.tasks.map(t => t.id), ['b']);
  const full = dayMessages(tasks, id => id === 'a' ? [user(1), user(401)] : Array.from({ length: 399 }, (_, i) => user(i + 2)), null, 0);
  assert.equal(full.messages, 400);
  assert.deepEqual(full.tasks.map(t => t.messages[0].at), [2, 401]);
  const emoji = dayMessages([tasks[0]], () => [
    { id: 'e1', kind: 'assistant', at: 1, text: 'a'.repeat(299) + '🚀tail' },
    { id: 'e2', kind: 'user', by: 'person', mode: 'continue', at: 2, text: 'b'.repeat(9) + '🚀tail' },
  ], null, 0, { text: 10 });
  assert.equal(emoji.tasks[0].messages[0].before, 'a'.repeat(299) + ' …');
  assert.equal(emoji.tasks[0].messages[0].text, 'b'.repeat(9) + ' …');
});

test('the retro runs the memory step every night, and existing retro jobs get the new prompt', () => {
  assert.match(prompts.retroRunPrompt(null), /Memory step \(5\) every night/);
  const made = retro.ensureRetro();
  const t = store.getTask(made[0])!;
  // The text Dreamshift wrote before the Memory step is brought up to date …
  store.updateTask(t.id, { workflow: { jobs: [{ ...t.workflow!.jobs![0], prompt: retro.retroRunPromptV1(null) }] } });
  assert.equal(retro.promptFix(store.getTask(t.id), null), true);
  assert.equal(store.getTask(t.id)!.workflow!.jobs![0].prompt, prompts.retroRunPrompt(null));
  // … and so is the one that still offered "Skip tonight's changes" (before cards had their own Skip) …
  const v2 = prompts.retroRunPrompt(null).replace(`"Review one by one" (the card's own Skip leaves tonight's changes out).`, `"Review one by one", "Skip tonight's changes".`);
  assert.notEqual(v2, prompts.retroRunPrompt(null));
  store.updateTask(t.id, { workflow: { jobs: [{ ...t.workflow!.jobs![0], prompt: v2 }] } });
  assert.equal(retro.promptFix(store.getTask(t.id), null), true);
  assert.equal(store.getTask(t.id)!.workflow!.jobs![0].prompt, prompts.retroRunPrompt(null));
  // … one that starts the same but was changed stays as it is.
  const edited = 'Nightly retro run. Follow /opt/taskdesk/kit/retro/NIGHTLY.md exactly (my own steps).';
  store.updateTask(t.id, { workflow: { jobs: [{ ...t.workflow!.jobs![0], prompt: edited }] } });
  assert.equal(retro.promptFix(store.getTask(t.id), null), false, 'an edited prompt stays');
  const mine = 'My own retro: follow kit/retro/NIGHTLY.md';
  store.updateTask(t.id, { workflow: { jobs: [{ ...t.workflow!.jobs![0], prompt: mine }] } });
  assert.equal(retro.promptFix(store.getTask(t.id), null), false, 'a prompt the person wrote stays');
});
