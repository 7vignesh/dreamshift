// The route log for the nightly retro: rows per day, per person, and the verdict per task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-routelog-'));
const { logRoute, readRoutes, routeOutcomes } = await import('./routelog.ts');

test('logRoute + readRoutes: by time and by person', () => {
  const t0 = Date.parse('2026-12-02T10:00:00Z');
  logRoute({ at: t0, task: 'a', owner: 'tim', event: 'pick', model: 'sonnet', mode: 'balanced', reason: 'Small.' });
  logRoute({ at: t0 + 60e3, task: 'a', owner: 'tim', event: 'up', model: 'opus', mode: 'balanced', reason: 'early check: bigger' });
  logRoute({ at: t0 + 864e5, task: 'b', owner: 'bob', event: 'pick', model: 'opus', mode: 'balanced', reason: 'Hard.' });
  assert.equal(readRoutes(t0 - 1, t0 + 2 * 864e5, null).length, 3);
  assert.equal(readRoutes(t0 - 1, t0 + 2 * 864e5, 'tim').length, 2);
  assert.equal(readRoutes(t0 + 864e5 - 1, t0 + 2 * 864e5, null).length, 1, 'since cuts the older day');
});

test('routeOutcomes: under-picks, short Opus tasks to check, "you asked" is no under-pick, effort tracked', () => {
  const r = (task: string, event: 'pick' | 'up', model: 'opus' | 'sonnet', reason: string, mode: 'balanced' | 'quality' = 'balanced', effort?: 'low' | 'medium' | 'high') => ({ at: 1, task, event, model, ...(effort ? { effort } : {}), mode, reason });
  const rows = [r('a', 'pick', 'sonnet', 'Small.', 'balanced', 'low'), r('a', 'up', 'opus', '2 errors in a row', 'balanced', 'medium'), r('b', 'pick', 'opus', 'Hard.', 'balanced', 'high'), r('c', 'pick', 'sonnet', 'Small.'), r('c', 'up', 'opus', 'you asked for Opus'), r('d', 'pick', 'opus', 'Hard.'), r('e', 'pick', 'opus', 'Quality.', 'quality', 'medium')];
  const turns: Record<string, number> = { a: 5, b: 1, c: 3, d: 9, e: 1 };
  const outcomes = routeOutcomes(rows, (t) => turns[t]);
  const v = Object.fromEntries(outcomes.map((o) => [o.task, o.verdict]));
  assert.deepEqual(v, { a: 'under-pick', b: 'check', c: 'ok', d: 'ok', e: 'ok' });
  const a = outcomes.find((o) => o.task === 'a')!;
  assert.equal(a.startEffort, 'low');
  assert.equal(a.upEffort, 'medium');
  assert.equal(outcomes.find((o) => o.task === 'b')!.startEffort, 'high');
});

test('GET /api/retro/routes: an automatic resume is not a new turn', async () => {
  const { callApi } = await import('./tools.ts');
  const { LOCAL_CTX } = await import('./ctx.ts');
  const { createTask, addEvent } = await import('./store.ts');
  const task = createTask({ model: 'opus', cwd: os.tmpdir(), prompt: 'Hi' });
  logRoute({ task: task.id, at: Date.now() - 1000, event: 'pick', model: 'opus', mode: 'balanced', reason: 'Complex.' });
  addEvent(task.id, { kind: 'user', by: 'person', mode: 'continue', text: 'Hi' });
  addEvent(task.id, { kind: 'user', by: 'system', mode: 'continue', text: 'Continue where you stopped.', resume: true });
  const { outcomes } = (await callApi(LOCAL_CTX, 'GET', '/api/retro/routes')).body as { outcomes: { task: string; turns?: number }[] };
  assert.equal(outcomes.find((o) => o.task === task.id)?.turns, 1);
});
