// Bots (bots.ts, docs/bots.md): settings, budget, stats, the wake-up note, and that tick() stops a Bot over budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-bots-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
fs.mkdirSync(process.env.TASKDESK_DATA, { recursive: true });
// A home of its own and no Claude Code: a Bot wake-up must never start a real session on the developer's account
// (resolveClaude would find the one installed in ~/.local/bin or on PATH).
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const bots = await import('./bots.ts');
const store = await import('./store.ts');
const { tick, botSpent, runJobNow } = await import('./runner.ts');

test('botFrom: name and job needed for a new Bot; defaults; a change keeps the rest', () => {
  assert.deepEqual(bots.botFrom({ job: 'x' }, null, 'abcdef12'), { error: 'Give the Bot a name.' });
  assert.ok('error' in bots.botFrom({ name: 'CI Keeper' }, null, 'abcdef12'));
  const b = bots.botFrom({ name: 'CI Keeper!', job: 'Keep master green.' }, null, 'abcdef12', 1000);
  assert.ok(!('error' in b));
  if ('error' in b) return;
  assert.equal(b.budget, 0, 'no company budget unless given');
  assert.equal(b.level, 1);
  assert.equal(b.dir, '~/.taskdesk/bots/ci-keeper-abcdef');
  assert.ok(b.face);
  const c = bots.botFrom({ level: 2, metric: 'green' }, b, 'abcdef12', 2000);
  assert.ok(!('error' in c));
  if ('error' in c) return;
  assert.equal(c.name, 'CI Keeper!');
  assert.equal(c.level, 2);
  assert.deepEqual(c.metric, { text: 'green', at: 2000 });
  assert.equal(c.dir, b.dir, 'the folder stays when the name changes');
  assert.ok('error' in bots.botFrom({ level: 7 }, b, 'abcdef12'));
  assert.ok('error' in bots.botFrom({ budget: -1 }, b, 'abcdef12'));
});

test('company: set, kept on other changes, cleared with ""', () => {
  const b = bots.botFrom({ name: 'Seo', job: 'Rank.', company: '  Acme  ' }, null, 'abcdef12', 1000);
  if ('error' in b) throw new Error(b.error);
  assert.equal(b.company, 'Acme');
  const c = bots.botFrom({ level: 2 }, b, 'abcdef12');
  if ('error' in c) throw new Error(c.error);
  assert.equal(c.company, 'Acme');
  const d = bots.botFrom({ company: '' }, c, 'abcdef12');
  if ('error' in d) throw new Error(d.error);
  assert.equal(d.company, undefined);
  assert.ok('error' in bots.botFrom({ company: 7 }, c, 'abcdef12'));
  // Cut at 40: a whole emoji, never half of one.
  const long = bots.botFrom({ name: 'Long', job: 'j', company: `${'c'.repeat(39)}📅tail` }, null, 'abcdef13');
  if ('error' in long) throw new Error(long.error);
  assert.equal(long.company, 'c'.repeat(39));
});

test('unit: a team path of up to 3 levels, kept on other changes, cleared with ""', () => {
  const b = bots.botFrom({ name: 'Seo', job: 'Rank.', unit: ' Marketing /  Growth  › SEO / extra ' }, null, 'abcdef12', 1000);
  if ('error' in b) throw new Error(b.error);
  assert.equal(b.unit, 'Marketing / Growth / SEO');
  const c = bots.botFrom({ level: 2 }, b, 'abcdef12');
  if ('error' in c) throw new Error(c.error);
  assert.equal(c.unit, 'Marketing / Growth / SEO');
  const d = bots.botFrom({ unit: ' / ' }, c, 'abcdef12');
  if ('error' in d) throw new Error(d.error);
  assert.equal(d.unit, undefined);
  assert.ok('error' in bots.botFrom({ unit: 7 }, c, 'abcdef12'));
  // Each level is cut at 30: a whole emoji, never half of one.
  assert.equal(bots.unitOf(`${'u'.repeat(29)}📅tail / Platform`), `${'u'.repeat(29)} / Platform`);
});

test('botNote: a Bot with a unit knows its team and the other Bots on it', () => {
  const b = bots.botFrom({ name: 'Seo', job: 'Rank.', unit: 'Marketing / Growth' }, null, 'abcdef12', 1000);
  if ('error' in b) throw new Error(b.error);
  const note = bots.botNote({ id: 'abcdef12', title: 'Seo', bot: b }, 'Janik', null, undefined, ['📈 Ads Keeper']);
  assert.match(note, /Your team in the org: Marketing › Growth\. Other Bots on it: 📈 Ads Keeper\./);
  const plain = bots.botFrom({ name: 'Ci', job: 'Green.' }, null, 'abcdef13', 1000);
  if ('error' in plain) throw new Error(plain.error);
  assert.doesNotMatch(bots.botNote({ id: 'abcdef13', title: 'Ci', bot: plain }, 'Janik'), /team in the org/);
});

test('companyLine: the wake-up note says where the Bot works', () => {
  assert.equal(bots.companyLine(undefined), '');
  assert.match(bots.companyLine('Acme'), /You work for: Acme\./);
  assert.match(bots.companyLine('Personal'), /personally/);
});

test('spend: the Bot records company payments; budget is per month; bad input refused', () => {
  const b = bots.botFrom({ name: 'Outbound', job: 'j', budget: 150 }, null, 't1', 1000);
  if ('error' in b) throw new Error(b.error);
  assert.equal(b.budget, 150);
  const now = new Date(2026, 11, 3, 12).getTime();
  const one = bots.botFrom({ spend: { usd: 12.5, what: 'domain acme-mail.com, Namecheap' } }, b, 't1', now);
  if ('error' in one) throw new Error(one.error);
  const two = bots.botFrom({ spend: { usd: 30, what: '5 mailboxes, Google Workspace' } }, one, 't1', now + 1000);
  if ('error' in two) throw new Error(two.error);
  assert.equal(two.spends?.length, 2);
  assert.equal(bots.spentThisMonth(two, now + 2000), 42.5);
  assert.equal(bots.spentThisMonth(two, new Date(2027, 0, 2).getTime()), 0, 'a new month starts at 0');
  assert.match(bots.budgetLine(two, now + 2000), /\$42\.50 of \$150 spent this month, \$107\.50 left/);
  assert.ok('error' in bots.botFrom({ spend: { usd: -1, what: 'x' } }, b, 't1'));
  assert.ok('error' in bots.botFrom({ spend: { usd: 5 } }, b, 't1'));
  const none = bots.botFrom({ name: 'A', job: 'j' }, null, 't2');
  if ('error' in none) throw new Error(none.error);
  assert.equal(none.budget, 0);
  assert.match(bots.budgetLine(none), /every payment is a card first/);
});

test('weekStart is Monday 00:00 local', () => {
  const thu = new Date(2026, 11, 3, 15, 30).getTime();
  assert.equal(new Date(bots.weekStart(thu)).getDay(), 1);
  assert.equal(bots.weekKey(thu), '2026-11-30');
  const mon = new Date(2026, 10, 30, 0, 0).getTime();
  assert.equal(bots.weekStart(mon), mon);
});

test("a Bot's week and month start at midnight where its owner is, not where the server is", () => {
  // Monday 14 Dec 2026 00:30 in Lagos (UTC+1) is still Sunday 23:30 in UTC.
  const lagosMon = Date.parse('2026-12-13T23:30:00Z');
  assert.equal(new Date(bots.weekStart(lagosMon, 'Africa/Lagos')).toISOString(), '2026-12-13T23:00:00.000Z');
  assert.equal(bots.weekKey(lagosMon, 'Africa/Lagos'), '2026-12-14');
  // Sunday 13 Dec 2026 18:00 in Los Angeles is already Monday 02:00 in UTC: still last week there.
  const laSun = Date.parse('2026-12-14T02:00:00Z');
  assert.equal(new Date(bots.weekStart(laSun, 'America/Los_Angeles')).toISOString(), '2026-12-07T08:00:00.000Z');
  assert.equal(bots.weekKey(laSun, 'America/Los_Angeles'), '2026-12-07');
  // 1 Jan 2027 00:30 in Lagos is 31 Dec in UTC: a new month there, so the budget starts at 0.
  const lagosJan = Date.parse('2026-12-31T23:30:00Z');
  assert.equal(new Date(bots.monthStart(lagosJan, 'Africa/Lagos')).toISOString(), '2026-12-31T23:00:00.000Z');
  const b = bots.botFrom({ name: 'Outbound', job: 'j', budget: 100 }, null, 't1', 1000);
  if ('error' in b) throw new Error(b.error);
  const spent = bots.botFrom({ spend: { usd: 40, what: 'domain' } }, b, 't1', Date.parse('2026-12-31T22:00:00Z'));
  if ('error' in spent) throw new Error(spent.error);
  assert.equal(bots.spentThisMonth(spent, lagosJan, 'Africa/Lagos'), 0, 'a new month in Lagos');
  assert.equal(bots.spentThisMonth(spent, lagosJan, 'America/Los_Angeles'), 40, 'still December in Los Angeles');
  // A spring-forward midnight (Havana skips 00:00 to 01:00 on 8 Mar 2026): the week starts when the day does.
  assert.equal(new Date(bots.weekStart(Date.parse('2026-03-09T12:00:00Z'), 'America/Havana')).toISOString(), '2026-03-09T04:00:00.000Z');
});

test('familyOf follows workers of workers; spentOf sums only them', () => {
  const tasks = [{ id: 'bot' }, { id: 'w1', parentTaskId: 'bot' }, { id: 'w2', parentTaskId: 'w1' }, { id: 'other' }];
  const ids = bots.familyOf('bot', tasks);
  assert.deepEqual([...ids].sort(), ['bot', 'w1', 'w2']);
  const row = (task: string) => ({ t: 1, task, k: 'task' as const, m: 'claude-sonnet-4-5', i: 1_000_000, o: 0, cr: 0, cw: 0 });
  const one = bots.spentOf(new Set(['bot']), [row('bot')]);
  assert.ok(one > 0);
  assert.equal(bots.spentOf(ids, [row('bot'), row('w2'), row('other')]), Math.round(one * 2 * 100) / 100);
});

test('shippedOf counts distinct PR links of the last week', () => {
  const ev = (at: number, text: string) => ({ id: String(at), at, kind: 'assistant' as const, text });
  const events = [
    ev(10, 'old https://github.com/acme/app/pull/1'),
    ev(200, 'merged https://github.com/acme/app/pull/2 and https://github.com/acme/app/pull/2'),
    { id: 'd', at: 300, kind: 'done' as const, summary: 'done', links: [{ label: 'PR', url: 'https://github.com/acme/app/pull/3' }] },
  ];
  assert.deepEqual(bots.shippedOf(events, 100), ['https://github.com/acme/app/pull/2', 'https://github.com/acme/app/pull/3']);
});

test('the wake-up note names the folder, the level rule and the status call, and is the same every run', () => {
  const b = bots.botFrom({ name: 'OSS Manager', job: 'Run our open-source repo.', level: 1 }, null, 'task1234');
  if ('error' in b) throw new Error(b.error);
  const a = bots.botNote({ id: 'task1234', title: 'x', bot: b }, 'Alice');
  assert.equal(a, bots.botNote({ id: 'task1234', title: 'x', bot: b }, 'Alice'));
  assert.match(a, /~\/\.taskdesk\/bots\/oss-manager-task12/);
  assert.match(a, /Run our open-source repo\./);
  assert.match(a, /messages to other people are cards/);
  assert.match(a, /POST \/api\/tasks\/task1234\/bot/);
  assert.match(a, /run_input/);
});

test('statsOf: next wake-up, needs you, stuck over budget', () => {
  const now = new Date(2026, 11, 3, 12).getTime();
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b0 = bots.botFrom({ name: 'S', job: 'j', budget: 10 }, null, t.id);
  if ('error' in b0) throw new Error(b0.error);
  const b = bots.botFrom({ spend: { usd: 12, what: 'tool' } }, b0, t.id, now - 1000);
  if ('error' in b) throw new Error(b.error);
  store.updateTask(t.id, { bot: b, asking: true, workflow: { jobs: [{ id: 'j1', cron: '0 9 * * *', prompt: 'x', nextRunAt: now + 5000, lastRunAt: now - 5000 }] } });
  const s = bots.statsOf(store.getTask(t.id)!, [], 2, now);
  assert.equal(s.nextWake, now + 5000);
  assert.equal(s.lastWake, now - 5000);
  assert.equal(s.needsYou, true);
  assert.equal(s.spent, 12);
  assert.equal(s.budgetState, 'over');
  assert.equal(s.aiCost, 2, 'AI use is shown apart');
  assert.equal(s.stuck, null, 'company spend never stops a Bot');
});

test('tick: AI use never stops a Bot; it wakes up with its budget line', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name: 'Busy', job: 'j', budget: 5 }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  store.updateTask(t.id, { status: 'input', pending: 'done', bot: b, workflow: { jobs: [{ id: 'j1', cron: '0 9 * * *', prompt: 'x', nextRunAt: Date.now() - 1000, fresh: true }] } });
  const day = new Date().toISOString().slice(0, 10);
  fs.mkdirSync(path.join(process.env.TASKDESK_DATA!, 'usage'), { recursive: true });
  fs.appendFileSync(path.join(process.env.TASKDESK_DATA!, 'usage', `${day}.jsonl`), JSON.stringify({ t: Date.now() - 60_000, task: t.id, k: 'workflow', m: 'claude-opus-4-1', i: 1_000_000, o: 100_000, cr: 0, cw: 0 }) + '\n');
  assert.ok(botSpent(t.id) > 5);
  tick();
  const after = store.getTask(t.id)!;
  assert.ok(after.freshRun, 'it woke up');
  assert.match(after.freshRun?.input ?? '', /Company budget: \$0\.00 of \$5/);
  assert.equal(store.getEvents(t.id).filter((e) => e.kind === 'ask').length, 0, 'no budget card');
});

test('tick: an AI usage limit skips a due run without advancing lastRunAt', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name: 'Limited', job: 'j', aiLimit: { mode: 'subscription', pct: 1 } }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  const lastRunAt = Date.now() - 86_400_000;
  store.updateTask(t.id, { status: 'input', pending: null, bot: b, workflow: { jobs: [{ id: 'j1', cron: '0 9 * * *', prompt: 'x', nextRunAt: Date.now() - 1000, fresh: true, lastRunAt }] } });
  fs.appendFileSync(path.join(process.env.TASKDESK_DATA!, 'usage', `${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify({ t: Date.now() - 60_000, task: t.id, k: 'workflow', m: 'claude-opus-4-1', i: 1_000_000, o: 100_000, cr: 0, cw: 0 }) + '\n');
  tick();
  assert.equal(store.getTask(t.id)!.workflow!.jobs[0].lastRunAt, lastRunAt);
});

test('botsOn: on by default, off for everyone, or only the people named', () => {
  assert.equal(bots.botsOn('alice', undefined), true);
  assert.equal(bots.botsOn('alice', ''), true);
  assert.equal(bots.botsOn('alice', 'off'), false);
  assert.equal(bots.botsOn(null, 'on'), true);
  assert.equal(bots.botsOn('bob', 'all'), true);
  assert.equal(bots.botsOn('alice', 'alice, carol'), true);
  assert.equal(bots.botsOn('bob', 'alice,carol'), false);
  assert.equal(bots.botsOn(null, 'alice'), false);
});

test('assistantStats: the WhatsApp chat as a read-only Bot (messages this week, routines, link state)', () => {
  const now = new Date(2026, 11, 3, 12).getTime();
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  store.updateTask(t.id, { channel: 'whatsapp', workflow: { jobs: [{ id: 'w1', cron: '30 7 * * *', prompt: 'Morning summary\nmore', nextRunAt: now + 3600_000 }, { id: 'w2', cron: '0 9 * * 1', prompt: 'x', nextRunAt: now + 1, paused: now }, { id: 'w3', cron: '0 8 * * *', prompt: `${'r'.repeat(89)}📅tail`, nextRunAt: now + 7200_000 }] } });
  const chat = [
    { at: now - 10 * 86_400_000, from: 'person' as const },
    { at: now - 3600_000, from: 'person' as const },
    { at: now - 1800_000, from: 'agent' as const },
    { at: now - 60_000, from: 'agent' as const },
  ];
  const s = bots.assistantStats(store.getTask(t.id)!, chat, { linked: true, state: 'connected', number: '+49 ••• 12', allowed: 2, guests: 1 }, 1.5, now);
  assert.equal(s.channel, 'whatsapp');
  assert.equal(s.bot.name, 'Personal Assistant');
  assert.equal(s.wa?.fromYou, 1);
  assert.equal(s.wa?.fromAssistant, 2);
  assert.equal(s.wa?.lastAt, now - 60_000);
  // The third routine's prompt line is cut at 90, keeping a whole emoji.
  assert.deepEqual(s.wa?.routines.map((r) => [r.what, r.paused]), [['Morning summary', false], ['x', true], ['r'.repeat(89), false]]);
  assert.equal(s.nextWake, now + 3600_000, 'a paused routine does not count');
  assert.equal(s.needsYou, false, 'its cards are answered in WhatsApp');
  assert.equal(s.stuck, null);
  assert.match(s.bot.metric?.text ?? '', /3 messages this week · 3 routines/);
  const off = bots.assistantStats(store.getTask(t.id)!, [], { linked: false, state: 'off', number: null, allowed: 0, guests: 0 }, 0, now);
  assert.equal(off.stuck?.why, 'No messenger is linked');
});

test('a fixed Bot keeps only what the person changed: renamed with Telegram linked, it still names Telegram', async () => {
  const { callApi } = await import('./tools.ts');
  const { LOCAL_CTX } = await import('./ctx.ts');
  const { registerChannel } = await import('./channels.ts');
  registerChannel({ id: 'telegram', label: 'Telegram', available: () => true, live: () => true, linked: () => true, format: (md) => md, maxLen: 4000, async send() {} });
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet', channel: 'whatsapp' });
  const shown = () => bots.assistantStats(store.getTask(t.id)!, [], { linked: true, via: ['Telegram'], state: 'off', number: null, allowed: 0, guests: 0 }, 0).bot;
  const job = shown().job;
  assert.match(job, /^Your personal assistant in Telegram:/);
  // Bot settings sends the description it shows along with the new name.
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/bot`, { name: 'Reel', job })).status, 200);
  assert.equal(shown().name, 'Reel');
  assert.equal(shown().job, job);
  const saved = store.getTask(t.id)!.bot!;
  assert.equal(saved.name, 'Reel');
  assert.ok(!('job' in saved) && !('face' in saved), 'no copy of the default in task.bot');
});

test('runJobNow: Run now wakes a Bot at once, skips the gate, keeps the schedule; refuses a busy one', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name: 'Now', job: 'j' }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  const next = Date.now() + 3_600_000;
  store.updateTask(t.id, { status: 'input', pending: 'done', bot: b, workflow: { jobs: [{ id: 'r1', cron: '0 9 * * *', prompt: 'x', nextRunAt: next, gate: 'exit 1', fresh: true }] } });
  assert.equal(runJobNow(t.id, 'nope'), 'No such scheduled run.');
  assert.equal(runJobNow(t.id, 'r1'), null);
  const after = store.getTask(t.id)!;
  assert.ok(after.freshRun, 'it woke up although its gate would skip');
  assert.match(after.freshRun?.input ?? '', /Run now/);
  assert.equal(after.workflow?.jobs[0].nextRunAt, next, 'the schedule stays');
  store.updateTask(t.id, { busy: true });
  assert.match(runJobNow(t.id, 'r1') ?? '', /busy/);
});

test('botFrom: team, manager and notify; botNote tells the agent its team and manager', () => {
  const b = bots.botFrom({ name: 'T', job: 'j', team: ['Janik', 'janik'], manager: 'janik', notify: 'manager' }, null, 'tteam1');
  if ('error' in b) throw new Error(b.error);
  assert.deepEqual(b.team, ['janik']);
  assert.equal(b.manager, 'janik');
  assert.equal(b.notify, undefined, 'manager is the default, not stored');
  const t2 = bots.botFrom({ notify: 'team' }, b, 'tteam1');
  if ('error' in t2) throw new Error(t2.error);
  assert.equal(t2.notify, 'team');
  assert.ok('error' in bots.botFrom({ team: 'janik' }, b, 'tteam1'));
  assert.ok('error' in bots.botFrom({ notify: 'all' }, b, 'tteam1'));
  assert.ok('error' in bots.botFrom({ manager: 'no spaces allowed' }, b, 'tteam1'));
  const note = bots.botNote({ id: 'tteam1', title: 'x', bot: b }, 'Tim', null, { owner: 'Tim', team: ['Janik'], manager: 'Janik' });
  assert.match(note, /Your team: Tim, Janik/);
  assert.match(note, /Your manager is Janik: your cards go to Janik's Needs you/);
  assert.doesNotMatch(bots.botNote({ id: 'tteam1', title: 'x', bot: b }, 'Tim'), /Your team/, 'no team, no team note');
});

test('statsOf: a routine paused by hand is not stuck; one paused after failed runs is', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name: 'P', job: 'j' }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  const job = { id: 'p1', cron: '0 9 * * *', prompt: 'x', nextRunAt: Date.now() + 1000, fresh: true, paused: Date.now() };
  store.updateTask(t.id, { status: 'input', pending: null, bot: b, workflow: { jobs: [job] } });
  assert.equal(bots.statsOf(store.getTask(t.id)!, [], 0).stuck, null);
  store.updateTask(t.id, { workflow: { jobs: [{ ...job, failures: 3 }] } });
  assert.equal(bots.statsOf(store.getTask(t.id)!, [], 0).stuck?.why, 'paused after failed runs');
});

test('statsOf and managerStats: limit waits name the actual reason instead of usage limit', async () => {
  const { managerStats } = await import('./inboxmanager.ts');
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name: 'L', job: 'j' }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  const baseLimit = { status: 'input' as const, pending: 'limit' as const, bot: b, limitNoModel: null, limitRemoved: null, limitLogin: null, limitFailed: null };
  store.updateTask(t.id, { ...baseLimit, limitRemoved: 'openrouter' });
  assert.equal(bots.statsOf(store.getTask(t.id)!, [], 0).stuck?.why, 'no model');
  assert.equal(managerStats(store.getTask(t.id)!, { threads: [], sources: [], managerBatch: [] }, true, 0).stuck?.why, 'no model');

  store.updateTask(t.id, { ...baseLimit, limitNoModel: true });
  assert.equal(bots.statsOf(store.getTask(t.id)!, [], 0).stuck?.why, 'no model');

  store.updateTask(t.id, { ...baseLimit, limitLogin: true });
  assert.equal(bots.statsOf(store.getTask(t.id)!, [], 0).stuck?.why, 'login expired');

  store.updateTask(t.id, { ...baseLimit, limitFailed: 'Claude' });
  assert.equal(bots.statsOf(store.getTask(t.id)!, [], 0).stuck?.why, 'turn failed');

  store.updateTask(t.id, baseLimit);
  assert.equal(bots.statsOf(store.getTask(t.id)!, [], 0).stuck?.why, 'usage limit');
});

test('raisesBudget: agents change everything but raising the budget', () => {
  assert.equal(bots.raisesBudget({ budget: 20 }, { budget: 20 }), false);
  assert.equal(bots.raisesBudget({ budget: 20 }, { budget: 5 }), false);
  assert.equal(bots.raisesBudget({ budget: 20 }, { budget: 21 }), true);
  assert.equal(bots.raisesBudget(null, { budget: 0 }), false);
  assert.equal(bots.raisesBudget(null, { budget: 10 }), true);
});

test('Hire a Bot names the folder botFrom gives the Bot, from its first message on', async () => {
  const { botDirOf } = await import('../web/botdir.ts');
  for (const name of ['CI Keeper!', '  Growth  Bot ', 'Ünïcode Bötchen', 'A very long name for a Bot that goes past forty letters']) {
    const b = bots.botFrom({ name, job: 'x' }, null, 'abcdef12');
    if ('error' in b) throw new Error(b.error);
    assert.equal(botDirOf(name, 'abcdef12'), b.dir, name);
  }
});

test("a Bot's folder keeps accented words whole; a folder already set stays", () => {
  const dirOf = (name: string) => {
    const b = bots.botFrom({ name, job: 'x' }, null, 'abcdef12');
    if ('error' in b) throw new Error(b.error);
    return b.dir;
  };
  assert.equal(dirOf('Müller Bot'), '~/.taskdesk/bots/muller-bot-abcdef');
  assert.equal(dirOf('Déjà Vu'), '~/.taskdesk/bots/deja-vu-abcdef');
  assert.equal(dirOf('Größe Über Ärger'), '~/.taskdesk/bots/grosse-uber-arger-abcdef');
  assert.equal(dirOf('Café Crème'), '~/.taskdesk/bots/cafe-creme-abcdef');
  assert.equal(dirOf('CI Keeper!'), '~/.taskdesk/bots/ci-keeper-abcdef');
  assert.equal(dirOf('Сервер'), '~/.taskdesk/bots/bot-abcdef');
  const old = bots.botFrom({ name: 'Müller Bot', job: 'x' }, null, 'abcdef12');
  if ('error' in old) throw new Error(old.error);
  const renamed = bots.botFrom({ name: 'Größe' }, { ...old, dir: '~/.taskdesk/bots/mu-ller-bot-abcdef' }, 'abcdef12');
  if ('error' in renamed) throw new Error(renamed.error);
  assert.equal(renamed.dir, '~/.taskdesk/bots/mu-ller-bot-abcdef', 'an existing Bot keeps its folder');
});

test('Hire a Bot in words: its agent drafts the Bot, makes the task a Bot at once and settles how it runs in one card', async () => {
  const { builderPrompt } = await import('../web/botdir.ts');
  const p = builderPrompt('abcdef12', 'Watch our Stripe payouts\nand tell me when one fails', ['Acme'], undefined);
  assert.match(p, /> Watch our Stripe payouts\n> and tell me when one fails/);
  assert.match(p, /POST \/api\/tasks\/abcdef12\/bot with \{"name", "face", "job", "level", "budget", "company", "unit"\}/);
  assert.match(p, /mine: Acme/);
  assert.match(p, /Post one ask_user card proposing:/);
  assert.match(p, /concrete steps you can execute/);
  assert.match(p, /measurable outcome\/KPI/);
  assert.match(p, /Schedule your wake-ups with the schedule tool: the rhythm you chose/);
  assert.doesNotMatch(p, /template/);
  const t = builderPrompt('abcdef12', 'Keep CI green', [], { name: 'CI Keeper', face: '🟢', job: 'Keep the trunk green.', wake: 'every 3 hours', budget: 0, level: 2 });
  assert.match(t, /template "CI Keeper" \(face `🟢`; its usual setup: wakes up every 3 hours, level 2/);
  // A voice message (its transcript comes at the end of the message), with or without typed words.
  const v = builderPrompt('abcdef12', '', [], undefined, [], true);
  assert.match(v, /I said it in my voice message: its transcript is at the end of this message/);
  assert.doesNotMatch(v, /^> /m);
  assert.match(builderPrompt('abcdef12', 'Keep CI green', [], undefined, [], true), /> Keep CI green\n\nMore in my voice message/);
  // The settings set in Hire a Bot are kept as they are; empty ones the agent drafts.
  const c = builderPrompt('abcdef12', 'Keep CI green', [], undefined, [], false, { name: 'CI Keeper', wake: 'every 3 hours', level: 2, budget: 0 });
  assert.match(c, /I already set: name "CI Keeper", wakes up every 3 hours, level 2 \(act safely\), \$0 a month for company spend\. Use these exactly; draft only the rest\./);
  assert.doesNotMatch(builderPrompt('abcdef12', 'Keep CI green', [], undefined, [], false, {}), /I already set/);
});

test('a dedicated goal wake-up reserves one attempt before dispatch and ordinary edits keep the allowance', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name: 'Builds', job: 'Keep builds fast' }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  b.goal = {id:'goal1', metric:'Duration', unit:'min', source:'CI', direction:'down', target:5, tracking:true, remaining:3, paused:false, readings:[{at:Date.now(),value:13}]};
  const nextRunAt = Date.now()+3600000;
  const job = { id: 'goal1', cron: '0 9 * * *', prompt: 'Measure', nextRunAt, fresh: true };
  store.updateTask(t.id, { status: 'input', bot: b, workflow: { jobs: [{ ...job, paused: Date.now() }] } });
  assert.match(runJobNow(t.id, 'goal1') ?? '', /Resume goal checks/);
  assert.equal(store.getTask(t.id)?.bot?.goal?.remaining, 3);
  store.updateTask(t.id, { workflow: { jobs: [job] } });
  assert.equal(runJobNow(t.id,'goal1'), null);
  const updated = bots.botFrom({ metric:'In progress' },store.getTask(t.id)!.bot,t.id);
  if ('error' in updated) throw new Error(updated.error);
  assert.equal(updated.goal?.remaining,2);
});

test('automatic Bot faces default to onboarding mint while respecting explicit choices', () => {
  const used = ['g:smile::banker', 'g:builder', 'g:inbox:orange'];
  const body = { name: 'Ledger', job: 'Check invoices' };
  const b = bots.botFrom(body, null, 'abcdef12', 1000, used);
  assert.ok(!('error' in b));
  assert.equal(b.face, 'g:smile');
  assert.equal(bots.automaticFace('Pull requests', []), 'g:smile');
  assert.equal(bots.automaticFace('Clinic', []), 'g:smile');
  const chosen = bots.botFrom({ ...body, face: 'g:inbox:orange' }, null, 'abcdef12', 1000, used);
  assert.ok(!('error' in chosen));
  assert.equal(chosen.face, 'g:inbox:orange');
});

test('optional AI usage limit (% of subscription or $ actual spend) validates and detects near/over states', () => {
  const base = bots.botFrom({ name: 'Watch', job: 'Check logs' }, null, 'bot-ai-1', 1000);
  assert.ok(!('error' in base));
  assert.equal(base.aiLimit, undefined);
  const sub = bots.botFrom({ aiLimit: { mode: 'subscription', pct: 25 } }, base, 'bot-ai-1', 1000);
  assert.ok(!('error' in sub));
  assert.deepEqual(sub.aiLimit, { mode: 'subscription', pct: 25 });
  const spend = bots.botFrom({ aiLimit: { mode: 'spend', usd: 15.5 } }, sub, 'bot-ai-1', 1000);
  assert.ok(!('error' in spend));
  assert.deepEqual(spend.aiLimit, { mode: 'spend', usd: 15.5 });
  const cleared = bots.botFrom({ aiLimit: null }, spend, 'bot-ai-1', 1000);
  assert.ok(!('error' in cleared));
  assert.equal(cleared.aiLimit, undefined);
  assert.ok('error' in bots.botFrom({ aiLimit: { mode: 'subscription', pct: 0 } }, base, 'bot-ai-1', 1000));
  assert.ok('error' in bots.botFrom({ aiLimit: { mode: 'subscription', pct: 101 } }, base, 'bot-ai-1', 1000));
  assert.ok('error' in bots.botFrom({ aiLimit: { mode: 'spend', usd: 0 } }, base, 'bot-ai-1', 1000));
  assert.ok('error' in bots.botFrom({ aiLimit: 'extreme' }, base, 'bot-ai-1', 1000));

  // Subscription % attributes the owner's live weekly plan % by the Bot's share of subscription work.
  const ledger = [
    { t: 1000, task: 'bot-ai-1', k: 'workflow' as const, m: 'claude-sonnet-4-6', i: 1_000_000, o: 200_000, cr: 0, cw: 0 },
    { t: 1100, task: 'other-chat', k: 'task' as const, m: 'claude-sonnet-4-6', i: 1_000_000, o: 200_000, cr: 0, cw: 0 },
    { t: 1200, task: 'bot-ai-1', k: 'workflow' as const, v: 'anthropic', m: 'claude-sonnet-4-6', i: 1_000_000, o: 200_000, cr: 0, cw: 0 },
  ];
  const subPct = bots.subscriptionPctOf(new Set(['bot-ai-1']), ledger, { planPct: { claude: 40 } });
  assert.equal(subPct, 20);

  // Actual $ spend counts only pay-per-use rows (`paidOf`), ignoring subscription calls.
  const paid = bots.paidSpentOf(new Set(['bot-ai-1']), ledger);
  assert.ok(paid > 0);
  const subOnlyPaid = bots.paidSpentOf(new Set(['other-chat']), ledger);
  assert.equal(subOnlyPaid, 0);

  assert.equal(bots.aiLimitState(undefined, { subPct: 90, paidUsd: 90 }), 'ok');
  assert.equal(bots.aiLimitState({ mode: 'subscription', pct: 25 }, { subPct: 19, paidUsd: 99 }), 'ok');
  assert.equal(bots.aiLimitState({ mode: 'subscription', pct: 25 }, { subPct: 20, paidUsd: 0 }), 'near');
  assert.equal(bots.aiLimitState({ mode: 'subscription', pct: 25 }, { subPct: 25, paidUsd: 0 }), 'over');
  assert.equal(bots.aiLimitState({ mode: 'spend', usd: 25 }, { subPct: 99, paidUsd: 19 }), 'ok');
  assert.equal(bots.aiLimitState({ mode: 'spend', usd: 25 }, { subPct: 0, paidUsd: 20 }), 'near');
  assert.equal(bots.aiLimitState({ mode: 'spend', usd: 25 }, { subPct: 0, paidUsd: 25 }), 'over');
});

test('managerStats: the Inbox manager reports its own monthly budget and spend', async () => {
  const { managerStats } = await import('./inboxmanager.ts');
  const now = Date.now();
  const bot = { name: 'Inbox manager', face: 'g:smile', job: 'Sort mail', budget: 10, level: 1, dir: '', since: now - 1000, spends: [{ at: now, usd: 25, what: 'api' }] };
  const t = { id: 'manager', title: 'Inbox manager', createdAt: now - 1000, updatedAt: now, status: 'input', bot } as never;
  const stats = managerStats(t, { threads: [], sources: [], managerBatch: {} } as never, true, 0, now);
  assert.equal(stats.spent, 25);
  assert.equal(stats.budget, 10);
  assert.equal(stats.budgetState, 'over');
});

test('GET /api/bots: editing a fixed Bot keeps one row', async () => {
  const { callApi } = await import('./tools.ts');
  const { LOCAL_CTX } = await import('./ctx.ts');
  const chat = store.createTask({ prompt: 'whatsapp', cwd: dir, model: 'm', channel: 'whatsapp', title: 'Personal Assistant' });
  fs.mkdirSync(path.join(process.env.TASKDESK_DATA!, 'assistant'), { recursive: true });
  fs.writeFileSync(path.join(process.env.TASKDESK_DATA!, 'assistant', 'local.json'), JSON.stringify({ taskId: chat.id, via: 'whatsapp' }));
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${chat.id}/bot`, { aiLimit: { mode: 'spend', usd: 25 } });
  const rows = (await callApi(LOCAL_CTX, 'GET', '/api/bots')).body as { id: string }[];
  assert.equal(rows.filter((b) => b.id === chat.id).length, 1);
});

test('subscriptionPctFrom: an unpriced Bot still counts its share of the plan by tokens', () => {
  const owner = new Map([['claude', { cost: 10, tok: 100 }]]);
  // A Bot whose model has no list price (cost 0) but whose tokens are real: its share comes from the tokens.
  const unpriced = new Map([['bot1', new Map([['claude', { cost: 0, tok: 90 }]])]]);
  assert.equal(bots.subscriptionPctFrom(new Set(['bot1']), { owner, byTask: unpriced }, { claude: 50 }), 45);
  // With a list price, the cost share stays the one used.
  const priced = new Map([['bot1', new Map([['claude', { cost: 5, tok: 90 }]])]]);
  assert.equal(bots.subscriptionPctFrom(new Set(['bot1']), { owner, byTask: priced }, { claude: 50 }), 25);
});

test('botFrom: a name, job or face cut at its limit keeps a whole emoji', () => {
  const b = bots.botFrom({ name: `${'a'.repeat(39)}📅`, job: `${'j'.repeat(599)}📅`, face: `${'f'.repeat(39)}📅` }, null, 'abcdef12', 1000);
  if ('error' in b) throw new Error(b.error);
  assert.equal(b.name, 'a'.repeat(39));
  assert.equal(b.job, 'j'.repeat(599));
  assert.equal(b.face, 'f'.repeat(39));
});
