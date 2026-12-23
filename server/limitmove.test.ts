// A move the person makes at a usage limit (the limit banner's "Continue on …", the model picker: POST
// /api/tasks/:id/model) is for the limit only: the task goes back to the subscription it left once that has room
// (backOf and returnFromLimit in runner.ts), as with the automatic moves (#2885). Single-user mode. No agent runs:
// OpenRouter's turn stops at once on its missing key, Claude's on the missing Claude Code.
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Task } from './store.ts';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-limitmove-'));
const data = path.join(dir, 'data');
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_CODEX_SYSTEM_CHECK = process.execPath; // Codex looks installed, so it has room once not limited
delete process.env.TASKDESK_MODE;
delete process.env.OPENAI_API_KEY; // a key would make Codex pay per use
delete process.env.CODEX_HOME;
// Codex says it is signed in (its CLI reads this file; nothing is sent): a task goes back only to a provider that is.
fs.mkdirSync(path.join(dir, '.codex'));
fs.writeFileSync(path.join(dir, '.codex/auth.json'), JSON.stringify({ OPENAI_API_KEY: 'not-a-key' }));
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
const CODEX = { id: 'codex', kind: 'codex', name: 'OpenAI Codex', models: ['gpt-test'] };
const OPENROUTER = { id: 'openrouter', kind: 'openrouter', name: 'OpenRouter', key: 'OPENROUTER_API_KEY', models: ['vendor/test-model'] };
fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([CODEX, OPENROUTER]));

const store = await import('./store.ts');
const { isRunning, resumeOnFallback, returnFromLimit } = await import('./runner.ts');
const { register } = await import('./routes/tasks.ts');
const { Router } = await import('./routes/router.ts');
const { saveSettings } = await import('./settings.ts');
const { LOCAL_CTX } = await import('./ctx.ts'); // the person's own request in single-user mode
const { invalidateProviderStatus } = await import('./providers.ts');

let api: http.Server;
let base = '';
before(async () => {
  const router = new Router();
  register(router);
  api = http.createServer((req, res) => void router.handle(LOCAL_CTX, req, res, new URL(req.url ?? '/', 'http://localhost')));
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});
after(() => {
  api?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A task on `provider` (undefined: Claude) with `model`, plus any other fields. */
function taskOn(provider: string | undefined, model: string, fields: Partial<Task> = {}) {
  const t = store.createTask({ prompt: 'p', cwd: dir, model });
  store.updateTask(t.id, { provider, model, status: 'input', ...fields });
  return t.id;
}
const atLimit = (provider: string | undefined, model: string, fields: Partial<Task> = {}) => taskOn(provider, model, { pending: 'limit', ...fields });

async function move(id: string, provider: string, model: string) {
  const r = await fetch(`${base}/api/tasks/${id}/model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider, model }) });
  assert.equal(r.status, 200, await r.clone().text());
}
/** returnFromLimit skips a task while its turn runs: wait for the turn the move started to end. */
const turnEnded = (id: string) => until(`the turn of ${id} ended`, () => !isRunning(id));
/** The turn on the new provider ended and the task waits for a reply (here that turn stops on a missing key and
 *  waits at the limit again; returnFromLimit would then start a turn on the home, a real agent on this computer). */
async function betweenTurns(id: string) {
  await turnEnded(id);
  store.updateTask(id, { pending: 'reply' });
}
const done = async (id: string) => {
  await turnEnded(id);
  store.deleteTask(id);
};
/** The text of the task's last provider row in the chat. */
const lastModelRow = (id: string) => store.getEvents(id).flatMap((e) => (e.kind === 'activity' && e.act === 'provider' ? [e.text] : [])).at(-1);

/** Codex is signed out while a test runs: else a chat whose turn fails moves on to it, and a real Codex starts. */
function signCodexOut(t: TestContext) {
  const auth = path.join(dir, '.codex/auth.json');
  const saved = fs.readFileSync(auth);
  t.after(() => {
    fs.writeFileSync(auth, saved);
    invalidateProviderStatus('codex');
  });
  fs.rmSync(auth);
  // A status check of an earlier test (still signed in) may still run: never reuse its answer.
  invalidateProviderStatus('codex');
}

test('codex at its limit to openrouter names codex and goes back to it', async () => {
  const id = atLimit('codex', 'gpt-test');
  await move(id, 'openrouter', 'vendor/test-model');
  assert.deepEqual(store.getTask(id)!.limitFrom, { provider: 'codex', model: 'gpt-test' });
  assert.equal(lastModelRow(id), 'Model: test-model · OpenRouter; back to OpenAI Codex when it has room');
  await betweenTurns(id);
  await returnFromLimit();
  const t = store.getTask(id)!;
  assert.deepEqual({ provider: t.provider, model: t.model }, { provider: 'codex', model: 'gpt-test' });
  await done(id);
});

test('claude at its limit on this computer saves the reset time', async (t) => {
  signCodexOut(t);
  const id = atLimit(undefined, 'opus', { limitResetsAt: 1_900_000_000_000 });
  await move(id, 'openrouter', 'vendor/test-model');
  assert.deepEqual(store.getTask(id)!.limitFrom, { provider: 'claude', model: 'opus', until: 1_900_000_000_000 });
  await done(id);
});

test('no home: a pick outside a limit, a pay-per-use provider, a removed provider', async (t) => {
  signCodexOut(t);
  const cases = [
    taskOn('openrouter', 'vendor/test-model', { limitFrom: { provider: 'codex', model: 'gpt-test' } }),
    atLimit('openrouter', 'vendor/test-model'),
    atLimit('gone-provider', 'x'),
  ];
  for (const id of cases) {
    await move(id, 'claude', 'opus');
    assert.equal(store.getTask(id)!.limitFrom, null);
    assert.equal(lastModelRow(id), 'Model: Opus 5.5');
    await done(id);
  }
});

type Local = { id: string; kind: string; name: string; baseUrl?: string; models: string[] };
/** Claude, then `between`, then OpenRouter, all set to switch automatically; a task that left Claude at its limit (not
 *  over yet) works on OpenRouter. So the only way up is one of `between` (#4046). */
function belowLocal(t: TestContext, ...between: Local[]) {
  const file = path.join(data, 'providers.json');
  fs.writeFileSync(file, JSON.stringify([...between, OPENROUTER]));
  const ids = [...between.map((p) => p.id), 'openrouter'];
  saveSettings({ fallback: { by: 'order', order: ['claude', ...ids], modes: Object.fromEntries(ids.map((id) => [id, 'auto' as const])) } });
  const limitFrom = { provider: 'claude', model: 'opus', until: Date.now() + 60 * 60_000 };
  const id = taskOn('openrouter', 'vendor/test-model', { pending: 'reply', limitFrom });
  t.after(async () => {
    await done(id);
    fs.writeFileSync(file, JSON.stringify([CODEX, OPENROUTER]));
    saveSettings({ fallback: { by: 'order', order: [], modes: {} } });
  });
  return { id, limitFrom };
}
/** Where the task is now: its provider, its model and its way back. */
const placeOf = (id: string) => {
  const { provider, model, limitFrom } = store.getTask(id)!;
  return { provider, model, limitFrom };
};

/** A stand-in for a local model server (Ollama, LM Studio) with one model. `hold`: it answers only after that. */
async function localServer(t: TestContext, hold?: Promise<void>) {
  let asked = false;
  const server = http.createServer(async (req, res) => {
    asked = true;
    await hold;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/api/version' ? { version: '0.14.0' } : { models: [{ name: 'local-model', model: 'local-model' }], data: [{ id: 'local-model' }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const stop = () => new Promise<void>((r) => {
    server.close(() => r());
    server.closeAllConnections();
  });
  t.after(stop);
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, stop, asked: () => asked };
}
const ollama = (baseUrl: string, models = ['local-model']): Local => ({ id: 'ollama', kind: 'ollama', name: 'Ollama', baseUrl, models });

test('a task never moves up to a provider that is not running, and takes the next one that is (#4046)', async (t) => {
  const off = await localServer(t);
  const on = await localServer(t); // bind before stopping `off` so the OS cannot hand out the same port again
  await off.stop(); // its port is free again: nothing answers there
  const { id, limitFrom } = belowLocal(t, ollama(off.baseUrl));
  assert.equal(await returnFromLimit(), 0);
  assert.deepEqual(placeOf(id), { provider: 'openrouter', model: 'vendor/test-model', limitFrom });

  const next = belowLocal(t, ollama(off.baseUrl), { id: 'lmstudio', kind: 'lmstudio', name: 'LM Studio', baseUrl: on.baseUrl, models: ['local-model'] });
  await returnFromLimit();
  assert.deepEqual(placeOf(next.id), { provider: 'lmstudio', model: 'local-model', limitFrom: next.limitFrom });
});

test('a task that moves up to a provider in between gets a model that provider has (#4046)', async (t) => {
  const { baseUrl } = await localServer(t);
  const { id, limitFrom } = belowLocal(t, ollama(baseUrl));
  assert.equal(await returnFromLimit(), 1);
  assert.deepEqual(placeOf(id), { provider: 'ollama', model: 'local-model', limitFrom });
});

test('a provider in between without a saved model: a task gets one the server has, and stays when none is known (#4046)', async (t) => {
  const { baseUrl } = await localServer(t);
  // Ollama as the app adds it: no model saved, the server lists its own.
  const served = belowLocal(t, ollama(baseUrl, []));
  assert.equal(await returnFromLimit(), 1);
  assert.deepEqual(placeOf(served.id), { provider: 'ollama', model: 'local-model', limitFrom: served.limitFrom });
  store.updateTask(served.id, { status: 'archived', limitFrom: null });

  // A custom endpoint lists none: without a name no turn can start there.
  const { id, limitFrom } = belowLocal(t, { id: 'custom', kind: 'anthropic', name: 'Custom endpoint', baseUrl, models: [] });
  assert.equal(await returnFromLimit(), 0);
  assert.deepEqual(placeOf(id), { provider: 'openrouter', model: 'vendor/test-model', limitFrom });
});

test('a task that changed while the provider was asked does not move (#4046)', async (t) => {
  const changes: [string, Partial<Task>][] = [
    ['archived', { status: 'archived' }],
    ['moved by the person', { provider: 'codex', model: 'gpt-test' }],
    ['a model picked for good', { limitFrom: null }],
  ];
  for (const [name, change] of changes) {
    await t.test(name, async (t) => {
      let answer!: () => void;
      const { baseUrl, asked } = await localServer(t, new Promise<void>((r) => (answer = r)));
      const { id } = belowLocal(t, ollama(baseUrl));
      const moved = returnFromLimit();
      await until('the server is asked', asked);
      store.updateTask(id, change);
      const before = placeOf(id);
      answer();
      assert.equal(await moved, 0);
      assert.deepEqual(placeOf(id), before);
    });
  }
});

test('two checks at once move a task once (#4046)', async (t) => {
  const { baseUrl } = await localServer(t);
  const { id } = belowLocal(t, ollama(baseUrl));
  const moved = await Promise.all([returnFromLimit(), returnFromLimit()]);
  assert.deepEqual(moved.sort(), [0, 1]);
  assert.equal(store.getEvents(id).filter((e) => e.kind === 'activity' && e.act === 'provider').length, 1);
});

test('a task never moves up to Codex while its CLI is signed out (#4046)', async (t) => {
  signCodexOut(t);
  const { id, limitFrom } = belowLocal(t, CODEX);
  // This task's own place, not the count: a chat of an earlier test may still move on its own here.
  await returnFromLimit();
  assert.deepEqual(placeOf(id), { provider: 'openrouter', model: 'vendor/test-model', limitFrom });
});

test('a task that waits at a limit goes on once, though both ways on find the same provider (#4046)', async (t) => {
  const { baseUrl } = await localServer(t);
  const { id } = belowLocal(t, ollama(baseUrl));
  store.updateTask(id, { pending: 'limit' });
  await Promise.all([resumeOnFallback(), returnFromLimit()]);
  await until('the task goes on', () => store.getEvents(id).some((e) => e.kind === 'user'));
  await turnEnded(id);
  assert.equal(store.getEvents(id).filter((e) => e.kind === 'user').length, 1);
  assert.equal(store.getEvents(id).filter((e) => e.kind === 'activity' && e.act === 'provider').length, 1);
});

test('a chat on Automatic that moved up to the strong model at a limit goes back on the strong one', async () => {
  const id = taskOn('codex', 'gpt-test', { pending: 'reply', route: { pick: 'opus', up: true }, limitFrom: { provider: 'claude', model: 'sonnet', until: Date.now() - 1000 } });
  await returnFromLimit();
  assert.deepEqual(placeOf(id), { provider: undefined, model: 'opus', limitFrom: null });
  await done(id);
});
