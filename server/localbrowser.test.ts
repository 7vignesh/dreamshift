import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-preview-data-'));
process.env.TASKDESK_DATA = data;
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-preview-work-')));
const pv = await import('./localbrowser.ts');

fs.mkdirSync(path.join(work, 'site/css'), { recursive: true });
fs.writeFileSync(path.join(work, 'site/index.html'), '<!doctype html><html><head><title>Mock</title></head><body><h1>Hi</h1></body></html>');
fs.writeFileSync(path.join(work, 'site/css/app.css'), 'h1{color:red}');
fs.writeFileSync(path.join(work, 'site/.env'), 'SECRET=1');
fs.writeFileSync(path.join(work, 'site/server.pem'), 'key');
fs.writeFileSync(path.join(work, 'site/notes.md'), '# Plan\n\nSome **bold** <script>alert(1)</script>\n');
fs.writeFileSync(path.join(work, 'site/doc.pdf'), '%PDF-1.4');
fs.writeFileSync(path.join(work, 'site/run.py'), 'print("<b>")');
fs.writeFileSync(path.join(work, 'site/clip & "one".mp4'), 'not really a video');
fs.writeFileSync(path.join(work, 'site/song.mp3'), 'not really a sound');
fs.mkdirSync(path.join(work, 'site/docs'));
fs.writeFileSync(path.join(work, 'site/docs/a.txt'), 'A');
fs.writeFileSync(path.join(work, 'outside.html'), '<p>outside</p>');
fs.symlinkSync(path.join(work, 'outside.html'), path.join(work, 'site/link.html'));
const task = { id: 't1', cwd: work };

let server: http.Server;
let base = '';
before(async () => {
  server = http.createServer((req, res) => pv.serveLocalBrowser(req, res, new URL(req.url ?? '/', 'http://x')));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => {
  server.close();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});
const get = async (p: string, headers: Record<string, string> = {}) => {
  const r = await fetch(base + p, { headers, redirect: 'manual' });
  return { status: r.status, h: r.headers, body: await r.text() };
};

test('a file gets an address under its folder; the same folder keeps its token', () => {
  const a = pv.localBrowserUrlFor(task, 'site/index.html');
  const b = pv.localBrowserUrlFor(task, path.join(work, 'site/notes.md'));
  assert.match(a, /^\/local-browser\/[\w-]{22}\/index\.html$/);
  assert.equal(a.split('/')[2], b.split('/')[2]);
  assert.match(pv.localBrowserUrlFor(task, path.join(work, 'site')), /^\/local-browser\/[\w-]{22}\/$/);
  // Another task: a token of its own.
  assert.notEqual(pv.localBrowserUrlFor({ id: 't2', cwd: work }, 'site/index.html').split('/')[2], a.split('/')[2]);
  assert.ok(JSON.parse(fs.readFileSync(path.join(data, 'local-browser.json'), 'utf8')).length >= 2);
});

test('~/ is the home given with the task, not a folder named ~ in the task folder', () => {
  const viaHome = pv.localBrowserUrlFor({ ...task, home: work }, '~/site/index.html');
  assert.equal(viaHome, pv.localBrowserUrlFor(task, path.join(work, 'site/index.html')));
  assert.throws(() => pv.localBrowserUrlFor({ ...task, home: work }, '~/nope.html'), new RegExp(`${path.join(work, 'nope.html')} does not exist`));
});

test('refused at once: missing files, secrets, a home or / as a whole', () => {
  assert.throws(() => pv.localBrowserUrlFor(task, 'nope.html'), /does not exist/);
  assert.throws(() => pv.localBrowserUrlFor(task, 'site/.env'), /hidden or secret/);
  assert.throws(() => pv.localBrowserUrlFor(task, 'site/server.pem'), /hidden or secret/);
  assert.throws(() => pv.localBrowserUrlFor(task, '/'), /too wide/);
  assert.throws(() => pv.localBrowserUrlFor(task, work, [work]), /too wide/);
  // A single file right in a home is shown alone, never its folder.
  const alone = pv.localBrowserUrlFor(task, 'outside.html', [work]);
  assert.match(alone, /^\/local-browser\/[\w-]+\/$/);
  assert.equal(pv.resolveLocalBrowser(alone).kind, 'file');
  assert.equal(pv.resolveLocalBrowser(`${alone}site/index.html`).kind, 'missing');
});

test('HTML runs in the sandbox, with the shim first', async () => {
  const r = await get(pv.localBrowserUrlFor(task, 'site/index.html'));
  assert.equal(r.status, 200);
  assert.match(r.h.get('content-security-policy') ?? '', /^sandbox allow-scripts/);
  assert.doesNotMatch(r.h.get('content-security-policy') ?? '', /allow-same-origin/);
  assert.equal(r.h.get('x-content-type-options'), 'nosniff');
  assert.equal(r.h.get('access-control-allow-origin'), '*');
  assert.match(r.body, /^<!doctype html><html><head><script>\(function\(\)\{/);
  assert.ok(r.body.indexOf('<title>Mock</title>') > r.body.indexOf('</script>'));
});

test('the files next to it load; a folder opens its index, or lists its files', async () => {
  const dir = pv.localBrowserUrlFor(task, 'site');
  const css = await get(`${dir}css/app.css`);
  assert.equal(css.body, 'h1{color:red}');
  assert.match(css.h.get('content-type') ?? '', /^text\/css/);
  assert.equal(css.h.get('content-security-policy'), null);
  assert.match((await get(dir)).body, /<title>Mock<\/title>/);
  const noSlash = await get(dir + 'docs');
  assert.equal(noSlash.status, 301);
  assert.equal(noSlash.h.get('location'), `${dir}docs/`);
  const list = await get(`${dir}docs/`);
  assert.match(list.body, /<a href="a.txt">a.txt<\/a>/);
  const top = pv.localBrowserUrlFor(task, 'site/docs/a.txt');
  assert.ok(!(await get(top.replace(/a\.txt$/, ''))).body.includes('.env'));
});

test('never served: .., hidden files, secrets, links that lead out of the folder, unknown tokens', async () => {
  const dir = pv.localBrowserUrlFor(task, 'site');
  for (const p of [`${dir}../outside.html`, `${dir}%2e%2e/outside.html`, `${dir}.env`, `${dir}server.pem`, `${dir}link.html`, `${dir}css/../.env`, '/local-browser/AAAAAAAAAAAAAAAAAAAAAA/index.html', `${dir}%00`]) {
    assert.equal((await get(p)).status, 404, p);
  }
  const list = await get(dir.replace(/\/$/, '/') + '?');
  assert.ok(!list.body.includes('server.pem'));
  assert.equal((await fetch(base + dir, { method: 'POST' })).status, 405);
});

test('Markdown becomes a page; HTML in it stays text; ?raw=1 and fetches get the file', async () => {
  const url = pv.localBrowserUrlFor(task, 'site/notes.md');
  const r = await get(url);
  assert.match(r.h.get('content-type') ?? '', /^text\/html/);
  assert.match(r.body, /<title>Plan<\/title>/);
  assert.match(r.body, /<strong>bold<\/strong>/);
  assert.ok(!r.body.includes('<script>alert'));
  assert.ok(r.body.includes('&lt;script&gt;alert(1)'));
  assert.equal((await get(`${url}?raw=1`)).body, '# Plan\n\nSome **bold** <script>alert(1)</script>\n');
  assert.match((await get(url, { 'sec-fetch-dest': 'empty' })).h.get('content-type') ?? '', /^text\/plain/);
  const code = await get(pv.localBrowserUrlFor(task, 'site/run.py'));
  assert.match(code.body, /<pre>print\(&quot;&lt;b&gt;&quot;\)<\/pre>/);
});

test('a PDF opens in the pdf.js viewer page; ?raw=1 is the file itself, without the sandbox, with ranges', async () => {
  const url = pv.localBrowserUrlFor(task, 'site/doc.pdf');
  const page = await get(url, { 'sec-fetch-dest': 'iframe' });
  assert.match(page.h.get('content-type') ?? '', /^text\/html/);
  assert.match(page.h.get('content-security-policy') ?? '', /sandbox allow-scripts/);
  const token = url.split('/')[2];
  assert.ok(page.body.includes(`/local-browser/${token}/_dreamshift/pdfjs/`), 'the viewer loads pdf.js under the same token');
  const r = await get(`${url}?raw=1`);
  assert.equal(r.h.get('content-type'), 'application/pdf');
  assert.equal(r.h.get('content-security-policy'), null);
  const part = await get(`${url}?raw=1`, { range: 'bytes=1-3' });
  assert.equal(part.status, 206);
  assert.equal(part.body, 'PDF');
  // A page's own fetch (not a page) gets the file too.
  assert.equal((await get(url, { 'sec-fetch-dest': 'empty' })).h.get('content-type'), 'application/pdf');
});

test('pdf.js files are served under a known token only, and only the viewer’s own files', async () => {
  const token = pv.localBrowserUrlFor(task, 'site/doc.pdf').split('/')[2];
  const lib = await get(`/local-browser/${token}/_dreamshift/pdfjs/build/pdf.min.mjs`);
  assert.equal(lib.status, 200);
  assert.match(lib.h.get('content-type') ?? '', /^text\/javascript/);
  assert.equal(lib.h.get('access-control-allow-origin'), '*');
  assert.equal((await get(`/local-browser/${token}/_dreamshift/pdfjs/build/pdf.worker.min.mjs`)).status, 200);
  // The segment before the rename stays served until 2027-06-30 (localbrowser.ts): a viewer opened before an update.
  assert.equal((await get(`/local-browser/${token}/_taskdesk/pdfjs/build/pdf.worker.min.mjs`)).status, 200);
  assert.equal((await get(`/local-browser/${token}/_dreamshift/pdfjs/package.json`)).status, 404);
  assert.equal((await get(`/local-browser/${token}/_dreamshift/pdfjs/../../package.json`)).status, 404);
  for (const name of ['constructor', '__proto__', 'toString']) {
    assert.equal((await get(`/local-browser/${token}/_dreamshift/${name}/x`)).status, 404, name);
  }
  assert.equal((await get(`/local-browser/AAAAAAAAAAAAAAAAAAAAAA/_dreamshift/pdfjs/build/pdf.min.mjs`)).status, 404);
});

test('the shim is one script that parses, and goes in whatever shape the page has', () => {
  const shim = pv.shimOf();
  const js = shim.replace(/^<script>/, '').replace(/<\/script>$/, '');
  assert.doesNotThrow(() => new Function(js));
  assert.ok(!js.includes('</script'), 'the picker source never ends the script early');
  assert.equal(pv.withShim('<html lang="en"><body>x</body></html>', 'S'), '<html lang="en">S<body>x</body></html>');
  assert.equal(pv.withShim('<!DOCTYPE html><p>x', 'S'), '<!DOCTYPE html>S<p>x');
  assert.equal(pv.withShim('<p>x', 'S'), 'S<p>x');
  // No closing '>': linear, not quadratic (a 200k page of "<head" took seconds before).
  { const t = Date.now(); pv.withShim('<head'.repeat(40_000), 'S'); assert.ok(Date.now() - t < 500); }
  assert.equal(pv.withShim('<HEAD><title>t</title>', 'S'), '<HEAD>S<title>t</title>');
});

test('a video or a sound opens in a player that does not start by itself and can be quieted', async () => {
  const url = pv.localBrowserUrlFor(task, 'site/clip & "one".mp4');
  const r = await get(url, { 'sec-fetch-dest': 'iframe' });
  assert.equal(r.h.get('content-type')?.split(';')[0], 'text/html');
  assert.match(r.body, /<video controls[^>]*src="clip%20%26%20%22one%22\.mp4\?raw=1"/);
  assert.doesNotMatch(r.body, /autoplay/i);
  assert.match(r.body, /kind==="quiet"/, 'the shim pauses it while the pane is hidden');
  const raw = await get(`${url}?raw=1`);
  assert.equal(raw.h.get('content-type'), 'video/mp4');
  assert.equal(raw.body, 'not really a video');
  // The player's own fetch of the file (not a page) gets the file, also without ?raw=1.
  assert.equal((await get(url, { 'sec-fetch-dest': 'video' })).body, 'not really a video');
  const song = await get(pv.localBrowserUrlFor(task, 'site/song.mp3'), { 'sec-fetch-dest': 'iframe' });
  assert.match(song.body, /<audio controls[^>]*src="song\.mp3\?raw=1"/);
});

test('a video or sound opened alone from a home folder loads its media from ?raw=1', async () => {
  fs.writeFileSync(path.join(work, 'lone-clip.mp4'), 'solo video');
  fs.writeFileSync(path.join(work, 'lone-song.mp3'), 'solo audio');
  for (const [file, tag, type, content] of [
    ['lone-clip.mp4', 'video', 'video/mp4', 'solo video'],
    ['lone-song.mp3', 'audio', 'audio/mpeg', 'solo audio'],
  ] as const) {
    const url = pv.localBrowserUrlFor(task, file, [work]);
    const page = await get(url, { 'sec-fetch-dest': 'iframe' });
    assert.equal(page.status, 200);
    const src = new RegExp(`<${tag}[^>]*src="([^"]+)"`).exec(page.body)?.[1];
    assert.equal(src, '?raw=1');
    const resolved = new URL(src!, `http://x${url}`);
    const media = await get(resolved.pathname + resolved.search, { 'sec-fetch-dest': tag });
    assert.equal(media.status, 200);
    assert.equal(media.h.get('content-type'), type);
    assert.equal(media.body, content);
  }
});

test('secret names', () => {
  for (const n of ['.git/config', 'a/.ssh/id_rsa', 'id_ed25519', 'x.key', 'prod.env', 'credentials.json', 'node_modules/x/index.js', 'secrets.yaml', 'db.sqlite'])
    assert.ok(pv.secretName(n), n);
  for (const n of ['index.html', 'keyboard.svg', 'environment.md', 'docs/a.txt']) assert.ok(!pv.secretName(n), n);
});

test('a deleted task takes its tokens along', () => {
  const url = pv.localBrowserUrlFor({ id: 'gone', cwd: work }, 'site/index.html');
  assert.equal(pv.resolveLocalBrowser(url).kind, 'file');
  pv.forgetLocalBrowser('gone');
  assert.equal(pv.resolveLocalBrowser(url).kind, 'missing');
});

test('who may see it: the caller decides per task (the web: whoever may read the task)', async () => {
  const url = pv.localBrowserUrlFor(task, 'site/index.html');
  const res = await new Promise<number>((resolve) => {
    const s = http.createServer((req, r) => pv.serveLocalBrowser(req, r, new URL(req.url ?? '/', 'http://x'), () => false));
    s.listen(0, '127.0.0.1', async () => {
      const r = await fetch(`http://127.0.0.1:${(s.address() as { port: number }).port}${url}`);
      s.close();
      resolve(r.status);
    });
  });
  assert.equal(res, 404);
});

test('a page sends nothing out: fetches, sockets and forms only to its own address', async () => {
  const csp = (await get(pv.localBrowserUrlFor(task, 'site/index.html'))).h.get('content-security-policy') ?? '';
  assert.match(csp, /connect-src 'self' data: blob:/);
  assert.match(csp, /form-action 'self'/);
});

test('a single file shown alone stays itself: swapped for a link to a key, it is not served', async () => {
  const lone = path.join(work, 'lone.html');
  fs.writeFileSync(lone, '<p>lone</p>');
  const url = pv.localBrowserUrlFor(task, 'lone.html', [work]);
  assert.equal((await get(url)).status, 200);
  fs.mkdirSync(path.join(work, 'keys'), { recursive: true });
  fs.writeFileSync(path.join(work, 'keys/id_ed25519'), 'PRIVATE');
  fs.rmSync(lone);
  fs.symlinkSync(path.join(work, 'keys/id_ed25519'), lone);
  assert.equal((await get(url)).status, 404);
});

test('more secret names; ordinary design files pass', () => {
  for (const n of ['terraform.tfstate', 'prod.tfvars', 'service-account-prod.json', 'wp-config.php', 'app.sqlite3', 'backup.gpg', 'vpn.ovpn', 'id_rsa.pub'])
    assert.ok(pv.secretName(n), n);
  for (const n of ['design-tokens.json', 'tokens.css', 'report.json']) assert.ok(!pv.secretName(n), n);
});

test('fileTarget: path, file:// and a bare absolute path are files; web and Dreamshift addresses are not', async () => {
  const { fileTarget } = await import('./localbrowser.ts');
  assert.equal(fileTarget(undefined, '/x/a.html'), '/x/a.html');
  assert.equal(fileTarget('https://example.com', '/x/a.html'), '/x/a.html');
  assert.equal(fileTarget('file:///x/a.html'), 'file:///x/a.html');
  assert.equal(fileTarget('/home/alice/out/report.html'), '/home/alice/out/report.html');
  assert.equal(fileTarget('/local-browser/abc/index.html'), undefined);
  assert.equal(fileTarget('//example.com/a'), undefined);
  assert.equal(fileTarget('http://localhost:5173'), undefined);
  assert.equal(fileTarget('https://host.example.com:8443'), undefined);
  assert.equal(fileTarget(undefined), undefined);
});

test('a Markdown file saved with a UTF-8 byte order mark shows its first heading as a heading, and as the title', async () => {
  fs.writeFileSync(path.join(work, 'site/bom.md'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Grüße\n\nText\n')]));
  const { body } = await get(pv.localBrowserUrlFor(task, 'site/bom.md'));
  assert.match(body, /<h1[^>]*>Grüße<\/h1>/);
  assert.match(body, /<title>Grüße<\/title>/);
  assert.doesNotMatch(body, /\uFEFF/);
});

test('a Markdown page is titled by its first heading, never by a # comment in a code block; without one, by its name', () => {
  const title = (md: string) => /<title>([^<]*)<\/title>/.exec(pv.markdownPage('notes.md', md, ''))?.[1];
  assert.equal(title('Intro.\n\n```python\n# load the data\nimport csv\n```\n\n# Sales report\n'), 'Sales report');
  assert.equal(title('Sales report\n============\n'), 'Sales report');
  assert.equal(title('## Steps\n\n```bash\n# install the tools\npnpm install\n```\n'), 'notes.md');
});

test('a UTF-16 text file reads as text, as a UTF-16 CSV does (what Windows PowerShell writes for >) (#4715)', async () => {
  fs.writeFileSync(path.join(work, 'site/files.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Grüße aus Köln\r\n', 'utf16le')]));
  const { body } = await get(pv.localBrowserUrlFor(task, 'site/files.txt'));
  assert.match(body, /<pre>Grüße aus Köln\r?\n/);
});

test('a text or Markdown file from an old Windows editor (Windows-1252) shows its umlauts and € (web/csvtext.ts)', async () => {
  fs.writeFileSync(path.join(work, 'site/ansi.txt'), Buffer.from([0x4b, 0xf6, 0x6c, 0x6e, 0x20, 0x80, 0x35, 0x0d, 0x0a])); // "Köln €5"
  assert.match((await get(pv.localBrowserUrlFor(task, 'site/ansi.txt'))).body, /<pre>Köln €5\r?\n/);
  fs.writeFileSync(path.join(work, 'site/ansi.md'), Buffer.from([0x23, 0x20, 0x47, 0x72, 0xfc, 0xdf, 0x65, 0x0a])); // "# Grüße"
  assert.match((await get(pv.localBrowserUrlFor(task, 'site/ansi.md'))).body, /<h1[^>]*>Grüße<\/h1>/);
});

test('unreadable parent folders or files report a permission error instead of "does not exist"', (t) => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    t.skip('chmod 000 does not trigger EACCES on Windows or as root');
    return;
  }
  const privDir = path.join(work, 'private-dir');
  const nestedFile = path.join(privDir, 'preview.html');
  fs.mkdirSync(privDir, { recursive: true });
  fs.writeFileSync(nestedFile, '<p>secret</p>');
  const unreadableFile = path.join(work, 'site/unreadable.html');
  fs.writeFileSync(unreadableFile, '<p>locked</p>');
  try {
    fs.chmodSync(privDir, 0o000);
    assert.throws(() => pv.localBrowserUrlFor(task, nestedFile), /not readable by the Dreamshift service.*0700/);
    fs.chmodSync(unreadableFile, 0o000);
    assert.throws(() => pv.localBrowserUrlFor(task, unreadableFile), /not readable by the Dreamshift service.*chmod/);
  } finally {
    fs.chmodSync(privDir, 0o700);
    fs.chmodSync(unreadableFile, 0o644);
  }
});

test('a named pipe (FIFO) is refused at once and never holds up the service', { skip: process.platform === 'win32' ? 'no named pipes' : false }, async () => {
  const fifo = path.join(work, 'site/pipe.txt');
  execFileSync('mkfifo', [fifo]);
  // Without O_NONBLOCK the open waits for a writer, and the whole service with it: this writer comes after 3 s and
  // ends the wait, so the test measures it instead of hanging.
  const writer = spawn('sh', ['-c', 'sleep 3; : > "$0"', fifo], { stdio: 'ignore' });
  try {
    const t0 = Date.now();
    const r = await get(pv.localBrowserUrlFor(task, 'site/pipe.txt'));
    assert.equal(r.status, 404);
    assert.ok(Date.now() - t0 < 2_000, `took ${Date.now() - t0} ms`);
  } finally {
    writer.kill('SIGKILL');
    fs.rmSync(fifo, { force: true });
  }
});

test('Markdown marked cannot handle in time (deep nesting, a huge paragraph in a list) shows as text; the service stays up', async () => {
  const timed = (md: string) => {
    const t0 = Date.now();
    const out = pv.markdownPage('deep.md', md, '');
    return { out, ms: Date.now() - t0 };
  };
  // Thousands of nested quotes overflowed marked's stack (a RangeError that ended the service).
  const quotes = timed('>'.repeat(5000) + ' deep');
  assert.match(quotes.out, /<pre>&gt;&gt;&gt;/);
  // 1,000 nested list items stalled it for most of a minute; one list paragraph of many lines for seconds.
  const nested = timed(Array.from({ length: 1000 }, (_, i) => `${' '.repeat(2 * i)}- item`).join('\n'));
  assert.match(nested.out, /<pre>- item/);
  assert.ok(nested.ms < 1_000, `nested list took ${nested.ms} ms`);
  const long = timed('- item\n' + '  more text\n'.repeat(20_000));
  assert.match(long.out, /<pre>- item/);
  assert.ok(long.ms < 1_000, `long list paragraph took ${long.ms} ms`);
  // Over HTTP too: the page answers as text, and the next request is served.
  fs.writeFileSync(path.join(work, 'site/deep.md'), '>'.repeat(5000) + ' deep\n');
  const r = await get(pv.localBrowserUrlFor(task, 'site/deep.md'));
  assert.equal(r.status, 200);
  assert.match(r.body, /<pre>&gt;/);
  assert.equal((await get(pv.localBrowserUrlFor(task, 'site/notes.md'))).status, 200);
});

test('ordinary Markdown is not held back by the guard: nested lists, quotes, long lists, Windows line ends', () => {
  const doc = [
    '# Plan',
    '',
    '- one',
    '  - two',
    '    - three',
    '      1. four',
    '         paragraph in four',
    '',
    '> quoted',
    '> > twice',
    '',
    '```ts',
    `${' '.repeat(60)}const deep = 1;`,
    '```',
  ].join('\n');
  assert.equal(pv.markdownTooHeavy(doc), false);
  assert.match(pv.markdownPage('plan.md', doc, ''), /<li>three/);
  assert.equal(pv.markdownTooHeavy('- item\r\n  more\r\n\r\n'.repeat(50_000)), false);
  assert.equal(pv.markdownTooHeavy('- an item of a long list\n'.repeat(80_000)), false);
  assert.equal(pv.markdownTooHeavy('A long paragraph line.\n'.repeat(80_000)), false);
  assert.equal(pv.markdownTooHeavy(`${'  '.repeat(40)}- x`), true);
  assert.equal(pv.markdownTooHeavy(`${'  '.repeat(30)}- x`), false);
});
