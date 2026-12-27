import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PICKS_PER_REQUEST, ago, batches, dayGroup, enginesFound, folderName, grouped, picksOf, recentKeys, rowsOf } from './sessionpick.ts';
import type { SessionSource } from './api.ts';

const now = Date.parse('2026-12-12T12:00:00Z');
const sources: SessionSource[] = [
  { id: 'here', name: 'This server', computer: false, sessions: [{ engine: 'codex', id: 'c1', cwd: '/home/a/app', title: 'Fix login', at: now - 3600_000 }] },
  { id: 'mac1', name: 'MacBook', computer: true, sessions: [{ engine: 'claude', id: 's1', cwd: '/Users/a/web/', title: 'Landing page', at: now - 60_000 }, { engine: 'antigravity', id: 'g1', cwd: null, title: 'Old', at: now - 10 * 864e5 }] },
];

test('rows are newest first and keyed per source', () => {
  const rows = rowsOf(sources);
  assert.deepEqual(rows.map((r) => r.key), ['mac1/s1', 'here/c1', 'mac1/g1']);
  assert.equal(rows[0].fromName, 'MacBook');
});

test('recent ticks the last three days only', () => {
  const rows = rowsOf(sources);
  assert.deepEqual([...recentKeys(rows, now)], ['mac1/s1', 'here/c1']);
  assert.deepEqual(picksOf(rows, recentKeys(rows, now)), [{ from: 'mac1', engine: 'claude', id: 's1' }, { from: 'here', engine: 'codex', id: 'c1' }]);
});

test('"Bring in all" sends every pick, in requests of at most the server\'s limit', () => {
  const ids = Array.from({ length: 250 }, (_, i) => i);
  assert.deepEqual(batches(ids).map((b) => b.length), [100, 100, 50]);
  assert.deepEqual(batches(ids).flat(), ids);
  assert.equal(PICKS_PER_REQUEST, 100);
  assert.deepEqual(batches([]), []);
});

test('words', () => {
  assert.equal(ago(now - 20_000, now), 'just now');
  assert.equal(ago(now - 3 * 3600_000, now), '3 h ago');
  // The same words as everywhere else (agoText): hours up to two days, then days, from two weeks on the date.
  assert.equal(ago(now - 864e5, now), '24 h ago');
  assert.equal(ago(now - 3 * 864e5, now), '3 days ago');
  assert.equal(folderName('/Users/a/web/'), 'web');
  assert.equal(folderName(null), '');
  assert.equal(enginesFound(rowsOf(sources)), 'Claude Code, Codex and Antigravity');
});

test('a session from another year shows its year, one from this year does not', () => {
  const today = new Date(2026, 11, 18, 12).getTime();
  const lastYear = new Date(2025, 11, 20, 12).getTime();
  const thisYear = new Date(2026, 10, 1, 12).getTime();
  assert.equal(ago(lastYear, today), new Date(lastYear).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }));
  assert.equal(ago(thisYear, today), new Date(thisYear).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }));
});

test('day groups', () => {
  const noon = new Date(2026, 11, 12, 12).getTime();
  assert.equal(dayGroup(noon - 3600_000, noon), 'Today');
  const early = new Date(2026, 11, 12, 2).getTime();
  assert.equal(dayGroup(early - 29 * 3600_000, early), 'This week');
  assert.equal(dayGroup(noon - 864e5, noon), 'Yesterday');
  assert.equal(dayGroup(noon - 4 * 864e5, noon), 'This week');
  assert.equal(dayGroup(noon - 20 * 864e5, noon), 'This month');
  assert.equal(dayGroup(noon - 60 * 864e5, noon), 'Older');
  const g = grouped(rowsOf(sources), now);
  assert.deepEqual(g.map((x) => [x.label, x.rows.length]), [['Today', 2], ['This month', 1]]);
});

test('rounding 23 h 45 min to a day does not make a session from today read yesterday', () => {
  const start = new Date(2026, 11, 13, 0, 5).getTime();
  const late = new Date(2026, 11, 13, 23, 50).getTime();
  assert.equal(dayGroup(start, late), 'Today');
});

test('day groups across 23-hour and 25-hour Sundays', () => {
  const saved = process.env.TZ;
  process.env.TZ = 'Europe/Zurich';
  try {
    const saturday = Date.parse('2026-03-28T23:30:00+01:00');
    const springMonday = Date.parse('2026-03-30T12:00:00+02:00');
    assert.equal(dayGroup(saturday, springMonday), 'This week');
    assert.equal(dayGroup(saturday, Date.parse('2026-04-04T12:00:00+02:00')), 'This month');

    const sunday = Date.parse('2026-10-25T00:30:00+02:00');
    const autumnMonday = Date.parse('2026-10-26T12:00:00+01:00');
    assert.equal(dayGroup(sunday, autumnMonday), 'Yesterday');
    assert.equal(dayGroup(sunday, Date.parse('2026-11-23T12:00:00+01:00')), 'This month');
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test('rows and the engine list follow the UI language', async () => {
  const { setLang } = await import('./i18n.ts');
  setLang('de');
  try {
    assert.equal(ago(now - 20_000, now), 'gerade eben');
    assert.equal(ago(now - 5 * 60_000, now), 'vor 5 Min.');
    assert.equal(ago(now - 3 * 3600_000, now), 'vor 3 h');
    assert.equal(ago(now - 864e5, now), 'vor 24 h');
    assert.equal(ago(now - 3 * 864e5, now), 'vor 3 Tagen');
    assert.equal(ago(now - 20 * 864e5, now), new Date(now - 20 * 864e5).toLocaleDateString('de-DE', { day: 'numeric', month: 'short' }));
    assert.equal(enginesFound(rowsOf(sources)), 'Claude Code, Codex und Antigravity');
  } finally {
    setLang('en');
  }
});
