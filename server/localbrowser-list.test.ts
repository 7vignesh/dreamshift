// Previews: a page the agent opens in the preview (`ui` open_artifact) is kept on the task, so the details panel can
// open it again after it was closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-previews-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { dreamshiftTools } = await import('./tools.ts');
const { localBrowserName, localBrowserAgo, localBrowserFailure, restartAsk, localBrowserAddress } = await import('../web/localbrowser.ts');

test('addLocalBrowserPage: newest first, one per address, keeps the old label, at most MAX_LOCAL_BROWSER_PAGES', () => {
  let l = store.addLocalBrowserPage(undefined, 'https://a.example.com/', 'A', 1);
  l = store.addLocalBrowserPage(l, 'https://b.example.com/', 'B', 2);
  l = store.addLocalBrowserPage(l, 'https://a.example.com/', '', 3);
  assert.deepEqual(l, [
    { url: 'https://a.example.com/', label: 'A', at: 3, rev: 3 },
    { url: 'https://b.example.com/', label: 'B', at: 2, rev: 2 },
  ]);
  for (let i = 0; i < 40; i++) l = store.addLocalBrowserPage(l, `https://x${i}.example.com/`, '', 10 + i);
  assert.equal(l.length, store.MAX_LOCAL_BROWSER_PAGES);
  assert.equal(l[0].url, 'https://x39.example.com/');
});

test('ui open_artifact keeps the page on the task; other actions do not', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const ui = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'ui')!;
  await ui.handler({ action: 'open_artifact', url: 'https://host.example.com:5701/', label: 'Pricing' });
  await ui.handler({ action: 'open_browser', url: 'https://example.com/' });
  assert.deepEqual(store.getTask(t.id)!.localBrowserPages?.map((p) => [p.url, p.label]), [['https://host.example.com:5701/', 'Pricing']]);
});

test('ui open_local_browser with a Settings address keeps it as the task\'s settingsAsk, not as a page (the phone apps open it)', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const ui = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'ui')!;
  const before = Date.now();
  const out = await ui.handler({ action: 'open_local_browser', url: '#/settings/memory' });
  const ask = store.getTask(t.id)!.settingsAsk!;
  assert.equal(ask.url, '#/settings/memory');
  assert.ok(ask.at >= before);
  assert.equal(ask.person, undefined);
  assert.equal(store.getTask(t.id)!.localBrowserPages, undefined);
  assert.match(JSON.stringify(out), /over the chat in the phone app/);
  // A page in the local browser leaves the Settings page as it was.
  await ui.handler({ action: 'open_local_browser', url: 'https://example.com/' });
  assert.equal(store.getTask(t.id)!.settingsAsk!.url, '#/settings/memory');
});

test('a file preview keeps its absolute path for the phone apps (#1413)', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  fs.mkdirSync(path.join(dir, 'site'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'site', 'index.html'), '<p>hi</p>');
  const ui = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'ui')!;
  await ui.handler({ action: 'open_artifact', path: 'site/index.html' });
  const [p] = store.getTask(t.id)!.localBrowserPages!;
  assert.match(p.url, /^\/local-browser\/[^/]+\/index\.html$/);
  assert.equal(p.path, path.join(dir, 'site', 'index.html'));
  // The same page again by its URL keeps the path; a web page has none.
  assert.equal(store.addLocalBrowserPage([p], p.url, '', 5)[0].path, p.path);
  assert.equal(store.addLocalBrowserPage(undefined, 'https://a.example.com/', '', 1)[0].path, undefined);
});

test('ui open_local_browser with a file:// link opens a file with a space or an umlaut in its name', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const file = path.join(dir, 'My Übersicht.html');
  fs.writeFileSync(file, '<p>hi</p>');
  const ui = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'ui')!;
  const out = await ui.handler({ action: 'open_local_browser', url: pathToFileURL(file).href });
  assert.match(JSON.stringify(out), /Opened in the local browser/);
  const [p] = store.getTask(t.id)!.localBrowserPages!;
  assert.deepEqual([p.path, p.label], [file, 'My Übersicht.html']);
});

test('sourcePath: file:// off and decoded, relative from the task folder', async () => {
  const { sourcePath } = await import('./tools.ts');
  assert.equal(sourcePath('file:///tmp/My%20Site/index.html'), '/tmp/My Site/index.html');
  assert.equal(sourcePath('file://localhost/tmp/a.html'), '/tmp/a.html');
  assert.equal(sourcePath('out/a.html', '/srv/work'), '/srv/work/out/a.html');
  assert.equal(sourcePath('/abs/a.html', '/srv/work'), '/abs/a.html');
});

test('localBrowserName and localBrowserAgo', () => {
  assert.equal(localBrowserName({ url: 'https://x', label: ' Pricing ' }), 'Pricing');
  assert.equal(localBrowserName({ url: 'https://host.example.com:5701/ui/', label: '' }), 'host:5701/ui/');
  assert.equal(localBrowserName({ url: 'not a url', label: '' }), 'not a url');
  assert.equal(localBrowserName({ url: 'http://127.0.0.1:5173/', label: '' }), '127.0.0.1:5173');
  assert.equal(localBrowserName({ url: 'http://192.168.1.20:3000/app', label: '' }), '192.168.1.20:3000/app');
  assert.equal(localBrowserName({ url: 'http://[::1]:8080/', label: '' }), '[::1]:8080');
  assert.equal(localBrowserName({ url: 'http://localhost:3000/', label: '' }), 'localhost:3000');
  const now = 10 * 86_400_000;
  assert.equal(localBrowserAgo(now - 10_000, now), 'now');
  assert.equal(localBrowserAgo(now - 5 * 60_000, now), '5 min');
  assert.equal(localBrowserAgo(now - 2 * 3_600_000, now), '2 h');
  assert.equal(localBrowserAgo(now - 3 * 86_400_000, now), '3 d');
});

test('localBrowserFailure: a page whose server is gone says so; restartAsk names the page', () => {
  assert.equal(localBrowserFailure('https://host.example.com:5774/#/x', 'ERR_CONNECTION_REFUSED'), 'stopped');
  assert.equal(localBrowserFailure('https://host.example.com:5774/#/x', 'HTTP_502'), 'stopped');
  assert.equal(localBrowserFailure('https://host.example.com:5774/#/x', 'HTTP_503'), 'stopped');
  assert.equal(localBrowserFailure('https://host.example.com:5774/#/x', 'HTTP_504'), 'stopped');
  assert.equal(localBrowserFailure('http://localhost:5173/', 'ERR_CONNECTION_REFUSED'), 'local');
  assert.equal(localBrowserFailure('http://[::1]:5173/', 'ERR_CONNECTION_REFUSED'), 'local');
  assert.equal(localBrowserFailure('http://LOCALHOST:5173/', 'ERR_CONNECTION_REFUSED'), 'local');
  assert.equal(localBrowserFailure('http://0.0.0.0:5173/', 'ERR_CONNECTION_REFUSED'), 'local');
  assert.equal(localBrowserFailure('https://host.example.com:5774/', 'ERR_NAME_NOT_RESOLVED'), 'other');
  assert.equal(localBrowserFailure('http://0123456789abcdef.share.localhost:38649/', 'HTTP_502', true), 'other');
  assert.equal(localBrowserFailure('http://localhost:5173/', 'HTTP_502', true), 'other', 'a running local dev server returning an upstream error is not "not answering"');
  assert.equal(localBrowserFailure('/local-browser/abc/page.html', 'HTTP_502'), 'other', 'a task file preview has no dev server to blame');
  assert.equal(localBrowserFailure('http://127.0.0.1:23456/local-browser/abc/page.html', 'HTTP_502'), 'other');
  const ask = restartAsk({ url: 'https://host.example.com:5774/', label: 'AI models demo' });
  assert.match(ask, /"AI models demo" \(https:\/\/host\.example\.com:5774\/\)/);
  assert.match(ask, /start its server again/);
  const askErr = restartAsk({ url: 'taskdesk://netshare/0123456789abcdef', label: 'Demo', detail: 'HPE_INVALID_CONTENT_LENGTH' });
  assert.match(askErr, /did not load: HPE_INVALID_CONTENT_LENGTH/);
});

test('localBrowserAddress: host and port for web pages, empty for task files', () => {
  assert.equal(localBrowserAddress('https://host.example.com:5774/#/models'), 'host.example.com:5774');
  assert.equal(localBrowserAddress('http://localhost:5173/app'), 'localhost:5173');
  assert.equal(localBrowserAddress('https://example.com/docs'), 'example.com');
  assert.equal(localBrowserAddress('https://host.example.com/local-browser/abc/index.html'), '');
  assert.equal(localBrowserAddress('http://0123456789abcdef.share.localhost:32090/'), '');
  assert.equal(localBrowserAddress('http://127.0.0.1:23456/local-browser/abc/index.html'), '');
  assert.equal(localBrowserAddress('/local-browser/abc/index.html'), '');
  assert.equal(localBrowserAddress('not a url'), '');
});

test('localBrowserKind and localBrowserDetail: file name, shared page, host and path', async () => {
  const { localBrowserKind, localBrowserDetail } = await import('../web/localbrowser.ts');
  assert.equal(localBrowserKind('/local-browser/abc_1/shots/index.html'), 'file');
  assert.equal(localBrowserDetail('/local-browser/abc_1/shots/index.html'), 'index.html');
  assert.equal(localBrowserDetail('/local-browser/abc_1/'), 'Files of this chat');
  assert.equal(localBrowserDetail('/local-browser/abc_1/a%20b.png'), 'a b.png');
  assert.equal(localBrowserDetail('/local-browser/abc_1/report.html#summary'), 'report.html');
  assert.equal(localBrowserDetail('/local-browser/abc_1/report.html?raw=1'), 'report.html');
  assert.equal(localBrowserDetail('/local-browser/abc_1/report.html?next=/other'), 'report.html');
  assert.equal(localBrowserKind('taskdesk://netshare/0123456789abcdef'), 'share');
  assert.equal(localBrowserDetail('taskdesk://netshare/0123456789abcdef'), 'Shared page');
  assert.equal(localBrowserKind('http://localhost:5173/app'), 'web');
  assert.equal(localBrowserDetail('http://localhost:5173/app'), 'localhost:5173/app');
  assert.equal(localBrowserDetail('https://example.com/'), 'example.com');
});

test('localBrowserName: a share link without a label reads as a shared page, not its id', async () => {
  const { localBrowserName } = await import('../web/localbrowser.ts');
  assert.equal(localBrowserName({ url: 'taskdesk://netshare/b4e860989cde174b/', label: '' }), 'Shared page');
  assert.equal(localBrowserName({ url: 'taskdesk://netshare/b4e860989cde174b/?sched=alert', label: '' }), 'Shared page ?sched=alert');
  assert.equal(localBrowserName({ url: 'taskdesk://netshare/b4e860989cde174b/app/x', label: '' }), 'Shared page /app/x');
  assert.equal(localBrowserName({ url: 'taskdesk://netshare/b4e860989cde174b/', label: 'Alerts' }), 'Alerts');
});

test('widget: kept in the page list of the local browser at its own address; a new version replaces the old one; served sandboxed with no network', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const widget = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'widget')!;
  await widget.handler({ title: 'Drafts', html: '<!doctype html><html><head></head><body><h1>v1</h1></body></html>' });
  await widget.handler({ title: 'Other', html: '<p>chart</p>' });
  await widget.handler({ title: 'Drafts', html: '<!doctype html><html><head></head><body><h1>v2</h1></body></html>' });
  const list = store.getTask(t.id)!.localBrowserPages!;
  assert.deepEqual(list.map((p) => p.label), ['Drafts', 'Other']);
  assert.match(list[0].url, /^\/local-browser\/[\w-]+\/[\w-]+\.widget\.html$/);
  // The chat event knows its address (the card's Open in preview).
  const evs = store.getEvents(t.id).filter((e) => e.kind === 'activity' && (e as { act?: string }).act === 'widget') as { id: string; url?: string }[];
  assert.equal(evs[2].url, list[0].url);
  const pv = await import('./localbrowser.ts');
  const srv = (await import('node:http')).createServer((req, res) => pv.serveLocalBrowser(req, res, new URL(req.url ?? '/', 'http://x')));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const r = await fetch(base + list[0].url);
    assert.equal(r.status, 200);
    const csp = r.headers.get('content-security-policy') ?? '';
    assert.match(csp, /^sandbox allow-scripts/);
    assert.match(csp, /default-src 'none'/);
    assert.doesNotMatch(csp, /allow-same-origin/);
    const body = await r.text();
    assert.match(body, /<h1>v2<\/h1>/);
    assert.match(body, /taskdesk:1/); // the preview's shim (title, picker)
    // Another event id of the task, a rewound one or a made-up name: not found.
    assert.equal((await fetch(base + list[0].url.replace(/[\w-]+\.widget\.html$/, 'nope.widget.html'))).status, 404);
    assert.equal((await fetch(base + list[0].url.replace(/\.widget\.html$/, '.html'))).status, 404);
    // Not allowed for the asker: not found.
    const denied = (await import('node:http')).createServer((req, res) => pv.serveLocalBrowser(req, res, new URL(req.url ?? '/', 'http://x'), () => false));
    await new Promise<void>((r) => denied.listen(0, '127.0.0.1', r));
    const b2 = `http://127.0.0.1:${(denied.address() as { port: number }).port}`;
    assert.equal((await fetch(b2 + list[0].url)).status, 404);
    denied.close();
  } finally {
    srv.close();
  }
});

test('localBrowserThumb: a picture only for images and widget pages', async () => {
  const { localBrowserThumb, localBrowserDetail } = await import('../web/localbrowser.ts');
  assert.equal(localBrowserThumb('/local-browser/abcdefghijklmnop/shot.png'), 'image');
  assert.equal(localBrowserThumb('/local-browser/abcdefghijklmnop/a/b.JPG?x=1'), 'image');
  assert.equal(localBrowserThumb('/local-browser/abcdefghijklmnop/ev1.widget.html'), 'page');
  assert.equal(localBrowserThumb('/local-browser/abcdefghijklmnop/index.html'), null);
  assert.equal(localBrowserThumb('https://example.com/a.png'), null);
  assert.equal(localBrowserDetail('/local-browser/abcdefghijklmnop/ev1.widget.html'), 'Page');
});

test('pageToOpen: the newest page opens beside the chat once per device when it is a new widget', async () => {
  const { pageToOpen } = await import('../web/localbrowser.ts');
  const w2 = { url: '/local-browser/abcdefghijklmnop/ev2.widget.html', label: 'Options', at: 300 };
  const w1 = { url: '/local-browser/abcdefghijklmnop/ev1.widget.html', label: 'Options', at: 200 };
  const file = { url: '/local-browser/qrstuvwxyzabcdef/report.html', label: 'Report', at: 400 };
  assert.equal(pageToOpen([w2, w1], undefined, 100), w2); // never shown here: opens
  assert.equal(pageToOpen([w2, w1], 300, 100), null); // shown (or closed by the person): stays closed
  assert.equal(pageToOpen([w2, w1], 200, 100), w2); // a newer version opens again
  assert.equal(pageToOpen([w2, w1], undefined, 500), null); // from before this device had the rule
  assert.equal(pageToOpen([file, w2], undefined, 100), file); // a newer file opens too
  assert.equal(pageToOpen([file, w2], 400, 100), null);
  assert.equal(pageToOpen([], undefined, 0), null);
  assert.equal(pageToOpen(undefined, undefined, 0), null);
});
