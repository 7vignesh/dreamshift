import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { UNREAD_FROM, boldRow, isUnread, type Seeable } from './unread.ts';

// Every case of unread.cases.json, the same cases the iPhone (UnreadTests) and Android (UnreadTest) run.
const file = JSON.parse(readFileSync(new URL('./unread.cases.json', import.meta.url), 'utf8')) as { from: number; cases: { name: string; who: string; task: Seeable; unread: boolean }[] };

test('every case of unread.cases.json', () => {
  assert.equal(file.from, UNREAD_FROM);
  assert.ok(file.cases.length >= 10);
  for (const c of file.cases) assert.equal(isUnread(c.task, c.who), c.unread, c.name);
});

const later = UNREAD_FROM + 1000;
test('the open row stays plain while its news shows', () => assert.equal(boldRow({ viewAt: later }, '', true), false));
test('the open row turns bold when the person marks it unread', () => assert.equal(boldRow({ viewAt: 1, seen: { '': -1 } }, '', true), true));
test('other unread rows are bold', () => assert.equal(boldRow({ viewAt: later }, '', false), true));
test('read rows are never bold', () => assert.equal(boldRow({ viewAt: later, seen: { '': later + 1 } }, '', false), false));
