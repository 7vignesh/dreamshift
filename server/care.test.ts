// Care (care.ts, docs/care.md): the failure log, when a failure starts an immediate repair, the settings' defaults,
// the gate failures, the care prompts, and the API (routes/care.ts) through the `api` tool's router. No Claude Code runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-care-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_VERSION_CHECK = 'off';
process.env.TASKDESK_REPORT_URL = 'off';
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });

const care = await import('./care.ts');
const { gateFailure } = await import('./schedgate.ts');
const { careRepairPrompt, careNightlyNote } = await import('./prompts.ts');
const store = await import('./store.ts');
const { getSettings } = await import('./settings.ts');

const H = 3600_000;
const T0 = new Date('2026-12-07T10:00:00').getTime();
const empty = (): import('./care.ts').CareFile => ({ failures: [], repairs: {} });

test('defaults: repairs on, upstream reports as an issue', () => {
  const s = getSettings(null);
  assert.equal(s.careRepair, true);
  assert.equal(s.careReports, 'issue');
  assert.equal(care.careReportsOf('issue+pr'), 'issue');
  assert.equal(care.careReportsOf('off'), 'off');
  assert.equal(care.careReportsOf('nonsense'), 'issue');
});

test('the same failure counts up; a new one is a new row; old rows go', () => {
  const f = empty();
  const a = care.addFailure(f, { kind: 'run-failed', task: 't1', title: 'Mail', job: 'j1', cron: '0 * * * *', text: 'Failed: login 401 at 10:00' }, T0);
  const b = care.addFailure(f, { kind: 'run-failed', task: 't1', title: 'Mail', job: 'j1', cron: '0 * * * *', text: 'Failed: login 401 at 11:00' }, T0 + H);
  assert.equal(a.id, b.id);
  assert.equal(b.count, 2);
  const c = care.addFailure(f, { kind: 'gate-error', task: 't1', title: 'Mail', job: 'j1', text: 'exit 2' }, T0 + H);
  assert.notEqual(c.id, a.id);
  // A long failure text is cut at 2,000 without half an emoji.
  assert.equal(care.addFailure(f, { kind: 'turn-error', task: 't9', title: 'Long', text: `${'e'.repeat(1999)}📅tail` }, T0).text.length, 1999);
  // Seven hours later the same text is a new row (the window is 6 h).
  const d = care.addFailure(f, { kind: 'run-failed', task: 't1', title: 'Mail', job: 'j1', text: 'Failed: login 401 at 18:00' }, T0 + 8 * H);
  assert.notEqual(d.id, a.id);
  care.addFailure(f, { kind: 'turn-error', task: 't2', title: 'X', text: 'boom' }, T0 + 40 * 24 * H);
  assert.equal(f.failures.length, 1, 'rows older than 30 days are gone');
});

test('at most REPAIRS_PER_DAY immediate repairs a day per person; the rest wait for the nightly run', () => {
  const f = empty();
  for (let i = 0; i < care.REPAIRS_PER_DAY; i++) {
    const x = care.addFailure(f, { kind: 'run-failed', task: `t${i}`, title: 'Job', job: 'j', text: `Failed: ${i}` }, T0);
    assert.equal(care.wantsRepair(f, x, true, T0), true);
    care.queueRepair(f, x, T0);
  }
  const more = care.addFailure(f, { kind: 'run-failed', task: 'tz', title: 'Job', job: 'j', text: 'Failed: z' }, T0 + H);
  assert.equal(care.wantsRepair(f, more, true, T0 + H), false, 'over the cap');
  const tomorrow = new Date('2026-12-08T10:00:00').getTime();
  assert.equal(care.wantsRepair(f, more, true, tomorrow), true, 'a new day');
});

test('a repair at the first failure of a job, at most one a day per job, only for job failures, only when on', () => {
  const f = empty();
  const a = care.addFailure(f, { kind: 'run-failed', task: 't1', title: 'Mail', job: 'j1', text: 'Failed: x' }, T0);
  assert.equal(care.wantsRepair(f, a, true, T0), true);
  assert.equal(care.wantsRepair(f, a, false, T0), false, 'off');
  care.queueRepair(f, a, T0);
  assert.equal(a.repair?.state, 'queued');
  const b = care.addFailure(f, { kind: 'paused', task: 't1', title: 'Mail', job: 'j1', text: 'paused' }, T0 + H);
  assert.equal(care.wantsRepair(f, b, true, T0 + H), false, 'one a day per job');
  const tomorrow = new Date('2026-12-08T10:00:00').getTime();
  const c = care.addFailure(f, { kind: 'gate-timeout', task: 't1', title: 'Mail', job: 'j1', text: 'slow' }, tomorrow);
  assert.equal(care.wantsRepair(f, c, true, tomorrow), true, 'the next day again');
  const other = care.addFailure(f, { kind: 'run-failed', task: 't1', title: 'Mail', job: 'j2', text: 'Failed: y' }, T0 + H);
  assert.equal(care.wantsRepair(f, other, true, T0 + H), true, 'another job of the same task');
  const stuck = care.addFailure(f, { kind: 'stuck', task: 't3', title: 'Bot', text: 'error' }, T0);
  assert.equal(care.wantsRepair(f, stuck, true, T0), false, 'no job: only logged');
  const turn = care.addFailure(f, { kind: 'turn-error', task: 't4', title: 'Task', text: 'crash' }, T0);
  assert.equal(care.wantsRepair(f, turn, true, T0), false, 'a normal turn error: only logged');
});

test('a good run marks the job fixed; patches from the repair; summary', () => {
  const f = empty();
  const a = care.addFailure(f, { kind: 'run-failed', task: 't1', title: 'Mail', job: 'j1', text: 'Failed: x' }, T0);
  assert.equal(care.jobRanFine(f, 't1', 'j1', T0 + H), 1);
  assert.equal(a.fixedAt, T0 + H);
  assert.equal(care.jobRanFine(f, 't1', 'j1', T0 + 2 * H), 0);
  const b = care.addFailure(f, { kind: 'gate-error', task: 't1', title: 'Mail', job: 'j1', text: 'exit 2' }, T0);
  assert.equal(care.patchFailure(f, 'nope', {}), 'No such failure.');
  assert.match(String(care.patchFailure(f, b.id, { cause: 'bad' })), /cause must be/);
  const p = care.patchFailure(f, b.id, { cause: 'taskdesk', note: 'schedgate drops stderr', report: { url: 'https://github.com/example/taskdesk/issues/1' } }, T0) as import('./care.ts').Failure;
  assert.equal(p.cause, 'taskdesk');
  assert.equal(p.report?.url, 'https://github.com/example/taskdesk/issues/1');
  const q = care.patchFailure(f, b.id, { report: { url: 'https://evil.example/x' } }) as import('./care.ts').Failure;
  assert.equal(q.report?.url, undefined, 'only GitHub links');
  // The note is cut at 500: a whole emoji, never half of one.
  const long = care.patchFailure(f, b.id, { note: `${'n'.repeat(499)}📅tail` }, T0) as import('./care.ts').Failure;
  assert.equal(long.note, 'n'.repeat(499));
  const s = care.summary(f, T0 + H);
  assert.equal(s.total, 2);
  assert.equal(s.fixed, 1);
  assert.equal(s.taskdesk, 1);
});

test('gate failures: a timeout and an odd exit; 0, 1 and TASKDESK_SKIP are fine', () => {
  assert.equal(gateFailure({ code: null, out: '', err: '', timedOut: true }), 'gate-timeout');
  assert.equal(gateFailure({ code: 2, out: '', err: 'no such file', timedOut: false }), 'gate-error');
  assert.equal(gateFailure({ code: 0, out: 'new', err: '', timedOut: false }), null);
  assert.equal(gateFailure({ code: 1, out: '', err: '', timedOut: false }), null);
  assert.equal(gateFailure({ code: 3, out: 'TASKDESK_SKIP nothing', err: '', timedOut: false }), null);
});

test('a retro job for a colleague gets no care steps', () => {
  assert.equal(care.careForJob('Nightly retro run. Follow /opt/taskdesk/kit/retro/NIGHTLY.md', 'alice'), true);
  assert.equal(care.careForJob('Nightly retro run for person id "alice".', 'alice'), true);
  assert.equal(care.careForJob('Nightly retro run for person id "bob".', 'alice'), false);
  assert.equal(care.careForJob('Follow NIGHTLY.md', null), true);
});

test('the prompts: the repair says what failed and how to tell Dreamshift; the nightly note follows the setting', () => {
  const r = careRepairPrompt({ n: 'Alice', id: 'f_1', kind: 'run-failed', text: 'Failed: 401', cron: '0 9 * * *', jobId: 'j1', gate: 'test -s x', prompt: 'Read mail', paused: true });
  assert.match(r, /Failed: 401/);
  assert.match(r, /POST \/api\/care\/failures\/f_1/);
  assert.match(r, /resume-job/);
  assert.match(r, /Quiet:/);
  const on = careNightlyNote({ n: 'Alice', reports: 'issue', server: true, repo: 'example/taskdesk', kit: '/opt/taskdesk/kit' });
  assert.match(on, /server-update/);
  assert.match(on, /No card before posting/);
  assert.doesNotMatch(on, /Fixes #/);
  assert.match(careNightlyNote({ n: 'Alice', reports: 'issue', server: true, repo: 'r/r', kit: '/opt/taskdesk/kit' }), /Do not fork, edit code, or open a pull request/);
  assert.match(careNightlyNote({ n: 'Alice', reports: 'off', server: true, repo: 'r/r', kit: '/opt/taskdesk/kit' }), /report nothing upstream/);
  const mac = careNightlyNote({ n: 'Alice', reports: 'issue', server: false, repo: 'r/r', kit: '/Users/x/.taskdesk/app/kit' });
  assert.match(mac, /update-mac\.sh --now/);
  assert.match(mac, /read every \/opt\/taskdesk\/kit path/);
});

test('the API: status with the defaults, settings by person or own agent, failures patched by the agent', async () => {
  const { callApi } = await import('./tools.ts');
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', title: 'Mail watch' });
  care.withCare(null, (f) => care.addFailure(f, { kind: 'run-failed', task: task.id, title: 'Mail watch', job: 'j1', text: 'Failed: x' }));
  const person = { person: null, actor: { kind: 'system' as const } };
  const agent = { person: null, actor: { kind: 'agent' as const, taskId: task.id, person: null as unknown as string } };
  const call = (ctx: unknown, method: string, p: string, body?: Record<string, unknown>) => callApi(ctx as never, method as never, p, body);
  const st = (await call(person, 'GET', '/api/care')) as { status: number; body: { settings: { repair: boolean; reports: string }; failures: { id: string }[]; nightly: { available: boolean } } };
  assert.equal(st.status, 200);
  assert.deepEqual(st.body.settings, { repair: true, reports: 'issue' });
  assert.equal(st.body.failures.length, 1);
  const id = st.body.failures[0].id;
  const byAgent = (await call(agent, 'POST', '/api/care/settings', { reports: 'off', nightly: true })) as { status: number; body: { settings: { repair: boolean; reports: string }; nightly: { on: boolean } } };
  assert.equal(byAgent.status, 200, 'a session/agent can change its person\'s Care settings');
  assert.equal(byAgent.body.settings.reports, 'off');
  assert.equal(byAgent.body.nightly.on, true);
  const set = (await call(person, 'POST', '/api/care/settings', { reports: 'issue+pr', repair: false })) as { status: number; body: { settings: { repair: boolean; reports: string } } };
  assert.deepEqual(set.body.settings, { repair: false, reports: 'issue' });
  const bad = (await call(person, 'POST', '/api/care/settings', { reports: 'all' })) as { status: number };
  assert.equal(bad.status, 400);
  const patched = (await call(agent, 'POST', `/api/care/failures/${id}`, { cause: 'own', fixed: true, note: 'the script had a typo' })) as { status: number; body: { cause: string; fixedAt: number } };
  assert.equal(patched.status, 200);
  assert.equal(patched.body.cause, 'own');
  const rep = (await call(agent, 'GET', `/api/care/failures/${id}/report`)) as { status: number; body: { schema: string } };
  assert.equal(rep.body.schema, 'taskdesk.bug-report/1');
  const sent = (await call(agent, 'POST', `/api/care/failures/${id}/send`)) as { status: number };
  assert.equal(sent.status, 409, 'private reports off on this install');
  const n = (await call(agent, 'POST', '/api/care/nightly', { summary: 'Up to date; 1 repaired.' })) as { status: number };
  assert.equal(n.status, 200);
  assert.equal(care.loadCare(null).nightly?.summary, 'Up to date; 1 repaired.');
});

test('the nightly care summary keeps a long text whole at 600 characters', async () => {
  const { callApi } = await import('./tools.ts');
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', title: 'Night watch' });
  const agent = { person: null, actor: { kind: 'agent' as const, taskId: task.id, person: null as unknown as string } };
  const r = (await callApi(agent as never, 'POST' as never, '/api/care/nightly', { summary: `${'s'.repeat(599)}\u{1F600}tail` })) as { status: number };
  assert.equal(r.status, 200);
  assert.equal(care.loadCare(null).nightly?.summary, 's'.repeat(599));
});
