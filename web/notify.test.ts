import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Task } from './api.ts';
import { newInNeedsInput, notifyTeammate, readNotifyPermission } from './notify.ts';

const t = (id: string) => ({ id }) as Task;

test('only tasks that newly land in Needs input count; the first list is remembered, not announced', () => {
  assert.deepEqual(newInNeedsInput([t('a'), t('b')]), []);
  assert.deepEqual(newInNeedsInput([t('a'), t('b')]), []);
  assert.deepEqual(newInNeedsInput([t('a'), t('b'), t('c')]).map((x) => x.id), ['c']);
  assert.deepEqual(newInNeedsInput([t('c')]), []);
  // A task that left and comes back counts again.
  assert.deepEqual(newInNeedsInput([t('c'), t('a')]).map((x) => x.id), ['a']);
});

test('clicking a teammate notification opens that task, like clicking a Needs you notification', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const keys = ['Notification', 'window', 'document'];
  const saved = Object.fromEntries(keys.map((k) => [k, g[k]]));
  const made: { n: { onclick: (() => void) | null } | null } = { n: null };
  class FakeNotification {
    static permission = 'granted';
    onclick: (() => void) | null = null;
    title: string;
    opts: Record<string, unknown>;
    constructor(title: string, opts: Record<string, unknown>) {
      this.title = title;
      this.opts = opts;
      made.n = this;
    }
    close() {}
  }
  g.Notification = FakeNotification;
  g.window = { isSecureContext: true, focus() {} };
  g.document = { hidden: true };
  try {
    const opened: string[] = [];
    assert.equal(notifyTeammate('Alice replied on "Plan"', 't1', (id) => opened.push(id)), true);
    assert.ok(made.n);
    made.n!.onclick?.();
    assert.deepEqual(opened, ['t1']);
  } finally {
    for (const k of keys) if (saved[k] === undefined) delete g[k];
    else g[k] = saved[k];
  }
});

test('re-reading the browser permission updates App when notifications are allowed or blocked', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const keys = ['Notification', 'window'];
  const saved = Object.fromEntries(keys.map((k) => [k, g[k]]));
  g.window = { isSecureContext: true };
  try {
    for (const [permission, state, expected] of [['granted', 'on', true], ['denied', 'off', false], ['default', 'ask', false]] as const) {
      g.Notification = { permission };
      const got: boolean[] = [];
      assert.equal(readNotifyPermission((on) => got.push(on)), state);
      assert.deepEqual(got, [expected]);
    }
  } finally {
    for (const k of keys) if (saved[k] === undefined) delete g[k];
    else g[k] = saved[k];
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
