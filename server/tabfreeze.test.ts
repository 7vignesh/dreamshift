// Freezing idle tabs (tabfreeze.ts) and the mux's thaw before any message reaches a frozen tab (cdpmux.ts): the rules,
// the mux with a fake Chrome, and a real Chrome in a window on Xvfb, as the server browser runs (skipped without
// Chrome or Xvfb).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { CdpCaller, CdpMux as CdpMuxT } from './cdpmux.ts';
import type { ServerBrowser as ServerBrowserT } from './browser.ts';
import { until } from './testuntil.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tabfreeze-test-'));
process.env.TASKDESK_DATA = path.join(TMP, 'data');
const { CdpMux, NO_THAW } = await import('./cdpmux.ts');
const { ServerBrowser, findChrome } = await import('./browser.ts');
const { TabFreezer, freezeIdleMs, tabsToFreeze } = await import('./tabfreeze.ts');

const BIN = findChrome();
const have = (b: string) => (process.env.PATH ?? '').split(':').some((d) => d && fs.existsSync(path.join(d, b)));
const skip = !BIN ? 'no Chrome or Chromium on this machine' : !have('Xvfb') ? 'no Xvfb on this machine' : false;
let browser: ServerBrowserT | null = null;
let xvfb: ChildProcess | null = null;

// A page that counts while it runs (a frozen page stops counting) and counts its animation frames (only a visible,
// running page gets them). /frame has a same-site iframe.
const PAGE = `<!doctype html><title>count</title><script>window.n = 0; setInterval(() => n++, 20); window.raf = 0; (function f() { raf++; requestAnimationFrame(f); })();</script>`;
const site = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(req.url?.startsWith('/frame') ? `${PAGE}<iframe src="/inner"></iframe>` : PAGE));

after(async () => {
  await browser?.stop();
  xvfb?.kill('SIGKILL');
  site.closeAllConnections();
  site.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
test('freeze after: 5 minutes by default, 0 or off never, minutes as given', () => {
  assert.equal(freezeIdleMs({}), 5 * 60_000);
  assert.equal(freezeIdleMs({ TASKDESK_TAB_FREEZE_MIN: 'off' }), 0);
  assert.equal(freezeIdleMs({ TASKDESK_TAB_FREEZE_MIN: '0' }), 0);
  assert.equal(freezeIdleMs({ TASKDESK_TAB_FREEZE_MIN: '0.0' }), 0);
  assert.equal(freezeIdleMs({ TASKDESK_TAB_FREEZE_MIN: '00' }), 0);
  assert.equal(freezeIdleMs({ TASKDESK_TAB_FREEZE_MIN: '2' }), 2 * 60_000);
  assert.equal(freezeIdleMs({ TASKDESK_TAB_FREEZE_MIN: 'soon' }), 5 * 60_000);
});

test('which tabs freeze: idle web pages only; never a kept, busy, frozen or blank one', () => {
  const now = 1_000_000;
  const tabs = [
    { id: 'idle', url: 'https://a.example/', lastUse: now - 400_000 },
    { id: 'recent', url: 'https://b.example/', lastUse: now - 10_000 },
    { id: 'watched', url: 'https://c.example/', lastUse: now - 400_000 },
    { id: 'busy', url: 'https://d.example/', lastUse: now - 400_000 },
    { id: 'frozen', url: 'https://e.example/', lastUse: now - 400_000 },
    { id: 'blank', url: 'about:blank', lastUse: now - 400_000 },
  ];
  const got = tabsToFreeze(tabs, { now, idleMs: 300_000, keep: new Set(['watched']), frozen: (id) => id === 'frozen', busy: (id) => id === 'busy' });
  assert.deepEqual(got, ['idle']);
  assert.deepEqual(tabsToFreeze(tabs, { now, idleMs: 0, keep: new Set(), frozen: () => false, busy: () => false }), [], 'off: none');
});

class FakeChrome extends EventEmitter {
  sent: { method: string; sessionId?: string }[] = [];
  /** How long Chrome takes to apply a tab switch after it answered (Infinity: never); until then the tab reads hidden. */
  applyMs = 0;
  shown: string | null = null;
  switches: string[] = [];
  /** Switches that came while one before was not applied yet. */
  early = 0;
  private applying = 0;
  send(s: string) {
    const m = JSON.parse(s) as { id: number; method: string; sessionId?: string; params?: { targetId?: string; frameId?: string; contextId?: number } };
    this.sent.push({ method: m.method, sessionId: m.sessionId });
    const p = m.params;
    const tab = p?.targetId ?? p?.frameId ?? (m.sessionId?.startsWith('s-') ? m.sessionId.slice(2) : undefined);
    const reply = (body: object) => setImmediate(() => this.emit('message', JSON.stringify({ id: m.id, ...body, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })));
    if (m.method === 'Target.activateTarget' && p?.targetId) this.activate(p.targetId);
    const result = m.method === 'Target.getTargets' ? { targetInfos: ['tab-a', 'tab-b'].map((targetId) => ({ targetId, type: 'page' })) } : m.method === 'Browser.getWindowForTarget' ? { windowId: 1 } : m.method === 'Target.attachToBrowserTarget' ? { sessionId: `browser-${this.sent.length}` } : m.method === 'Target.attachToTarget' ? { sessionId: `s-${p?.targetId}` } : m.method === 'Page.createIsolatedWorld' ? { executionContextId: 1 } : m.method === 'Runtime.evaluate' && p?.contextId !== undefined ? { result: { value: this.shown === tab ? 'visible' : 'hidden' } } : {};
    reply({ result });
  }
  private activate(targetId: string) {
    this.switches.push(targetId);
    if (this.applying > 0) this.early++;
    if (this.applyMs === 0) this.shown = targetId;
    else if (Number.isFinite(this.applyMs)) {
      this.applying++;
      setTimeout(() => {
        this.applying--;
        this.shown = targetId;
      }, this.applyMs);
    }
  }
}

test('the mux: a message for a frozen tab waits for the thaw, the order stays, other tabs and the freezer go at once', async () => {
  const chrome = new FakeChrome();
  const mux = new CdpMux(chrome);
  const agent = await mux.addClient('agent', () => {});
  const freezer = await mux.addClient('internal', () => {});
  freezer.exempt = true;
  const attach = (c: typeof agent, targetId: string) => c.send(JSON.stringify({ id: 100, method: 'Target.attachToTarget', params: { targetId, flatten: true } }));
  attach(agent, 'tab-a');
  attach(agent, 'tab-b');
  await until('the agent holds a session of both tabs', () => agent.sessions.has('s-tab-a') && agent.sessions.has('s-tab-b'));
  freezer.sessions.add('s-f');
  mux.targets.set('s-f', 'tab-a');
  let thawed = false;
  let release: () => void = () => {};
  mux.markFrozen('tab-a', () => new Promise<void>((r) => (release = () => ((thawed = true), r()))));
  const before = chrome.sent.length;
  const sent = () => chrome.sent.slice(before).map((s) => `${s.method}@${s.sessionId}`);
  agent.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {}, sessionId: 's-tab-a' }));
  agent.send(JSON.stringify({ id: 2, method: 'Page.navigate', params: {}, sessionId: 's-tab-b' }));
  freezer.send(JSON.stringify({ id: 3, method: 'Page.setWebLifecycleState', params: { state: 'active' }, sessionId: 's-f' }));
  // a frame of tab-a, attached under its session, belongs to tab-a too
  chrome.emit('message', JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 's-tab-a', params: { sessionId: 's-frame', targetInfo: { targetId: 'frame-1', type: 'iframe' } } }));
  assert.equal(mux.tabOf('s-frame'), 'tab-a');
  await sleep(20); // allow: the agent's calls must still wait here; the freezer's went out as it was sent
  assert.deepEqual(sent(), ['Page.setWebLifecycleState@s-f'], 'the agent waits for the thaw (also its call on another tab, to keep its order); the freezer does not');
  assert.ok(mux.isFrozen('tab-a'));
  release();
  await until("the agent's two calls reached Chrome", () => sent().length >= 3);
  assert.ok(thawed);
  assert.equal(mux.isFrozen('tab-a'), false);
  assert.deepEqual(sent().slice(1), ['Runtime.evaluate@s-tab-a', 'Page.navigate@s-tab-b'], 'then in order');
  assert.ok((mux.lastUse.get('tab-a') ?? 0) > 0 && (mux.lastUse.get('tab-b') ?? 0) > 0);
  // a browser-level call that names the tab thaws it too
  let again = false;
  mux.markFrozen('tab-b', async () => void (again = true));
  agent.send(JSON.stringify({ id: 4, method: 'Target.activateTarget', params: { targetId: 'tab-b' } }));
  // The mux shows the thawed tab once more first (redraw), then sends the agent's own call.
  await until("the agent's switch reached Chrome", () => sent().at(-1) === `Target.activateTarget@${agent.browserSession}`, 10_000, { detail: () => sent().join(', ') });
  assert.ok(again);
});


test("the mux: an agent's setup on attach (Page.enable, getFrameTree, ...) neither waits for nor thaws a frozen tab", async () => {
  const chrome = new FakeChrome();
  const mux = new CdpMux(chrome);
  const agent = await mux.addClient('agent', () => {});
  agent.send(JSON.stringify({ id: 100, method: 'Target.attachToTarget', params: { targetId: 'tab-a', flatten: true } }));
  await sleep(20);
  let thawed = 0;
  mux.markFrozen('tab-a', async () => void thawed++);
  const used = mux.lastUse.get('tab-a');
  for (const [i, method] of ['Page.enable', 'Page.getFrameTree', 'Runtime.enable', 'Network.enable', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger', 'Page.addScriptToEvaluateOnNewDocument'].entries())
    agent.send(JSON.stringify({ id: i + 1, method, params: {}, sessionId: 's-tab-a' }));
  await sleep(20);
  assert.equal(thawed, 0);
  assert.ok(mux.isFrozen('tab-a'));
  assert.equal(mux.lastUse.get('tab-a'), used, 'setup is not use');
  for (const m of ['Runtime.evaluate', 'Input.dispatchMouseEvent', 'Page.navigate', 'Page.captureScreenshot', 'CSS.enable', 'DOM.getDocument', 'Target.activateTarget', 'Target.closeTarget']) assert.equal(NO_THAW.test(m), false, m);
  agent.send(JSON.stringify({ id: 50, method: 'Runtime.evaluate', params: {}, sessionId: 's-tab-a' }));
  await sleep(20);
  assert.equal(thawed, 1);
});

test('the mux: a tab thawed in the background is shown once more before a client first brings it to the front', async () => {
  const chrome = new FakeChrome();
  const mux = new CdpMux(chrome);
  const view = await mux.caller('view');
  mux.markFrozen('tab-a', async () => {});
  await view.cdp.call('Runtime.evaluate', {}, (await view.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: 'tab-a', flatten: true })).sessionId);
  const before = chrome.sent.length;
  const activations = () => chrome.sent.slice(before).filter((s) => s.method === 'Target.activateTarget').length;
  await view.cdp.call('Target.activateTarget', { targetId: 'tab-a' });
  const sent = chrome.sent.slice(before).map((s) => s.method);
  assert.deepEqual(sent.filter((x) => x === 'Target.activateTarget'), ['Target.activateTarget', 'Target.activateTarget', 'Target.activateTarget'], 'a, another tab, then the client\'s own');
  assert.ok(sent.indexOf('Target.getTargets') < sent.indexOf('Target.activateTarget'));
  const n = activations();
  await view.cdp.call('Target.activateTarget', { targetId: 'tab-a' });
  assert.equal(activations(), n + 1, 'only once after a thaw');
  view.client.close();
});

test('the mux: redraw sends each tab switch only after Chrome applied the one before', async () => {
  // Given: a Chrome that applies a switch 100 ms after it answered (a loaded machine), and a tab thawed in the background
  const chrome = new FakeChrome();
  chrome.applyMs = 100;
  const mux = new CdpMux(chrome);
  const view = await mux.caller('view');
  mux.markFrozen('tab-a', async () => {});
  await view.cdp.call('Runtime.evaluate', {}, (await view.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: 'tab-a', flatten: true })).sessionId);
  // When
  await view.cdp.call('Target.activateTarget', { targetId: 'tab-a' });
  // Then
  assert.deepEqual({ switches: chrome.switches, early: chrome.early }, { switches: ['tab-a', 'tab-b', 'tab-a'], early: 0 });
  view.client.close();
});

/** A windowed Chrome on its own Xvfb display (the server browser's way: a real window, background throttling off). */
async function windowed(): Promise<CdpMuxT> {
  if (browser?.mux && !browser.mux.dead) return browser.mux;
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  // Xvfb picks a free display itself (-displayfd): never one another test or service uses.
  xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
  const display = await new Promise<string>((resolve, reject) => {
    let buf = '';
    (xvfb!.stdio[3] as NodeJS.ReadableStream).on('data', (d: Buffer) => {
      buf += d.toString();
      const n = /(\d+)\s*$/.exec(buf.trim());
      if (buf.includes('\n') && n) resolve(`:${n[1]}`);
    });
    setTimeout(() => reject(new Error('Xvfb did not start')), 10_000);
  });
  browser = new ServerBrowser({ name: 'default', bin: BIN!, dir: path.join(TMP, 'profile'), sandbox: process.env.CI ? false : undefined, headless: false, display });
  const mux = await browser.start();
  assert.ok(mux, `Chrome did not start: ${browser.error}`);
  // Wait for Chrome's Xvfb window/compositor to produce a frame before background-tab tests start:
  // on loaded Linux CI runners, activating a never-painted background tab before the window has painted
  // can leave requestAnimationFrame stalled even for tabs that were never frozen.
  const init = await mux.caller('internal');
  init.client.exempt = true;
  try {
    const { targetInfos } = await init.cdp.call<{ targetInfos: { targetId: string; type: string }[] }>('Target.getTargets', {});
    const page = targetInfos.find((t) => t.type === 'page');
    if (page) {
      await init.cdp.call('Target.activateTarget', { targetId: page.targetId }).catch(() => {});
      const { sessionId } = await init.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      await init.cdp.call('Runtime.evaluate', { expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))', awaitPromise: true }, sessionId, 5_000).catch(() => {});
      void init.cdp.call('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  } finally {
    init.client.close();
  }
  return mux;
}
const url = () => `http://127.0.0.1:${(site.address() as { port: number }).port}/`;

/** An observer that does not thaw (like the freezer): reads a value of a tab's page. */
async function observer(mux: CdpMuxT) {
  const obs = await mux.caller('internal');
  obs.client.exempt = true;
  const read = async (t: string, expr: string) => {
    const { sessionId } = await obs.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: t, flatten: true });
    try {
      return (await obs.cdp.call<{ result: { value: any } }>('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result.value;
    } finally {
      void obs.cdp.call('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };
  /** The value grows over `ms` (the page runs). */
  const grows = async (t: string, expr: string, ms = 400) => {
    const a = await read(t, expr);
    await sleep(ms);
    return (await read(t, expr)) > a;
  };
  /** The page draws: its animation frame count grows within `ms` (a slow, busy machine needs a moment after a tab
   *  switch; a page that does not draw at all never does). Returns the samples for the failure message. */
  const draws = async (t: string, ms = 5_000) => {
    const start = Date.now();
    const first = await read(t, 'raf');
    const seen: unknown[] = [first];
    while (Date.now() - start < ms) {
      await sleep(200);
      const v = await read(t, 'raf');
      seen.push(v);
      if (v > first) return { ok: true, seen };
    }
    return { ok: false, seen, visibility: await read(t, 'document.visibilityState'), focus: await read(t, 'document.hasFocus()') };
  };
  return { read, grows, draws, close: () => obs.client.close() };
}

const newTab = async (cdp: CdpCaller, path: string, background = true) => (await cdp.call<{ targetId: string }>('Target.createTarget', { url: `${url()}${path}`, background })).targetId;

test('real Chrome: an idle tab is frozen; an agent call to it thaws it first and succeeds; the live view thaws it; the watched tab stays', { skip }, async () => {
  const mux = await windowed();
  const agent = await mux.caller('agent');
  const a = await newTab(agent.cdp, 'a');
  const b = await newTab(agent.cdp, 'b');
  const sa = (await agent.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: a, flatten: true })).sessionId;
  await sleep(500);

  const freezer = new TabFreezer({ mux, idleMs: 300, keep: () => [b], tickMs: 3_600_000 });
  await freezer.start();
  // Tabs open at the start may be frozen from an earlier run: they count as frozen until used or frozen again.
  assert.ok(mux.isFrozen(a));
  await sleep(400);
  assert.equal(await freezer.tick(), 1, 'only the idle tab, not the watched one (nor the front one)');
  assert.ok(mux.isFrozen(a));
  const obs = await observer(mux);
  assert.equal(await obs.grows(a, 'n'), false, 'frozen: the page stops counting');
  assert.ok(await obs.grows(b, 'n'));

  // An agent's setup on attach is answered on the frozen page and leaves it frozen.
  await agent.cdp.call('Page.enable', {}, sa, 3_000);
  await agent.cdp.call('Page.getFrameTree', {}, sa, 3_000);
  assert.ok(mux.isFrozen(a));
  assert.equal(await obs.grows(a, 'n'), false);

  // The agent's call needs a running timer: on a frozen page it would never end. It thaws first and succeeds.
  const r = await agent.cdp.call<{ result: { value: number } }>('Runtime.evaluate', { expression: 'new Promise((r) => setTimeout(() => r(n), 50))', awaitPromise: true, returnByValue: true }, sa, 5_000);
  assert.ok(r.result.value >= 0);
  assert.equal(mux.isFrozen(a), false);
  assert.ok(await obs.grows(a, 'n'), 'active again: it counts');

  // Frozen again after the idle time; a live view attaching to it and showing it thaws it: it is visible and draws.
  await sleep(400);
  assert.equal(await freezer.tick(), 1);
  assert.ok(mux.isFrozen(a));
  // The live view's own calls when it shows a tab (showTab in browser.ts): attach, Page.enable, activate, screencast.
  const view = await mux.caller('view');
  const sv = (await view.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: a, flatten: true })).sessionId;
  await view.cdp.call('Page.enable', {}, sv);
  assert.ok(mux.isFrozen(a), 'attaching and Page.enable do not thaw');
  await view.cdp.call('Target.activateTarget', { targetId: a });
  assert.equal(mux.isFrozen(a), false);
  assert.ok(await obs.grows(a, 'n'), 'running when it is shown');
  // A tab that never painted and was frozen and thawed in the background could stay without frames when brought to
  // the front (it ran, Chrome made no frame for it, a screenshot of it hung; seen on loaded CI runners): the mux shows
  // another tab and it again first (redraw in cdpmux.ts). The drawing check comes before any screenshot, which could
  // force a frame and hide the problem.
  await view.cdp.call('Page.startScreencast', { format: 'jpeg', quality: 50, maxWidth: 640, maxHeight: 640, everyNthFrame: 1 }, sv);
  const d = await obs.draws(a);
  if (!d.ok) {
    // Tells a frozen-then-thawed tab apart from a machine where a hidden tab brought to the front does not draw at all:
    // b is as old as a and never painted either, but was never frozen.
    await view.cdp.call('Target.activateTarget', { targetId: b });
    const db = await obs.draws(b, 3_000);
    await view.cdp.call('Target.activateTarget', { targetId: a });
    const back = await obs.draws(a, 3_000);
    assert.fail(`the thawed tab does not draw: ${JSON.stringify({ ...d, counts: await obs.grows(a, 'n') })}; the never frozen tab b brought to the front: ${JSON.stringify(db)}; a again after b: ${JSON.stringify(back)}`);
  }
  await view.cdp.call('Page.captureScreenshot', { format: 'jpeg', quality: 50 }, sv, 5_000);
  assert.equal(await obs.read(a, 'document.visibilityState'), 'visible');
  assert.ok(await obs.grows(a, 'n'));

  // A page that is busy (a call still running) is not frozen.
  await view.cdp.call('Target.activateTarget', { targetId: b });
  await sleep(400);
  const pending = agent.cdp.call('Runtime.evaluate', { expression: 'new Promise((r) => setTimeout(r, 800))', awaitPromise: true }, sa, 5_000);
  await sleep(50);
  assert.equal(await freezer.tick(), 0, 'mid-call: stays active');
  await pending;

  await view.cdp.call('Page.stopScreencast', {}, sv).catch(() => {});
  freezer.stop();
  view.client.close();
  obs.close();
  agent.client.close();
  for (const t of [a, b]) await (await mux.caller()).cdp.call('Target.closeTarget', { targetId: t }).catch(() => {});
});

test('real Chrome: the front tab of the window is never frozen and keeps drawing', { skip }, async () => {
  const mux = await windowed();
  const { cdp } = await mux.caller('agent');
  const front = await newTab(cdp, 'front', false);
  await cdp.call('Target.activateTarget', { targetId: front });
  const back = await newTab(cdp, 'back');
  await sleep(500);
  const freezer = new TabFreezer({ mux, idleMs: 200, keep: () => [], tickMs: 3_600_000 });
  await freezer.start();
  await sleep(300);
  await freezer.tick();
  const obs = await observer(mux);
  assert.equal(await obs.read(front, 'document.visibilityState'), 'visible');
  const d = await obs.draws(front);
  assert.ok(d.ok, `the visible tab draws: ${JSON.stringify(d)}`);
  assert.ok(await obs.grows(front, 'n'));
  assert.ok(mux.isFrozen(back) && !(await obs.grows(back, 'n')), 'the hidden one is frozen');
  freezer.stop();
  obs.close();
  for (const t of [front, back]) await cdp.call('Target.closeTarget', { targetId: t }).catch(() => {});
});

test("real Chrome: a tab whose iframe has a download running is not frozen", { skip }, async () => {
  const mux = await windowed();
  const { cdp } = await mux.caller('agent');
  const front = await newTab(cdp, 'front', false);
  await cdp.call('Target.activateTarget', { targetId: front });
  const t = await newTab(cdp, 'frame');
  await sleep(800);
  const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: t, flatten: true });
  const { frameTree } = await cdp.call<{ frameTree: { childFrames?: { frame: { id: string } }[] } }>('Page.getFrameTree', {}, sessionId);
  const inner = frameTree.childFrames?.[0]?.frame.id;
  assert.ok(inner, 'the iframe is there');
  let busy = [inner!];
  const freezer = new TabFreezer({ mux, idleMs: 200, keep: () => [], busyFrames: () => busy, tickMs: 3_600_000 });
  await freezer.start();
  await sleep(300);
  await freezer.tick();
  // the freezer counted it as "maybe frozen" at its start; it was not frozen by the tick
  const obs = await observer(mux);
  assert.ok(await obs.grows(t, 'n'), 'still running while its iframe downloads');
  busy = [];
  assert.equal(await freezer.tick(), 1);
  assert.equal(await obs.grows(t, 'n'), false);
  freezer.stop();
  obs.close();
  for (const x of [t, front]) await cdp.call('Target.closeTarget', { targetId: x }).catch(() => {});
});
