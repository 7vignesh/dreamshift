import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Task } from './api.ts';
import { newInNeedsInput, showChat } from './notify.ts';

const t = (id: string) => ({ id }) as Task;

test('only tasks that newly land in Needs input count; the first list is remembered, not announced', () => {
  assert.deepEqual(newInNeedsInput([t('a'), t('b')]), []);
  assert.deepEqual(newInNeedsInput([t('a'), t('b')]), []);
  assert.deepEqual(newInNeedsInput([t('a'), t('b'), t('c')]).map((x) => x.id), ['c']);
  assert.deepEqual(newInNeedsInput([t('c')]), []);
  // A task that left and comes back counts again.
  assert.deepEqual(newInNeedsInput([t('c'), t('a')]).map((x) => x.id), ['a']);
});

test('a notification about a chat opens it on a click (Needs you and a teammate\'s reply alike)', () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { Notification: g.Notification, window: g.window };
  let made: { onclick: (() => void) | null } | null = null;
  g.Notification = class {
    onclick: (() => void) | null = null;
    constructor() {
      made = this;
    }
    close() {}
  };
  g.window = { focus() {} };
  try {
    const opened: string[] = [];
    showChat('Alice replied on "Plan"', {}, 't1', (id) => opened.push(id));
    made!.onclick?.();
    assert.deepEqual(opened, ['t1']);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete g[k];
    else g[k] = v;
  }
});

test('a chat that lands in Needs input because it was stopped is not announced, as server push.ts shouldNotify', () => {
  const stopped = (id: string) => ({ id, pending: 'stopped' }) as Task;
  const done = (id: string) => ({ id, pending: 'done' }) as Task;
  newInNeedsInput([]);
  assert.deepEqual(newInNeedsInput([stopped('s'), done('d')]).map((x) => x.id), ['d']);
  assert.deepEqual(newInNeedsInput([done('d')]), []);
  assert.deepEqual(newInNeedsInput([done('d'), done('s')]).map((x) => x.id), ['s']);
});
