// A Bot's work list (web/worklist.ts, server/worklist.ts): adding, moving and removing items, the limits, the order,
// the text a wake-up reads, and how a routine's last run is told.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyWork, DONE_KEEP, jobLast, OPEN_MAX, sortWork, trimDone, workText, type WorkItem } from './worklist.ts';

const ok = (r: ReturnType<typeof applyWork>) => {
  if ('error' in r) throw new Error(r.error);
  return r;
};

test('a new item needs a title and starts in the backlog', () => {
  assert.match((applyWork([], {}) as { error: string }).error, /needs a title/);
  const r = ok(applyWork([], { title: '  Fix the   suggestions from Jakob ', from: 'Jakob', url: 'https://github.com/o/r/pull/1' }, 1000));
  assert.equal(r.list.length, 1);
  assert.deepEqual(r.item, { id: 'w' + (1000).toString(36), title: 'Fix the suggestions from Jakob', status: 'backlog', from: 'Jakob', url: 'https://github.com/o/r/pull/1', createdAt: 1000, updatedAt: 1000 });
});

test('ids stay unique within the same millisecond', () => {
  const a = ok(applyWork([], { title: 'A' }, 5));
  const b = ok(applyWork(a.list, { title: 'B' }, 5));
  assert.notEqual(a.item!.id, b.item!.id);
});

test('a change touches only the fields given; "" clears; done keeps its first doneAt', () => {
  const a = ok(applyWork([], { title: 'A', note: 'next: tests', from: 'Tim' }, 1));
  const id = a.item!.id;
  const b = ok(applyWork(a.list, { id, status: 'In progress' }, 2));
  assert.equal(b.item!.status, 'doing');
  assert.equal(b.item!.note, 'next: tests');
  assert.equal(b.item!.createdAt, 1);
  const c = ok(applyWork(b.list, { id, status: 'done', note: '' }, 3));
  assert.equal(c.item!.doneAt, 3);
  assert.equal(c.item!.note, undefined);
  assert.equal(c.item!.from, 'Tim');
  const d = ok(applyWork(c.list, { id, note: 'merged' }, 4));
  assert.equal(d.item!.doneAt, 3);
  const e = ok(applyWork(d.list, { id, status: 'todo' }, 5));
  assert.equal(e.item!.status, 'backlog');
  assert.equal(e.item!.doneAt, undefined);
});

test('bad input gets a text the caller can fix', () => {
  const a = ok(applyWork([], { title: 'A' }, 1));
  const id = a.item!.id;
  assert.match((applyWork(a.list, { id: 'nope', status: 'done' }) as { error: string }).error, /No work item/);
  assert.match((applyWork(a.list, { id, status: 'later' }) as { error: string }).error, /status/);
  assert.match((applyWork(a.list, { id, title: '  ' }) as { error: string }).error, /empty/);
  assert.match((applyWork(a.list, { id, url: 'javascript:alert(1)' }) as { error: string }).error, /web link/);
  assert.match((applyWork(a.list, { remove: true }) as { error: string }).error, /which item/);
});

test('remove takes the item out', () => {
  const a = ok(applyWork([], { title: 'A' }, 1));
  const r = ok(applyWork(a.list, { id: a.item!.id, remove: true }));
  assert.equal(r.removed, true);
  assert.deepEqual(r.list, []);
});

test('at most OPEN_MAX open items; done items do not count', () => {
  let list: WorkItem[] = [];
  for (let i = 0; i < OPEN_MAX; i++) list = ok(applyWork(list, { title: `T${i}` }, i)).list;
  assert.match((applyWork(list, { title: 'one more' }, 999) as { error: string }).error, /open items already/);
  assert.equal(ok(applyWork(list, { title: 'shipped', status: 'done' }, 999)).list.length, OPEN_MAX + 1);
  const moved = ok(applyWork(list, { id: list[0].id, status: 'done' }, 1000)).list;
  assert.equal(ok(applyWork(moved, { title: 'now fits' }, 1001)).list.length, OPEN_MAX + 1);
});

test('only the newest DONE_KEEP done items stay', () => {
  const done: WorkItem[] = Array.from({ length: DONE_KEEP + 5 }, (_, i) => ({ id: `d${i}`, title: `D${i}`, status: 'done', createdAt: i, updatedAt: i, doneAt: i }));
  const open: WorkItem = { id: 'o', title: 'O', status: 'backlog', createdAt: 0, updatedAt: 0 };
  const kept = trimDone([open, ...done]);
  assert.equal(kept.length, DONE_KEEP + 1);
  assert.ok(kept.some((w) => w.id === 'o'));
  assert.ok(!kept.some((w) => w.id === 'd0'));
});

test('order: in progress, backlog oldest first, done newest first; the wake-up text lists only open items', () => {
  const list: WorkItem[] = [
    { id: 'd1', title: 'Old done', status: 'done', createdAt: 1, updatedAt: 1, doneAt: 1 },
    { id: 'b2', title: 'Newer wait', status: 'backlog', createdAt: 5, updatedAt: 5 },
    { id: 'd2', title: 'New done', status: 'done', createdAt: 2, updatedAt: 9, doneAt: 9 },
    { id: 'b1', title: 'Old wait', status: 'backlog', createdAt: 2, updatedAt: 2, from: 'Jakob' },
    { id: 'n1', title: 'Doing', status: 'doing', createdAt: 7, updatedAt: 7, note: 'CI runs', url: 'https://x.test/1' },
  ];
  assert.deepEqual(sortWork(list).map((w) => w.id), ['n1', 'b1', 'b2', 'd2', 'd1']);
  assert.equal(workText(list), 'Your work list (open items):\n- [n1] In progress: Doing · CI runs · https://x.test/1\n- [b1] Backlog: Old wait (from Jakob)\n- [b2] Backlog: Newer wait');
  assert.match(workText(undefined), /empty/);
  assert.match(workText([list[0]]), /empty/);
});

test("a routine's last run: quiet, failed or a report, without the marker", () => {
  assert.deepEqual(jobLast('', 7), { at: 7, end: 'quiet', text: '' });
  assert.deepEqual(jobLast('Quiet: no new errors', 7), { at: 7, end: 'quiet', text: 'no new errors' });
  assert.deepEqual(jobLast('Failed: gh is not signed in', 7), { at: 7, end: 'failed', text: 'gh is not signed in' });
  const long = jobLast(`Found 3 new issues.\n${'x'.repeat(300)}`, 7);
  assert.equal(long.end, 'report');
  assert.equal(long.text.length, 160);
  assert.ok(long.text.startsWith('Found 3 new issues. x'));
});

test('applyWork keeps long title, note and from whole at their limits', () => {
  const r = ok(applyWork([], { title: `${'t'.repeat(119)}\u{1F600}tail`, note: `${'n'.repeat(239)}\u{1F600}tail`, from: `${'f'.repeat(39)}\u{1F600}tail` }, 1000));
  assert.equal(r.item?.title, 't'.repeat(119));
  assert.equal(r.item?.note, 'n'.repeat(239));
  assert.equal(r.item?.from, 'f'.repeat(39));
});

test('the last words of a run are cut at 160: a whole emoji, never half of one', () => {
  const last = jobLast(`${'a'.repeat(158)}📅tail`);
  assert.equal(last.text, `${'a'.repeat(158)}…`);
});

test('a routine\'s last words leave out the Quiet or Failed word with its marks', () => {
  assert.deepEqual(jobLast('**Quiet:** no **new** mail.', 1), { at: 1, end: 'quiet', text: 'no **new** mail.' });
  assert.deepEqual(jobLast('**Failed: no login.**', 1), { at: 1, end: 'failed', text: 'no login.' });
  assert.deepEqual(jobLast('Failed: no login.', 1), { at: 1, end: 'failed', text: 'no login.' });
});
