// Scheduled jobs in the person's time zone (#1170): "Every day 9:00" is 9:00 where the person is, whatever the
// server's zone, across daylight saving time too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'UTC'; // the server runs in UTC (the issue's setup); one test below moves it to Berlin
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cronzone-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const { nextCron, jobZone, personZone, sessionZoneEnv, zoneForEdit, zoneOrNull, replanJobs } = await import('./cronzone.ts');
const { addJob, checkCron } = await import('./addjob.ts');
const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { getSettings, saveSettings } = await import('./settings.ts');

const LA = 'America/Los_Angeles';
const at = (iso: string) => Date.parse(iso);
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

test('daily 9:00 for a person in Los Angeles fires at 9:00 there, on a server in UTC or in Berlin', () => {
  // 10 Dec, 12:00 UTC = 04:00 in LA: the next 9:00 there is today, 17:00 UTC (PST, UTC-8). Not 09:00 UTC (1:00 AM in LA).
  assert.equal(iso(nextCron('0 9 * * *', at('2026-12-10T12:00:00Z'), LA)), '2026-12-10T17:00:00.000Z');
  // After today's 9:00 there: tomorrow's.
  assert.equal(iso(nextCron('0 9 * * *', at('2026-12-10T17:00:00Z'), LA)), '2026-12-11T17:00:00.000Z');
  // Weekdays: Fri 11 Dec 9:00 LA, then Mon 14 Dec.
  assert.equal(iso(nextCron('0 9 * * 1-5', at('2026-12-11T17:30:00Z'), LA)), '2026-12-14T17:00:00.000Z');
  // The day is LA's day too: 10 Dec 23:30 in LA is 11 Dec 07:30 UTC; "0 9 * * 5" (Friday) is 11 Dec 9:00 in LA.
  assert.equal(iso(nextCron('0 9 * * 5', at('2026-12-11T07:30:00Z'), LA)), '2026-12-11T17:00:00.000Z');
  // Without a zone: the server's (UTC here), as before.
  assert.equal(iso(nextCron('0 9 * * *', at('2026-12-10T12:00:00Z'))), '2026-12-11T09:00:00.000Z');
  assert.equal(iso(nextCron('0 9 * * *', at('2026-12-10T12:00:00Z'), 'Not/AZone')), '2026-12-11T09:00:00.000Z');
  assert.equal(nextCron('bad', Date.now(), LA), null);

  process.env.TZ = 'Europe/Berlin';
  try {
    assert.equal(iso(nextCron('0 9 * * *', at('2026-12-10T12:00:00Z'), LA)), '2026-12-10T17:00:00.000Z');
    // The server's own zone, without one: 9:00 in Berlin (UTC+1).
    assert.equal(iso(nextCron('0 9 * * *', at('2026-12-10T12:00:00Z'))), '2026-12-11T08:00:00.000Z');
  } finally {
    process.env.TZ = 'UTC';
  }
});

test('*/1 in a day field is still a star, so the other day field alone decides (#2870)', () => {
  // Monday 14 Dec after 9:00: a Monday job waits a week, also when day-of-month is spelled */1.
  assert.equal(iso(nextCron('0 9 */1 * 1', at('2026-12-14T10:00:00Z'), 'UTC')), '2026-12-21T09:00:00.000Z');
  // After the 15th: a monthly job waits for next month, also when day-of-week is spelled */1.
  assert.equal(iso(nextCron('0 9 15 * */1', at('2026-12-16T10:00:00Z'), 'UTC')), '2027-01-15T09:00:00.000Z');
  // Both day fields unrestricted is still daily.
  assert.equal(iso(nextCron('0 9 */1 * */1', at('2026-12-14T10:00:00Z'), 'UTC')), '2026-12-15T09:00:00.000Z');
});

test('a day field that starts with * keeps its own step: both day fields must match (crontab(5))', () => {
  // Odd days that are Mondays: not Tuesday the 15th, but Monday the 21st.
  assert.equal(iso(nextCron('0 9 */2 * 1', at('2026-12-14T10:00:00Z'), 'UTC')), '2026-12-21T09:00:00.000Z');
  // The 1st of a month on a Sunday, Tuesday, Thursday or Saturday: 1 Apr 2027 (a Thursday), not every such weekday.
  assert.equal(iso(nextCron('0 9 1 * */2', at('2026-12-14T10:00:00Z'), 'UTC')), '2027-04-01T09:00:00.000Z');
  // `1-31/2` does not start with *, so it is a restriction and the OR rule stays: odd days or Mondays.
  assert.equal(iso(nextCron('0 9 1-31/2 * 1', at('2026-12-14T10:00:00Z'), 'UTC')), '2026-12-15T09:00:00.000Z');
});

test('across daylight saving time it stays 9:00 in Los Angeles', () => {
  // Spring forward on Sun 14 Mar 2027: 9:00 PST (17:00 UTC) on Saturday, 9:00 PDT (16:00 UTC) on Sunday.
  assert.equal(iso(nextCron('0 9 * * *', at('2027-03-13T08:00:00Z'), LA)), '2027-03-13T17:00:00.000Z');
  assert.equal(iso(nextCron('0 9 * * *', at('2027-03-13T17:00:00Z'), LA)), '2027-03-14T16:00:00.000Z');
  // Fall back on Sun 7 Nov 2027: 9:00 PDT (16:00 UTC) on Saturday, 9:00 PST (17:00 UTC) on Sunday.
  assert.equal(iso(nextCron('0 9 * * *', at('2027-11-06T08:00:00Z'), LA)), '2027-11-06T16:00:00.000Z');
  assert.equal(iso(nextCron('0 9 * * *', at('2027-11-06T16:00:00Z'), LA)), '2027-11-07T17:00:00.000Z');
  // A time the clock skips (2:30 on 14 Mar) runs when it skipped to, 3:30 PDT; once.
  assert.equal(iso(nextCron('30 2 * * *', at('2027-03-14T08:00:00Z'), LA)), '2027-03-14T10:30:00.000Z');
  assert.equal(iso(nextCron('30 2 * * *', at('2027-03-14T10:30:00Z'), LA)), '2027-03-15T09:30:00.000Z');
  // A time the clock shows twice (1:30 on 7 Nov): the first one, and the next run is the next day, not an hour later.
  assert.equal(iso(nextCron('30 1 * * *', at('2027-11-07T07:00:00Z'), LA)), '2027-11-07T08:30:00.000Z');
  assert.equal(iso(nextCron('30 1 * * *', at('2027-11-07T08:34:00Z'), LA)), '2027-11-08T09:30:00.000Z');
  // Berlin too (last Sunday of March): 9:00 CET is 08:00 UTC, 9:00 CEST 07:00 UTC.
  assert.equal(iso(nextCron('0 9 * * *', at('2027-03-27T08:00:00Z'), 'Europe/Berlin')), '2027-03-28T07:00:00.000Z');
});

test('the repeated hour of a fall-back runs nothing twice: interval jobs go on after it, fixed times run once', () => {
  // Los Angeles falls back from 1:59 PDT to 1:00 PST at 09:00 UTC; 2:00 PST is 10:00 UTC.
  assert.equal(iso(nextCron('*/15 * * * *', at('2027-11-07T08:45:00Z'), LA)), '2027-11-07T10:00:00.000Z');
  assert.equal(iso(nextCron('*/15 * * * *', at('2027-11-07T09:00:00Z'), LA)), '2027-11-07T10:00:00.000Z');
  assert.equal(iso(nextCron('0 * * * *', at('2027-11-07T08:00:00Z'), LA)), '2027-11-07T10:00:00.000Z');
  assert.equal(iso(nextCron('30 1 * * *', at('2027-11-07T09:10:00Z'), LA)), '2027-11-08T09:30:00.000Z');
  // Lord Howe falls back only 30 minutes, from 1:59 to 1:30 (+11 to +10:30).
  assert.equal(iso(nextCron('*/15 * * * *', at('2027-04-03T14:45:00Z'), 'Australia/Lord_Howe')), '2027-04-03T15:30:00.000Z');
});

test('a time the clock skipped runs at the jump when planned before it, the next day when planned after it', () => {
  // 14 Mar 2027 in Los Angeles: 2:00 PST jumps to 3:00 PDT at 10:00 UTC.
  assert.equal(iso(nextCron('30 2 * * *', at('2027-03-14T08:00:00Z'), LA)), '2027-03-14T10:30:00.000Z');
  assert.equal(iso(nextCron('30 2 * * *', at('2027-03-14T10:05:00Z'), LA)), '2027-03-15T09:30:00.000Z');
  // Lord Howe skips 2:00–2:29: planned before the jump, the skipped 2:15 runs at 2:45, and the night's 2:40 waits for the
  // next day; planned after the jump, the real 2:40 runs.
  const zone = 'Australia/Lord_Howe';
  assert.equal(iso(nextCron('15,40 2 * * *', at('2027-10-02T15:29:00Z'), zone)), '2027-10-02T15:45:00.000Z');
  assert.equal(iso(nextCron('15,40 2 * * *', at('2027-10-02T15:45:00Z'), zone)), '2027-10-03T15:15:00.000Z');
  assert.equal(iso(nextCron('15,40 2 * * *', at('2027-10-02T15:35:00Z'), zone)), '2027-10-02T15:40:00.000Z');
});

test('the gap check of a cron is the same in any zone', () => {
  assert.equal(checkCron('0 9 * * *', undefined, LA).ok, true);
  assert.equal(checkCron('*/20 * * * *', undefined, LA).ok, false);
  const c = checkCron('0 9 * * *', undefined, LA);
  if (c.ok) assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: LA, hour: 'numeric', hourCycle: 'h23' }).format(c.next), '09');
});

test("a job keeps the app's zone; without one it follows the person's current zone, else the server's", async () => {
  assert.equal(zoneOrNull('america/los_angeles'), LA);
  assert.equal(zoneOrNull('nope'), null);
  saveSettings({ timeZone: null });
  assert.equal(personZone(), null);

  // Made in the app in Los Angeles (Repeat sends `tz`): kept with the job, its next run is 9:00 there.
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  addJob(t.id, { cron: '0 9 * * *', prompt: 'x', tz: LA });
  let job = store.getTask(t.id)!.workflow!.jobs[0];
  assert.equal(job.tz, LA);
  assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: LA, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).format(job.nextRunAt), '09:00');
  assert.ok(store.getEvents(t.id).some((e) => e.kind === 'activity' && /next run .*09:00 \(America\/Los_Angeles\)/.test(e.text)));

  // An older job, without a zone, while the person's zone is not known: the server's (UTC).
  const old = store.createTask({ prompt: 'y', cwd: dir, model: 'opus' });
  addJob(old.id, { cron: '0 9 * * *', prompt: 'y' });
  job = store.getTask(old.id)!.workflow!.jobs[0];
  assert.equal(job.tz, undefined);
  assert.equal(jobZone(old, job), null);
  assert.equal(new Date(job.nextRunAt).getUTCHours(), 9);

  // The person's app reports Los Angeles: the old job follows it at once; the one with its own zone keeps its time.
  const before = store.getTask(t.id)!.workflow!.jobs[0].nextRunAt;
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/time-zone', { timeZone: LA })).status, 200);
  assert.equal(getSettings().timeZone, LA);
  job = store.getTask(old.id)!.workflow!.jobs[0];
  assert.equal(jobZone(old, job), LA);
  assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: LA, hour: 'numeric', hourCycle: 'h23' }).format(job.nextRunAt), '09');
  assert.equal(store.getTask(t.id)!.workflow!.jobs[0].nextRunAt, before);
  assert.equal(replanJobs(null), 0, 'nothing more to move');
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/time-zone', { timeZone: 'Mars/Base' })).status, 400);

  // A job an agent makes now (no app zone in the request) keeps the person's current zone.
  const agent = store.createTask({ prompt: 'z', cwd: dir, model: 'opus' });
  addJob(agent.id, { cron: '0 8 * * 1', prompt: 'z' });
  assert.equal(store.getTask(agent.id)!.workflow!.jobs[0].tz, LA);

  // Edit schedule from an app in Berlin: the new time is Berlin's and the job keeps that zone.
  const jobId = store.getTask(t.id)!.workflow!.jobs[0].id;
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/name-job`, { jobId, cron: '0 7 * * *', tz: 'Europe/Berlin' })).status, 200);
  job = store.getTask(t.id)!.workflow!.jobs[0];
  assert.equal(job.tz, 'Europe/Berlin');
  assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', hour: 'numeric', hourCycle: 'h23' }).format(job.nextRunAt), '07');

  // Undo of an edit (tz: null) restores a job that followed the person's zone instead of keeping a fixed one.
  const oldJobId = store.getTask(old.id)!.workflow!.jobs[0].id;
  const editOld = (cron: string, tz: string | null) => callApi(LOCAL_CTX, 'POST', `/api/tasks/${old.id}/name-job`, { jobId: oldJobId, cron, tz });
  assert.equal((await editOld('0 7 * * *', 'Europe/Berlin')).status, 200);
  assert.equal((await editOld('0 9 * * *', null)).status, 200);
  job = store.getTask(old.id)!.workflow!.jobs[0];
  assert.equal(job.tz, undefined);
  assert.equal(jobZone(old, job), LA);
  assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: LA, hour: 'numeric', hourCycle: 'h23' }).format(job.nextRunAt), '09');
});

test('editing a cron without tz leaves a job following the person’s zone unpinned', async () => {
  saveSettings({ timeZone: null });
  const task = store.createTask({ prompt: 'Follow me', cwd: dir, model: 'opus' });
  addJob(task.id, { cron: '0 9 * * *', prompt: 'Follow me' });
  const jobId = store.getTask(task.id)!.workflow!.jobs[0].id;
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/time-zone', { timeZone: LA })).status, 200);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${task.id}/name-job`, { jobId, cron: '0 7 * * *' })).status, 200);
  assert.equal(store.getTask(task.id)!.workflow!.jobs[0].tz, undefined);
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/time-zone', { timeZone: 'America/New_York' })).status, 200);
  assert.equal(jobZone(store.getTask(task.id)!, store.getTask(task.id)!.workflow!.jobs[0]), 'America/New_York');
  saveSettings({ timeZone: null });
});

test('a paused job without its own zone follows a new zone too, and Resume runs at that time (#1871)', async (t) => {
  let now = at('2026-12-14T08:00:00Z');
  t.mock.method(Date, 'now', () => now);
  saveSettings({ timeZone: null }); // no zone yet: the job keeps none of its own
  const { id } = store.createTask({ prompt: 'Daily', cwd: dir, model: 'opus' });
  addJob(id, { cron: '0 9 * * *', prompt: 'Daily', title: 'Daily' });
  const job = () => store.getTask(id)!.workflow!.jobs[0];
  const post = async (path: string, body: Record<string, unknown>) => assert.equal((await callApi(LOCAL_CTX, 'POST', path, body)).status, 200);
  await post('/api/settings/time-zone', { timeZone: LA });
  assert.equal(iso(job().nextRunAt), '2026-12-14T17:00:00.000Z');
  await post(`/api/tasks/${id}/pause-job`, { jobId: job().id });
  // Moved to New York while paused: 9:00 there, not Los Angeles' old time.
  await post('/api/settings/time-zone', { timeZone: 'America/New_York' });
  assert.equal(iso(job().nextRunAt), '2026-12-14T14:00:00.000Z');
  assert.ok(job().paused);
  now = at('2026-12-14T13:00:00Z');
  await post(`/api/tasks/${id}/resume-job`, { jobId: job().id });
  assert.equal(job().paused, null);
  assert.equal(iso(job().nextRunAt), '2026-12-14T14:00:00.000Z');
  saveSettings({ timeZone: null });
});

test('Repeat: the first run is now, so Scheduled shows it as the last run', () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  addJob(t.id, { cron: '0 9 * * *', prompt: 'x', tz: LA, ranNow: true });
  assert.ok(Math.abs((store.getTask(t.id)!.workflow!.jobs[0].lastRunAt ?? 0) - Date.now()) < 5000);
});

// #1183: the two ways a job is made, with the server in UTC and the person in Los Angeles; Scheduled's "Next" must say
// the time its label says.
const { cronWords } = await import('../web/repeat.ts');
const laTime = (t: number) => new Intl.DateTimeFormat('en-US', { timeZone: LA, hour: 'numeric', minute: '2-digit', hourCycle: 'h23' }).format(t);

test('New task Repeat with the app in Los Angeles: next run 9:00 there, as its label says (#1183)', async () => {
  saveSettings({ timeZone: null }); // only the request's zone counts here
  const r = await callApi(LOCAL_CTX, 'POST', '/api/tasks', { prompt: 'Morning summary', cwd: dir, provider: 'claude', model: 'opus', repeat: { cron: '0 9 * * *' }, tz: LA });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = (r.body as { id: string }).id;
  const job = store.getTask(id)!.workflow!.jobs[0];
  assert.equal(job.tz, LA);
  assert.match(cronWords(job.cron), /9:00/);
  assert.equal(laTime(job.nextRunAt), '09:00');
  assert.notEqual(new Date(job.nextRunAt).getUTCHours(), 9, 'not 9:00 on the server (UTC)');
  assert.ok(job.lastRunAt, 'the first run is now: Scheduled does not say "not run yet"');
});

test("the agent's schedule tool: next run 9:00 in the person's zone (#1183)", async () => {
  saveSettings({ timeZone: LA }); // the person's app reported Los Angeles
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const outcome = { ask: null, done: null };
  const { dreamshiftTools } = await import('./tools.ts');
  const schedule = dreamshiftTools(t.id, () => outcome as never).find((x) => x.name === 'schedule')!;
  const out = (await schedule.handler({ cron: '0 9 * * *', prompt: 'Daily check', title: 'Daily check' })) as { content: { text: string }[] };
  assert.match(out.content[0].text, /^Scheduled\. .*09:00 in America\/Los_Angeles/);
  const job = store.getTask(t.id)!.workflow!.jobs[0];
  assert.equal(job.tz, LA);
  assert.match(cronWords(job.cron), /9:00/);
  assert.equal(laTime(job.nextRunAt), '09:00');
});

test("an agent turn gets the person's zone as TZ (#2864); none without a known zone or in an incognito task", () => {
  saveSettings({ timeZone: LA });
  assert.deepEqual(sessionZoneEnv({ owner: null }), { TZ: LA });
  assert.deepEqual(sessionZoneEnv({ owner: null, incognito: true }), {});
  saveSettings({ timeZone: null });
  assert.deepEqual(sessionZoneEnv({ owner: null }), {});
});

test("schedule tool: the same cron keeps the job's zone, and a job without one still follows the person", async () => {
  const { dreamshiftTools } = await import('./tools.ts');
  const NY = 'America/New_York', BERLIN = 'Europe/Berlin', cron = '0 9 * * *';
  const make = () => {
    const { id } = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
    const tool = dreamshiftTools(id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'schedule')!;
    return { job: () => store.getTask(id)!.workflow!.jobs[0], set: (prompt: string) => tool.handler({ cron, prompt, title: 'R' }) };
  };
  const zone = async (timeZone: string) => assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/time-zone', { timeZone })).status, 200);

  // Made while the person's zone is not known: it has no zone of its own.
  saveSettings({ timeZone: null });
  const follows = make();
  await follows.set('Report');
  await zone(NY);
  const own = make();
  await own.set('Report');
  const { id: ownId, nextRunAt: before } = own.job();

  await zone(BERLIN);
  await own.set('Report and weather');
  await follows.set('Report and weather');
  assert.equal(own.job().id, ownId);
  assert.equal(own.job().prompt, 'Report and weather');
  assert.deepEqual([own.job().tz, follows.job().tz], [NY, undefined]);
  assert.equal(own.job().nextRunAt, before);
  await zone(NY);
  assert.equal(follows.job().nextRunAt, nextCron(cron, Date.now(), NY));
  saveSettings({ timeZone: null });
});

test('timeLabel: a day in another year names its year (a yearly job), in the zone of the person', async () => {
  const { timeLabel } = await import('./cronzone.ts');
  const now = Date.UTC(2026, 11, 18, 10);
  assert.match(timeLabel(Date.UTC(2027, 11, 17, 9), 'UTC', now), /^Fri,? 17 Dec 2027, 09:00$/);
  assert.equal(timeLabel(Date.UTC(2026, 11, 24, 9), 'UTC', now), 'Thu 24 Dec, 09:00');
  // 31 Dec 23:30 UTC is already 1 Jan in Berlin: the year is the one where the person is.
  assert.match(timeLabel(Date.UTC(2026, 11, 31, 23, 30), 'Europe/Berlin', now), /^Fri,? 1 Jan 2027, 00:30$/);
  assert.equal(timeLabel(Date.UTC(2026, 11, 31, 23, 30), 'UTC', now), 'Thu 31 Dec, 23:30');
});

test('zoneForEdit: one rule for a new job and a new time; the app\'s zone wins, null follows the person, none keeps the job\'s own', async () => {
  const BER = 'Europe/Berlin';
  const NY = 'America/New_York';
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/settings/time-zone', { timeZone: NY })).status, 200);
  assert.equal(personZone(null), NY);
  // The app's zone wins, for a new job and for one with its own zone.
  assert.deepEqual(zoneForEdit(null, undefined, BER), { tz: BER, run: BER });
  assert.deepEqual(zoneForEdit(null, { tz: 'Asia/Tokyo' }, BER), { tz: BER, run: BER });
  // null follows the person: the job keeps no zone of its own.
  assert.deepEqual(zoneForEdit(null, { tz: BER }, null), { tz: undefined, run: NY });
  // Nothing (or a zone that does not exist) keeps the job's own; a job from before zones keeps none and follows the person.
  assert.deepEqual(zoneForEdit(null, { tz: BER }, undefined), { tz: BER, run: BER });
  assert.deepEqual(zoneForEdit(null, { tz: BER }, 'Mars/Base'), { tz: BER, run: BER });
  assert.deepEqual(zoneForEdit(null, {}, undefined), { tz: undefined, run: NY });
  // A new job without a zone from the app gets the person's current one.
  assert.deepEqual(zoneForEdit(null, undefined, undefined), { tz: NY, run: NY });
});
