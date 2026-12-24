// The Bot's own `unschedule` never ends its owner's goal check (only the owner stops tracking, changeGoal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-botgoaljobs-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
fs.mkdirSync(process.env.TASKDESK_DATA, { recursive: true });
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { botFrom } = await import('./bots.ts');
const { trackingJob } = await import('./botgoal.ts');
const { dreamshiftTools } = await import('./tools.ts');
import type { Goal } from './goaltypes.ts';

test("the Bot's unschedule ends its routines and keeps its goal check", async () => {
  const t = store.createTask({ prompt: 'Signups', cwd: dir, model: 'sonnet' });
  const bot = botFrom({ name: 'Signups', job: 'Grow signups' }, null, t.id);
  if ('error' in bot) throw new Error(bot.error);
  const goal: Goal = { id: 'g1', metric: 'Signups', source: 'Stripe', unit: 'signups', target: 100, direction: 'up', readings: [{ at: Date.now(), value: 40 }], tracking: true, remaining: 0, paused: false };
  const routine = { id: 'r1', cron: '0 18 * * *', prompt: 'Evening triage', nextRunAt: Date.now() + 86_400_000 };
  const check = trackingJob(goal, [routine], true, 'UTC');
  if ('error' in check) throw new Error(check.error);
  store.updateTask(t.id, { bot: { ...bot, goal }, workflow: { jobs: [routine, check] } });

  const unschedule = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'unschedule')!;
  await unschedule.handler({});
  assert.deepEqual(store.getTask(t.id)!.workflow?.jobs.map((j) => j.id), [check.id]);
});
