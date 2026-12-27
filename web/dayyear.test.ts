import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dateText, otherYear } from './dayyear.ts';

test("a day in another year names its year, this year's does not", () => {
  const now = new Date(2027, 0, 3, 12).getTime();
  const dec = new Date(2026, 11, 20, 9).getTime();
  const jan = new Date(2027, 0, 5, 9).getTime();
  assert.equal(otherYear(dec, now), true);
  assert.equal(otherYear(jan, now), false);
  const opts = { day: 'numeric', month: 'short' } as const;
  assert.equal(dateText(dec, now, opts, 'en-GB'), '20 Dec 2026');
  assert.equal(dateText(jan, now, opts, 'en-GB'), '5 Jan');
  assert.equal(dateText(jan, now, { ...opts, weekday: 'short' }, 'en-GB'), 'Tue 5 Jan');
});
