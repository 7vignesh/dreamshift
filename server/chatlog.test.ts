// The WhatsApp chat log: writing, reading by date, search, the new-day rule, the context of a new session, backfill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-chatlog-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

const log = await import('./chatlog.ts');
const store = await import('./store.ts');
const wa = await import('./whatsapp.ts');
const { parseWhen } = await import('./tools.ts');

const at = (s: string) => new Date(s).getTime();

test('append and read: per month, by date range, oldest first, cut lines skipped', () => {
  log.appendChat('ann', { at: at('2026-11-30T10:00'), from: 'person', ref: 1, text: 'Flug nach Lissabon buchen' });
  log.appendChat('ann', { at: at('2026-12-01T09:00'), from: 'agent', ref: 1, text: 'Booked TAP 512, seat 14C.' });
  log.appendChat('ann', { at: at('2026-12-01T09:05'), from: 'person', ref: 2, text: 'Danke! Und das Hotel für Müller?', voice: true });
  log.appendChat('ann', { at: at('2026-12-02T20:00'), from: 'person', text: '   ' });
  fs.appendFileSync(path.join(log.chatDir('ann'), '2026-12.jsonl'), '{"at": 12');
  assert.deepEqual(fs.readdirSync(log.chatDir('ann')).sort(), ['2026-11.jsonl', '2026-12.jsonl']);
  assert.equal(log.readChat('ann').length, 3);
  assert.equal(log.readChat('ann', at('2026-12-01T00:00')).length, 2);
  assert.equal(log.readChat('ann', 0, at('2026-11-30T23:59')).length, 1);
  assert.deepEqual(log.readChat('bob'), []);
});

test('render: who, number, voice; long chats keep the newest', () => {
  const [a, b, c] = log.readChat('ann');
  assert.equal(log.renderEntry(a, 'Ann'), '2026-11-30 10:00 · Ann #1: Flug nach Lissabon buchen');
  assert.equal(log.renderEntry(b, 'Ann'), '2026-12-01 09:00 · You (re #1): Booked TAP 512, seat 14C.');
  assert.match(log.renderEntry(c, 'Ann'), /Ann #2 \(voice\): Danke/);
  const out = log.renderChat([a, b, c], 'Ann', 150);
  assert.match(out, /^\[… 1 older messages/);
  assert.match(out, /Müller\?$/);
});

test('search: all words, either word, accents, sender and dates, context, regex', async () => {
  assert.equal((await log.searchChat('ann', { query: 'lissabon flug' }, 'Ann')).hits, 1);
  assert.equal((await log.searchChat('ann', { query: 'flight|flug' }, 'Ann')).hits, 1);
  assert.equal((await log.searchChat('ann', { query: 'lissabon | flug' }, 'Ann')).hits, 1);
  assert.equal((await log.searchChat('ann', { query: '|' }, 'Ann')).hits, 0);
  assert.equal((await log.searchChat('ann', { query: 'MULLER hotel' }, 'Ann')).hits, 1);
  assert.equal((await log.searchChat('ann', { query: 'tap', from: 'person' }, 'Ann')).hits, 0);
  assert.equal((await log.searchChat('ann', { query: 'tap', from: 'agent' }, 'Ann')).hits, 1);
  assert.equal((await log.searchChat('ann', { query: 'flug', since: at('2026-12-01T00:00') }, 'Ann')).hits, 0);
  const r = await log.searchChat('ann', { query: 'TAP', context: 1 }, 'Ann');
  assert.match(r.text, /  2026-11-30 10:00 · Ann #1/);
  assert.match(r.text, /> 2026-12-01 09:00 · You/);
  assert.equal((await log.searchChat('ann', { query: 'seat \\d+C', regex: true }, 'Ann')).hits, 1);
  assert.equal((await log.searchChat('ann', { query: 'zebra' }, 'Ann')).text, 'No message matches.');
});

test('search: a word with ı is found when typed with i', async () => {
  log.appendChat('ali', { at: at('2026-12-03T10:00'), from: 'person', text: 'Kadıköy ofisinde toplantı' });
  assert.equal((await log.searchChat('ali', { query: 'kadikoy' }, 'Ali')).hits, 1);
});

test('search: a regex runs off the main thread with a time limit, a broken one fails at once', async () => {
  // Nested quantifiers on one long run of a letter: exponential backtracking (seconds to hours). Built at run time,
  // so code scanning does not take the test's own pattern for a slow regex in the product.
  const slow = ['(a+', ')+b'].join('');
  log.appendChat('eve', { at: at('2026-12-05T10:00'), from: 'person', text: 'a'.repeat(40) });
  log.appendChat('eve', { at: at('2026-12-05T10:01'), from: 'person', text: 'aab' });
  let ticks = 0;
  const tick = setInterval(() => ticks++, 20);
  const started = Date.now();
  await assert.rejects(log.searchChat('eve', { query: slow, regex: true }, 'Eve'), /longer than 2 s and was stopped/);
  clearInterval(tick);
  assert.ok(Date.now() - started < 5000, 'stopped near the limit');
  assert.ok(ticks >= 40, `the event loop kept running (${ticks} ticks)`);
  await assert.rejects(log.regexMatches(slow, ['a'.repeat(40)], 200), /longer than 0.2 s/);
  assert.deepEqual(await log.regexMatches(slow, ['aab', 'x']), [true, false]); // default limit: starting the worker can take over 0.2 s on a busy machine
  assert.equal((await log.searchChat('eve', { query: 'a{2}b$', regex: true }, 'Eve')).hits, 1);
  await assert.rejects(log.searchChat('eve', { query: '(', regex: true }, 'Eve'), /Invalid regular expression/);
});

test('dates for the tools: a day, a time, the end of a day, junk refused', () => {
  assert.equal(parseWhen('2026-12-03'), at('2026-12-03T00:00'));
  assert.equal(parseWhen('2026-12-03 18:30'), at('2026-12-03T18:30'));
  assert.equal(parseWhen('2026-12-03', true), at('2026-12-04T00:00') - 1);
  assert.equal(parseWhen('2026-12-03T18:30'), at('2026-12-03T18:30'));
  assert.equal(parseWhen('2026-12-03 9:05'), at('2026-12-03T09:05'));
  assert.equal(parseWhen(undefined), undefined);
  assert.throws(() => parseWhen('yesterday'), /Not a date/);
  // Out-of-range fields roll over inside new Date instead of failing; they are refused too.
  for (const s of ['2026-02-31', '2026-13-01', '2026-12-03 25:10', '2026-12-03 18:60', '0026-12-03']) {
    assert.throws(() => parseWhen(s), /Not a date/, s);
  }
});

test('new session: only on a new chat day (from 04:00) after 4 h quiet', () => {
  assert.equal(log.newDaySession(null, at('2026-12-03T08:00')), false);
  assert.equal(log.newDaySession(at('2026-12-02T22:00'), at('2026-12-03T08:00')), true);
  // late night still belongs to the evening before
  assert.equal(log.newDaySession(at('2026-12-02T21:00'), at('2026-12-03T02:00')), false);
  // a new day, but the chat is still going on
  assert.equal(log.newDaySession(at('2026-12-03T03:30'), at('2026-12-03T05:00')), false);
  // the same day, long quiet: no reset
  assert.equal(log.newDaySession(at('2026-12-03T06:00'), at('2026-12-03T20:00')), false);
});

test('the person\'s zone: times, the chat day and the tools\' dates are on their clock, not the server\'s', () => {
  const IN = 'Asia/Kolkata';
  const ist = (s: string) => Date.parse(`${s}+05:30`);
  assert.equal(log.stamp(ist('2026-12-13T19:00'), IN), '2026-12-13 19:00');
  assert.equal(log.chatDay(ist('2026-12-14T03:59'), IN), '2026-12-13');
  assert.equal(log.newDaySession(ist('2026-12-13T23:00'), ist('2026-12-14T08:00'), IN), true);
  assert.equal(parseWhen('2026-12-13 18:30', false, IN), ist('2026-12-13T18:30'));
  assert.equal(parseWhen('2026-12-13', true, IN), ist('2026-12-14T00:00') - 1);
  assert.equal(parseWhen('2026-12-13', false, 'America/Los_Angeles'), Date.parse('2026-12-13T00:00-08:00'));
});

test("the person's zone: a clock time it skips lands on the time it skipped to", () => {
  const LA = 'America/Los_Angeles';
  assert.equal(parseWhen('2026-03-08 02:30', false, LA), Date.parse('2026-03-08T10:30:00Z'));
  assert.equal(parseWhen('2026-03-08', false, 'America/Havana'), Date.parse('2026-03-08T05:00:00Z'));
});

test('context of a new session: threads (cut), last two days, hint to the tools', () => {
  const home = path.join(dir, 'home-ann');
  fs.mkdirSync(path.join(home, '.claude', 'wa'), { recursive: true });
  let c = log.chatContext('ann', path.join(home, '.claude', 'wa'), 'Ann', 'new', at('2026-12-02T12:00'));
  assert.match(c, /\(none yet\)/);
  assert.match(c, /chat_search/);
  assert.match(c, /Booked TAP 512/);
  assert.doesNotMatch(c, /Lissabon/); // older than two days
  fs.writeFileSync(path.join(home, '.claude', 'wa', 'threads.md'), `- 2026-12-01 hotel for Müller: waiting for dates\n${'x'.repeat(4000)}`);
  c = log.chatContext('ann', path.join(home, '.claude', 'wa'), 'Ann', 'compact', at('2026-12-02T12:00'));
  assert.match(c, /just compacted/);
  assert.match(c, /hotel for Müller/);
  assert.match(c, /keep threads.md under 3000/);
});

test('threads.md cut at 3,000 keeps a whole emoji', () => {
  const d = fs.mkdtempSync(path.join(dir, 'threads-'));
  const head = '- hotel: waiting for dates\n';
  fs.writeFileSync(path.join(d, 'threads.md'), `${head}${'x'.repeat(2999 - head.length)}📅tail`);
  const t = log.readThreads(d);
  assert.match(t, /keep threads.md under 3000/);
  assert.ok(!/[\uD800-\uDBFF]/.test(t), 'no half of a surrogate pair');
});

test('threads.md is read only from inside the home on a shared server', () => {
  const home = path.join(dir, 'home-dan');
  const wa = path.join(home, '.claude', 'wa');
  fs.mkdirSync(wa, { recursive: true });
  const other = path.join(dir, 'someone-else.md');
  fs.writeFileSync(other, 'private of someone else');
  fs.symlinkSync(other, path.join(wa, 'threads.md'));
  assert.equal(log.readThreads(wa, home), '');
  assert.equal(log.readThreads(wa), 'private of someone else', 'single-user (no home given): as before');
  fs.rmSync(path.join(wa, 'threads.md'));
  fs.writeFileSync(path.join(wa, 'threads.md'), '- own thread');
  assert.equal(log.readThreads(wa, home), '- own thread');
});

test('threads.md: a FIFO in its place is not read and never blocks the service', { skip: process.platform === 'win32' }, () => {
  const home = path.join(dir, 'home-eve');
  const wa = path.join(home, '.claude', 'wa');
  fs.mkdirSync(wa, { recursive: true });
  assert.equal(spawnSync('mkfifo', [path.join(wa, 'threads.md')]).status, 0);
  // In a child: a read that blocks would hang this process for good.
  const code = `const log = await import(${JSON.stringify(path.resolve('server/chatlog.ts'))}); console.log(JSON.stringify([log.readThreads(process.argv[1], process.argv[2]), log.readThreads(process.argv[1])]));`;
  const r = spawnSync(process.execPath, ['--import', './server/testenv.ts', '--input-type=module', '-e', code, wa, home], { encoding: 'utf8', timeout: 10_000, env: process.env });
  assert.equal(r.signal, null, 'readThreads came back');
  assert.equal(r.stdout.trim(), '["",""]');
});

test('backfill: the chat tasks\' events once, before what the live log has', () => {
  const t = store.createTask({ prompt: 'hi', model: 'opus', title: 'WhatsApp', cwd: dir, owner: 'cat', channel: 'whatsapp' } as never);
  store.addEvent(t.id, { kind: 'user', text: '[#3] Wann geht mein Zug?', by: 'person', mode: 'continue' } as never);
  store.addEvent(t.id, { kind: 'user', text: 'orchestrator note', by: 'orchestrator', mode: 'continue' } as never);
  store.addEvent(t.id, { kind: 'assistant', text: '[re #3] ICE 597 at 14:10.' } as never);
  store.addEvent(t.id, { kind: 'assistant', text: 'Quiet: nothing new.' } as never);
  store.addEvent(t.id, { kind: 'tool', name: 'mcp__taskdesk__api', summary: 'send', input: JSON.stringify({ method: 'POST', path: '/api/whatsapp/send', body: { text: 'Your train is late.' } }) } as never);
  log.appendChat('cat', { at: Date.now() + 1000, from: 'person', text: 'live message' });
  assert.equal(log.backfill('cat', wa.outgoing), 3);
  assert.equal(log.backfill('cat', wa.outgoing), 0);
  const all = log.readChat('cat');
  assert.deepEqual(
    all.map((e) => [e.from, e.ref ?? null, e.text]),
    [
      ['person', 3, 'Wann geht mein Zug?'],
      ['agent', 3, 'ICE 597 at 14:10.'],
      ['agent', null, 'Your train is late.'],
      ['person', null, 'live message'],
    ],
  );
  assert.equal(log.backfill('nobody', wa.outgoing), 0);
  assert.equal(fs.existsSync(path.join(log.chatDir('nobody'), '.backfilled')), false);
});
