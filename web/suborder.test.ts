import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byRoom, dropIndex, moveTo, roomOf } from './suborder.ts';

test('moveTo moves one item and clamps', () => {
  assert.deepEqual(moveTo(['a', 'b', 'c'], 0, 2), ['b', 'c', 'a']);
  assert.deepEqual(moveTo(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);
  assert.deepEqual(moveTo(['a', 'b', 'c'], 1, 9), ['a', 'c', 'b']);
  assert.deepEqual(moveTo(['a', 'b', 'c'], 1, -3), ['b', 'a', 'c']);
  const same = ['a', 'b'];
  assert.equal(moveTo(same, 1, 1), same);
  assert.equal(moveTo(same, 5, 0), same);
});

test('dropIndex picks the nearest slot, rows weigh more', () => {
  const row = [
    { x: 0, y: 0, w: 100, h: 30 },
    { x: 110, y: 0, w: 100, h: 30 },
    { x: 0, y: 40, w: 100, h: 30 },
  ];
  assert.equal(dropIndex(row, 10, 15), 0);
  assert.equal(dropIndex(row, 190, 15), 1);
  assert.equal(dropIndex(row, 60, 60), 2);
  assert.equal(dropIndex(row, 90, 50), 2);
});

test('roomOf and byRoom follow server/fallback.ts', () => {
  const now = 1000;
  assert.equal(roomOf([{ pct: 40 }, { pct: 70 }], now), 30);
  assert.equal(roomOf([{ group: 'Gemini', pct: 34 }, { group: 'Gemini', pct: 12 }, { group: 'Claude and GPT', pct: 100 }], now), 66);
  assert.equal(roomOf([{ group: 'Gemini', pct: 100 }, { group: 'Claude and GPT', pct: 100 }], now), 0);
  assert.equal(roomOf([{ pct: 100, resetsAt: 500 }], now), 100);
  assert.equal(roomOf(null, now), null);
  assert.deepEqual(byRoom(['a', 'b', 'c', 'd'], (id) => ({ a: 20, b: null, c: 80, d: 20 })[id] ?? null), ['c', 'a', 'd', 'b']);
});

test('roomOf: a model group whose windows all reset has its full room left, like providerLimit', () => {
  const now = 1000;
  assert.equal(roomOf([{ group: 'Gemini', pct: 100, resetsAt: now - 1 }, { group: 'Claude and GPT', pct: 100, resetsAt: now + 5000 }], now), 100);
});
