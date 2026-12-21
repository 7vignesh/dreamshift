// Derived card watches through the real code paths: ask_user (tools.ts) decides whether a card gets one, and the
// runner's watchDeps read the key store as the task's owner (names and times only, never a value).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cardwatch-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { dreamshiftTools } = await import('./tools.ts');
const { watchDeps, approvalDeps, cardEvents } = await import('./runner.ts');
const { putSecret } = await import('./secrets.ts');
const { signedInQuiet } = await import('./providers.ts');
const { claudeSignedInQuiet } = await import('./accounts.ts');
const { isServer } = await import('./mode.ts');

type Ask = Extract<ReturnType<typeof store.getEvents>[number], { kind: 'ask' }>;
const newTask = (over: Partial<Parameters<typeof store.createTask>[0]> = {}) => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', ...over });
  store.updateTask(t.id, { lastMode: 'wait', status: 'working' });
  return t;
};
const askUser = async (taskId: string, args: Record<string, unknown>) => {
  // The chat names the command first (ask_user refuses a card whose command the person never saw).
  store.addEvent(taskId, { kind: 'text', role: 'assistant', text: `Run: ${JSON.stringify(args.commands ?? '')}` } as never);
  const tool = dreamshiftTools(taskId, () => ({}) as never).find((t) => t.name === 'ask_user')!;
  let r = await tool.handler(args);
  if (r.isError) r = await tool.handler(args);
  const card = store.getEvents(taskId).filter((e): e is Ask => e.kind === 'ask').pop();
  return { r, card };
};
const KEY_CMD = [{ label: 'Store key', command: 'taskdesk secret set DEPS_KEY', secret: true }];

test('ask_user: a secret command card without watch gets a derived watch, and the agent is told', async () => {
  const t = newTask();
  const { r, card } = await askUser(t.id, { question: 'Store the deploy secret', commands: KEY_CMD });
  assert.notEqual(r.isError, true, r.content[0].text);
  assert.deepEqual(card?.watch?.derived, { secrets: [{ name: 'DEPS_KEY' }] });
  assert.match(r.content[0].text, /watches by itself for the key `DEPS_KEY`/);
});

test('ask_user: the agent gave a watch: no derived watch beside it', async () => {
  const t = newTask();
  const { card } = await askUser(t.id, { question: 'Store the deploy secret', commands: KEY_CMD, watch: 'test -s /tmp/never' });
  assert.equal(card?.watch?.command, 'test -s /tmp/never');
  assert.equal(card?.watch?.derived, undefined);
});

test('ask_user: a choice card or a task on another place gets no derived watch', async () => {
  const a = newTask();
  const { card } = await askUser(a.id, { question: 'Store the deploy secret', commands: KEY_CMD, options: [{ label: 'Done' }, { label: 'Skip' }] });
  assert.equal(card?.watch, undefined);
  const b = newTask();
  store.updateTask(b.id, { place: 'elsewhere' });
  const r = await askUser(b.id, { question: 'Store the deploy secret', commands: KEY_CMD });
  assert.equal(r.card?.watch, undefined);
});

test('watchDeps.secretSince: the key store list as the owner, compared with the card time; other places say nothing', () => {
  const t = newTask();
  const before = Date.now() - 1_000;
  assert.equal(watchDeps.secretSince!(t.id, 'SINCE_KEY', before), false);
  putSecret('', { name: 'SINCE_KEY', value: 'x-not-real' });
  assert.equal(watchDeps.secretSince!(t.id, 'SINCE_KEY', before), true);
  // Stored before the card came up: not the step.
  assert.equal(watchDeps.secretSince!(t.id, 'SINCE_KEY', Date.now() + 60_000), false);
  // Another service.
  assert.equal(watchDeps.secretSince!(t.id, 'SINCE_KEY', before, 'acme'), false);
  putSecret('', { name: 'SINCE_KEY', service: 'acme', value: 'x-not-real' });
  assert.equal(watchDeps.secretSince!(t.id, 'SINCE_KEY', before, 'acme'), true);
  const far = newTask();
  store.updateTask(far.id, { place: 'elsewhere' });
  assert.equal(watchDeps.secretSince!(far.id, 'SINCE_KEY', before), null);
  assert.equal(watchDeps.secretSince!('no-such-task', 'SINCE_KEY', before), null);
});

test('watchDeps.connectors: nothing to read on a computer for one person', async () => {
  const t = newTask();
  assert.equal(await watchDeps.connectors!(t.id), null);
});

test('signedInQuiet: a key provider from the key list, account sign-ins it cannot see are unknown', () => {
  const or = { id: 'or', kind: 'openrouter' as const, name: 'OpenRouter', key: 'OR_DEPS_KEY', models: [] };
  assert.equal(signedInQuiet(or, null), false);
  putSecret('', { name: 'OR_DEPS_KEY', value: 'x-not-real' });
  assert.equal(signedInQuiet(or, null), true);
  assert.equal(signedInQuiet({ id: 'cx', kind: 'codex', name: 'Codex', models: [] }, null), null);
  assert.equal(signedInQuiet({ id: 'ol', kind: 'ollama', name: 'Ollama', models: [] }, null), null);
});

test('claudeSignedInQuiet: from names only (no login yet: false; a Claude Code login entry: true)', () => {
  assert.equal(claudeSignedInQuiet(null), false);
  if (isServer()) return;
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'alex@example.com' } }));
  assert.equal(claudeSignedInQuiet(null), true);
});

test('card polls: read the card index, not a chat that left memory (a big Bot chat was read from disk every 5 s)', () => {
  const t = newTask();
  store.addEvent(t.id, { kind: 'text', role: 'assistant', text: 'x'.repeat(10_000) } as never);
  const ask = store.addEvent(t.id, { kind: 'ask', question: 'Approve?', links: [], approval: { url: 'https://guard.example.com/a', check: 'https://guard.example.com/p' } } as never);
  store.updateTask(t.id, { asking: true, status: 'input' });
  store.sweepEvents(0);
  assert.equal(store.eventsLoaded(t.id), false);
  for (const read of [watchDeps.events, approvalDeps.events, cardEvents]) {
    const cards = read(t.id);
    assert.deepEqual(cards.map((e) => e.id), [ask.id]);
    assert.equal(store.eventsLoaded(t.id), false, 'the chat stays out of memory');
  }
  // A card answered meanwhile reads answered (the patch loads the chat, the index follows).
  store.patchEvent(t.id, ask.id, { answered: true });
  store.sweepEvents(0);
  assert.equal((cardEvents(t.id)[0] as { answered?: boolean }).answered, true);
  assert.equal(store.eventsLoaded(t.id), false);
});
