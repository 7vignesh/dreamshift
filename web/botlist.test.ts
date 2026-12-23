import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Task } from './api.ts';
import { archivedBots, botsBehind, isGoalTrackingActive, ownerAfterTeam } from './botlist.ts';

const bot = { name: 'Testbot', face: '🤖', job: 'keep it green', budget: 0, level: 1 as const, dir: '/tmp/b', since: 1 };
const task = (id: string, extra: Partial<Task>) => ({ id, title: id, status: 'archived', updatedAt: 1, ...extra }) as Task;

test('All Bots lists archived Bots that GET /api/bots leaves out, newest first (#1351)', () => {
  const tasks = [
    task('old', { bot, archivedAt: 10 }),
    task('new', { bot, archivedAt: 20 }),
    task('working', { bot, archivedAt: 30 }), // archived with wake-ups: GET /api/bots keeps it, not listed twice
    task('live', { bot, status: 'input' }),
    task('plain', { archivedAt: 40 }), // not a Bot
    task('wa', { bot, channel: 'whatsapp', archivedAt: 50 }),
  ];
  assert.deepEqual(archivedBots(tasks, [{ id: 'working' }, { id: 'live' }]).map((t) => t.id), ['new', 'old']);
});

test('in a team only the person\'s own archived Bots', () => {
  const tasks = [task('a', { bot, archivedAt: 1, owner: 'td-alice' }), task('b', { bot, archivedAt: 2, owner: 'td-bob' })];
  assert.deepEqual(archivedBots(tasks, [], (t) => t.owner === 'td-alice').map((t) => t.id), ['a']);
});

test('GET /api/bots is behind while a Bot just came back or just went: All Bots reads it again at once (#1365)', () => {
  const back = task('back', { bot, status: 'input' }); // unarchived a moment ago
  const gone = task('gone', { bot, archivedAt: 5 }); // archived a moment ago, no wake-ups
  const jobs = task('jobs', { bot, archivedAt: 6, workflow: { jobs: [{} as never] } }); // archived with wake-ups: listed
  assert.equal(botsBehind([back], []), true, 'unarchived, not listed yet: in neither list');
  assert.equal(botsBehind([back], [{ id: 'back' }]), false);
  assert.equal(botsBehind([gone], [{ id: 'gone' }]), true, 'archived, still listed');
  assert.equal(botsBehind([gone], []), false);
  assert.equal(botsBehind([jobs], [{ id: 'jobs' }]), false);
  assert.equal(botsBehind([task('plain', { status: 'input' }), task('wa', { bot, channel: 'whatsapp', status: 'input' })], []), false, 'not a Bot, or the WhatsApp chat');
});

test('in a team only the person\'s own Bots count, as GET /api/bots lists only those', () => {
  const tasks = [task('mine', { bot, status: 'input', owner: 'td-alice' }), task('theirs', { bot, status: 'input', owner: 'td-bob' })];
  const mine = (t: Task) => t.owner === 'td-alice';
  assert.equal(botsBehind(tasks, [{ id: 'mine' }], mine), false);
  assert.equal(botsBehind(tasks, [], mine), true);
});

test('isGoalTrackingActive requires an unpaused check job', () => {
  const goal = { id: 'g1', tracking: true };
  assert.equal(isGoalTrackingActive({ workflow: null }, goal), false);
  assert.equal(isGoalTrackingActive({ workflow: { jobs: [{ id: 'g1', paused: true } as never] } }, goal), false);
  assert.equal(isGoalTrackingActive({ workflow: { jobs: [{ id: 'g1' } as never] } }, goal), true);
  assert.equal(isGoalTrackingActive({ workflow: { jobs: [{ id: 'g1' } as never] } }, { id: 'g1', tracking: false }), false);
});

test('ownerAfterTeam resets handover pick when that member leaves the team', () => {
  assert.equal(ownerAfterTeam('td-bob', 'td-alice', []), 'td-alice');
  assert.equal(ownerAfterTeam('td-bob', 'td-alice', ['td-bob', 'td-carol']), 'td-bob');
  assert.equal(ownerAfterTeam('td-alice', 'td-alice', []), 'td-alice');
});
