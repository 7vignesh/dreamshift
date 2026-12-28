// The server browser with a real Chrome/Chromium (Google Chrome, Chromium or Playwright's; skipped when none is installed):
// the shared pipe connection, the agent endpoint, the live view, "Send login to server" and a crash restart.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until as pollUntil } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import type { CdpMux } from './cdpmux.ts';
import type { LiveView as LiveViewT, ServerBrowser as ServerBrowserT } from './browser.ts';

// A throwaway data folder before anything reads it (people.json decides single-user or multiplayer).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'td-browser-test-'));
process.env.TASKDESK_DATA = path.join(TMP, 'data');
const { LiveView, ServerBrowser, claimTab, onHandBack, findChrome, importLogin, navUrl, startEndpoint, desktopUA, webglArgs, hasGpu, mockKeychainArgs, profileNames, personProfiles, migrateDefaultProfile, ownedProfile, browserFor, activeProfileNames } = await import('./browser.ts');
const { reloadPeople, isMultiplayer, PEOPLE_FILE } = await import('./people.ts');

const BIN = findChrome();
const skip = BIN ? false : 'no Chrome or Chromium on this machine (install Google Chrome or `npx playwright install chromium`)';
let browser: ServerBrowserT | null = null;
let mux: CdpMux | null = null;

// A local page with an input field (never a real site).
const PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><title>Test form</title><body style="margin:0"><input id="f" style="position:absolute;left:20px;top:20px;width:300px;height:40px;font-size:20px"><p id="p" style="position:absolute;top:100px">still page</p></body>`;
const site = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
let pageUrl = '';

// Viewers a failed test left open (closing twice does no harm).
const viewers: (() => void)[] = [];

after(async () => {
  for (const close of viewers) close();
  await browser?.stop();
  site.closeAllConnections();
  site.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

async function start() {
  if (mux && !mux.dead) return mux;
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  pageUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
  // Throwaway profile; sandbox off only because some CI containers have no user namespaces.
  browser = new ServerBrowser({ name: 'default', bin: BIN!, dir: path.join(TMP, 'profile'), sandbox: process.env.CI ? false : undefined });
  mux = await browser.start();
  assert.ok(mux, `Chrome did not start: ${browser.error}`);
  return mux;
}

const until = (fn: () => boolean | Promise<boolean>, ms = 15_000) =>
  pollUntil('browser condition', fn, ms, { poll: 100 }).then(() => true, () => false);

test('address bar: http(s) only', () => {
  assert.equal(navUrl('stripe.com'), 'https://stripe.com/');
  assert.equal(navUrl('https://a.example/x?y=1'), 'https://a.example/x?y=1');
  assert.equal(navUrl('localhost:5173'), 'http://localhost:5173/');
  assert.equal(navUrl('[::1]:5173'), 'http://[::1]:5173/');
  assert.equal(navUrl('[::1]/a'), 'http://[::1]/a');
  assert.equal(navUrl('localhost:3000?tab=1'), 'http://localhost:3000/?tab=1');
  assert.equal(navUrl('localhost:5173#/x'), 'http://localhost:5173/#/x');
  assert.equal(navUrl('[::1]:3000?tab=1'), 'http://[::1]:3000/?tab=1');
  assert.equal(navUrl('javascript:alert(1)'), null);
  assert.equal(navUrl('file:///etc/passwd'), null);
  assert.equal(navUrl('chrome://settings'), null);
  assert.equal(navUrl('just words'), null);
  // A number or a version is searched, not opened as an IPv4 address (the URL parser makes 3.14 an IPv4 address).
  for (const w of ['3.14', '1.2.3', 'v1.2.3']) assert.equal(navUrl(w), null, w);
  // The address bars' rule (web/omnibox.ts addressOf): an IP opens over http, like localhost.
  assert.equal(navUrl('10.0.0.1:80'), 'http://10.0.0.1/');
  assert.equal(navUrl('app.localhost:5173'), 'http://app.localhost:5173/');
  assert.equal(navUrl('about:blank'), 'about:blank');
  assert.equal(navUrl('https://example.com/?q=a b'), 'https://example.com/?q=a%20b');
  assert.match(desktopUA(150), /Chrome\/150\.0\.0\.0 Safari/);
  assert.doesNotMatch(desktopUA(150), /Headless/);
  assert.deepEqual(profileNames({ TASKDESK_BROWSER_PROFILES: 'default, Work examplecorp ../x' }), ['default', 'work', 'examplecorp']);
});

test('server browser flags: SwiftShader only on Linux without a GPU (#5328), mock Keychain only on macOS (#6292)', () => {
  const sw = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  assert.deepEqual(webglArgs('linux', false), sw);
  assert.deepEqual(webglArgs('linux', true), []);
  assert.deepEqual(webglArgs('darwin', false), []);
  const dri = fs.mkdtempSync(path.join(TMP, 'dri-'));
  assert.equal(hasGpu(path.join(TMP, 'no-such-dir')), false);
  assert.equal(hasGpu(dri), false);
  fs.writeFileSync(path.join(dri, 'card0'), '');
  assert.equal(hasGpu(dri), false);
  fs.writeFileSync(path.join(dri, 'renderD128'), '');
  assert.equal(hasGpu(dri), true);
  // ServerBrowser.args() carries them on this host, as webglArgs() says.
  const args = new ServerBrowser({ name: 'default', bin: path.join(TMP, 'no-chrome'), dir: path.join(TMP, 'args-profile') }).args();
  for (const a of sw) assert.equal(args.includes(a), webglArgs().includes(a), a);
  assert.equal(args.includes('--use-mock-keychain'), process.platform === 'darwin');
  assert.equal(args.at(-1), 'about:blank');
});

const person = (id: string, admin: boolean) => ({
  id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin, git: { name: id, email: `${id}@example.com` },
  gateway: { port: 7000 }, accountOrder: [], allowAgentWake: 'notify' as const,
});

test('single-user: every profile, "default" as asked, no person needed', () => {
  assert.equal(isMultiplayer(), false);
  assert.deepEqual(activeProfileNames(), profileNames());
  const ctx = { person: null, actor: { kind: 'system' as const } };
  assert.equal(ownedProfile(ctx, 'default'), 'default');
  assert.equal(ownedProfile(ctx, 'work'), 'work');
});

test('multiplayer: one profile per person (first admin first), each person only their own', () => {
  fs.mkdirSync(path.dirname(PEOPLE_FILE), { recursive: true });
  fs.writeFileSync(PEOPLE_FILE, JSON.stringify({ people: [person('bob', false), person('alice', true)] }));
  reloadPeople();
  try {
    assert.equal(isMultiplayer(), true);
    assert.deepEqual(activeProfileNames(), ['alice', 'bob']);
    assert.deepEqual(personProfiles([person('a', false), person('b', false)]), ['a', 'b']);
    const alice = { person: 'alice', actor: { kind: 'person' as const, person: 'alice' } };
    const bob = { person: 'bob', actor: { kind: 'person' as const, person: 'bob' } };
    assert.equal(ownedProfile(alice, 'default'), 'alice', 'the UI and the Mac ask for "default": that is the own profile');
    assert.equal(ownedProfile(alice, 'alice'), 'alice');
    assert.equal(ownedProfile(bob, 'alice'), null, 'never another person’s live view or login import');
    assert.equal(ownedProfile({ person: null, actor: { kind: 'system' } }, 'default'), null);
    // No browser running here: nobody gets one, and never without a person.
    assert.deepEqual(browserFor('alice', true), {});
    assert.deepEqual(browserFor(null, true), {});
  } finally {
    fs.rmSync(PEOPLE_FILE, { force: true });
    reloadPeople();
  }
  assert.equal(isMultiplayer(), false);
});

test('first multiplayer start: the default profile is copied to the admin, default stays, only once', () => {
  const dir = path.join(TMP, 'migrate');
  fs.mkdirSync(path.join(dir, 'default', 'Default'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'default', 'Default', 'Cookies'), 'signed in');
  fs.writeFileSync(path.join(dir, 'default', 'SingletonCookie'), 'old process');
  assert.equal(migrateDefaultProfile(dir, 'alice'), true);
  assert.equal(fs.readFileSync(path.join(dir, 'alice', 'Default', 'Cookies'), 'utf8'), 'signed in');
  assert.equal(fs.existsSync(path.join(dir, 'alice', 'SingletonCookie')), false, 'no stale Chrome lock');
  assert.equal(fs.readFileSync(path.join(dir, 'default', 'Default', 'Cookies'), 'utf8'), 'signed in', 'the default profile is kept');
  assert.equal(fs.statSync(path.join(dir, 'alice')).mode & 0o777, 0o700);
  // Later starts never overwrite the admin's own sign-ins.
  fs.writeFileSync(path.join(dir, 'alice', 'Default', 'Cookies'), 'newer');
  assert.equal(migrateDefaultProfile(dir, 'alice'), false);
  assert.equal(fs.readFileSync(path.join(dir, 'alice', 'Default', 'Cookies'), 'utf8'), 'newer');
  assert.equal(migrateDefaultProfile(path.join(TMP, 'nothing-here'), 'alice'), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['alice', 'default']);
});

test('one pipe, many clients: each has its own sessions, agents cannot close the browser', { skip }, async () => {
  const m = await start();
  const a = await m.caller('agent');
  const b = await m.caller('agent');
  const { targetId } = await a.cdp.call<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await a.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  const r = await a.cdp.call<{ result: { value: number } }>('Runtime.evaluate', { expression: '6*7', returnByValue: true }, sessionId);
  assert.equal(r.result.value, 42);
  // b may not use a's session
  await assert.rejects(b.cdp.call('Runtime.evaluate', { expression: '1' }, sessionId), /Session not found/);
  await assert.rejects(b.cdp.call('Browser.close'), /not allowed/);
  assert.equal(m.agentActive(targetId), true);
  // While paused, an agent's call waits and goes on after resume.
  m.setPaused(true);
  let done = false;
  const p = a.cdp.call('Runtime.evaluate', { expression: '1+1', returnByValue: true }, sessionId).then(() => (done = true));
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(done, false);
  m.setPaused(false);
  await p;
  assert.equal(done, true);
  await a.cdp.call('Target.closeTarget', { targetId });
  a.client.close();
  b.client.close();
  assert.equal(m.listClients().filter((c) => c.kind === 'agent').length, 0);
  assert.equal((await m.caller()).client.closed, false);
});

test('agent endpoint: loopback with the token only, no browser pages, 0600 socket', { skip }, async () => {
  await start();
  const ep = await startEndpoint('default', () => browser!.mux, TMP, null);
  try {
    assert.equal(fs.statSync(ep.socket).mode & 0o777, 0o600);
    const open = (url: string, headers: Record<string, string> = {}) =>
      new Promise<WebSocket | null>((resolve) => {
        const ws = new WebSocket(url, { headers });
        ws.once('open', () => resolve(ws));
        ws.once('error', () => resolve(null));
      });
    assert.equal(await open(`ws://127.0.0.1:${ep.port}/devtools/browser/wrong`), null);
    assert.equal(await open(`ws://127.0.0.1:${ep.port}/devtools/browser/${ep.token}`, { origin: 'https://evil.example' }), null);
    assert.equal(await open(`ws://127.0.0.1:${ep.port}/devtools/browser/${ep.token}`, { host: 'evil.example' }), null);
    const ws = await open(`ws://127.0.0.1:${ep.port}/devtools/browser/${ep.token}`);
    assert.ok(ws);
    const answer = await new Promise<any>((resolve) => {
      ws.once('message', (d) => resolve(JSON.parse(d.toString())));
      ws.send(JSON.stringify({ id: 7, method: 'Target.getTargets' }));
    });
    assert.equal(answer.id, 7);
    assert.ok(Array.isArray(answer.result.targetInfos));
    ws.close();
    const viaSocket = await open(`ws+unix://${ep.socket}:/devtools/browser`);
    assert.ok(viaSocket);
    viaSocket.close();
  } finally {
    for (const s of ep.servers) s.close();
  }
});

test('the Mac tunnel: /mac/<token> reaches the shared Chrome behind a Unix socket, also for a message sent right after connecting', { skip }, async () => {
  await start();
  // Stand-in for the Mac: a second throwaway Chromium with a DevTools port on 127.0.0.1, put behind a Unix socket the
  // way the SSH reverse tunnel does it.
  const dir = path.join(TMP, 'mac-profile');
  const mac = spawn(BIN!, [`--user-data-dir=${dir}`, '--headless=new', '--remote-debugging-port=0', '--no-first-run', ...mockKeychainArgs, 'about:blank'], { stdio: 'ignore' });
  let port = 0;
  assert.ok(await until(() => {
    try {
      port = Number(fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    } catch {}
    return port > 0;
  }, 20_000), 'the stand-in Chrome did not start');
  const sock = path.join(TMP, 'mac.sock');
  const tunnel = net.createServer((c) => {
    const t = net.connect(port, '127.0.0.1');
    c.pipe(t).pipe(c);
    c.on('error', () => t.destroy());
    t.on('error', () => c.destroy());
  });
  await new Promise<void>((r) => tunnel.listen(sock, r));
  const ep = await startEndpoint('default', () => browser!.mux, TMP, sock);
  try {
    assert.equal(await new Promise((r) => {
      const bad = new WebSocket(`ws://127.0.0.1:${ep.port}/mac/wrong`);
      bad.once('open', () => r('open'));
      bad.once('error', () => r('refused'));
    }), 'refused');
    const ws = new WebSocket(`ws://127.0.0.1:${ep.port}/mac/${ep.token}`);
    ws.on('error', () => {});
    const answer = await new Promise<any>((resolve, reject) => {
      ws.once('open', () => ws.send(JSON.stringify({ id: 3, method: 'Target.getBrowserContexts' })));
      ws.once('message', (d) => resolve(JSON.parse(d.toString())));
      ws.once('close', (c) => reject(new Error(`closed ${c}`)));
      setTimeout(() => reject(new Error('no answer through the tunnel')), 10_000);
    });
    assert.equal(answer.id, 3);
    assert.ok(answer.result.defaultBrowserContextId);
    ws.close();
  } finally {
    for (const s of ep.servers) s.close();
    tunnel.close();
    mac.kill('SIGKILL');
    await new Promise((r) => mac.once('exit', r));
  }
});

/** A CDP client over a WebSocket: `call` waits for the answer (result or error), `events` gets the rest. */
async function cdpClient(url: string) {
  const ws = new WebSocket(url);
  const events: any[] = [];
  const waiting = new Map<number, (m: any) => void>();
  let next = 1;
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (typeof m.id === 'number' && waiting.has(m.id)) {
      waiting.get(m.id)!(m);
      waiting.delete(m.id);
    } else events.push(m);
  });
  await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
  const call = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((r, j) => {
      const id = next++;
      waiting.set(id, r);
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      setTimeout(() => j(new Error(`${method}: no answer`)), 10_000).unref();
    });
  return { ws, call, events };
}

/** A throwaway extension with a page every site may open or frame (web_accessible_resources), like a password manager's. */
function warExtension(name: string) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name, version: '1', permissions: ['tabs', 'storage'], background: { service_worker: 'sw.js' }, web_accessible_resources: [{ resources: ['war.html'], matches: ['<all_urls>'] }] }));
  fs.writeFileSync(path.join(dir, 'sw.js'), '');
  fs.writeFileSync(path.join(dir, 'war.html'), '<!doctype html><p>extension page</p>');
  return dir;
}

/** A page that frames `src`, on a local server of its own. */
async function framePage(src: string) {
  const srv = http.createServer((_q, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><iframe src="${src}"></iframe>`));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/`, close: () => srv.close() };
}

/** An agent on a web tab: the page itself goes to an extension's page; then the agent's session there must be refused. */
async function extensionNavigation(agent: Awaited<ReturnType<typeof cdpClient>>, targetId: string, war: string) {
  const { result } = await agent.call('Target.attachToTarget', { targetId, flatten: true });
  assert.ok(result?.sessionId);
  const sid = result.sessionId as string;
  // Chrome drops a page's own navigation while the tab's first load is still under way.
  assert.ok(await until(async () => (await agent.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sid)).result?.result.value === pageUrl), 'the tab did not load');
  await agent.call('Runtime.evaluate', { expression: `location.href=${JSON.stringify(war)}` }, sid);
  let last: any = null;
  assert.ok(await until(async () => {
    last = await agent.call('Runtime.evaluate', { expression: 'typeof chrome.tabs + " " + location.href', returnByValue: true }, sid).catch(() => ({ error: { message: 'gone' } }));
    return !!last.error;
  }), `the agent still runs code on the extension page: ${JSON.stringify(last)}`);
  // And it is really detached: Chrome sends no more of that page's events to the agent.
  assert.ok(await until(() => agent.events.some((e) => e.method === 'Target.detachedFromTarget' && e.params.sessionId === sid)), 'the agent session on the extension page was not detached');
}

test("the server browser: an agent can attach to no extension's worker or page, the live video's neither", { skip }, async () => {
  const m = await start();
  const { LIVE_VIDEO_DIR } = await import('./livevideo.ts');
  const own = await m.caller();
  const { id } = await own.cdp.call<{ id: string }>('Extensions.loadUnpacked', { path: LIVE_VIDEO_DIR });
  // One of its pages open as a tab too (only Dreamshift may open it).
  const { targetId: extTab } = await own.cdp.call<{ targetId: string }>('Target.createTarget', { url: `chrome-extension://${id}/offscreen.html`, background: true });
  const ep = await startEndpoint('default', () => browser!.mux, TMP, null);
  const agent = await cdpClient(`ws://127.0.0.1:${ep.port}/devtools/browser/${ep.token}`);
  try {
    let sw: { targetId: string } | undefined;
    assert.ok(await until(async () => {
      const { targetInfos } = (await own.cdp.call<{ targetInfos: { targetId: string; url: string; type: string }[] }>('Target.getTargets'));
      sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${id}/`));
      return !!sw;
    }), "the live video's worker did not start");
    for (const targetId of [sw!.targetId, extTab]) {
      const r = await agent.call('Target.attachToTarget', { targetId, flatten: true });
      assert.ok(r.error, `an agent attached to ${targetId}: ${JSON.stringify(r)}`);
      assert.match(r.error.message, /extension/);
    }
    // Its auto-attach gets tabs, not the extension's page.
    await agent.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    assert.ok(await until(() => agent.events.some((e) => e.method === 'Target.attachedToTarget' && e.params.targetInfo.type === 'page')), 'no tab auto-attached');
    await new Promise((r) => setTimeout(r, 500)); // allow: nothing more may arrive (a check that something does not happen)
    const attached = agent.events.filter((e) => e.method === 'Target.attachedToTarget').map((e) => e.params.targetInfo.url as string);
    assert.ok(!attached.some((u) => u.startsWith('chrome-extension:')), `auto-attached to ${attached}`);
    assert.ok(!agent.events.some((e) => e.method === 'Target.detachedFromTarget'), 'the hidden detach reached the agent');
    // A tab still attaches, flat only: a non-flat session would carry calls past every rule.
    const { targetId: tab } = await own.cdp.call<{ targetId: string }>('Target.createTarget', { url: pageUrl, background: true });
    assert.ok((await agent.call('Target.attachToTarget', { targetId: tab, flatten: false })).error);
    assert.ok((await agent.call('Target.sendMessageToTarget', { targetId: tab, message: '{"id":1,"method":"Runtime.evaluate","params":{"expression":"1"}}' })).error);
    const ok = await agent.call('Target.attachToTarget', { targetId: tab, flatten: true });
    assert.ok(ok.result?.sessionId, JSON.stringify(ok));
    await own.cdp.call('Target.closeTarget', { targetId: tab });
    // A page that goes to an extension's web-accessible page takes the agent's session with it no further.
    const { id: warId } = await own.cdp.call<{ id: string }>('Extensions.loadUnpacked', { path: warExtension('war-server') });
    const { targetId: tab2 } = await own.cdp.call<{ targetId: string }>('Target.createTarget', { url: pageUrl, background: true });
    await extensionNavigation(agent, tab2, `chrome-extension://${warId}/war.html`);
    await own.cdp.call('Target.closeTarget', { targetId: tab2 }).catch(() => {});
    await own.cdp.call('Extensions.uninstall', { id: warId }).catch(() => {});
  } finally {
    agent.ws.close();
    await own.cdp.call('Target.closeTarget', { targetId: extTab }).catch(() => {});
    own.client.close();
    for (const s of ep.servers) s.close();
  }
});

test("browser_mac: an agent in the person's Chrome opens no file: page, uploads no Mac file, keeps the download folder and attaches to no extension", { skip }, async () => {
  await start();
  const { LIVE_VIDEO_DIR } = await import('./livevideo.ts');
  const dir = path.join(TMP, 'mac-profile-rules');
  const mac = spawn(BIN!, [`--user-data-dir=${dir}`, '--headless=new', '--remote-debugging-port=0', '--enable-unsafe-extension-debugging', '--no-first-run', ...mockKeychainArgs, 'about:blank'], { stdio: 'ignore' });
  let port = 0;
  assert.ok(await until(() => {
    try {
      port = Number(fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    } catch {}
    return port > 0;
  }, 20_000), 'the stand-in Chrome did not start');
  const sock = path.join(TMP, 'mac-rules.sock');
  const tunnel = net.createServer((c) => {
    const t = net.connect(port, '127.0.0.1');
    c.pipe(t).pipe(c);
    c.on('error', () => t.destroy());
    t.on('error', () => c.destroy());
  });
  await new Promise<void>((r) => tunnel.listen(sock, r));
  // The person's own extension in that Chrome (here the live video's, with the debugger permission).
  const version = await new Promise<any>((r) => http.get({ host: '127.0.0.1', port, path: '/json/version' }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => r(JSON.parse(b))); }));
  const person = await cdpClient(version.webSocketDebuggerUrl);
  const { result: { id } } = await person.call('Extensions.loadUnpacked', { path: LIVE_VIDEO_DIR });
  const ep = await startEndpoint('default', () => browser!.mux, TMP, sock);
  const agent = await cdpClient(`ws://127.0.0.1:${ep.port}/mac/${ep.token}`);
  try {
    for (const url of ['file:///etc/hosts', 'chrome://settings', `chrome-extension://${id}/offscreen.html`]) {
      const r = await agent.call('Target.createTarget', { url });
      assert.ok(r.error, `opened ${url}`);
    }
    const { result: { targetId } } = await agent.call('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId } } = await agent.call('Target.attachToTarget', { targetId, flatten: true });
    assert.ok((await agent.call('Page.navigate', { url: 'file:///etc/hosts' }, sessionId)).error);
    const { result: { root } } = await agent.call('DOM.getDocument', {}, sessionId);
    assert.ok((await agent.call('DOM.setFileInputFiles', { files: ['/etc/hosts'], nodeId: root.nodeId }, sessionId)).error);
    assert.deepEqual((await agent.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })).result, {});
    assert.ok((await agent.call('Browser.close')).error);
    let sw: { targetId: string } | undefined;
    assert.ok(await until(async () => {
      sw = (await person.call('Target.getTargets')).result.targetInfos.find((t: any) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${id}/`));
      return !!sw;
    }), "the extension's worker did not start");
    const r = await agent.call('Target.attachToTarget', { targetId: sw!.targetId, flatten: true });
    assert.ok(r.error, `an agent attached to the extension: ${JSON.stringify(r)}`);
    assert.ok((await agent.call('Target.attachToTarget', { targetId, flatten: false })).error);
    assert.ok((await agent.call('Target.sendMessageToTarget', { targetId, message: '{"id":1,"method":"Page.navigate","params":{"url":"file:///etc/hosts"}}' })).error);
    // A password manager's kind of extension: a page every site may frame or open.
    const { result: { id: warId } } = await person.call('Extensions.loadUnpacked', { path: warExtension('war-mac') });
    const war = `chrome-extension://${warId}/war.html`;
    // Its frame inside a web page: the agent's auto-attach on that page never hands it the frame.
    const frame = await framePage(war);
    const { result: { targetId: framed } } = await agent.call('Target.createTarget', { url: frame.url });
    const { result: { sessionId: fs1 } } = await agent.call('Target.attachToTarget', { targetId: framed, flatten: true });
    await agent.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, fs1);
    assert.ok(await until(async () => (await person.call('Target.getTargets')).result.targetInfos.some((t: any) => t.type === 'iframe' && t.url.startsWith(war))), 'the extension frame did not load');
    await new Promise((r) => setTimeout(r, 500)); // allow: nothing more may arrive (a check that something does not happen)
    const seen = agent.events.filter((e) => e.method === 'Target.attachedToTarget').map((e) => e.params.targetInfo.url as string);
    assert.ok(!seen.some((u) => u.startsWith('chrome-extension:')), `auto-attached to ${seen}`);
    frame.close();
    // A web tab that goes to the extension's page loses the agent's session.
    const { result: { targetId: tab2 } } = await agent.call('Target.createTarget', { url: pageUrl });
    await extensionNavigation(agent, tab2, war);
    // The person's Chrome is still up, and the agent's calls after the refused ones still get answers, in order.
    assert.ok((await agent.call('Target.getBrowserContexts')).result.defaultBrowserContextId);
  } finally {
    agent.ws.close();
    person.ws.close();
    for (const s of ep.servers) s.close();
    tunnel.close();
    mac.kill('SIGKILL');
    await new Promise((r) => mac.once('exit', r));
  }
});

/** A live view client: a real WebSocket pair, the server side handed to LiveView.add. */
async function viewer(view: LiveViewT, url?: string) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const got: any[] = [];
  const server = new Promise<WebSocket>((r) => wss.once('connection', r));
  const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as { port: number }).port}`);
  // Like the apps: every frame is confirmed, so the next one comes (and taps use the size of the newest picture).
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    got.push(m);
    if (m.t === 'frame' && ws.readyState === WebSocket.OPEN) ws.send('{"t":"ack"}');
  });
  await new Promise((r) => ws.once('open', r));
  view.add(await server, url);
  const close = () => {
    ws.close();
    wss.close();
  };
  viewers.push(close);
  return { ws, got, send: (m: object) => ws.send(JSON.stringify(m)), close };
}

test('live view: a still page shows at once, also for a second viewer; clicks and typing reach the page; a pause stops agents', { skip }, async () => {
  const m = await start();
  const view = new LiveView('default', () => browser!.mux);
  const v1 = await viewer(view, pageUrl);
  assert.ok(await until(() => v1.got.some((x) => x.t === 'frame')), 'first viewer got no frame');
  assert.ok(await until(() => v1.got.some((x) => x.t === 'state' && x.url === pageUrl)), 'state with the URL');
  // The page does not change any more: a new viewer must still get a picture right away.
  await new Promise((r) => setTimeout(r, 800));
  const v2 = await viewer(view);
  assert.ok(await until(() => v2.got.some((x) => x.t === 'frame'), 3_000), 'second viewer saw nothing on a still page');
  // The iPhone app asks to hear when a tap focuses a text field (it opens its keyboard then).
  v2.send({ t: 'size', ack: true, focus: true, w: 390, h: 700, dpr: 3 });
  v2.send({ t: 'mouse', type: 'mousePressed', x: 60, y: 300 });
  v2.send({ t: 'mouse', type: 'mouseReleased', x: 60, y: 300 });
  assert.ok(await until(() => v2.got.some((x) => x.t === 'focus' && x.editable === false)), 'a tap beside the field: no text field');
  assert.ok(!v1.got.some((x) => x.t === 'focus'), 'only the viewer that asked hears about focus');
  // Click into the field and type, as the web UI does.
  v2.send({ t: 'mouse', type: 'mousePressed', x: 60, y: 40 });
  v2.send({ t: 'mouse', type: 'mouseReleased', x: 60, y: 40 });
  assert.ok(await until(() => v2.got.some((x) => x.t === 'focus' && x.editable === true && x.kind === 'text')), 'a tap on the field: a text field');
  v2.send({ t: 'text', text: 'hello ' });
  // Take over from a task's view, then Hand back with a note: the agent of that task hears it (every client, one path).
  const handed: [string, string, string][] = [];
  onHandBack((profile, task, note) => handed.push([profile, task, note]));
  v2.send({ t: 'pause', on: true, task: 'task-1' });
  assert.ok(await until(() => m.paused), 'pause did not pause agents');
  v2.send({ t: 'text', text: 'sk-test-not-a-real-key' });
  v2.send({ t: 'pause', on: false, note: 'I signed in' });
  assert.ok(await until(() => !m.paused), 'agents stayed paused');
  assert.ok(await until(() => handed.length === 1), 'hand back told no agent');
  assert.deepEqual(handed[0], ['default', 'task-1', 'I signed in']);
  v2.send({ t: 'pause', on: false });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(handed.length, 1, 'a second hand back without a take over tells nobody');
  v2.send({ t: 'key', key: 'Backspace' });
  const probe = await m.caller();
  const { targetInfos } = await probe.cdp.call<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  const t = targetInfos.find((x) => x.url === pageUrl)!;
  const { sessionId } = await probe.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const value = async () => (await probe.cdp.call<{ result: { value: string } }>('Runtime.evaluate', { expression: 'document.getElementById("f").value', returnByValue: true }, sessionId)).result.value;
  assert.ok(await until(async () => (await value()) === 'hello sk-test-not-a-real-ke'), `field has "${await value()}"`);
  // A long-press: a right-click, and what is under the finger for the phone's own menu.
  v2.send({ t: 'contextmenu', x: 60, y: 40 });
  assert.ok(await until(() => v2.got.some((x) => x.t === 'context' && x.handled === false && x.editable === true)), 'long-press on the field');
  v2.send({ t: 'contextmenu', x: 20, y: 125 });
  assert.ok(await until(() => v2.got.some((x) => x.t === 'context' && x.text === 'still')), `long-press on a word selects it: ${JSON.stringify(v2.got.filter((x) => x.t === 'context'))}`);
  // Fit: the page lays out at the phone's width.
  v2.send({ t: 'viewport', on: true, w: 390, h: 700, dpr: 3, mobile: true });
  const evalNum = async (e: string) => (await probe.cdp.call<{ result: { value: number } }>('Runtime.evaluate', { expression: e, returnByValue: true }, sessionId)).result.value;
  assert.ok(await until(async () => (await evalNum('innerWidth')) === 390));
  assert.ok(await until(async () => (await evalNum('navigator.maxTouchPoints')) === 5), 'the phone layout is a touch screen');
  assert.equal(await evalNum('devicePixelRatio'), 1, 'deviceScaleFactor stays 1 so cross-origin OOPIFs (e.g. reCAPTCHA) are not clipped');
  // A finger: a touch tap focuses the field (and reports it), a touch drag scrolls the page.
  await evalNum('(document.activeElement.blur(), document.body.style.height = "5000px", 0)');
  v2.got.length = 0;
  v2.send({ t: 'touch', type: 'touchStart', points: [{ x: 60, y: 40 }] });
  v2.send({ t: 'touch', type: 'touchEnd' });
  assert.ok(await until(() => v2.got.some((x) => x.t === 'focus' && x.editable === true)), 'a touch tap on the field');
  v2.send({ t: 'touch', type: 'touchStart', points: [{ x: 200, y: 600 }] });
  for (let y = 580; y >= 200; y -= 20) v2.send({ t: 'touch', type: 'touchMove', points: [{ x: 200, y }] });
  v2.send({ t: 'touch', type: 'touchEnd' });
  // A burst of moves (a phone reports up to 120 a second): the last one always reaches the page, so the page follows
  // the finger to where it ended (380 px up; moves were dropped before and it stopped short, often after 20 px).
  assert.ok(await until(async () => (await evalNum('scrollY')) > 300), `a touch drag scrolls to the finger's end: ${await evalNum('scrollY')}`);
  // Scroll steps in a burst (a zoomed-in pan): waiting steps add up into one, none is lost.
  // One step first: the viewer's pixels are scaled to the page's, so the burst is measured in steps.
  const settled = async () => { let last = -1; for (let i = 0; i < 40; i++) { const y = await evalNum('scrollY'); if (y === last) return y; last = y; await new Promise((r) => setTimeout(r, 250)); } return last; };
  const top0 = await settled();
  v2.send({ t: 'wheel', x: 200, y: 300, dx: 0, dy: 50 });
  assert.ok(await until(async () => (await evalNum('scrollY')) > top0), 'one wheel step scrolls');
  const before = await settled();
  const step = before - top0;
  // A fast burst of 20 steps scrolls all of them (the old queue dropped about half).
  for (let i = 0; i < 20; i++) v2.send({ t: 'wheel', x: 200, y: 300, dx: 0, dy: 50 });
  assert.ok(await until(async () => (await evalNum('scrollY')) - before >= 19 * step), `wheel steps add up: ${(await evalNum('scrollY')) - before} of ${20 * step}`);
  v2.send({ t: 'viewport', on: false });
  // The address bar refuses another scheme
  v2.send({ t: 'nav', url: 'file:///etc/passwd' });
  assert.ok(await until(() => v2.got.some((x) => x.t === 'error' && /web address/.test(x.text))));
  probe.client.close();
  v1.close();
  v2.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('send login to server: only the chosen site, never an account login', { skip }, async () => {
  const m = await start();
  const cookies = [
    { name: 'sid', value: 'v1', domain: '.td-test.example', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: Date.now() / 1000 + 3600 },
    { name: 'pref', value: 'v2', domain: 'app.td-test.example', path: '/', secure: true },
    { name: 'other', value: 'nope', domain: '.other-site.example', path: '/', secure: true },
    { name: 'evil', value: 'nope', domain: 'td-test.example.attacker.example', path: '/' },
  ];
  const r = await importLogin(m, { site: 'https://app.td-test.example/login', cookies, storage: [{ origin: 'http://td-test.example', items: [['k', 'v']] }], check: false });
  assert.equal(r.site, 'td-test.example');
  assert.equal(r.cookies, 2);
  assert.equal(r.dropped, 2);
  assert.equal(r.storage, 0, 'plain http storage is not taken');
  const c = await m.caller();
  const { cookies: jar } = await c.cdp.call<{ cookies: { name: string; domain: string }[] }>('Storage.getCookies');
  c.client.close();
  const names = jar.map((x) => x.name).sort();
  assert.ok(names.includes('sid') && names.includes('pref'));
  assert.ok(!names.includes('other') && !names.includes('evil'));
  await assert.rejects(importLogin(m, { site: 'accounts.google.com', cookies: [{ name: 'SID', value: 'x', domain: '.google.com' }], check: false }), /never by handoff/);
  await assert.rejects(importLogin(m, { site: 'td-test.example', cookies: [cookies[2]], check: false }), /Nothing for td-test.example/);
});

test('the profile keeps its cookies across a restart', { skip }, async () => {
  const m0 = await start();
  const c0 = await m0.caller();
  await c0.cdp.call('Storage.setCookies', { cookies: [{ name: 'kept', value: 'v', domain: 'td-keep.example', path: '/', secure: true, expires: Date.now() / 1000 + 3600 }] });
  c0.client.close();
  await browser!.stop();
  mux = await browser!.start();
  assert.ok(mux);
  const c = await mux.caller();
  const { cookies } = await c.cdp.call<{ cookies: { name: string }[] }>('Storage.getCookies');
  c.client.close();
  assert.ok(cookies.some((x) => x.name === 'kept'), 'cookie lost after the restart');
});

test('a crashed Chrome comes back by itself', { skip }, async () => {
  const m = await start();
  const pid = browser!.proc!.pid!;
  process.kill(pid, 'SIGKILL');
  assert.ok(await until(() => m.dead));
  assert.ok(await until(() => browser!.state === 'running' && !!browser!.mux && !browser!.mux.dead, 30_000), `not back: ${browser!.error}`);
  mux = browser!.mux;
  const c = await mux!.caller();
  assert.ok((await c.cdp.call<{ product: string }>('Browser.getVersion')).product);
  c.client.close();
});

test('live view: in the phone layout a zoomed-out desktop page gets taps where the picture shows them', { skip }, async (t) => {
  const m = await start();
  // A desktop page (no viewport tag, 1600 px wide): the phone layout shows it zoomed out to about a quarter.
  const wide = http.createServer((_q, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<body style="margin:0"><div style="width:1600px;height:3000px"></div><script>window.l=[];addEventListener("pointerdown",e=>l.push([e.clientX,e.clientY]))</script>'));
  await new Promise<void>((r) => wide.listen(0, '127.0.0.1', r));
  t.after(() => {
    wide.closeAllConnections();
    wide.close();
  });
  const url = `http://127.0.0.1:${(wide.address() as { port: number }).port}/`;
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  v.send({ t: 'size', ack: true, focus: true, w: 393, h: 852, dpr: 3 });
  v.send({ t: 'viewport', on: true, w: 393, h: 700, dpr: 3, mobile: true });
  // Frames come in screen pixels of the phone layout.
  assert.ok(await until(() => v.got.some((x) => x.t === 'frame' && x.w === 393)), `frames: ${JSON.stringify(v.got.filter((x) => x.t === 'frame').map((x) => [x.w, x.h]))}`);
  const probe = await m.caller();
  const { targetInfos } = await probe.cdp.call<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  const { sessionId } = await probe.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: targetInfos.find((x) => x.url === url)!.targetId, flatten: true });
  const ev = async (e: string) => (await probe.cdp.call<{ result: { value: any } }>('Runtime.evaluate', { expression: e, returnByValue: true }, sessionId)).result.value;
  // The phone layout reaches the page a moment after the first frame: wait until it shows zoomed out.
  // It zooms out in steps (a first fit, then the page's full width): wait until the scale holds for a moment.
  let seen = 1;
  const settled = async () => {
    const now = await ev('visualViewport.scale');
    const same = now < 0.5 && Math.abs(now - seen) < 0.001;
    seen = now;
    if (!same) await new Promise((r) => setTimeout(r, 300));
    return same;
  };
  assert.ok(await until(settled), `page is zoomed out (${await ev('visualViewport.scale')})`);
  const scale = await ev('visualViewport.scale');
  const vw = await ev('visualViewport.width');
  const vh = await ev('visualViewport.height');
  // A tap in the middle of the picture (in the units of the last frame, as the apps do) lands in the middle of what
  // the picture shows.
  const last = v.got.filter((x) => x.t === 'frame').pop();
  v.send({ t: 'touch', type: 'touchStart', points: [{ x: last.w / 2, y: last.h / 7 }] });
  v.send({ t: 'touch', type: 'touchEnd' });
  assert.ok(await until(async () => (await ev('l.length')) > 0));
  const [cx, cy] = (await ev('l[0]')) as [number, number];
  let diag = '';
  if (!(Math.abs(cx - vw / 2) < 8 && Math.abs(cy - vh / 7) < 8)) {
    // Diagnostics for a miss: where a mouse click at the same picture point lands, and Chrome's version.
    v.send({ t: 'mouse', type: 'mousePressed', x: last.w / 2, y: last.h / 7 });
    v.send({ t: 'mouse', type: 'mouseReleased', x: last.w / 2, y: last.h / 7 });
    await until(async () => (await ev('l.length')) > 1, 3000);
    diag = ` mouse landed at ${JSON.stringify(await ev('l[1]'))}, dpr ${await ev('devicePixelRatio')}, scale ${scale}, ${await ev('navigator.userAgent')}`;
  }
  assert.ok(Math.abs(cx - vw / 2) < 8 && Math.abs(cy - vh / 7) < 8, `tap landed at ${cx},${cy} (page ${vw}x${vh}, picture ${last.w}x${last.h})${diag}`);
  probe.client.close();
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('live view: a file input asks the viewer; the file it sends goes into the page', { skip }, async (t) => {
  const m = await start();
  const form = http.createServer((_q, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<body style="margin:0"><input id="u" type="file" accept="image/*,.pdf" style="position:absolute;left:10px;top:10px;width:200px;height:40px"></body>'));
  await new Promise<void>((r) => form.listen(0, '127.0.0.1', r));
  t.after(() => {
    form.closeAllConnections();
    form.close();
  });
  const url = `http://127.0.0.1:${(form.address() as { port: number }).port}/`;
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  assert.ok(await until(() => v.got.some((x) => x.t === 'state' && x.url === url)));
  await new Promise((r) => setTimeout(r, 500));
  v.send({ t: 'mouse', type: 'mousePressed', x: 60, y: 30 });
  v.send({ t: 'mouse', type: 'mouseReleased', x: 60, y: 30 });
  assert.ok(await until(() => v.got.some((x) => x.t === 'state' && x.fileChooser?.accept === 'image/*,.pdf')), 'the viewer hears that the page wants a file');
  // Sent in two pieces, as the phone does.
  const content = Buffer.from('%PDF-1.4 test file from the phone\n'.repeat(100));
  const half = Math.floor(content.length / 2);
  v.send({ t: 'upload', id: 'f1', name: '../../etc/Scan 1.pdf', data: content.subarray(0, half).toString('base64') });
  v.send({ t: 'upload', id: 'f1', name: '../../etc/Scan 1.pdf', data: content.subarray(half).toString('base64') });
  v.send({ t: 'files', ids: ['f1'] });
  assert.ok(await until(() => v.got.some((x) => x.t === 'state' && x.fileChooser === null)), 'the chooser closes');
  const probe = await m.caller();
  const { targetInfos } = await probe.cdp.call<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  const { sessionId } = await probe.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: targetInfos.find((x) => x.url === url)!.targetId, flatten: true });
  const got = async () => (await probe.cdp.call<{ result: { value: any } }>('Runtime.evaluate', { expression: 'u.files[0] ? u.files[0].text().then(t => [u.files[0].name, t.length]) : null', awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  assert.ok(await until(async () => (await got()) !== null), 'no file in the input');
  assert.deepEqual(await got(), ['Scan 1.pdf', content.length]);
  probe.client.close();
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

// A form with a half-written text: once typed into, the page asks before it is left ("Leave site?"). Its handler is
// there from the start: Chrome's main process hears of a new one a moment later, and a reload right after the typing
// would not ask. A button asks for a name (prompt) and shows the answer as the title.
const UNSAVED = `<!doctype html><title>Form</title><body style="margin:0"><textarea id="t" style="position:absolute;left:10px;top:10px;width:300px;height:60px"></textarea><script>onbeforeunload = (e) => { if (t.value) e.preventDefault(); }</script><button id="b" style="position:absolute;left:10px;top:120px;width:120px;height:40px" onclick="document.title = 'name:' + prompt('Your name?', 'Bob')">Ask</button></body>`;

async function unsavedSite(t: { after: (fn: () => void) => void }) {
  const srv = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(req.url === '/next' ? '<title>Next</title>next page' : UNSAVED));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  return `http://127.0.0.1:${(srv.address() as { port: number }).port}/`;
}

/** Types into the form's text area through the live view (a real click and keys: the page may ask before it is left). */
async function typeInForm(v: Awaited<ReturnType<typeof viewer>>, url: string) {
  assert.ok(await until(() => v.got.some((x) => x.t === 'state' && x.url === url)));
  assert.ok(await until(() => v.got.some((x) => x.t === 'frame')));
  v.send({ t: 'mouse', type: 'mousePressed', x: 60, y: 30 });
  v.send({ t: 'mouse', type: 'mouseReleased', x: 60, y: 30 });
  v.send({ t: 'text', text: 'half-written' });
}

/** A second CDP client on the tab with this address, to read the page as it is. */
async function probeTab(m: CdpMux, url: string) {
  const probe = await m.caller();
  const { targetInfos } = await probe.cdp.call<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  const { sessionId } = await probe.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: targetInfos.find((x) => x.url === url)!.targetId, flatten: true });
  const read = async (expression: string) => (await probe.cdp.call<{ result: { value: any } }>('Runtime.evaluate', { expression, returnByValue: true }, sessionId, 3_000)).result.value;
  return { read, close: () => probe.client.close() };
}

const lastState = (v: Awaited<ReturnType<typeof viewer>>) => v.got.filter((x) => x.t === 'state').at(-1);

test('live view: the first viewer stays on the tab it asked for while others are open', { skip }, async () => {
  const m = await start();
  const probe = await m.caller();
  for (const p of ['asked', 'other']) await probe.cdp.call('Target.createTarget', { url: pageUrl + p });
  probe.client.close();
  const url = `${pageUrl}asked`;
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  assert.ok(await until(() => lastState(v)?.url === url));
  v.send({ t: 'shot' }); // answered after every step that still waits
  assert.ok(await until(() => v.got.some((x) => x.t === 'shot')));
  assert.deepEqual([...new Set(v.got.filter((x) => x.t === 'state' && x.url).map((x) => x.url))], [url]);
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('live view: "Leave site?" asks the viewer; Leave opens the new address', { skip }, async (t) => {
  await start();
  const url = await unsavedSite(t);
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  await typeInForm(v, url);
  v.send({ t: 'nav', url: `${url}next` });
  assert.ok(await until(() => lastState(v)?.dialog?.type === 'beforeunload'), 'the viewer is asked');
  const d = lastState(v).dialog;
  assert.equal(d.message, '', 'Chrome\'s own text, never a page\'s');
  assert.equal(d.origin, new URL(url).host);
  assert.equal(d.session, undefined, 'no CDP session goes to the viewer');
  v.send({ t: 'dialog', id: d.id, accept: true });
  assert.ok(await until(() => lastState(v)?.url === `${url}next`), 'the new address opens');
  assert.equal(lastState(v).dialog, null);
  assert.ok(!v.got.some((x) => x.t === 'error'), 'no "timed out" error');
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('live view: Stay keeps the page and its text; the tab is not frozen', { skip }, async (t) => {
  const m = await start();
  const url = await unsavedSite(t);
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  await typeInForm(v, url);
  v.send({ t: 'reload' });
  assert.ok(await until(() => lastState(v)?.dialog?.type === 'beforeunload'), 'Reload asks');
  // The question holds no queue: an answer from the app comes through while the reload waits.
  // Messages arrive in order: if the stale id were accepted, Chrome would reload and wipe the text before Stay runs.
  v.send({ t: 'dialog', id: 'an-older-question', accept: true });
  v.send({ t: 'dialog', id: lastState(v).dialog.id, accept: false });
  assert.ok(await until(() => lastState(v)?.dialog === null));
  const tab = await probeTab(m, url);
  assert.equal(await tab.read('t.value'), 'half-written', 'the text stays');
  tab.close();
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('live view: the last viewer leaving while the page asks answers Stay', { skip }, async (t) => {
  const m = await start();
  const url = await unsavedSite(t);
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  await typeInForm(v, url);
  v.send({ t: 'nav', url: `${url}next` });
  assert.ok(await until(() => lastState(v)?.dialog?.type === 'beforeunload'));
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
  const tab = await probeTab(m, url);
  // A page still held by its question answers nothing (Runtime.evaluate times out).
  assert.equal(await tab.read('t.value'), 'half-written', 'the page answers again, its text kept');
  tab.close();
});

test('live view: opening the phone layout on a page with unsaved text keeps it, nobody is asked', { skip }, async (t) => {
  const m = await start();
  const url = await unsavedSite(t);
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  await typeInForm(v, url);
  const probe = await m.caller();
  const { targetInfos } = await probe.cdp.call<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  const { sessionId } = await probe.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: targetInfos.find((x) => x.url === url)!.targetId, flatten: true });
  await probe.cdp.call('Page.enable', {}, sessionId);
  const closed: boolean[] = [];
  probe.cdp.on('event', (method: string, params: any, sid?: string) => {
    if (method === 'Page.javascriptDialogClosed' && sid === sessionId) closed.push(params.result === true);
  });
  const read = async (expression: string) => (await probe.cdp.call<{ result: { value: any } }>('Runtime.evaluate', { expression, returnByValue: true }, sessionId, 3_000)).result.value;
  assert.ok(await until(async () => (await read('t.value')) === 'half-written'));
  const wide = await read('innerWidth');
  v.send({ t: 'viewport', on: true, w: 390, h: 800, dpr: 2, mobile: true });
  assert.ok(await until(() => closed.length > 0), 'the phone-layout reload fired beforeunload and closed it');
  assert.deepEqual(closed, [false], 'the reload got Stay');
  assert.ok(await until(async () => (await read('innerWidth').catch(() => wide)) < wide), 'the phone layout is on, the page answers');
  assert.equal(await read('t.value'), 'half-written', 'the text stays');
  assert.ok(!v.got.some((x) => x.t === 'state' && x.dialog), 'nobody was asked');
  probe.client.close();
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('live view: an agent at work in the tab answers the page\'s question; the viewer is not asked', { skip }, async (t) => {
  const m = await start();
  const url = await unsavedSite(t);
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  await typeInForm(v, url);
  const tab = await probeTab(m, url);
  assert.ok(await until(async () => (await tab.read('t.value')) === 'half-written'));
  tab.close();
  const a = await m.caller('agent');
  const asked: string[] = [];
  a.cdp.on('event', (method: string, params: any) => method === 'Page.javascriptDialogOpening' && asked.push(params.type));
  const { targetInfos } = await a.cdp.call<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  const { sessionId } = await a.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: targetInfos.find((x) => x.url === url)!.targetId, flatten: true });
  await a.cdp.call('Page.enable', {}, sessionId);
  void a.cdp.call('Page.navigate', { url: `${url}next` }, sessionId).catch(() => {});
  assert.ok(await until(() => asked.includes('beforeunload')), 'the agent hears the question');
  assert.ok(await until(() => lastState(v)?.agent === true), 'the viewer sees the agent is at work');
  assert.ok(!v.got.some((x) => x.t === 'state' && x.dialog), 'the viewer is not asked while the agent works');
  v.send({ t: 'dialog', accept: false });
  await a.cdp.call('Page.handleJavaScriptDialog', { accept: true }, sessionId);
  assert.ok(await until(() => lastState(v)?.url === `${url}next`), 'the agent\'s answer counts, the viewer\'s is ignored');
  a.client.close();
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('live view: a prompt asks the viewer; its answer goes into the page', { skip }, async (t) => {
  const m = await start();
  const url = await unsavedSite(t);
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  assert.ok(await until(() => v.got.some((x) => x.t === 'frame')));
  v.send({ t: 'mouse', type: 'mousePressed', x: 60, y: 140 });
  v.send({ t: 'mouse', type: 'mouseReleased', x: 60, y: 140 });
  assert.ok(await until(() => lastState(v)?.dialog?.type === 'prompt'), 'the viewer is asked');
  assert.equal(lastState(v).dialog.message, 'Your name?');
  assert.equal(lastState(v).dialog.defaultPrompt, 'Bob');
  v.send({ t: 'dialog', id: lastState(v).dialog.id, accept: true, text: 'Ada' });
  const tab = await probeTab(m, url);
  assert.ok(await until(async () => (await tab.read('document.title')) === 'name:Ada'));
  tab.close();
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

/** Width of a JPEG from its SOF marker. */
function jpegWidth(b64: string) {
  const b = Buffer.from(b64, 'base64');
  for (let i = 2; i + 9 < b.length; ) {
    const mk = b[i + 1];
    if (mk >= 0xc0 && mk <= 0xc2) return b.readUInt16BE(i + 7);
    i += 2 + b.readUInt16BE(i + 2);
  }
  return 0;
}

test('live view: a still page gets one sharp picture; a change brings quick frames, then sharp again', { skip }, async (t) => {
  const m = await start();
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, pageUrl);
  // The size below restarts the screencast; Chrome refuses that while the tab still loads ("Not attached to an active
  // page"), so it goes to the tab once it has loaded.
  assert.ok(await until(() => lastState(v)?.url === pageUrl));
  const tab = await probeTab(m, pageUrl);
  assert.ok(await until(async () => (await tab.read('document.readyState').catch(() => '')) === 'complete'), 'the tab did not load');
  tab.close();
  v.send({ t: 'size', ack: true, w: 800, h: 600, dpr: 2 });
  const acked = new Set<unknown>();
  const ack = setInterval(() => { for (const x of v.got) if (x.t === 'frame' && !acked.has(x)) { acked.add(x); v.send({ t: 'ack' }); } }, 20);
  // Also when an assertion fails: a running interval would keep the test process alive forever.
  t.after(() => clearInterval(ack));
  assert.ok(await until(() => v.got.some((x) => x.t === 'frame' && x.still)), 'no sharp picture on a still page');
  // The capture's own repaint is not a change: no loop of pictures on a still page.
  const n = v.got.filter((x) => x.t === 'frame').length;
  await new Promise((r) => setTimeout(r, 2000));
  assert.ok(v.got.filter((x) => x.t === 'frame').length - n <= 1, 'pictures keep coming on a still page');
  // A change: quick frames again, then one more sharp picture.
  const before = v.got.length;
  v.send({ t: 'mouse', type: 'mousePressed', x: 60, y: 40 });
  v.send({ t: 'mouse', type: 'mouseReleased', x: 60, y: 40 });
  v.send({ t: 'text', text: 'moving ' });
  assert.ok(await until(() => v.got.slice(before).some((x) => x.t === 'frame' && !x.still)), 'no quick frame after a change');
  assert.ok(await until(() => v.got.slice(before).some((x) => x.t === 'frame' && x.still)), 'no sharp picture after the change');
  // Quick frames are smaller than the sharp picture. Compared here, after the change: before it, the first picture of
  // the page can be the full-window screenshot a new viewer gets at once (taken before its size arrived).
  const still = v.got.slice(before).find((x) => x.t === 'frame' && x.still);
  const moving = v.got.slice(before).find((x) => x.t === 'frame' && !x.still);
  assert.ok(jpegWidth(still.data) > jpegWidth(moving.data) * 1.3, `sharp ${jpegWidth(still.data)} vs moving ${jpegWidth(moving.data)}`);
  assert.equal(still.w, moving.w, 'same page size, so taps map the same');
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('live view video: the viewed tab arrives as WebRTC video at full pixel size; frames then carry only the size', { skip }, async (t) => {
  const m = await start();
  const recvPage = `<title>recv</title><script>
    window.cands = []; window.pc = new RTCPeerConnection();
    pc.onicecandidate = (e) => e.candidate && cands.push(e.candidate.toJSON());
    window.offer = async (sdp) => { await pc.setRemoteDescription(sdp); await pc.setLocalDescription(await pc.createAnswer()); return pc.localDescription.toJSON(); };
    window.stats = async () => { let o = {}; (await pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp') o = { decoded: r.framesDecoded, w: r.frameWidth, h: r.frameHeight }; }); return o; };
  </script>`;
  const pages = http.createServer((q, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(q.url === '/recv' ? recvPage : '<meta name="viewport" content="width=device-width"><body style="margin:0"><div id="c" style="font-size:40px"></div><script>let n=0;setInterval(()=>c.textContent=n++,30)</script>'));
  await new Promise<void>((r) => pages.listen(0, '127.0.0.1', r));
  t.after(() => {
    pages.closeAllConnections();
    pages.close();
  });
  const base = `http://127.0.0.1:${(pages.address() as { port: number }).port}`;
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, `${base}/target`);
  v.send({ t: 'size', ack: true, w: 393, h: 852, dpr: 3 });
  v.send({ t: 'viewport', on: true, w: 393, h: 700, dpr: 3, mobile: true });
  assert.ok(await until(() => v.got.some((x) => x.t === 'frame')));
  // The receiver: another tab of the same Chrome, in the role of the iPhone's WebKit or the web UI.
  const probe = await m.caller();
  const { targetId } = await probe.cdp.call<{ targetId: string }>('Target.createTarget', { url: `${base}/recv`, background: true });
  const { sessionId } = await probe.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  const ev = async (e: string) => (await probe.cdp.call<{ result: { value: any } }>('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  await until(async () => (await ev('typeof offer')) === 'function');
  v.send({ t: 'rtc-start' });
  let answered = false;
  let sent = 0;
  let stats: any = {};
  for (let i = 0; i < 200 && !(stats.decoded > 20); i++) {
    for (const x of v.got.filter((g) => g.t === 'rtc' && !g.done)) {
      x.done = true;
      if (x.sdp && !answered) {
        v.send({ t: 'rtc', sdp: await ev(`offer(${JSON.stringify(x.sdp)})`) });
        answered = true;
      } else if (x.candidate) await ev(`pc.addIceCandidate(${JSON.stringify(x.candidate)})`);
    }
    const cs = (await ev('cands')) as unknown[];
    for (; sent < cs.length; sent++) v.send({ t: 'rtc', candidate: cs[sent] });
    stats = await ev('stats()');
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(stats.decoded > 20, `no video frames: ${JSON.stringify(stats)} ${JSON.stringify(v.got.filter((x) => x.t === 'error' || x.t === 'notice'))}`);
  // Emulation keeps deviceScaleFactor at 1 so cross-origin OOPIFs (e.g. reCAPTCHA) are not clipped on a DPR-1 display.
  assert.ok(stats.w >= 390 && stats.h >= 690, `video at the fitted viewport (393x700), got ${stats.w}x${stats.h}`);
  // The video plays: no more pictures for this viewer, only the page size.
  v.send({ t: 'rtc-playing', on: true });
  assert.ok(await until(() => v.got.some((x) => x.t === 'meta' && x.w > 0)));
  const n = v.got.filter((x) => x.t === 'frame').length;
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(v.got.filter((x) => x.t === 'frame').length, n, 'pictures still sent while the video plays');
  await probe.cdp.call('Target.closeTarget', { targetId });
  probe.client.close();
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('isolated context: the task\'s tab there shows by its address, as pictures of that tab, never the video of another tab', { skip }, async (t) => {
  const m = await start();
  // Red in an agent's isolated context (Target.createBrowserContext), blue in the default context (the active tab there).
  const pages = http.createServer((q, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<body style="margin:0;background:${q.url === '/red' ? '#f00' : '#00f'}"></body>`));
  await new Promise<void>((r) => pages.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(pages.address() as { port: number }).port}`;
  const probe = await m.caller();
  const { browserContextId } = await probe.cdp.call<{ browserContextId: string }>('Target.createBrowserContext', {});
  const { targetId: red } = await probe.cdp.call<{ targetId: string }>('Target.createTarget', { url: `${base}/red`, browserContextId });
  const { targetId: blue } = await probe.cdp.call<{ targetId: string }>('Target.createTarget', { url: `${base}/blue` });
  t.after(async () => {
    await probe.cdp.call('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    await probe.cdp.call('Target.closeTarget', { targetId: blue }).catch(() => {});
    probe.client.close();
    pages.closeAllConnections();
    pages.close();
  });
  // Both are the task's; blue is the one it used last.
  claimTab('default', red, 'social');
  await new Promise((r) => setTimeout(r, 20));
  claimTab('default', blue, 'social');
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view);
  const shown = () => v.got.filter((x) => x.t === 'state').pop()?.active;
  v.send({ t: 'size', ack: true, w: 800, h: 600, dpr: 1 });
  assert.ok(await until(() => !!shown()), 'the viewer got no state');
  v.send({ t: 'newtab', open: true, url: `${base}/red`, task: 'social' });
  assert.ok(await until(() => shown() === red), `the isolated tab is not shown: ${shown()}`);
  // Video asked for: the isolated tab cannot be captured, so the video ends (no offer) and pictures of it come.
  const before = v.got.length;
  v.send({ t: 'rtc-start' });
  assert.ok(await until(() => v.got.slice(before).some((x) => x.t === 'rtc-end')), `no rtc-end for a tab that cannot be video: ${JSON.stringify(v.got.slice(before).filter((x) => x.t !== 'frame'))}`);
  assert.ok(!v.got.slice(before).some((x) => x.t === 'rtc' && x.sdp), 'a video offer for another tab');
  // The pictures are of the red tab (the old code captured the active default-context tab: blue).
  // Decoded with createImageBitmap, not Image.decode(): blue is a background tab here, and Chrome answers decode() only
  // with the page's next drawn frame, which a background tab may never draw (Runtime.evaluate then timed out).
  const pixel = async (jpeg: string) => {
    const r = await probe.cdp.call<{ result: { value: number[] } }>('Runtime.evaluate', {
      expression: `(async () => { const i = await createImageBitmap(await (await fetch('data:image/jpeg;base64,${jpeg}')).blob()); const c = new OffscreenCanvas(i.width, i.height); const x = c.getContext('2d'); x.drawImage(i, 0, 0); return [...x.getImageData(i.width >> 1, i.height >> 1, 1, 1).data]; })()`,
      awaitPromise: true,
      returnByValue: true,
    }, sess);
    return r.result.value;
  };
  const { sessionId: sess } = await probe.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: blue, flatten: true });
  assert.ok(await until(() => v.got.slice(before).some((x) => x.t === 'frame')), 'no picture after the video ended');
  const [r, g, b] = await pixel(v.got.slice(before).filter((x) => x.t === 'frame').pop().data);
  assert.ok(r > 200 && g < 60 && b < 60, `the picture is not the red isolated tab: rgb(${r}, ${g}, ${b})`);
  // Without an address: the tab the task used last (blue); the red tab was never navigated away.
  v.send({ t: 'newtab', open: true, task: 'social' });
  assert.ok(await until(() => shown() === blue), 'without an address the task\'s last used tab shows');
  const { targetInfos } = await probe.cdp.call<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  assert.equal(targetInfos.find((x) => x.targetId === red)?.url, `${base}/red`);
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
});

test('live video after a service restart: a new connection to the kept Chrome starts the video at the first try', { skip }, async () => {
  const m = await start();
  const { LiveVideo } = await import('./livevideo.ts');
  const c0 = await m.caller();
  const { targetId } = await c0.cdp.call<{ targetId: string }>('Target.createTarget', { url: pageUrl, background: true });
  try {
    // Each round is a service start: a fresh connection and a fresh LiveVideo; Chrome (and its extension) stays.
    for (let round = 0; round < 2; round++) {
      const c = await m.caller();
      const lv = new LiveVideo(() => c.cdp);
      await lv.show(targetId, pageUrl, 800, 600); // threw "No target with given id found" in the second round
      c.client.close();
    }
  } finally {
    await c0.cdp.call('Target.closeTarget', { targetId }).catch(() => {});
    c0.client.close();
  }
});

test("live video: an agent's auto-attach does not keep the extension's service worker from starting", { skip }, async () => {
  const m = await start();
  const { LiveVideo } = await import('./livevideo.ts');
  const c = await m.caller();
  const { targetId } = await c.cdp.call<{ targetId: string }>('Target.createTarget', { url: pageUrl, background: true });
  // An agent's client (chrome-devtools-mcp, Puppeteer) auto-attaches to every new target and waits for a debugger.
  c.cdp.on('event', (method: string, params: any) => {
    if (method !== 'Target.attachedToTarget' || !params?.waitingForDebugger) return;
    if (String(params.targetInfo?.url ?? '').startsWith('chrome-extension://')) {
      // What the mux does with an agent's auto-attach to an extension target: detach it at once (and let it run).
      void c.cdp.call('Target.detachFromTarget', { sessionId: params.sessionId }).catch(() => {});
    } else {
      // The agent's own client resumes the targets it manages.
      void c.cdp.call('Runtime.runIfWaitingForDebugger', {}, params.sessionId).catch(() => {});
    }
  });
  await c.cdp.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  try {
    // Threw "The live video extension did not load.": the paused worker never ran sw.js.
    const lv = new LiveVideo(() => c.cdp);
    await lv.show(targetId, pageUrl, 800, 600);
  } finally {
    await c.cdp.call('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    await c.cdp.call('Target.closeTarget', { targetId }).catch(() => {});
    c.client.close();
  }
});

test('live view on a phone: the mobile site (phone user agent), a switch to the desktop site, plain again after', { skip }, async () => {
  const m = await start();
  const page = http.createServer((q, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<body>${q.headers['sec-ch-ua-mobile'] ?? ''}|${q.headers['user-agent']}</body>`));
  await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(page.address() as { port: number }).port}/`;
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view, url);
  assert.ok(await until(() => v.got.some((x) => x.t === 'state' && x.url === url)));
  const probe = await m.caller();
  const { targetInfos } = await probe.cdp.call<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  const { sessionId } = await probe.cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: targetInfos.find((x) => x.url === url)!.targetId, flatten: true });
  const ev = async (e: string) => (await probe.cdp.call<{ result: { value: any } }>('Runtime.evaluate', { expression: e, returnByValue: true }, sessionId)).result.value;
  // An iPhone opens the view with Fit: phone size, and the page is loaded again as the phone's (mobile) site.
  v.send({ t: 'size', ack: true, w: 393, h: 852, dpr: 3 });
  v.send({ t: 'viewport', on: true, w: 393, h: 700, dpr: 3, mobile: true });
  assert.ok(await until(async () => /^\?1\|.*Mobile/.test(await ev('document.body.innerText'))), `mobile site: ${await ev('document.body.innerText')}`);
  // "Request desktop website": the desktop site again.
  v.send({ t: 'viewport', on: false, reload: true });
  assert.ok(await until(async () => /^\?0\|.*X11; Linux/.test(await ev('document.body.innerText'))), `desktop site: ${await ev('document.body.innerText')}`);
  // Nobody watches: the tab is the plain desktop Chrome again.
  v.close();
  assert.ok(await until(() => view.viewerCount === 0));
  assert.match(await ev('navigator.userAgent'), /X11; Linux/);
  probe.client.close();
  page.close();
});

test('live view: opening an address for a task twice shows its tab again; "+" reuses an empty tab', { skip }, async () => {
  await start();
  const view = new LiveView('default', () => browser!.mux);
  const v = await viewer(view);
  const tabs = () => (v.got.filter((x) => x.t === 'state').pop()?.tabs ?? []) as { id: string; url: string; task?: string }[];
  assert.ok(await until(() => tabs().length > 0), 'no tab list');
  const url = `${pageUrl}?open=1`;
  v.send({ t: 'newtab', open: true, url, task: 'tk1' });
  assert.ok(await until(() => tabs().some((t) => t.url === url && t.task === 'tk1')), 'the task got no tab on the address');
  const last = () => v.got.filter((x) => x.t === 'state').pop() as { active?: string } | undefined;
  const tk1 = () => tabs().find((t) => t.task === 'tk1')!.id;
  // Wait until the tab list is stable (no change for 500 ms) before counting: Chrome reports targets late.
  const settled = async () => {
    let n = -1;
    let since = Date.now();
    return until(() => {
      if (tabs().length !== n) { n = tabs().length; since = Date.now(); }
      return Date.now() - since >= 500;
    });
  };
  assert.ok(await settled(), 'tab list never settled');
  assert.ok(await until(() => last()?.active === tk1()), 'the task tab is not shown');
  const count = tabs().length;
  // The same address again (another card, ui open_browser): the same tab, no new one.
  v.send({ t: 'newtab', open: true, url: `${pageUrl}?open=2`, task: 'tk1' });
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(tabs().length, count, 'a second tab for the same site');
  // "+" twice: the second reuses the first empty tab when it is not the shown one.
  const before = new Set(tabs().map((t) => t.id));
  v.send({ t: 'newtab' });
  assert.ok(await until(() => tabs().length === count + 1), '"+" opened no tab');
  const fresh = tabs().find((t) => !before.has(t.id))!.id;
  // The new tab is shown only after Chrome reports it; selecting the task tab before that would change nothing.
  assert.ok(await until(() => last()?.active === fresh), 'the new empty tab is not shown');
  v.send({ t: 'tab', id: tk1() });
  assert.ok(await until(() => last()?.active === tk1()), 'the task tab is not shown again');
  v.send({ t: 'newtab' });
  // Reused: the same empty tab is shown again.
  assert.ok(await until(() => last()?.active === fresh), '"+" did not show the empty tab again');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(tabs().length, count + 1, '"+" made another empty tab instead of reusing one');
  v.close();
});

test("browser_mac endpoint: a task's connection needs the service's signature for that task", async () => {
  const { bridgeTaskSig } = await import('./chromebridge.ts');
  const ep = await startEndpoint('alice', () => null, TMP, null, 'alice');
  try {
    const opens = (q: string) =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${ep.port}/mac/${ep.token}${q}`);
        ws.once('open', () => { ws.close(); resolve(true); });
        ws.once('error', () => resolve(false));
      });
    const sig = bridgeTaskSig('alice', 't1');
    assert.equal(await opens(`?task=t1&sig=${sig}`), true);
    assert.equal(await opens('?task=t1'), false, 'no signature');
    assert.equal(await opens(`?task=t2&sig=${sig}`), false, "another task's signature");
    assert.equal(await opens(`?task=t1&sig=${bridgeTaskSig('bob', 't1')}`), false, "another person's");
    assert.equal(await opens(''), true, 'no task: a plain connection that gets no shares');
  } finally {
    for (const s of ep.servers) s.close();
  }
});

test('live view touch drag: a screenshot clearing inputK mid-drag does not re-probe or cancel the touch', async () => {
  const view = new LiveView('default', () => null) as any;
  const touches: Array<{ type: string; touchPoints: Array<{ x: number; y: number; id: number }> }> = [];
  let lastProbe: [number, number] | null = null;
  view.client = { closed: false };
  view.session = 's1';
  view.cssW = 390;
  view.metaW = 390;
  view.cssForW = 390;
  view.cdp = {
    call: async (method: string, params: any) => {
      if (method === 'Input.dispatchTouchEvent') {
        touches.push({ type: params.type, touchPoints: params.touchPoints });
        if (params.type === 'touchStart' && params.touchPoints?.[0]) {
          // Simulate Chrome scaling touches by 0.5x.
          lastProbe = [params.touchPoints[0].x * 0.5, params.touchPoints[0].y * 0.5];
        }
        return {};
      }
      if (method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('window.__dreamshiftT;')) {
        return { result: { value: lastProbe } };
      }
      return {};
    },
  };
  const v = { ws: { readyState: WebSocket.OPEN, send: () => {} }, fit: { w: 390, h: 700, dpr: 3, mobile: true }, picW: 390 };
  view.viewers.add(v);

  await view.input(v, { t: 'touch', type: 'touchStart', points: [{ x: 200, y: 600 }] });
  const afterStart = touches.length;
  assert.equal(touches[afterStart - 1].type, 'touchStart');
  assert.equal(touches[afterStart - 1].touchPoints[0].y, 1200, 'touchStart undoes the 0.5x scaling');
  assert.equal(view.touchActive, true);

  await view.input(v, { t: 'touch', type: 'touchMove', points: [{ x: 200, y: 580 }] });
  // Simulate a concurrent snapshot() or sendStill() finishing mid-drag and clearing inputK.
  view.inputK = null;
  await view.input(v, { t: 'touch', type: 'touchMove', points: [{ x: 200, y: 200 }] });
  await view.input(v, { t: 'touch', type: 'touchEnd' });

  const duringDrag = touches.slice(afterStart);
  assert.deepEqual(
    duringDrag.map((e) => [e.type, e.touchPoints[0]?.y ?? null]),
    [
      ['touchMove', 1160],
      ['touchMove', 400],
      ['touchEnd', null],
    ],
    'touchMove reuses touchStart scaling without dispatching probe touchStart/touchCancel mid-drag',
  );
  assert.equal(view.touchActive, false);
  assert.equal(view.touchK, null);
});

test('address bar: ↵ opens or searches as the list under it shows (looksLikeUrl), another scheme is refused', async () => {
  const view = new LiveView('default', () => null) as any;
  let opened = '';
  view.client = { closed: false };
  view.session = 's1';
  view.cdp = { call: async (_method: string, params: any) => { opened = params.url; return {}; } };
  const go = async (url: string) => {
    opened = '';
    await view.input({}, { t: 'nav', url });
    return opened;
  };
  assert.equal(await go('TypeError: x is not a function'), 'https://duckduckgo.com/?q=TypeError%3A%20x%20is%20not%20a%20function');
  assert.equal(await go('site:github.com dreamshift'), 'https://duckduckgo.com/?q=site%3Agithub.com%20dreamshift');
  assert.equal(await go('localhost:5173'), 'http://localhost:5173/');
  assert.equal(await go('about:blank'), 'about:blank');
  await assert.rejects(go('chrome://settings'), /web address/);
});

test('live view snapshot: a pending initial snapshot does not block pointer input', async () => {
  const view = new LiveView('default', () => null) as any;
  const clicks: string[] = [];
  let releaseShot!: () => void;
  view.client = { closed: false };
  view.session = 's1';
  view.cssW = 800;
  view.metaW = 800;
  view.cssForW = 800;
  view.cdp = {
    call: async (method: string, params: any) => {
      if (method === 'Page.captureScreenshot') {
        await new Promise<void>((r) => (releaseShot = r));
        return { data: '' };
      }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, scale: 1 } };
      if (method === 'Input.dispatchMouseEvent') clicks.push(params.type);
      return {};
    },
  };
  const v = { ws: { readyState: WebSocket.OPEN, send: () => {} }, fit: null, picW: 800 };
  view.viewers.add(v);

  const snap = view.snapshot();
  await view.input(v, { t: 'mouse', type: 'mousePressed', x: 60, y: 40 });
  assert.deepEqual(clicks, ['mousePressed'], 'click reached the page while snapshot() was still pending');
  releaseShot();
  await snap;
});

test('live view remove: closing the last active viewer while a parked viewer remains unpauses agents and stops screencast', async () => {
  let paused = false;
  const mux = { get paused() { return paused; }, setPaused(on: boolean) { paused = on; }, agentActive: () => false, listClients: () => [] };
  const calls: string[] = [];
  const view = new LiveView('default', () => mux as any) as any;
  view.client = { closed: false };
  view.session = 's1';
  view.casting = true;
  view.cdp = { call: async (method: string) => (calls.push(method), {}) };
  const parked = { ws: { readyState: WebSocket.OPEN, send: () => {} }, fit: null, parked: true };
  const active = { ws: { readyState: WebSocket.OPEN, send: () => {} }, fit: { w: 390, h: 700, dpr: 2, mobile: true } };
  view.viewers.add(parked);
  view.viewers.add(active);
  await view.input(active, { t: 'pause', on: true, task: 't1' });
  assert.equal(paused, true);
  await view.remove(active);
  assert.deepEqual([paused, view.manualPause, view.takenFrom, view.casting], [false, false, null, false]);
  assert.ok(calls.includes('Page.stopScreencast'));
  assert.ok(!calls.includes('Page.startScreencast'));
});

test("live view: closing the watched tab shows the chat's other tab, not the newest tab of another chat", async () => {
  const view = new LiveView('default', () => null) as any;
  const attached: string[] = [];
  // Chrome has no tab a2 any more (alive), so the view picks another.
  view.cdp = { call: async (method: string, params: any) => (method === 'Target.getTargets' ? { targetInfos: [] } : method === 'Target.attachToTarget' ? (attached.push(params.targetId), { sessionId: `s-${params.targetId}` }) : {}) };
  // Chat A's tab, then a tab chat B's agent opened, then chat A's second tab, the one shown.
  for (const [id, task] of [['a1', 'chat-a'], ['b1', 'chat-b'], ['a2', 'chat-a']]) {
    view.tabs.set(id, { id, url: `https://example.com/${id}`, title: id });
    claimTab('default', id, task);
  }
  view.target = 'a2';
  view.session = 's-a2';
  view.viewers.add({ ws: { readyState: WebSocket.OPEN, bufferedAmount: 0, send: () => {} }, fit: null });
  view.onEvent('Target.targetDestroyed', { targetId: 'a2' });
  await view.busy;
  assert.deepEqual(attached, ['a1']);
});
