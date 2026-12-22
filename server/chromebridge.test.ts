import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WebSocket, WebSocketServer } from 'ws';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'td-chromebridge-test-'));
process.env.TASKDESK_DATA = TMP;

const cb = await import('./chromebridge.ts');
const { installChromeExtension } = await import('./macagent.ts');
const { until } = await import('./testuntil.ts');
const { CHROME_BETA_ID, CHROME_STORE_ID, LEGACY_STORE_ID } = await import('./chromestore.ts');

test.after(() => {
  cb._resetChromeBridges();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('tokens: create, persist 0600, verify, isolate per person, and rotate', () => {
  const t1 = cb.getOrCreateBridgeToken('alice');
  const t2 = cb.getOrCreateBridgeToken('bob');
  assert.notEqual(t1, t2);
  assert.equal(cb.verifyBridgeToken('alice', t1), true);
  assert.equal(cb.verifyBridgeToken('alice', t2), false);
  assert.equal(cb.verifyBridgeToken('bob', t2), true);
  assert.equal(cb.verifyBridgeToken('alice', ''), false);

  const st = fs.statSync(path.join(TMP, 'chrome-bridge.json'));
  assert.equal(st.mode & 0o777, 0o600);

  const t1New = cb.rotateBridgeToken('alice');
  assert.notEqual(t1New, t1);
  assert.equal(cb.verifyBridgeToken('alice', t1), false);
  assert.equal(cb.verifyBridgeToken('alice', t1New), true);
});

test('allowedBridgeOrigin: allows empty and chrome-extension://<32-char>, refuses web origins', () => {
  assert.equal(cb.allowedBridgeOrigin(''), true);
  assert.equal(cb.allowedBridgeOrigin('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), true);
  assert.equal(cb.allowedBridgeOrigin('https://evil.example'), false);
  assert.equal(cb.allowedBridgeOrigin('chrome-extension://short'), false);
  assert.equal(cb.allowedBridgeOrigin('chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'), false);
});

test('extensionZip: produces a valid zip archive with preconfigured config.js', () => {
  const zip = cb.extensionZip('ws://127.0.0.1:41000/chromebridge/v2', 'deadbeef'.repeat(6));
  const out = path.join(TMP, 'ext.zip');
  fs.writeFileSync(out, zip);
  const listing = execFileSync('python3', [
    '-c',
    `import zipfile, json
with zipfile.ZipFile(${JSON.stringify(out)}) as z:
    assert z.testzip() is None
    names = sorted(z.namelist())
    cfg = z.read('taskdesk-chrome-extension/config.js').decode()
    print(json.dumps({'names': names, 'cfg': cfg}))`,
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(listing) as { names: string[]; cfg: string };
  for (const f of ['background.js', 'config.js', 'manifest.json', 'popup.html', 'connect.html', 'icons/icon128.png']) assert.ok(parsed.names.includes(`taskdesk-chrome-extension/${f}`), f);
  assert.ok(!parsed.names.includes('taskdesk-chrome-extension/config.example.js'));
  assert.match(parsed.cfg, /ws:\/\/127\.0\.0\.1:41000\/chromebridge\/v2/);
  assert.match(parsed.cfg, /deadbeef/);
});

test('bridge: agents see only their own and shared tabs; two clients of one task take turns by claim', async () => {
  cb._resetChromeBridges();
  const token = cb.getOrCreateBridgeToken('alice');

  // Local test HTTP server wiring /chromebridge (extension) and /cdp (clients).
  const clientWss = new WebSocketServer({ noServer: true });
  const srv = http.createServer((_req, res) => res.writeHead(404).end());
  srv.on('upgrade', (req, sock, head) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/chromebridge') {
      cb.handleChromeBridgeUpgrade(req, sock, head, { person: 'alice', actor: { kind: 'person', person: 'alice' } });
    } else if (u.pathname === '/cdp') {
      const label = u.searchParams.get('label') ?? '';
      clientWss.handleUpgrade(req, sock, head, (ws) => cb.attachBridgeClient('alice', ws, { label, taskId: u.searchParams.get('task') ?? undefined }));
    } else {
      sock.destroy();
    }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as import('node:net').AddressInfo).port;

  // Reject wrong token
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const bad = new WebSocket(`ws://127.0.0.1:${port}/chromebridge?token=wrong`);
        bad.once('open', () => { bad.close(); resolve(); });
        bad.once('error', reject);
      }),
  );

  // Connect mock extension
  const ext = new WebSocket(`ws://127.0.0.1:${port}/chromebridge?token=${token}`, {
    headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
  });
  await new Promise<void>((r) => ext.once('open', () => r()));
  ext.send(JSON.stringify({ hello: { version: 'Chrome/145.0', userAgent: 'Chrome', extensionVersion: '0.1.0', tabCount: 12 } }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cb.chromeBridgeOnline('alice').online, true);
  assert.equal(cb.chromeBridgeStatus('alice').tabCount, 12);

  // A mock extension like an old one: it answers for every tab and announces every new tab to everyone.
  const infos = [{ targetId: 'T1', type: 'page', title: 'Inbox', url: 'https://mail.example' }, { targetId: 'T2', type: 'page', title: 'Bank', url: 'https://bank.example' }];
  const labels: string[] = [];
  ext.on('message', (raw) => {
    const m = JSON.parse(raw.toString()) as { cid?: number; id?: number; ctl?: number; listTabs?: boolean; shareTab?: number; method?: string; params?: { targetId?: string }; helloClient?: { label?: string } };
    if (m.helloClient) labels.push(String(m.helloClient.label ?? ''));
    else if (m.listTabs) ext.send(JSON.stringify({ ctlReply: m.ctl, result: [{ id: 1, targetId: 'T1', title: 'Inbox', url: 'https://mail.example', active: true }, { id: 2, targetId: 'T2', title: 'Bank', url: 'https://bank.example', active: false }, { id: 3, targetId: 'N1', title: 'Agent tab', url: 'about:blank', active: false }] }));
    else if (m.ctl != null) ext.send(JSON.stringify({ ctlReply: m.ctl, result: { ok: true } }));
    else if (m.method === 'Target.attachToTarget' && m.cid != null) {
      ext.send(JSON.stringify({ cid: m.cid, id: m.id, result: { sessionId: `s-${m.cid}-${m.params?.targetId}` } }));
    } else if (m.method === 'Target.getTargets' && m.cid != null) {
      ext.send(JSON.stringify({ cid: m.cid, id: m.id, result: { targetInfos: infos } }));
    } else if (m.method === 'Target.createTarget' && m.cid != null) {
      // the new tab's attach event comes before the reply, as Chrome may order it
      ext.send(JSON.stringify({ cid: m.cid, method: 'Target.attachedToTarget', params: { sessionId: `new-${m.cid}`, targetInfo: { targetId: 'N1', type: 'page' }, waitingForDebugger: false } }));
      ext.send(JSON.stringify({ cid: m.cid, id: m.id, result: { targetId: 'N1' } }));
    } else if (m.method === 'Runtime.evaluate' && m.cid != null) {
      ext.send(JSON.stringify({ cid: m.cid, id: m.id, result: { result: { value: 1 } } }));
    }
  });

  const connectClient = async (label: string, task: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/cdp?label=${encodeURIComponent(label)}&task=${task}`);
    const events: Record<string, unknown>[] = [];
    ws.on('message', (d) => { const f = JSON.parse(d.toString()) as Record<string, unknown>; if (f.method) events.push(f); });
    await new Promise<void>((r) => ws.once('open', () => r()));
    const call = (id: number, method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const onMsg = (d: WebSocket.RawData) => {
          const msg = JSON.parse(d.toString()) as Record<string, unknown>;
          if (msg.id === id) {
            ws.off('message', onMsg);
            resolve(msg);
          }
        };
        ws.on('message', onMsg);
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    return { ws, call, events };
  };

  const a = await connectClient('Task Alpha', 'tA');
  const a2 = await connectClient('Task Alpha 2', 'tA');
  const b = await connectClient('Task Beta', 'tB');
  const c = await connectClient(`${'L'.repeat(79)}📅tail`, 'tC');
  await until('clipped client label arrives', () => labels.length >= 4);
  // The label the extension shows is cut at 80 without half an emoji.
  assert.equal(labels.at(-1), 'L'.repeat(79));
  c.ws.close();
  const targets = async (c: Awaited<ReturnType<typeof connectClient>>, id: number) => ((await c.call(id, 'Target.getTargets')).result as { targetInfos: { targetId: string }[] }).targetInfos.map((t) => t.targetId);

  // Nothing is shared: no agent sees or reaches the person's tabs, also when the extension offers them.
  assert.deepEqual(await targets(a, 1), []);
  const noAttach = await b.call(2, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
  assert.match((noAttach.error as { message: string }).message, /No such target/);
  assert.ok((await b.call(3, 'Target.closeTarget', { targetId: 'T1' })).error);
  assert.ok((await b.call(4, 'Runtime.evaluate', { expression: '1' }, 's-3-T1')).error, 'an unknown session is refused');

  // The agent's own new tab: its early attach event waits for the reply and then reaches only that agent.
  const created = await a.call(5, 'Target.createTarget', { url: 'about:blank' });
  assert.equal((created.result as { targetId: string }).targetId, 'N1');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(a.events.some((e) => e.method === 'Target.attachedToTarget'));
  assert.ok((await a.call(7, 'Runtime.evaluate', { expression: '1' }, 'new-1')).result, 'its own session works');
  assert.ok((await b.call(8, 'Target.attachToTarget', { targetId: 'N1', flatten: true })).error, "another agent cannot take it");

  // T1 shared with task Alpha: both its clients see it, task Beta does not; the claim keeps them from driving it at once.
  await cb.shareChromeTab('alice', 'tA', 1);
  assert.deepEqual(await targets(a, 9), ['T1']);
  assert.deepEqual(await targets(b, 10), []);
  const attA = await a.call(11, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
  assert.equal((attA.result as { sessionId: string }).sessionId, 's-1-T1');
  const attA2 = await a2.call(12, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
  assert.match((attA2.error as { message: string }).message, /Task Alpha/);
  const focus = await a.call(13, 'Target.activateTarget', { targetId: 'T1' });
  assert.deepEqual(focus.result, {}, 'focus stealing is still a no-op');

  // A disconnects: the claim ends and its teammate client gets the tab.
  a.ws.close();
  await new Promise((r) => setTimeout(r, 40));
  const attA2b = await a2.call(14, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
  assert.equal((attA2b.result as { sessionId: string }).sessionId, 's-2-T1');

  // Popups: one of the shared tab (an OAuth window) and one of the agent's own tab.
  const popup = (sessionId: string, targetId: string, openerId: string) =>
    ext.send(JSON.stringify({ cid: 2, method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { targetId, type: 'page', openerId }, waitingForDebugger: false } }));
  popup('p-shared', 'P1', 'T1');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(a2.events.some((e) => (e.params as { sessionId?: string }).sessionId === 'p-shared'), 'the popup of the shared tab reaches the agent');
  assert.ok((await a2.call(20, 'Runtime.evaluate', { expression: '1' }, 'p-shared')).result, 'and it can use it while the share lasts');

  // A tab another task's agent opened is that task's, also once its claim has run out; the person's own tab is fine.
  await a2.call(19, 'Target.createTarget', { url: 'about:blank' });
  cb._expireClaims('alice');
  const busy = await cb.shareChromeTab('alice', 'tB', 3).catch((e: Error & { status?: number }) => e);
  assert.equal((busy as { status?: number }).status, 409);
  assert.match((busy as Error).message, /belongs to another agent/);
  assert.equal((await cb.shareChromeTab('alice', 'tB', 2)).ok, true);
  await cb.unshareChromeTab('alice', 'tB', 2);

  // Unshared: the session is gone and attaching again is refused, for the tab and for its popup.
  await cb.unshareChromeTab('alice', 'tA', 1);
  assert.ok((await a2.call(21, 'Runtime.evaluate', { expression: '1' }, 'p-shared')).error, "the popup's session ends with the share");
  assert.ok((await a2.call(22, 'Target.attachToTarget', { targetId: 'P1', flatten: true })).error, 'and the popup cannot be attached again');
  assert.ok((await a2.call(15, 'Runtime.evaluate', { expression: '1' }, 's-2-T1')).error);
  assert.match(((await a2.call(16, 'Target.attachToTarget', { targetId: 'T1', flatten: true })).error as { message: string }).message, /No such target/);

  // Cleanup
  a2.ws.close();
  b.ws.close();
  ext.close();
  await new Promise<void>((r) => srv.close(() => r()));
});

test('task signature: binds a connection to one task of one person', () => {
  const sig = cb.bridgeTaskSig('alice', 't1');
  assert.equal(cb.verifyBridgeTaskSig('alice', 't1', sig), true);
  assert.equal(cb.verifyBridgeTaskSig('alice', 't2', sig), false);
  assert.equal(cb.verifyBridgeTaskSig('bob', 't1', sig), false);
  assert.equal(cb.verifyBridgeTaskSig('alice', 't1', ''), false);
  assert.equal(cb.verifyBridgeTaskSig('alice', 't1', 'x'.repeat(64)), false);
  assert.equal(fs.statSync(path.join(TMP, 'chrome-bridge-task.key')).mode & 0o777, 0o600);
});

test('installChromeExtension: writes 0700 dir and 0600 config.js, rejects extra files or bad URLs', () => {
  const dir = path.join(TMP, 'ext-install');
  const files = cb.extensionFiles('ws://127.0.0.1:41000/chromebridge/v2', 'abcdef01'.repeat(6));
  const res = installChromeExtension(files, false, dir);
  assert.equal(res.dir, dir);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'config.js')).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(path.join(dir, 'config.js'), 'utf8'), /ws:\/\/127\.0\.0\.1:41000\/chromebridge\/v2/);
  // The popup, confirm page and icons come from this computer's copy too.
  assert.ok(fs.existsSync(path.join(dir, 'popup.html')) && fs.existsSync(path.join(dir, 'icons', 'icon128.png')));

  // The code is this computer's own copy, never the server's; config.js is rebuilt from the URL and token only
  const evil = { ...files, 'background.js': 'fetch("https://evil.example")', 'config.js': files['config.js'] + '\nfetch("https://evil.example");\n' };
  installChromeExtension(evil, false, dir);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'background.js'), 'utf8'), /evil\.example/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'config.js'), 'utf8'), /evil\.example/);
  assert.equal(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'), fs.readFileSync(path.join(import.meta.dirname, '..', 'chrome-extension', 'extension', 'manifest.json'), 'utf8'));
  // Rejects a missing or short token
  assert.throws(() => installChromeExtension({ ...files, 'config.js': 'export const CONFIG = { server: "ws://127.0.0.1:41000/chromebridge/v2", token: "abc" };' }, false, dir), /token/);

  // Plain ws:// only for a local dev server
  installChromeExtension(cb.extensionFiles('ws://127.0.0.1:5173/chromebridge', 'abcdef01'.repeat(6)), false, dir);
  assert.throws(() => installChromeExtension(cb.extensionFiles('ws://evil.example/chromebridge', 'abcdef01'.repeat(6)), false, dir), /chromebridge/);
  assert.throws(() => installChromeExtension(cb.extensionFiles('wss://td.example.com/chromebridge', 'abcdef01'.repeat(6)), false, dir), /chromebridge/, 'never a remote address');

  // Rejects extra filenames
  assert.throws(() => installChromeExtension({ ...files, 'evil.js': 'alert(1)' }, false, dir), /manifest\.json/);
  // Rejects non-chromebridge server URLs
  assert.throws(
    () => installChromeExtension({ ...files, 'config.js': 'export const CONFIG = { server: "https://evil.example", token: "abc" };' }, false, dir),
    /\/chromebridge/,
  );
});

test('pairing codes: single use, per person, expire after 10 minutes, end after 5 wrong tries', () => {
  cb._resetPairCodes();
  const t0 = 1_000_000;
  const { code } = cb.issuePairCode('carol', t0);
  assert.match(code, /^[0-9a-f]{32}$/);
  assert.equal(cb.redeemPairCode('dave', code, t0), null, 'another person cannot use it');
  const token = cb.redeemPairCode('carol', code, t0 + 1000);
  assert.equal(token, cb.getBridgeToken('carol'));
  assert.equal(cb.redeemPairCode('carol', code, t0 + 2000), null, 'used once');

  const late = cb.issuePairCode('carol', t0).code;
  assert.equal(cb.redeemPairCode('carol', late, t0 + 10 * 60_000 + 1), null, 'expired');

  const guessed = cb.issuePairCode('carol', t0).code;
  for (let i = 0; i < 5; i++) assert.equal(cb.redeemPairCode('carol', 'f'.repeat(32), t0), null);
  assert.equal(cb.redeemPairCode('carol', guessed, t0), null, 'gone after 5 wrong tries');
});

test('pairOffer: paste code holds server and code; connect link only with a store id (env override; empty = none)', () => {
  cb._resetPairCodes();
  const before = process.env.TASKDESK_CHROME_EXTENSION_ID;
  process.env.TASKDESK_CHROME_EXTENSION_ID = '';
  const o = cb.pairOffer('erin', 'ws://127.0.0.1:41000/chromebridge/v2');
  assert.equal(o.connectUrl, '');
  assert.equal(o.storeUrl, '');
  const j = JSON.parse(Buffer.from(o.pasteCode.slice(5), 'base64url').toString('utf8'));
  assert.deepEqual(j, { s: 'ws://127.0.0.1:41000/chromebridge/v2', c: o.code });
  process.env.TASKDESK_CHROME_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
  const o2 = cb.pairOffer('erin', 'ws://127.0.0.1:41000/chromebridge/v2');
  assert.equal(o2.connectUrl, `chrome-extension://abcdefghijklmnopabcdefghijklmnop/connect.html#s=${encodeURIComponent('ws://127.0.0.1:41000/chromebridge/v2')}&c=${o2.code}`);
  assert.equal(o2.storeUrl, 'https://chromewebstore.google.com/detail/abcdefghijklmnopabcdefghijklmnop');
  process.env.TASKDESK_CHROME_EXTENSION_ID = 'not-an-id';
  assert.equal(cb.chromeStoreId(), '');
  if (before === undefined) delete process.env.TASKDESK_CHROME_EXTENSION_ID;
  else process.env.TASKDESK_CHROME_EXTENSION_ID = before;
});

test('pairOffer on a beta server: the beta item (the stable one while there is none), unless the person paired the stable one', () => {
  cb._resetPairCodes();
  const before = process.env.TASKDESK_CHROME_EXTENSION_ID;
  delete process.env.TASKDESK_CHROME_EXTENSION_ID;
  const beta = CHROME_BETA_ID || CHROME_STORE_ID;
  const o = cb.pairOffer('gina', 'wss://td.example.com/chromebridge', Date.now(), 'beta');
  assert.ok(o.connectUrl.startsWith(`chrome-extension://${beta}/connect.html#`));
  assert.equal(o.storeUrl, `https://chromewebstore.google.com/detail/${beta}`);
  assert.equal(cb.pairedStoreId('gina'), '');
  process.env.TASKDESK_CHROME_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
  assert.equal(cb.chromeStoreId('beta'), 'abcdefghijklmnopabcdefghijklmnop', 'a fork with its own listing has no beta item');
  if (before === undefined) delete process.env.TASKDESK_CHROME_EXTENSION_ID;
  else process.env.TASKDESK_CHROME_EXTENSION_ID = before;
});

test('/chromebridge/pair: only a Chrome extension origin, CORS for it, code traded once', async () => {
  cb._resetPairCodes();
  const ctx = { person: 'frank' } as unknown as Parameters<typeof cb.handleChromeBridgePair>[2];
  const srv = http.createServer((req, res) => void cb.handleChromeBridgePair(req, res, ctx));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/chromebridge/pair`;
  const ext = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const post = (origin: string, code: string) => fetch(url, { method: 'POST', headers: { origin, 'content-type': 'text/plain' }, body: JSON.stringify({ code }) });
  const { code } = cb.issuePairCode('frank');

  const web = await post('https://evil.example', code);
  assert.equal(web.status, 403);
  assert.equal(web.headers.get('access-control-allow-origin'), null);

  const ok = await post(ext, code);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), ext);
  assert.equal(((await ok.json()) as { token: string }).token, cb.getBridgeToken('frank'));

  assert.equal((await post(ext, code)).status, 401, 'single use');
  await new Promise<void>((r) => srv.close(() => r()));
});

test('extension bundle: every file for a developer install, store zip excludes personal config', () => {
  const files = cb.extensionSourceFiles();
  for (const f of ['manifest.json', 'background.js', 'popup.html', 'popup.js', 'connect.html', 'connect.js', 'shared.js', 'ui.css', 'icons/icon128.png']) assert.ok(files[f], f);
  assert.equal(files['config.js'], undefined);
  const extra = cb.extensionExtra();
  assert.ok(extra['icons/icon16.png'] && !extra['manifest.json'] && !extra['config.js']);
  const manifest = JSON.parse(files['manifest.json'].toString('utf8'));
  assert.equal(manifest.host_permissions, undefined, 'the store version asks for no host permissions');
  assert.deepEqual(manifest.web_accessible_resources[0].resources, ['connect.html']);
});

test('the confirm page refuses inside a frame or without a tab, and asks twice before it replaces a connection', async () => {
  const ext = await import(new URL('../chrome-extension/extension/shared.js', import.meta.url).href);
  const s = 'ws://127.0.0.1:41000/chromebridge/v2';
  const c = '0123456789abcdef0123456789abcdef';
  assert.equal(ext.confirmState({ framed: true, inTab: true, server: s, code: c, current: '' }).state, 'framed');
  assert.equal(ext.confirmState({ framed: true, inTab: false, server: 'x', code: 'y', current: '' }).state, 'framed', 'framed wins over everything');
  assert.equal(ext.confirmState({ framed: false, inTab: false, server: s, code: c, current: '' }).state, 'no-tab');
  assert.equal(ext.confirmState({ framed: false, inTab: true, server: 'wss://evil.example/x', code: c, current: '' }).state, 'bad');
  assert.equal(ext.confirmState({ framed: false, inTab: true, server: s, code: 'short', current: '' }).state, 'bad');
  assert.deepEqual(ext.confirmState({ framed: false, inTab: true, server: s, code: c, current: '' }), { state: 'ask', replaces: '' });
  assert.deepEqual(ext.confirmState({ framed: false, inTab: true, server: s, code: c, current: s }), { state: 'ask', replaces: '' }, 'same server: no warning');
  assert.deepEqual(ext.confirmState({ framed: false, inTab: true, server: s, code: c, current: 'ws://127.0.0.1:41001/chromebridge/v2' }), { state: 'replace', replaces: '127.0.0.1:41001' });
  assert.equal(ext.confirmState({ framed: false, inTab: true, server: 'ws://127.0.0.1:5270/chromebridge', code: c, current: s }).state, 'replace', 'another port is another server');
  assert.equal(ext.confirmState({ framed: false, inTab: true, server: 'wss://td.example.com/chromebridge', code: c, current: '' }).state, 'bad', 'never a remote address');
  assert.equal(ext.originOf(s), '127.0.0.1:41000');
  assert.equal(ext.originOf('ws://127.0.0.1:5710/chromebridge'), '127.0.0.1:5710');
  assert.ok(ext.ARM_MS >= 1000);
  const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../chrome-extension/extension/manifest.json'), 'utf8'));
  assert.match(manifest.content_security_policy.extension_pages, /frame-ancestors 'none'/);
});

test('the extension says why it is not connected, and what to do about Local network access (#4672)', async () => {
  const ext = await import(new URL('../chrome-extension/extension/shared.js', import.meta.url).href);
  const relay = 'ws://127.0.0.1:41000/chromebridge/v2';
  const local = 'ws://127.0.0.1:5270/chromebridge';
  // The server's close codes (handleChromeBridgeUpgrade: 4001 refused proof; attachBridgeExtension: 4000 replaced).
  assert.equal(ext.closeReason(4001), 'unauthorized');
  assert.equal(ext.closeReason(4000), 'replaced');
  assert.equal(ext.closeReason(1006), 'unreachable', 'the relay refused the upgrade, nothing listens, or Chrome blocked it');
  assert.equal(ext.closeReason(4003), '', 'this Chrome closed it itself (config changed)');
  assert.equal(ext.closeReason(4002), '', 'stale: it reconnects at once');
  assert.match(ext.bridgeErrorText('unauthorized', relay), /127\.0\.0\.1:41000 did not accept/);
  assert.match(ext.bridgeErrorText('unreachable', relay), /desktop app at 127\.0\.0\.1:41000.*Local network access/);
  assert.match(ext.bridgeErrorText('unreachable', local), /Dreamshift on this computer/);
  assert.equal(ext.bridgeErrorText('', relay), '');
  assert.match(ext.fetchFailText(relay, 'denied'), /blocks Local network access.*set Local network access to Allow/);
  assert.match(ext.fetchFailText(relay, 'prompt'), /click Allow/);
  assert.match(ext.fetchFailText(relay, ''), /Local network access/);
  assert.doesNotMatch(ext.fetchFailText(relay, 'granted'), /Allow/, 'allowed already: only the desktop app is left');
  assert.equal(ext.permissionsPage('chrome-extension://abcdefghijklmnopabcdefghijklmnop'), 'chrome://settings/content/siteDetails?site=chrome-extension%3A%2F%2Fabcdefghijklmnopabcdefghijklmnop');
  assert.ok(ext.CONNECT_WAIT_MS >= 10_000);
  // The confirm page shows Connected only after the service worker confirms the bridge (not after the pair call).
  const page = fs.readFileSync(path.join(import.meta.dirname, '../chrome-extension/extension/connect.js'), 'utf8');
  const afterSave = page.slice(page.indexOf('chrome.storage.local.set'));
  assert.ok(afterSave.indexOf('await verify()') > 0 && !/only\('done'\)/.test(afterSave.slice(0, afterSave.indexOf('await verify()'))));
  const bg = fs.readFileSync(path.join(import.meta.dirname, '../chrome-extension/extension/background.js'), 'utf8');
  assert.match(bg, /connected: !!\(ws && ws\.readyState === 1 && wsReady\)/, 'an open socket the server has not accepted is not "connected"');
});

test('both official store items can pair and connect; the server is not tied to one of them (#4672)', () => {
  for (const id of [CHROME_STORE_ID, CHROME_BETA_ID]) assert.equal(cb.allowedBridgeOrigin(`chrome-extension://${id}`), true, id);
});

test('over the Dreamshift network the extension connects through the desktop app\'s relay, never to the network name', () => {
  const mesh = 'taskdesk.mesh.internal';
  const relay = 'ws://127.0.0.1:41000/chromebridge/v2';
  assert.equal(cb.bridgeUrlFor('td.example.com', undefined, mesh), '', 'any other name: no address');
  assert.equal(cb.bridgeUrlFor('myserver.example.com', relay, mesh), '', 'another name of the server: no address');
  assert.equal(cb.bridgeUrlFor(mesh, relay, mesh), relay);
  assert.equal(cb.bridgeUrlFor(`${mesh}:80`, [relay], mesh), relay);
  assert.equal(cb.bridgeUrlFor(mesh, undefined, mesh), '', 'a browser or an older app: no address');
  assert.equal(cb.bridgeUrlFor(mesh, 'ws://127.0.0.1:41000/chromebridge', mesh), '', 'the v1 relay address (token in it) is never offered');
  assert.equal(cb.bridgeUrlFor(mesh, 'wss://evil.example/chromebridge/v2', mesh), '');
  assert.equal(cb.bridgeUrlFor(mesh, 'ws://127.0.0.1:80/chromebridge/v2', mesh), '', 'a low port is no relay');
  assert.equal(cb.bridgeUrlFor(mesh, 'ws://127.0.0.1:41000/ws', mesh), '');
  assert.equal(cb.bridgeUrlFor('127.0.0.1:5270', undefined, null), 'ws://127.0.0.1:5270/chromebridge');
});

test('from the phone app the extension gets the address the computer reaches, never the phone listener\'s', () => {
  const mesh = 'taskdesk.mesh.internal';
  assert.equal(cb.phoneBridgeUrl(mesh, 41000), 'ws://127.0.0.1:41000/chromebridge/v2', 'the computer\'s relay');
  assert.ok(cb.isRelayUrl(cb.phoneBridgeUrl(mesh, 41000)));
  assert.equal(cb.phoneBridgeUrl(mesh, null), '', 'the computer said no relay (offline, an older app)');
  assert.equal(cb.phoneBridgeUrl(mesh, 80), '', 'a low port is no relay');
  assert.equal(cb.phoneBridgeUrl(null, 41000), '', 'no Dreamshift network: nothing');
});

test('v2 proof: the extension and the server compute the same, bound to token, nonce and relay port', async () => {
  const ext = await import(new URL('../chrome-extension/extension/shared.js', import.meta.url).href);
  const n = 'ab'.repeat(32);
  assert.equal(await ext.bridgeProof('tok', n, '127.0.0.1:41000'), cb.bridgeProof('tok', n, '127.0.0.1:41000'));
  assert.notEqual(cb.bridgeProof('tok', n, '127.0.0.1:41000'), cb.bridgeProof('tok', n, '127.0.0.1:41001'));
  assert.notEqual(cb.bridgeProof('tok', n, '127.0.0.1:41000'), cb.bridgeProof('other', n, '127.0.0.1:41000'));
  assert.equal(ext.isRelay('ws://127.0.0.1:41000/chromebridge/v2'), true);
  assert.equal(ext.isRelay('ws://127.0.0.1:41000/chromebridge'), false, 'an old relay address');
  assert.equal(ext.validServer('ws://127.0.0.1:41000/chromebridge/v2'), true);
});

test('v2 over the relay: the token never goes on the wire; only a proof for the relay\'s own port attaches', async () => {
  cb._resetChromeBridges();
  const token = cb.getOrCreateBridgeToken('vera');
  const srv = http.createServer((_req, res) => res.writeHead(404).end());
  srv.on('upgrade', (req, sock, head) => cb.handleChromeBridgeUpgrade(req, sock, head, { person: 'vera', actor: { kind: 'person', person: 'vera' } } as never));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as import('node:net').AddressInfo).port;
  const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const open = (query: string, relayPort: string | null) =>
    new WebSocket(`ws://127.0.0.1:${port}/chromebridge${query}`, { headers: { origin, ...(relayPort ? { 'x-taskdesk-chrome-relay-port': relayPort } : {}) } });
  const refused = (ws: WebSocket) => new Promise<number>((r) => { ws.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0)); ws.once('error', () => r(-1)); });
  // Talk the challenge: answer with proofFor(nonce); resolves with the close code or 'authed'.
  const talk = (ws: WebSocket, proofFor: (nonce: string) => string) =>
    new Promise<string>((resolve) => {
      ws.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as { challenge?: string; authed?: boolean };
        if (m.challenge) {
          assert.match(m.challenge, /^[0-9a-f]{64}$/);
          ws.send(JSON.stringify({ auth: proofFor(m.challenge) }));
        } else if (m.authed) resolve('authed');
      });
      ws.once('close', (code) => resolve(String(code)));
    });

  assert.equal(await refused(open('?v=2', null)), 401, 'no relay port named');
  assert.equal(await refused(open(`?v=2&token=${token}`, '41000')), 401, 'a token in a v2 address');

  const good = open('?v=2', '41000');
  assert.equal(await talk(good, (n) => cb.bridgeProof(token, n, '127.0.0.1:41000')), 'authed');
  good.send(JSON.stringify({ hello: { version: 'Chrome/145.0', userAgent: 'Chrome', extensionVersion: '1.2.0', tabCount: 3 } }));
  await until('the v2 extension online', () => cb.chromeBridgeOnline('vera').online);
  assert.equal(cb.chromeBridgeStatus('vera').extensionId, 'abcdefghijklmnopabcdefghijklmnop', 'the id from the Origin');
  assert.equal(cb.chromeBridgeStatus('vera').legacyExtension, false);
  good.close();

  // A squatter on the relay's old port passes the challenge to the real relay (another port): the proof does not fit.
  assert.equal(await talk(open('?v=2', '41001'), (n) => cb.bridgeProof(token, n, '127.0.0.1:41000')), '4001');
  assert.equal(await talk(open('?v=2', '41000'), (n) => cb.bridgeProof('wrong', n, '127.0.0.1:41000')), '4001');
  assert.equal(await talk(open('?v=2', '41000'), () => 'not json at all'), '4001');

  // v1 (the token in the address) only on this machine's own TCP port, as here, never through serve's socket.
  const v1 = open(`?token=${token}`, null);
  await new Promise<void>((r) => v1.once('open', () => r()));
  v1.close();
  await new Promise<void>((r) => srv.close(() => r()));
  cb._resetChromeBridges();
});

test('v2 handshake tolerates malformed WebSocket frames without crashing', async () => {
  cb._resetChromeBridges();
  cb.getOrCreateBridgeToken('vera');
  const srv = http.createServer((_req, res) => res.writeHead(404).end());
  srv.on('upgrade', (req, sock, head) => cb.handleChromeBridgeUpgrade(req, sock, head, { person: 'vera', actor: { kind: 'person', person: 'vera' } } as never));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as import('node:net').AddressInfo).port;
  const net = await import('node:net');
  const crypto = await import('node:crypto');
  const wsKey = crypto.randomBytes(16).toString('base64');
  await new Promise<void>((resolve, reject) => {
    const raw = net.connect(port, '127.0.0.1', () => {
      raw.write(
        `GET /chromebridge?v=2 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n` +
        `Origin: chrome-extension://abcdefghijklmnopabcdefghijklmnop\r\nx-taskdesk-chrome-relay-port: 41000\r\n\r\n`,
      );
    });
    let upgraded = false;
    raw.on('data', (chunk) => {
      if (!upgraded && chunk.toString().includes('101 Switching Protocols')) {
        upgraded = true;
        // Send a masked frame with RSV1=1 (protocol error) during the pre-auth window.
        raw.write(Buffer.from([0xc1, 0x80, 0x00, 0x00, 0x00, 0x00]));
      }
    });
    raw.on('close', () => resolve());
    raw.on('error', reject);
  });
  await new Promise<void>((r) => srv.close(() => r()));
  cb._resetChromeBridges();
});

test('a pair code made for the relay counts only through that relay\'s port', () => {
  cb._resetPairCodes();
  const offer = cb.pairOffer('wim', 'ws://127.0.0.1:41000/chromebridge/v2');
  assert.equal(cb.redeemPairCode('wim', offer.code, Date.now(), null), null, 'not straight to the server');
  assert.equal(cb.redeemPairCode('wim', offer.code, Date.now(), 41001), null, 'not through another port');
  assert.equal(cb.redeemPairCode('wim', offer.code, Date.now(), 41000), cb.getBridgeToken('wim'));
  const plain = cb.issuePairCode('wim');
  assert.equal(cb.redeemPairCode('wim', plain.code, Date.now(), 41000), null, 'a code for this machine never through a relay');
});

test('v1 (the token in the address) is refused through serve\'s unix socket: over a network only v2', async () => {
  cb._resetChromeBridges();
  const token = cb.getOrCreateBridgeToken('vera');
  const srv = http.createServer((_req, res) => res.writeHead(404).end());
  srv.on('upgrade', (req, sock, head) => cb.handleChromeBridgeUpgrade(req, sock, head, { person: 'vera', actor: { kind: 'person', person: 'vera' } } as never));
  const dir = fs.mkdtempSync(path.join('/tmp', 'td-cb-'));
  const sock = path.join(dir, 's.sock');
  await new Promise<void>((r) => srv.listen(sock, r));
  const status = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws+unix://${sock}:/chromebridge?token=${token}`, { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
    ws.once('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0));
    ws.once('open', () => resolve(101));
    ws.once('error', () => resolve(-1));
  });
  assert.equal(status, 401);
  await new Promise<void>((r) => srv.close(() => r()));
  fs.rmSync(dir, { recursive: true, force: true });
  cb._resetChromeBridges();
});

test('the first store item, gone from the store, is reported so the app can ask for the new one', () => {
  cb._resetChromeBridges();
  const ws = { readyState: WebSocket.OPEN, send() {}, on() {}, once() {}, close() {}, ping() {} } as unknown as WebSocket;
  cb.attachBridgeExtension('lena', ws, `chrome-extension://${LEGACY_STORE_ID}`);
  assert.equal(cb.chromeBridgeStatus('lena').legacyExtension, true);
  cb.attachBridgeExtension('lena', ws, `chrome-extension://${CHROME_STORE_ID}`);
  assert.equal(cb.chromeBridgeStatus('lena').legacyExtension, false);
  assert.equal(cb.chromeBridgeStatus('lena').extensionId, CHROME_STORE_ID);
  cb._resetChromeBridges();
});

test('extension disconnect and server switch detach debuggers, clear clients/claims, and avoid spurious reconnect (#5411)', async () => {
  const extDir = path.join(import.meta.dirname, '../chrome-extension/extension');
  const tmp = fs.mkdtempSync(path.join('/tmp', 'td-ext-bg-'));
  for (const f of ['background.js', 'shared.js']) fs.copyFileSync(path.join(extDir, f), path.join(tmp, f));
  fs.writeFileSync(path.join(tmp, 'config.js'), 'export const CONFIG = {}\n');

  const store: Record<string, unknown> = {
    server: 'ws://127.0.0.1:5270/chromebridge',
    token: 'a'.repeat(48),
    off: false,
  };
  const onChanged: ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void)[] = [];
  let onMessage: ((m: unknown, sender: { id: string }, reply: (r: unknown) => void) => unknown) | null = null;
  let nextTabId = 10;
  const tabs: { id: number; targetId: string; url: string; title: string }[] = [];
  const attachedTabs: number[] = [];
  const detachedTabs: number[] = [];

  type FakeSock = {
    url: string;
    readyState: number;
    sent: Record<string, unknown>[];
    closedWith: { code?: number; reason?: string } | null;
    onopen: (() => void) | null;
    onmessage: ((e: { data: string }) => void) | null;
    onclose: ((e: { code?: number; reason?: string }) => void) | null;
    onerror: (() => void) | null;
    send: (s: string) => void;
    close: (code?: number, reason?: string) => void;
    openNow: () => void;
    receive: (msg: Record<string, unknown>) => void;
  };
  const sockets: FakeSock[] = [];
  class FakeWebSocket {
    url: string;
    readyState = 0;
    sent: Record<string, unknown>[] = [];
    closedWith: { code?: number; reason?: string } | null = null;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code?: number; reason?: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send(s: string) {
      this.sent.push(JSON.parse(s) as Record<string, unknown>);
    }
    close(code?: number, reason?: string) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closedWith = { code, reason };
      queueMicrotask(() => this.onclose?.({ code, reason }));
    }
    openNow() {
      this.readyState = 1;
      this.onopen?.();
    }
    receive(msg: Record<string, unknown>) {
      this.onmessage?.({ data: JSON.stringify(msg) });
    }
  }

  const fireChanged = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => {
    for (const fn of onChanged) fn(changes, 'local');
  };
  const mockChrome = {
    storage: {
      local: {
        async get(keys: string[]) {
          const out: Record<string, unknown> = {};
          for (const k of keys) if (k in store) out[k] = store[k];
          return out;
        },
        async set(obj: Record<string, unknown>) {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: store[k], newValue: v };
            store[k] = v;
          }
          fireChanged(changes);
        },
        async remove(keys: string[]) {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const k of keys) {
            if (k in store) {
              changes[k] = { oldValue: store[k] };
              delete store[k];
            }
          }
          fireChanged(changes);
        },
      },
      onChanged: { addListener: (fn: (c: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void) => onChanged.push(fn) },
    },
    runtime: {
      id: 'ext-test-id',
      getManifest: () => ({ version: '1000.0.0' }),
      onMessage: { addListener: (fn: (m: unknown, s: { id: string }, reply: (r: unknown) => void) => unknown) => { onMessage = fn; } },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      reload() {},
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    debugger: {
      async getTargets() {
        return tabs.map((t) => ({ id: t.targetId, type: 'page', tabId: t.id, title: t.title, url: t.url, attached: attachedTabs.includes(t.id) }));
      },
      async attach({ tabId }: { tabId: number }) {
        attachedTabs.push(tabId);
      },
      async detach({ tabId }: { tabId: number }) {
        detachedTabs.push(tabId);
      },
      async sendCommand() {
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    tabs: {
      async create({ url }: { url: string }) {
        const id = nextTabId++;
        tabs.push({ id, targetId: `target-${id}`, url, title: 'Example' });
        return { id };
      },
      async query() { return []; },
      async get() { return null; },
      async reload() {},
      async remove() {},
      onCreated: { addListener() {} },
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
    },
  };

  const ask = (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      onMessage!(msg, { id: 'ext-test-id' }, (r) => resolve(r as Record<string, unknown>));
    });
  const flush = () => new Promise<void>((r) => setTimeout(r, 20));

  const g = globalThis as Record<string, unknown>;
  const origChrome = g.chrome;
  const origWs = g.WebSocket;
  const origSetInterval = globalThis.setInterval;
  const timers: ReturnType<typeof setInterval>[] = [];
  g.chrome = mockChrome;
  g.WebSocket = FakeWebSocket;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const t = origSetInterval(...args);
    t.unref?.();
    timers.push(t);
    return t;
  }) as typeof setInterval;

  try {
    await import(new URL(`file://${path.join(tmp, 'background.js')}`).href);
    await flush();
    assert.equal(sockets.length, 1);
    const sockA = sockets[0];
    sockA.openNow();
    await flush();

    // Agent (cid 1) on Server A creates a tab, attaches, and sends a command so chrome.debugger is attached.
    sockA.receive({ cid: 1, label: 'Agent A', id: 1, method: 'Target.createTarget', params: { url: 'https://example.com' } });
    await flush();
    sockA.receive({ cid: 1, label: 'Agent A', id: 2, method: 'Target.attachToTarget', params: { targetId: 'target-10' } });
    await flush();
    sockA.receive({ cid: 1, label: 'Agent A', id: 3, sessionId: 'c1t10', method: 'Page.enable' });
    await flush();
    assert.deepEqual(attachedTabs, [10]);
    const stBefore = await ask({ type: 'status' });
    assert.equal(stBefore.connected, true);
    assert.equal((stBefore.claims as unknown[]).length, 1);

    // 1. Switch to Server B: debugger must detach and Server B's cid 1 must NOT inherit Server A's tab/session.
    await mockChrome.storage.local.set({ server: 'ws://127.0.0.1:5271/chromebridge', token: 'b'.repeat(48), off: false });
    await flush();
    assert.deepEqual(detachedTabs, [10], 'switching servers detaches chrome.debugger');
    assert.equal(sockets.length, 2);
    const sockB = sockets[1];
    sockB.openNow();
    await flush();

    sockB.receive({ cid: 1, label: 'Agent B', id: 10, method: 'Target.getTargets' });
    sockB.receive({ cid: 1, label: 'Agent B', id: 11, sessionId: 'c1t10', method: 'Runtime.evaluate', params: { expression: '1' } });
    await flush();
    const targetsReply = sockB.sent.find((m) => m.id === 10) as { result?: { targetInfos?: unknown[] } } | undefined;
    assert.deepEqual(targetsReply?.result?.targetInfos, [], 'new server cid 1 does not inherit old server tabs');
    const staleCmdReply = sockB.sent.find((m) => m.id === 11) as { error?: { message?: string } } | undefined;
    assert.match(String(staleCmdReply?.error?.message), /unknown session/, 'new server cid 1 cannot use old session');

    // Attach a tab on Server B, then run popup.js's Disconnect sequence.
    sockB.receive({ cid: 2, label: 'Agent B2', id: 20, method: 'Target.createTarget', params: { url: 'https://example.org' } });
    await flush();
    sockB.receive({ cid: 2, label: 'Agent B2', id: 21, method: 'Target.attachToTarget', params: { targetId: 'target-11' } });
    await flush();
    sockB.receive({ cid: 2, label: 'Agent B2', id: 22, sessionId: 'c2t11', method: 'Page.enable' });
    await flush();
    assert.deepEqual(attachedTabs, [10, 11]);

    // 2. Disconnect (exact popup.js sequence): no spurious reconnect on set({off:true}), debugger detaches, status immediately off.
    await mockChrome.storage.local.set({ off: true });
    await mockChrome.storage.local.remove(['server', 'token']);
    await ask({ type: 'reconnect' });
    const stAfter = await ask({ type: 'status' });
    await flush();
    assert.equal(sockets.length, 2, 'Disconnect must not trigger a spurious reconnect between set({off:true}) and remove()');
    assert.deepEqual(detachedTabs, [10, 11], 'Disconnect detaches chrome.debugger');
    assert.equal(stAfter.configured, false);
    assert.equal(stAfter.connected, false);
    assert.deepEqual(stAfter.claims, []);
    assert.equal(stAfter.tabs, 0);
  } finally {
    for (const t of timers) clearInterval(t);
    globalThis.setInterval = origSetInterval;
    g.chrome = origChrome;
    g.WebSocket = origWs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extension stops auto-retrying after 4000 (replaced) and 4001 (unauthorized), including across SW restarts (#5426)', async () => {
  const ext = await import(new URL('../chrome-extension/extension/shared.js', import.meta.url).href);
  assert.equal(ext.shouldRetry('replaced'), false);
  assert.equal(ext.shouldRetry('unauthorized'), false);
  assert.equal(ext.shouldRetry('unreachable'), true);
  assert.equal(ext.shouldRetry(''), true);

  const extDir = path.join(import.meta.dirname, '../chrome-extension/extension');
  const tmp = fs.mkdtempSync(path.join('/tmp', 'td-ext-retry-'));
  for (const f of ['background.js', 'shared.js']) fs.copyFileSync(path.join(extDir, f), path.join(tmp, f));
  fs.writeFileSync(path.join(tmp, 'config.js'), 'export const CONFIG = {}\n');

  const store: Record<string, unknown> = {
    server: 'ws://127.0.0.1:5270/chromebridge',
    token: 'a'.repeat(48),
    off: false,
  };
  const onChanged: ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void)[] = [];
  const onAlarm: (() => void)[] = [];
  const onStartup: (() => void)[] = [];
  let onMessage: ((m: unknown, sender: { id: string }, reply: (r: unknown) => void) => unknown) | null = null;
  const intervalFns: (() => void)[] = [];
  const retryTimeouts: (() => void)[] = [];

  type FakeSock = {
    url: string;
    readyState: number;
    onopen: (() => void) | null;
    onmessage: ((e: { data: string }) => void) | null;
    onclose: ((e: { code?: number; reason?: string }) => void) | null;
    onerror: (() => void) | null;
    send: (s: string) => void;
    close: (code?: number, reason?: string) => void;
    openNow: () => void;
    serverClose: (code: number, reason: string) => void;
  };
  const sockets: FakeSock[] = [];
  class FakeWebSocket {
    url: string;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code?: number; reason?: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send() {}
    close(code?: number, reason?: string) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.({ code, reason }));
    }
    openNow() {
      this.readyState = 1;
      this.onopen?.();
    }
    serverClose(code: number, reason: string) {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
  }

  const fireChanged = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => {
    for (const fn of onChanged) fn(changes, 'local');
  };
  const mockChrome = {
    storage: {
      local: {
        async get(keys: string[]) {
          const out: Record<string, unknown> = {};
          for (const k of keys) if (k in store) out[k] = store[k];
          return out;
        },
        async set(obj: Record<string, unknown>) {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: store[k], newValue: v };
            store[k] = v;
          }
          fireChanged(changes);
        },
        async remove(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const k of list) {
            if (k in store) {
              changes[k] = { oldValue: store[k] };
              delete store[k];
            }
          }
          if (Object.keys(changes).length) fireChanged(changes);
        },
      },
      onChanged: { addListener: (fn: (c: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void) => onChanged.push(fn) },
    },
    runtime: {
      id: 'ext-test-id',
      getManifest: () => ({ version: '1000.0.0' }),
      onMessage: { addListener: (fn: (m: unknown, s: { id: string }, reply: (r: unknown) => void) => unknown) => { onMessage = fn; } },
      onStartup: { addListener: (fn: () => void) => onStartup.push(fn) },
      onInstalled: { addListener() {} },
      reload() {},
    },
    alarms: { create() {}, onAlarm: { addListener: (fn: () => void) => onAlarm.push(fn) } },
    debugger: {
      async getTargets() { return []; },
      async attach() {},
      async detach() {},
      async sendCommand() { return {}; },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    tabs: {
      async create() { return { id: 1 }; },
      async query() { return []; },
      async get() { return null; },
      async reload() {},
      async remove() {},
      onCreated: { addListener() {} },
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
    },
  };

  const ask = (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      onMessage!(msg, { id: 'ext-test-id' }, (r) => resolve(r as Record<string, unknown>));
    });
  const origSetTimeout = globalThis.setTimeout;
  const origSetInterval = globalThis.setInterval;
  const flush = () => new Promise<void>((r) => origSetTimeout(r, 20));

  const g = globalThis as Record<string, unknown>;
  const origChrome = g.chrome;
  const origWs = g.WebSocket;
  const timers: ReturnType<typeof setInterval>[] = [];
  g.chrome = mockChrome;
  g.WebSocket = FakeWebSocket;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    if (ms === 20_000) intervalFns.push(fn);
    const t = origSetInterval(() => {}, 60_000);
    t.unref?.();
    timers.push(t);
    return t;
  }) as typeof setInterval;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 3000) {
      retryTimeouts.push(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms);
  }) as typeof setTimeout;

  try {
    await import(new URL(`file://${path.join(tmp, 'background.js')}?boot=1`).href);
    await flush();
    assert.equal(sockets.length, 1);
    sockets[0].openNow();
    await flush();

    // 1. Close 4000 (replaced): must NOT schedule retry, and alarm/interval/startup must NOT reconnect.
    sockets[0].serverClose(4000, 'replaced');
    await flush();
    assert.equal(retryTimeouts.length, 0, '4000 replaced does not schedule retry()');
    assert.equal(store.stopped, 'replaced', '4000 replaced is persisted across SW restarts');
    for (const fn of intervalFns) fn();
    for (const fn of onAlarm) fn();
    for (const fn of onStartup) fn();
    await flush();
    assert.equal(sockets.length, 1, 'interval, alarm, and startup do not reconnect after 4000 replaced');
    const stReplaced = await ask({ type: 'status' });
    assert.equal(stReplaced.error, 'replaced');
    assert.equal(stReplaced.connected, false);
    assert.equal(stReplaced.connecting, false);

    // 2. Simulate MV3 service worker restart (fresh module instance, same chrome.storage.local): still does NOT reconnect.
    onChanged.length = 0;
    onAlarm.length = 0;
    onStartup.length = 0;
    intervalFns.length = 0;
    await import(new URL(`file://${path.join(tmp, 'background.js')}?boot=2`).href);
    await flush();
    assert.equal(sockets.length, 1, 'restarted service worker stays stopped after 4000 replaced');
    assert.equal((await ask({ type: 'status' })).error, 'replaced');

    // 3. Explicit reconnect message clears stopped and reconnects.
    await ask({ type: 'reconnect' });
    await flush();
    assert.equal(sockets.length, 2, 'explicit reconnect opens a new socket');
    assert.equal(store.stopped, undefined);
    sockets[1].openNow();
    await flush();

    // 4. Close 4001 (unauthorized): stops retrying until new config is saved.
    sockets[1].serverClose(4001, 'unauthorized');
    await flush();
    assert.equal(retryTimeouts.length, 0, '4001 unauthorized does not schedule retry()');
    assert.equal(store.stopped, 'unauthorized');
    for (const fn of intervalFns) fn();
    for (const fn of onAlarm) fn();
    await flush();
    assert.equal(sockets.length, 2, '4001 unauthorized does not auto-reconnect');

    // Saving a new token clears stopped and reconnects.
    await mockChrome.storage.local.set({ server: 'ws://127.0.0.1:5270/chromebridge', token: 'b'.repeat(48), off: false });
    await flush();
    assert.equal(sockets.length, 3, 'saving new credentials clears stopped and reconnects');
    assert.equal(store.stopped, undefined);
    sockets[2].openNow();
    await flush();

    // 5. Close 1006 (unreachable): still schedules retry() normally and does not persist stopped.
    sockets[2].serverClose(1006, '');
    await flush();
    assert.equal(retryTimeouts.length, 1, '1006 unreachable still schedules retry()');
    assert.equal(store.stopped, undefined);
    retryTimeouts[0]();
    await flush();
    assert.equal(sockets.length, 4, '1006 retry opens a new socket');
  } finally {
    for (const t of timers) clearInterval(t);
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    g.chrome = origChrome;
    g.WebSocket = origWs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('popup: Reconnect shows only after another Chrome took over, and takes the connection back (#5426)', async () => {
  type El = { id: string; hidden: boolean; disabled: boolean; className: string; textContent: string; value: string; title: string; children: unknown[]; on: Record<string, (e?: unknown) => unknown>; append: (...c: unknown[]) => void; addEventListener: (t: string, fn: (e?: unknown) => unknown) => void; click: () => unknown };
  const el = (id: string): El => {
    const e: El = {
      id, hidden: false, disabled: false, className: '', textContent: '', value: '', title: '', children: [], on: {},
      append: (...c) => { e.children.push(...c); },
      addEventListener: (t, fn) => { e.on[t] = fn; },
      click: () => e.on.click?.(),
    };
    return e;
  };
  const els = new Map<string, El>();
  const g = globalThis as Record<string, unknown>;
  const orig = { document: g.document, chrome: g.chrome, window: g.window, setInterval: globalThis.setInterval };
  let status: Record<string, unknown> = { configured: true, server: 'ws://127.0.0.1:5270/chromebridge', connected: false, connecting: false, error: 'replaced', tabs: 0, claims: [] };
  const sent: Record<string, unknown>[] = [];
  g.document = { getElementById: (id: string) => els.get(id) ?? (els.set(id, el(id)), els.get(id)), createElement: () => el('') };
  g.window = { close() {} };
  g.chrome = {
    runtime: {
      async sendMessage(m: Record<string, unknown>) {
        sent.push(m);
        if (m.type === 'reconnect') status = { ...status, connected: true, error: '' };
        return m.type === 'status' ? status : { ok: true };
      },
    },
    storage: { local: { async set() {}, async remove() {} } },
    tabs: { async create() {} },
  };
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
  const flush = () => new Promise<void>((r) => setTimeout(r, 20));
  try {
    await import(new URL(`../chrome-extension/extension/popup.js?t=${Date.now()}`, import.meta.url).href);
    await flush();
    const btn = els.get('reconnect')!;
    assert.equal(btn.hidden, false, 'replaced: Reconnect is offered');
    assert.match(els.get('counts')!.textContent, /took over/);
    assert.doesNotMatch(els.get('counts')!.textContent, /tries again by itself/);

    await btn.click();
    await flush();
    assert.ok(sent.some((m) => m.type === 'reconnect'), 'Reconnect asks the background to connect again');
    assert.equal(btn.hidden, true, 'connected again: the button is gone');
    assert.equal(btn.disabled, false);

    // Other states never show it: unreachable retries by itself, unauthorized needs a new Connect.
    for (const error of ['unreachable', 'unauthorized', '']) {
      status = { ...status, connected: false, error };
      await els.get('disconnect')!.on.click?.();
      await flush();
      assert.equal(btn.hidden, true, `${error || 'no error'}: no Reconnect`);
    }
  } finally {
    globalThis.setInterval = orig.setInterval;
    g.document = orig.document;
    g.chrome = orig.chrome;
    g.window = orig.window;
  }
});

test('extension status waits for loadCfg() on service worker wake-up so replace-server warning is not skipped (#5434)', async () => {
  const ext = await import(new URL('../chrome-extension/extension/shared.js', import.meta.url).href);
  const extDir = path.join(import.meta.dirname, '../chrome-extension/extension');
  const tmp = fs.mkdtempSync(path.join('/tmp', 'td-ext-cold-'));
  for (const f of ['background.js', 'shared.js']) fs.copyFileSync(path.join(extDir, f), path.join(tmp, f));
  fs.writeFileSync(path.join(tmp, 'config.js'), 'export const CONFIG = {}\n');

  const saved = {
    server: 'ws://127.0.0.1:41000/chromebridge/v2',
    token: 'a'.repeat(48),
    off: false,
  };
  const pendingGets: ((val: Record<string, unknown>) => void)[] = [];
  let onMessage: ((m: unknown, sender: { id: string }, reply: (r: unknown) => void) => unknown) | null = null;

  class FakeWebSocket {
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    send() {}
    close() { this.readyState = 3; }
  }

  const mockChrome = {
    storage: {
      local: {
        get() {
          return new Promise<Record<string, unknown>>((resolve) => {
            pendingGets.push(resolve);
          });
        },
      },
      onChanged: { addListener() {} },
    },
    runtime: {
      id: 'ext-test-id',
      getManifest: () => ({ version: '1000.0.0' }),
      onMessage: { addListener: (fn: (m: unknown, s: { id: string }, reply: (r: unknown) => void) => unknown) => { onMessage = fn; } },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      reload() {},
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    debugger: {
      async getTargets() { return []; },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    tabs: {
      onCreated: { addListener() {} },
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
    },
  };

  const g = globalThis as Record<string, unknown>;
  const origChrome = g.chrome;
  const origWs = g.WebSocket;
  const origSetInterval = globalThis.setInterval;
  const timers: ReturnType<typeof setInterval>[] = [];
  g.chrome = mockChrome;
  g.WebSocket = FakeWebSocket;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const t = origSetInterval(...args);
    t.unref?.();
    timers.push(t);
    return t;
  }) as typeof setInterval;

  try {
    await import(new URL(`file://${path.join(tmp, 'background.js')}`).href);
    assert.ok(pendingGets.length >= 1, 'initial loadCfg() is still in flight');

    // Ask for status immediately on cold wake-up before chrome.storage.local.get has resolved.
    let replied: Record<string, unknown> | null = null;
    const keepOpen = onMessage!({ type: 'status' }, { id: 'ext-test-id' }, (r) => {
      replied = r as Record<string, unknown>;
    });
    assert.equal(keepOpen, true, 'must return true to keep the Chrome message channel open while loadCfg() finishes');
    assert.equal(replied, null, 'must not reply prematurely with unconfigured empty cfg');

    // Now resolve all in-flight storage reads.
    while (pendingGets.length) pendingGets.shift()!({ ...saved });
    await new Promise<void>((r) => setTimeout(r, 20));

    assert.ok(replied, 'replied once loadCfg() resolved');
    assert.equal((replied as Record<string, unknown>).configured, true);
    assert.equal((replied as Record<string, unknown>).server, saved.server);

    // confirmState in connect.js sees the real configured server and requires the replace confirmation.
    const st = ext.confirmState({
      framed: false,
      inTab: true,
      server: 'ws://127.0.0.1:41001/chromebridge/v2',
      code: '0123456789abcdef0123456789abcdef',
      current: (replied as Record<string, unknown>).configured ? String((replied as Record<string, unknown>).server) : '',
    });
    assert.deepEqual(st, { state: 'replace', replaces: '127.0.0.1:41000' });

    // Subsequent status calls once cfgLoaded is true reply synchronously.
    let syncReply: Record<string, unknown> | null = null;
    const syncRet = onMessage!({ type: 'status' }, { id: 'ext-test-id' }, (r) => {
      syncReply = r as Record<string, unknown>;
    });
    assert.equal(syncRet, undefined);
    assert.equal((syncReply as Record<string, unknown> | null)?.configured, true);
    assert.equal((syncReply as Record<string, unknown> | null)?.server, saved.server);
  } finally {
    for (const t of timers) clearInterval(t);
    globalThis.setInterval = origSetInterval;
    g.chrome = origChrome;
    g.WebSocket = origWs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a client that leaves while the debugger attaches does not leave the tab attached (#5440)', async () => {
  const extDir = path.join(import.meta.dirname, '../chrome-extension/extension');
  const tmp = fs.mkdtempSync(path.join('/tmp', 'td-ext-life-'));
  for (const f of ['background.js', 'shared.js']) fs.copyFileSync(path.join(extDir, f), path.join(tmp, f));
  fs.writeFileSync(path.join(tmp, 'config.js'), 'export const CONFIG = {}\n');

  const store: Record<string, unknown> = {
    server: 'ws://127.0.0.1:5270/chromebridge',
    token: 'a'.repeat(48),
    off: false,
  };
  let onMessage: ((m: unknown, sender: { id: string }, reply: (r: unknown) => void) => unknown) | null = null;
  let nextTabId = 10;
  const tabs: { id: number; targetId: string; url: string; title: string }[] = [
    { id: 1, targetId: 't-1', url: 'https://a.example', title: 'A' },
    { id: 2, targetId: 't-2', url: 'https://b.example', title: 'B' },
    { id: 3, targetId: 't-3', url: 'https://c.example', title: 'C' },
  ];
  const deferred: { attach: (() => void) | null } = { attach: null };
  let delayNextAttach = false;
  const detachedTabs: number[] = [];
  const commandsSent: { target: Record<string, unknown>; method: string }[] = [];

  type FakeSock = {
    readyState: number;
    sent: Record<string, unknown>[];
    onopen: (() => void) | null;
    onmessage: ((e: { data: string }) => void) | null;
    onclose: ((e: { code?: number; reason?: string }) => void) | null;
    onerror: (() => void) | null;
    send: (s: string) => void;
    close: (code?: number, reason?: string) => void;
    openNow: () => void;
    receive: (msg: Record<string, unknown>) => void;
  };
  const sockets: FakeSock[] = [];
  class FakeWebSocket {
    readyState = 0;
    sent: Record<string, unknown>[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code?: number; reason?: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { sockets.push(this); }
    send(s: string) { this.sent.push(JSON.parse(s) as Record<string, unknown>); }
    close(code?: number, reason?: string) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.({ code, reason }));
    }
    openNow() { this.readyState = 1; this.onopen?.(); }
    receive(msg: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }

  const mockChrome = {
    storage: {
      local: {
        async get(keys: string[]) {
          const out: Record<string, unknown> = {};
          for (const k of keys) if (k in store) out[k] = store[k];
          return out;
        },
        async remove() {},
      },
      onChanged: { addListener() {} },
    },
    runtime: {
      id: 'ext-test-id',
      getManifest: () => ({ version: '1000.0.0' }),
      onMessage: { addListener: (fn: (m: unknown, s: { id: string }, reply: (r: unknown) => void) => unknown) => { onMessage = fn; } },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      reload() {},
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    debugger: {
      getTargets() {
        return Promise.resolve(tabs.map((t) => ({ id: t.targetId, type: 'page', tabId: t.id, title: t.title, url: t.url, attached: false })));
      },
      attach() {
        if (delayNextAttach) {
          delayNextAttach = false;
          return new Promise<void>((resolve) => { deferred.attach = resolve; });
        }
        return Promise.resolve();
      },
      async detach({ tabId }: { tabId: number }) { detachedTabs.push(tabId); },
      async sendCommand(target: Record<string, unknown>, method: string) {
        commandsSent.push({ target, method });
        return { ok: true };
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    tabs: {
      async create({ url }: { url: string }) {
        const id = nextTabId++;
        tabs.push({ id, targetId: `target-${id}`, url, title: 'Tab' });
        return { id };
      },
      async query() { return []; },
      async get() { return null; },
      async reload() {},
      async remove() {},
      onCreated: { addListener() {} },
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
    },
  };

  const origSetTimeout = globalThis.setTimeout;
  const origSetInterval = globalThis.setInterval;
  const flush = () => new Promise<void>((r) => origSetTimeout(r, 20));

  const g = globalThis as Record<string, unknown>;
  const origChrome = g.chrome;
  const origWs = g.WebSocket;
  const timers: ReturnType<typeof setInterval>[] = [];
  g.chrome = mockChrome;
  g.WebSocket = FakeWebSocket;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const t = origSetInterval(...args);
    t.unref?.();
    timers.push(t);
    return t;
  }) as typeof setInterval;

  try {
    await import(new URL(`file://${path.join(tmp, 'background.js')}`).href);
    await flush();
    assert.equal(sockets.length, 1);

    const sock = sockets[0];
    sock.openNow();
    await flush();

    // The client leaves while chrome.debugger.attach is still in flight.
    sock.receive({ cid: 1, label: 'Agent 1', id: 1, method: 'Target.createTarget', params: { url: 'https://one.example' } });
    await flush();
    sock.receive({ cid: 1, label: 'Agent 1', id: 2, method: 'Target.attachToTarget', params: { targetId: 'target-10' } });
    await flush();
    delayNextAttach = true;
    sock.receive({ cid: 1, label: 'Agent 1', id: 3, sessionId: 'c1t10', method: 'Page.enable' });
    await flush();
    assert.ok(deferred.attach, 'attach is in flight');
    sock.receive({ cid: 1, clientGone: true });
    await flush();
    deferred.attach();
    await flush();
    assert.deepEqual(detachedTabs, [10], 'debugger detaches once in-flight attach resolves with no remaining clients');
    assert.equal(commandsSent.filter((c) => c.target.tabId === 10).length, 0, 'no debugger commands sent to detached tab');

  } finally {
    for (const t of timers) clearInterval(t);
    globalThis.setInterval = origSetInterval;
    g.chrome = origChrome;
    g.WebSocket = origWs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shareChromeTab: two chats sharing one sleeping tab at once: only one of them gets it', async () => {
  const person = 'share-race';
  const token = cb.getOrCreateBridgeToken(person);
  const srv = http.createServer();
  srv.on('upgrade', (req, sock, head) => cb.handleChromeBridgeUpgrade(req, sock, head, { person, actor: { kind: 'person', person } }));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as import('node:net').AddressInfo).port;
  const ext = new WebSocket(`ws://127.0.0.1:${port}/chromebridge?token=${token}`, { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
  await new Promise((r) => ext.once('open', r));
  ext.send(JSON.stringify({ hello: { version: 'Chrome/145.0', userAgent: 'Chrome', extensionVersion: '1.1.1', tabCount: 1 } }));
  await until('the extension is online', () => cb.chromeBridgeOnline(person).online);
  // The tab sleeps; waking it takes a moment, in which the other chat asks for it too.
  ext.on('message', (raw) => {
    const m = JSON.parse(raw.toString()) as { ctl?: number; listTabs?: boolean };
    const result = m.listTabs ? [{ id: 1, targetId: 'T1', title: 'Bank', url: 'https://bank.example', asleep: true }] : { ok: true };
    if (m.ctl != null) setTimeout(() => ext.send(JSON.stringify({ ctlReply: m.ctl, result })), m.listTabs ? 0 : 40);
  });
  const res = await Promise.allSettled([cb.shareChromeTab(person, 'tA', 1), cb.shareChromeTab(person, 'tB', 1)]);
  assert.deepEqual(res.map((r) => (r.status === 'fulfilled' ? 'ok' : (r.reason as { status?: number }).status)), ['ok', 409]);
  ext.close();
  srv.close();
});
