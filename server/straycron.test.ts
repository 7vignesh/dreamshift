import assert from 'node:assert/strict';
import test from 'node:test';
import { type WorkflowJob, activeNonBotJobs, askScheduleReminder, formatJobList, jobLabel, jobSetKey, nonBotScheduleNote, notDoneWhileScheduled } from './straycron.ts';

function job(overrides: Partial<WorkflowJob> = {}): WorkflowJob {
  return {
    id: 'j1',
    cron: '*/10 * * * *',
    prompt: 'Check master CI and fix red builds.',
    nextRunAt: Date.now() + 60_000,
    ...overrides,
  };
}

test('activeNonBotJobs returns only unpaused jobs on non-Bot, non-channel tasks', () => {
  const active = job({ id: 'a', title: 'Master CI watch' });
  const paused = job({ id: 'p', title: 'Old watch', paused: Date.now() });

  assert.deepEqual(activeNonBotJobs({ bot: null, channel: undefined, workflow: { jobs: [active, paused] } }), [active]);
  assert.deepEqual(activeNonBotJobs({ bot: { name: 'OSS', face: '🤖', job: 'Maintain', budget: 0, level: 1, dir: '~/.claude/bots/oss', since: 1 }, channel: undefined, workflow: { jobs: [active] } }), []);
  assert.deepEqual(activeNonBotJobs({ bot: null, channel: 'whatsapp', workflow: { jobs: [active] } }), []);
  assert.deepEqual(activeNonBotJobs({ bot: null, channel: undefined, workflow: null }), []);
  assert.deepEqual(activeNonBotJobs(undefined), []);
});

test('jobLabel prefers title and truncates long prompts cleanly', () => {
  assert.equal(jobLabel(job({ title: '  Master CI watch  ' })), 'Master CI watch');
  assert.equal(jobLabel(job({ title: undefined, prompt: 'Short prompt' })), 'Short prompt');
  const long = jobLabel(job({ title: undefined, prompt: 'A'.repeat(60) }));
  assert.equal(long.length, 48);
  assert.ok(long.endsWith('…'));
  // An emoji across the cut goes whole: half of it is a broken character.
  assert.equal(jobLabel(job({ title: undefined, prompt: `${'A'.repeat(46)}😀 and more` })), `${'A'.repeat(46)}…`);
});

test('nonBotScheduleNote lists active jobs and skips Bots and paused-only tasks', () => {
  const j = job({ id: 'j1', title: 'Master CI watch', cron: '*/10 * * * *' });
  const note = nonBotScheduleNote({ bot: null, channel: undefined, workflow: { jobs: [j] } }, 'Alice');
  assert.ok(note.includes('Master CI watch'));
  assert.ok(note.includes('*/10 * * * *'));
  assert.ok(note.includes('unschedule'));
  assert.ok(note.includes('Alice'));

  assert.equal(nonBotScheduleNote({ bot: null, channel: undefined, workflow: { jobs: [{ ...j, paused: Date.now() }] } }, 'Alice'), '');
  assert.equal(nonBotScheduleNote({ bot: { name: 'Ops', face: '🤖', job: 'Ops', budget: 0, level: 1, dir: 'x', since: 1 }, channel: undefined, workflow: { jobs: [j] } }, 'Alice'), '');
});

test('notDoneWhileScheduled and askScheduleReminder include job details and unschedule guidance', () => {
  const jobs = [job({ id: 'j1', title: 'Master CI watch', cron: '*/10 * * * *' })];
  const msg = notDoneWhileScheduled('Alice', jobs);
  assert.ok(msg.includes('Master CI watch'));
  assert.ok(msg.includes('*/10 * * * *'));
  assert.ok(msg.includes('unschedule'));
  assert.ok(msg.includes('report_done'));

  const rem = askScheduleReminder(jobs);
  assert.ok(rem.includes('Master CI watch'));
  assert.ok(rem.includes('unschedule'));
  assert.equal(askScheduleReminder([]), '');
});

test('jobSetKey is order-independent and formatJobList joins cleanly', () => {
  assert.equal(jobSetKey([{ id: 'b' }, { id: 'a' }]), 'a,b');
  assert.equal(formatJobList([job({ title: 'A', cron: '0 9 * * *' }), job({ title: 'B', cron: '*/10 * * * *' })]), '"A" (0 9 * * *), "B" (*/10 * * * *)');
});
