import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISMISSED_KEY, SENT_KEY, countSend, markDismissed } from './star.ts';

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};

test('asks only after more than five messages', () => {
  const s = mem();
  const got = Array.from({ length: 7 }, () => countSend(s));
  assert.deepEqual(got, [false, false, false, false, false, true, true]);
  assert.equal(s.m.get(SENT_KEY), '7');
});

test('never asks again once closed', () => {
  const s = mem();
  for (let i = 0; i < 6; i++) countSend(s);
  markDismissed(s);
  assert.equal(s.m.get(DISMISSED_KEY), '1');
  assert.equal(countSend(s), false);
});

test('storage that throws never asks', () => {
  const bad = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  assert.equal(countSend(bad), false);
});
