import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { BLANK_IDLE_MS, blankTab, CAP_IDLE_MS, keepTabs, keepable, LOOSE_IDLE_MS, MAX_KEPT_TABS, maxTabs, openerTask, readKept, TabActivity, TAB_IDLE_MS, tabsToBlank, tabsToClose, tabsToKeep, IDLE_TASK_MS, SCHEDULED_IDLE_MS, type TabTaskKind, taskKindOf, watchTabs } from './browsertabs.ts';
import { chromeBin, withChrome } from './testchrome.ts';
import { until } from './testuntil.ts';

test('only real web pages are kept', () => {
  assert.equal(keepable('https://intranet.example.com/prompt-map'), true);
  assert.equal(keepable('http://localhost:5173/'), true);
  for (const u of ['about:blank', 'chrome://newtab/', 'devtools://devtools/x', 'chrome-extension://abc/popup.html', '', undefined]) assert.equal(keepable(u), false);
});

test('newest last, at most MAX_KEPT_TABS', () => {
  const many = Array.from({ length: MAX_KEPT_TABS + 5 }, (_, i) => ({ url: `https://e.com/${i}`, at: i }));
  const kept = tabsToKeep([{ url: 'about:blank' }, { url: 'https://www.google.com/' }, ...many]);
  assert.equal(kept.length, MAX_KEPT_TABS);
  assert.equal(kept.at(-1)!.url, `https://e.com/${MAX_KEPT_TABS + 4}`);
  assert.equal(kept[0].url, 'https://e.com/5');
});

/** A fake Chrome: a blank start tab; createTarget opens a page. */
function fakeCdp(start: { targetId: string; type: string; url: string }[]) {
  const ev = new EventEmitter();
  let n = 0;
  const created: string[] = [];
  const cdp = {
    on: (e: string, fn: (...a: any[]) => void) => ev.on(e, fn),
    call: async (method: string, params?: any) => {
      if (method === 'Target.getTargets') return { targetInfos: start };
      if (method === 'Target.createTarget') {
        const targetId = `new${++n}`;
        created.push(params.url);
        ev.emit('event', 'Target.targetCreated', { targetInfo: { targetId, type: 'page', url: params.url } });
        return { targetId };
      }
      return {};
    },
  };
  return { cdp: cdp as any, ev, created };
}

test('a fresh Chrome gets the kept tabs back with their task; the list then follows the tabs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tabs-'));
  const file = path.join(dir, 'open-tabs.json');
  fs.writeFileSync(file, JSON.stringify([{ url: 'https://a.example/', task: 't1', at: 1 }, { url: 'about:blank' }, { url: 'https://b.example/x', at: 2 }]));
  const { cdp, ev, created } = fakeCdp([{ targetId: 'blank', type: 'page', url: 'about:blank' }]);
  const claims: [string, string | undefined][] = [];
  const tasks = new Map<string, { task?: string; at?: number }>();
  await keepTabs({
    cdp,
    file,
    taskOf: (id) => tasks.get(id) ?? {},
    claim: (id, k) => {
      claims.push([id, k.task]);
      if (k.task) tasks.set(id, { task: k.task, at: k.at });
    },
    frozen: () => false,
  });
  assert.deepEqual(created, ['https://a.example/', 'https://b.example/x']);
  assert.deepEqual(claims, [['new1', 't1'], ['new2', undefined]]);
  ev.emit('event', 'Target.targetDestroyed', { targetId: 'new2' });
  await until('the kept list to drop the closed tab', () => readKept(file).length === 1);
  assert.deepEqual(readKept(file), [{ url: 'https://a.example/', task: 't1', at: 1 }]);
});

test('a Chrome that already shows pages is left alone; a frozen list is not overwritten', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tabs-'));
  const file = path.join(dir, 'open-tabs.json');
  fs.writeFileSync(file, JSON.stringify([{ url: 'https://a.example/' }]));
  const { cdp, ev, created } = fakeCdp([{ targetId: 'p', type: 'page', url: 'https://running.example/' }]);
  let frozen = false;
  await keepTabs({ cdp, file, taskOf: () => ({}), claim: () => {}, frozen: () => frozen, ignore: (u) => u === 'https://www.google.com/' });
  ev.emit('event', 'Target.targetCreated', { targetInfo: { targetId: 'g', type: 'page', url: 'https://www.google.com/' } });
  assert.deepEqual(created, []);
  await until('the save after start', () => readKept(file)[0]?.url === 'https://running.example/');
  frozen = true;
  ev.emit('event', 'Target.targetDestroyed', { targetId: 'p' });
  await new Promise((r) => setTimeout(r, 1_300));
  // The save right after start wrote the running page; the frozen close did not empty it.
  assert.deepEqual(readKept(file).map((t) => t.url), ['https://running.example/']);
});

test('a save puts the whole list in place in one step: a reader that holds the file from before still reads a whole list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tabs-'));
  const file = path.join(dir, 'open-tabs.json');
  fs.writeFileSync(file, JSON.stringify([{ url: 'https://a.example/' }]));
  // A fresh Chrome reads the list like this (readKept) while the Chrome before it may still save.
  const held = fs.openSync(file, 'r');
  const { cdp } = fakeCdp([{ targetId: 'p', type: 'page', url: 'https://running.example/' }]);
  await keepTabs({ cdp, file, taskOf: () => ({}), claim: () => {}, frozen: () => false });
  await until('the save after start', () => readKept(file)[0]?.url === 'https://running.example/');
  // Written in place, the held file would be the one the save emptied and filled; moved over it, it is the old list, whole.
  assert.deepEqual(JSON.parse(fs.readFileSync(held, 'utf8')), [{ url: 'https://a.example/' }]);
  fs.closeSync(held);
  assert.deepEqual(fs.readdirSync(dir), ['open-tabs.json'], 'nothing left beside it');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("the tabs' last-use times are saved the same way: a reader that holds the file from before still reads the whole old times", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tabs-'));
  const file = path.join(dir, 'tab-activity.json');
  fs.writeFileSync(file, JSON.stringify({ old: 1_000 }));
  const times = (from: fs.PathOrFileDescriptor): Record<string, number> => {
    try {
      return JSON.parse(fs.readFileSync(from, 'utf8'));
    } catch {
      return {};
    }
  };
  // The next start of the service reads the times like this (the constructor) while this one may still save.
  const held = fs.openSync(file, 'r');
  new TabActivity(file).touch('fresh', 2_000);
  await until('the save of the times', () => times(file).fresh === 2_000);
  // Written in place, the held file would be the one the save emptied and filled; moved over it, it is the old times, whole.
  assert.deepEqual(times(held), { old: 1_000 });
  fs.closeSync(held);
  assert.deepEqual(fs.readdirSync(dir), ['tab-activity.json'], 'nothing left beside it');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("tabs of a done task close; a task's unused tabs close after a day, others sooner; a watched tab and the last tab stay", () => {
  const now = 10 * TAB_IDLE_MS;
  const done = (task: string) => task === 'old';
  const tabs = [
    { id: 'a', url: 'https://a.example/', task: 'old', active: now },
    { id: 'b', url: 'https://b.example/', task: 'live', active: now - 1_000 },
    { id: 'c', url: 'https://c.example/', active: now - TAB_IDLE_MS },
    { id: 'd', url: 'https://d.example/', active: now - TAB_IDLE_MS + 60_000 },
    { id: 'e', url: 'https://e.example/', task: 'live', active: now - 2 * TAB_IDLE_MS },
    { id: 'f', url: 'https://f.example/', active: now - 2 * TAB_IDLE_MS },
  ];
  assert.deepEqual(tabsToClose(tabs, { now, taskDone: done, keep: new Set(['f']) }), { close: ['a', 'c', 'd', 'e'], needBlank: false });
  // No task: a page after LOOSE_IDLE_MS, an empty tab (Google's start page too) after BLANK_IDLE_MS.
  const loose = [
    { id: 'p', url: 'https://p.example/', active: now - LOOSE_IDLE_MS + 60_000 },
    { id: 'q', url: 'https://q.example/', active: now - LOOSE_IDLE_MS },
    { id: 'g', url: 'https://www.google.com/', active: now - BLANK_IDLE_MS },
    { id: 'h', url: 'https://www.google.com/', active: now - BLANK_IDLE_MS + 60_000 },
    { id: 's', url: 'https://www.google.com/search?q=x', active: now - BLANK_IDLE_MS },
    { id: 't', url: 'https://www.google.com/', task: 'live', active: now - BLANK_IDLE_MS },
  ];
  assert.deepEqual(tabsToClose(loose, { now, taskDone: done }), { close: ['q', 'g'], needBlank: false });
  // Everything would close: a blank tab stays, else the caller opens one first.
  const all = [
    { id: 'x', url: 'https://x.example/', task: 'old', active: now },
    { id: 'blank', url: 'about:blank', active: 0 },
  ];
  assert.deepEqual(tabsToClose(all, { now, taskDone: done }), { close: ['x'], needBlank: false });
  assert.deepEqual(tabsToClose([all[0]], { now, taskDone: done }), { close: ['x'], needBlank: true });
  assert.deepEqual(tabsToClose([], { now, taskDone: done }), { close: [], needBlank: false });
});

test('unused tabs close by what their task does: busy after a day, a Bot or workflow after six hours, finished or idle after an hour, no task after two', () => {
  const now = 10 * TAB_IDLE_MS;
  const kinds: Record<string, TabTaskKind> = { work: 'busy', bot: 'scheduled', done: 'idle' };
  const taskKind = (t: string) => kinds[t];
  const at = (h: number, plus = 0) => now - h * 3600_000 + plus;
  const tabs = [
    { id: 'busy-23h', url: 'https://a.example/', task: 'work', active: at(23) },
    { id: 'busy-24h', url: 'https://a.example/', task: 'work', active: at(24) },
    { id: 'bot-5h', url: 'https://b.example/', task: 'bot', active: at(6, 60_000) },
    { id: 'bot-6h', url: 'https://b.example/', task: 'bot', active: at(6) },
    { id: 'done-59m', url: 'https://c.example/', task: 'done', active: at(1, 60_000) },
    { id: 'done-1h', url: 'https://c.example/', task: 'done', active: at(1) },
    { id: 'loose-1h', url: 'https://d.example/', active: at(1) },
    { id: 'loose-2h', url: 'https://d.example/', active: at(2) },
  ];
  assert.deepEqual(tabsToClose(tabs, { now, taskDone: () => false, taskKind }).close, ['busy-24h', 'bot-6h', 'done-1h', 'loose-2h']);
  assert.deepEqual([TAB_IDLE_MS, SCHEDULED_IDLE_MS, IDLE_TASK_MS, LOOSE_IDLE_MS], [24, 6, 1, 2].map((h) => h * 3600_000));
  // Without taskKind every task counts as busy (a day), as before.
  assert.deepEqual(tabsToClose(tabs, { now, taskDone: () => false }).close, ['busy-24h', 'loose-2h']);
});

test('what a task does: working, an open card or an open approval is busy; a Bot, a workflow or a reminder scheduled; else idle', () => {
  const now = 1_000_000;
  assert.equal(taskKindOf({ status: 'working' }, false, now), 'busy');
  assert.equal(taskKindOf({ status: 'input', asking: true }, false, now), 'busy', 'an open question card');
  assert.equal(taskKindOf({ status: 'input' }, true, now), 'busy', 'an open approval request (login, card, SMS, protected, Mac guard)');
  assert.equal(taskKindOf({ status: 'input', bot: { job: 'x' } }, false, now), 'scheduled');
  assert.equal(taskKindOf({ status: 'input', workflow: { jobs: [{ paused: null }] } }, false, now), 'scheduled');
  assert.equal(taskKindOf({ status: 'input', workflow: { jobs: [{ paused: 5 }] } }, false, now), 'idle', 'a paused workflow');
  assert.equal(taskKindOf({ status: 'input', remindAt: now + 60_000 }, false, now), 'scheduled', 'waits in Later');
  assert.equal(taskKindOf({ status: 'input', remindAt: now - 60_000 }, false, now), 'idle');
  assert.equal(taskKindOf({ status: 'input' }, false, now), 'idle', 'finished (done card) or idle without a card');
  assert.equal(taskKindOf(undefined, false, now), 'idle');
});

test('over the cap the least recently used tabs of no task or of an idle task close; busy and scheduled tasks\' never', () => {
  const now = 10 * TAB_IDLE_MS;
  const kinds: Record<string, TabTaskKind> = { work: 'busy', card: 'busy', bot: 'scheduled', done: 'idle' };
  const taskKind = (t: string) => kinds[t];
  const min = (m: number) => now - m * 60_000;
  const tabs = [
    { id: 'work', url: 'https://w.example/', task: 'work', active: min(55) },
    { id: 'card', url: 'https://k.example/', task: 'card', active: min(54) },
    { id: 'bot', url: 'https://b.example/', task: 'bot', active: min(53) },
    { id: 'done-a', url: 'https://a.example/', task: 'done', active: min(50) },
    { id: 'loose', url: 'https://l.example/', active: min(40) },
    { id: 'done-b', url: 'https://b2.example/', task: 'done', active: min(30) },
    { id: 'done-new', url: 'https://n.example/', task: 'done', active: min(5) },
    { id: 'watched', url: 'https://v.example/', task: 'done', active: min(52) },
  ];
  const o = { now, taskDone: () => false, taskKind, keep: new Set(['watched']) };
  assert.deepEqual(tabsToClose(tabs, { ...o, max: 6 }).close, ['done-a', 'loose'], 'the oldest idle ones first, down to the cap');
  assert.deepEqual(tabsToClose(tabs, { ...o, max: 2 }).close, ['done-a', 'loose', 'done-b'], 'never a busy, scheduled, watched or recently used tab: more stay open than the cap');
  assert.deepEqual(tabsToClose(tabs, { ...o, max: 0 }).close, [], 'no cap');
  assert.deepEqual(tabsToClose(tabs, { ...o, max: 20 }).close, []);
  assert.ok(CAP_IDLE_MS === 10 * 60_000);
  assert.equal(maxTabs({}), 15);
  assert.equal(maxTabs({ TASKDESK_BROWSER_MAX_TABS: '30' }), 30);
  assert.equal(maxTabs({ TASKDESK_BROWSER_MAX_TABS: 'off' }), 0);
});

test('watchTabs follows use and closes what tabsToClose picks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tabs-'));
  const file = path.join(dir, 'activity.json');
  const now = Date.now();
  // Known from before a service restart: 'old' unused for two days, 'gone' no longer open.
  fs.writeFileSync(file, JSON.stringify({ old: now - 2 * TAB_IDLE_MS, gone: 1 }));
  const { cdp, ev } = fakeCdp([
    { targetId: 'old', type: 'page', url: 'https://old.example/' },
    { targetId: 'mine', type: 'page', url: 'https://mine.example/' },
    { targetId: 'task', type: 'page', url: 'https://task.example/' },
  ]);
  const closed: string[] = [];
  const call = cdp.call;
  cdp.call = async (method: string, params?: any) => {
    if (method === 'Target.closeTarget') {
      closed.push(params.targetId);
      ev.emit('event', 'Target.targetDestroyed', { targetId: params.targetId });
      return {};
    }
    return call(method, params);
  };
  const activity = new TabActivity(file);
  const archived = new Set<string>();
  const { sweep } = await watchTabs({ cdp, activity, taskOf: (id) => (id === 'task' ? 't1' : undefined), taskDone: (t) => archived.has(t), keep: () => [] });
  assert.equal(activity.get('gone'), undefined);
  assert.ok(activity.get('mine')! >= now);
  assert.equal(await sweep(), 1);
  assert.deepEqual(closed, ['old']);
  archived.add('t1');
  assert.equal(await sweep(), 1);
  assert.deepEqual(closed, ['old', 'task']);
  // A new address is use: 'mine' moves on and stays.
  activity.touch('mine', now - 2 * TAB_IDLE_MS);
  ev.emit('event', 'Target.targetInfoChanged', { targetInfo: { targetId: 'mine', type: 'page', url: 'https://mine.example/next' } });
  assert.equal(await sweep(), 0);
});

test('tabs already open when the watcher starts are not reported as newly opened', async () => {
  const { cdp, ev } = fakeCdp([{ targetId: 'existing', type: 'page', url: 'https://a.example/' }]);
  const call = cdp.call;
  // Like Chrome: discovery reports the pages that were already open as targetCreated.
  cdp.call = async (method: string, params?: any) => {
    const r = await call(method, params);
    if (method === 'Target.setDiscoverTargets') ev.emit('event', 'Target.targetCreated', { targetInfo: { targetId: 'existing', type: 'page', url: 'https://a.example/', openerId: 'task-tab' } });
    return r;
  };
  const opened: [string, string | undefined][] = [];
  await watchTabs({ cdp, activity: new TabActivity(null), taskOf: () => undefined, onOpened: (id, op) => opened.push([id, op]), taskDone: () => false, keep: () => [] });
  ev.emit('event', 'Target.targetCreated', { targetInfo: { targetId: 'fresh', type: 'page', url: 'https://b.example/', openerId: 'existing' } });
  assert.deepEqual(opened, [['fresh', 'existing']]);
});

test('a done task\'s tab that stays open (watched, or a running call\'s) goes blank and loses its task (#1185)', async () => {
  const done = (task: string) => task === 'old';
  const tabs = [
    { id: 'watched', url: 'https://old.example/', task: 'old', active: 0 },
    { id: 'free', url: 'https://old.example/2', task: 'old', active: 0 },
    { id: 'live', url: 'https://live.example/', task: 'live', active: 0 },
    { id: 'empty', url: 'about:blank', task: 'old', active: 0 },
  ];
  assert.deepEqual(tabsToBlank(tabs, { taskDone: done, keep: new Set(['watched', 'live', 'empty']) }), ['watched']);
  assert.deepEqual(tabsToBlank(tabs, { taskDone: done }), []);
  // The sweep: the watched tab of the archived task goes to about:blank and is released; it is not closed.
  const { cdp, ev } = fakeCdp([{ targetId: 'watched', type: 'page', url: 'https://old.example/' }]);
  const calls: [string, any][] = [];
  const call = cdp.call;
  cdp.call = async (method: string, params?: any) => {
    calls.push([method, params]);
    if (method === 'Target.attachToTarget') return { sessionId: 's1' };
    if (method === 'Page.navigate') ev.emit('event', 'Target.targetInfoChanged', { targetInfo: { targetId: 'watched', type: 'page', url: params.url } });
    return call(method, params);
  };
  const owner: Record<string, string | undefined> = { watched: 'old' };
  const blanked: string[] = [];
  const { sweep } = await watchTabs({ cdp, activity: new TabActivity(null), taskOf: (id) => owner[id], taskDone: done, keep: () => ['watched'], onBlanked: (id) => (blanked.push(id), (owner[id] = undefined)) });
  assert.equal(await sweep(), 0);
  assert.deepEqual(blanked, ['watched']);
  assert.ok(calls.some(([m, p]) => m === 'Page.navigate' && p.url === 'about:blank'));
  assert.ok(!calls.some(([m]) => m === 'Target.closeTarget'));
  calls.length = 0;
  assert.equal(await sweep(), 0);
  assert.ok(!calls.some(([m]) => m === 'Page.navigate'), 'once only');
});

test('a tab a task\'s page opened belongs to that task (opener chain), also two popups deep; cycles end', () => {
  const opener: Record<string, string> = { popup: 'studio', popup2: 'popup', loopA: 'loopB', loopB: 'loopA' };
  const task: Record<string, string> = { studio: 't1' };
  const of = (id: string) => openerTask(id, (x) => opener[x], (x) => task[x]);
  assert.equal(of('popup'), 't1');
  assert.equal(of('popup2'), 't1');
  assert.equal(of('studio'), undefined, 'its own task is not "opened by"');
  assert.equal(of('loopA'), undefined);
  assert.equal(of('stray'), undefined);
});

test('watchTabs: a window.open popup in a real Chrome reports its opener', { skip: !chromeBin && 'needs Chrome' }, async () => {
  await withChrome([], async ({ cdp, dir }) => {
    const opened: [string, string | undefined][] = [];
    await watchTabs({ cdp, activity: new TabActivity(path.join(dir, 'act.json')), taskOf: () => undefined, onOpened: (id, op) => opened.push([id, op]), taskDone: () => false, keep: () => [] });
    const { targetId: studio } = await cdp.call<{ targetId: string }>('Target.createTarget', { url: 'data:text/html,<title>studio</title>' });
    const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: studio, flatten: true });
    await cdp.call('Runtime.evaluate', { expression: `window.open('data:text/html,<title>verify</title>', 'verify', 'popup'); 1`, userGesture: true }, sessionId);
    for (let i = 0; i < 100 && !opened.some(([, o]) => o === studio); i++) await new Promise((r) => setTimeout(r, 100));
    const popup = opened.find(([, o]) => o === studio);
    assert.ok(popup, JSON.stringify(opened));
    assert.equal(openerTask(popup![0], (x) => (x === popup![0] ? studio : undefined), (x) => (x === studio ? 't1' : undefined)), 't1');
  });
});


test('blankTab: empty pages and Google\'s start page, not a search or another page', () => {
  for (const u of ['about:blank', 'chrome://newtab/', 'https://www.google.com/', 'https://google.com/', 'https://www.google.com/webhp?hl=de', '', undefined]) assert.equal(blankTab(u), true, String(u));
  for (const u of ['https://www.google.com/search?q=x', 'https://www.google.com/?q=x', 'https://accounts.google.com/', 'https://example.com/']) assert.equal(blankTab(u), false, u);
});
