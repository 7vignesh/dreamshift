// "Install what Dreamshift needs" (installer.ts): the pinned GitHub CLI, the checksum check, the progress rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-installer-'));
process.env.HOME = dir;
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.TASKDESK_TOOLS = path.join(dir, 'tools');
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
const inst = await import('./installer.ts');

test('a pinned gh build for every computer the desktop app carries the service on', () => {
  for (const [p, a] of [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'x64'], ['linux', 'arm64']]) {
    const x = inst.ghAsset(p, a);
    assert.ok(x, `${p} ${a}`);
    assert.match(x.sha256, /^[0-9a-f]{64}$/);
    assert.equal(x.url, `https://github.com/cli/cli/releases/download/v${inst.GH.version}/${x.file}`);
    assert.ok(x.file.includes(inst.GH.version));
  }
  assert.equal(inst.ghAsset('win32', 'x64'), null);
  // Cua Driver and Apple's Command Line Tools only on a Mac.
  assert.deepEqual(inst.itemsFor('darwin'), ['claude', 'gh', 'cua', 'clt']);
  assert.deepEqual(inst.itemsFor('linux'), ['claude', 'gh']);
});

test('progress and the "now" line', () => {
  const it = (state: import('./installer.ts').InstallState, title = 'X') => ({ id: 'gh' as const, title, about: '', state });
  assert.equal(inst.progressOf([]), 1);
  assert.equal(inst.progressOf([it('present'), it('running'), it('waiting')]), 0.5);
  assert.equal(inst.progressOf([it('done'), it('present')]), 1);
  assert.equal(inst.nowLine([it('done'), it('running', 'GitHub CLI')]), 'Installing GitHub CLI…');
  assert.equal(inst.nowLine([it('failed', 'Claude Code'), it('done')]), 'Claude Code did not install.');
  assert.equal(inst.nowLine([it('present'), it('missing')]), '1 of 2 still to install.');
  assert.equal(inst.nowLine([it('present'), it('done')]), 'Everything is installed.');
});

/** A gh release archive like the real one: gh_<v>_<os>/bin/gh. */
function fakeArchive(): { file: string; sha256: string; bytes: Buffer } {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gh-src-'));
  fs.mkdirSync(path.join(src, 'gh_9.9.9_linux_amd64', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(src, 'gh_9.9.9_linux_amd64', 'bin', 'gh'), '#!/bin/sh\necho "gh version 9.9.9"\n');
  const file = path.join(src, 'gh.tar.gz');
  execFileSync('tar', ['-czf', file, '-C', src, 'gh_9.9.9_linux_amd64']);
  const bytes = fs.readFileSync(file);
  return { file, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

test('gh: downloaded, checked against its SHA-256, unpacked into our folder', async () => {
  const a = fakeArchive();
  const fetchImpl = async () => new Response(new Uint8Array(a.bytes));
  const dest = path.join(dir, 'bin-ok');
  const got = await inst.installGh({ dir: dest, fetchImpl, asset: { file: 'gh_9.9.9_linux_amd64.tar.gz', sha256: a.sha256, url: 'https://example.com/gh.tar.gz' } });
  assert.equal(got, path.join(dest, 'gh'));
  assert.equal(execFileSync(got, { encoding: 'utf8' }).trim(), 'gh version 9.9.9');
});

test('gh: a download that does not match its checksum is never installed', async () => {
  const a = fakeArchive();
  const fetchImpl = async () => new Response(new Uint8Array(a.bytes));
  const dest = path.join(dir, 'bin-bad');
  await assert.rejects(inst.installGh({ dir: dest, fetchImpl, asset: { file: 'gh.tar.gz', sha256: '0'.repeat(64), url: 'https://example.com/gh.tar.gz' } }), /checksum/);
  assert.equal(fs.existsSync(path.join(dest, 'gh')), false);
  await assert.rejects(inst.installGh({ dir: dest, fetchImpl: async () => new Response('', { status: 404 }), asset: { file: 'gh.tar.gz', sha256: a.sha256, url: 'https://example.com/gh.tar.gz' } }), /HTTP 404/);
  await assert.rejects(inst.installGh({ dir: dest, asset: null }), /No GitHub CLI build/);
});

test('the status: what is there is ticked at once; Claude Code missing here', () => {
  const st = inst.installStatus('linux');
  assert.equal(st.running, false);
  const claude = st.items.find((i) => i.id === 'claude')!;
  assert.equal(claude.state, 'missing');
  assert.equal(st.ready, false);
  // Our own gh counts as there once it is in the tools folder.
  fs.mkdirSync(process.env.TASKDESK_TOOLS!, { recursive: true });
  fs.writeFileSync(path.join(process.env.TASKDESK_TOOLS!, 'gh'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(inst.installStatus('linux').items.find((i) => i.id === 'gh')!.state, 'present');
});

test('demo: a made-up run that ends with everything installed', () => {
  assert.ok(inst.demoStatus(null).items.every((i) => i.state === 'missing'));
  const mid = inst.demoStatus(0, 5000);
  assert.deepEqual(mid.items.map((i) => i.state), ['done', 'running', 'waiting']);
  assert.equal(mid.now, 'Installing GitHub CLI…');
  const end = inst.demoStatus(0, 60_000);
  assert.equal(end.ready, true);
  assert.equal(end.progress, 1);
});

test('an install script is downloaded whole, then run with its arguments; a failed download runs nothing', async () => {
  const out = path.join(dir, 'script-ran');
  const body = `#!/bin/bash\necho "$@" > ${JSON.stringify(out)}\n`;
  const ok = (async () => new Response(body)) as unknown as typeof fetch;
  assert.equal(await inst.runScript({ url: 'https://example.com/install.sh', args: ['--no-test', 'a b'] }, { fetchImpl: ok }), 0);
  assert.equal(fs.readFileSync(out, 'utf8').trim(), '--no-test a b');
  fs.rmSync(out);
  const gone = (async () => new Response('x', { status: 404 })) as unknown as typeof fetch;
  assert.equal(await inst.runScript({ url: 'https://example.com/install.sh', args: [] }, { fetchImpl: gone }), null);
  const empty = (async () => new Response('  \n')) as unknown as typeof fetch;
  assert.equal(await inst.runScript({ url: 'https://example.com/install.sh', args: [] }, { fetchImpl: empty }), null);
  assert.equal(fs.existsSync(out), false);
});

test("Apple's Command Line Tools: optional, never part of ready or progress until the person starts them", () => {
  assert.ok(inst.OPTIONAL.has('clt'));
  assert.deepEqual(inst.INSTALL_IDS, ['claude', 'gh', 'cua', 'clt']);
  const it = (id: import('./installer.ts').InstallId, state: import('./installer.ts').InstallState) => ({ id, title: id === 'clt' ? 'Apple’s Command Line Tools' : id, about: '', state, ...(inst.OPTIONAL.has(id) ? { optional: true } : {}) });
  // Missing and not asked for: the tour is ready without it, the bar is full and the line says so.
  const idle = [it('claude', 'present'), it('gh', 'done'), it('cua', 'present'), it('clt', 'missing')];
  assert.equal(inst.isReady(idle), true);
  assert.equal(inst.progressOf(idle), 1);
  assert.equal(inst.nowLine(idle), 'Everything is installed.');
  assert.deepEqual(inst.counted(idle).map((i) => i.id), ['claude', 'gh']);
  // Started on its own click: it counts while it runs and says where to finish it; ready stays true.
  const running = [it('claude', 'present'), it('clt', 'running')];
  assert.equal(inst.progressOf(running), 0.75);
  assert.equal(inst.nowLine(running), 'Waiting for Apple’s installer: finish it in its own window.');
  assert.equal(inst.isReady(running), true);
  assert.equal(inst.nowLine([it('claude', 'present'), it('clt', 'failed')]), 'Apple’s Command Line Tools did not install.');
  // A needed item still missing keeps ready false, whatever the optional one does.
  assert.equal(inst.isReady([it('claude', 'missing'), it('clt', 'done')]), false);
});

test("the main Install leaves Apple's tools out; the item says it is optional", () => {
  const none = () => false;
  assert.deepEqual(inst.todoOf('darwin', undefined, none), ['claude', 'gh']);
  assert.deepEqual(inst.todoOf('darwin', ['cua'], none), ['cua'], 'Cua Driver only when named (the yes to computer use)');
  assert.deepEqual(inst.todoOf('darwin', ['clt'], none), ['clt']);
  assert.deepEqual(inst.todoOf('darwin', ['clt'], (id) => id === 'clt'), []);
  assert.deepEqual(inst.todoOf('linux', ['clt'], none), []);
  assert.deepEqual(inst.todoOf('darwin', undefined, (id) => id !== 'gh'), ['gh']);
  inst.resetInstall();
  const clt = inst.installStatus('darwin').items.find((i) => i.id === 'clt')!;
  assert.equal(clt.optional, true);
  // Not a Mac: never "present" (xcode-select is only asked on macOS; on a Mac it depends on what is installed).
  if (process.platform !== 'darwin') assert.equal(clt.state, 'missing');
  assert.match(clt.about, /^Optional\. Agents need git/);
  assert.deepEqual(inst.installStatus('darwin').items.filter((i) => i.optional).map((i) => i.id), ['cua', 'clt']);
});

test("waiting for Apple's installer: done once the tools are there, failed once its window closed without them", async () => {
  const sleep = async () => {};
  const seq = (xs: boolean[]) => {
    let i = 0;
    return () => xs[Math.min(i++, xs.length - 1)];
  };
  const after = (n: number) => {
    let k = 0;
    return () => ++k > n;
  };
  // Lands after a few checks.
  await inst.waitForClt({ present: after(3), installerOpen: () => true, sleep });
  // The window was open, then closed for three checks in a row, the tools never came: Cancel.
  await assert.rejects(inst.waitForClt({ present: () => false, installerOpen: seq([true, true, false]), sleep }), /closed before the tools were installed/);
  // A short gap (one check) is not a close.
  await inst.waitForClt({ present: after(4), installerOpen: seq([true, false, true]), sleep });
  // Closed just as the tools landed: still a success.
  await inst.waitForClt({ present: after(4), installerOpen: seq([true, false]), sleep });
  // Never seen (its window under another name) and never done: the time limit ends it.
  let t = 0;
  await assert.rejects(inst.waitForClt({ present: () => false, installerOpen: () => false, sleep, now: () => (t += 1000), timeoutMs: 5000 }), /has not finished yet/);
});

test('the Mac app installs Cua Driver for the tour: request file, then its result', async () => {
  const d = fs.mkdtempSync(path.join(dir, 'cua-'));
  const result = (r: object) => fs.writeFileSync(path.join(d, inst.CUA_RESULT), JSON.stringify(r));
  const asked = () => JSON.parse(fs.readFileSync(path.join(d, inst.CUA_REQUEST), 'utf8')).at as number;
  let t = 1000;
  const now = () => t;
  let step = 0;
  const sleep = async () => {
    t += 1000;
    if (step === 0) result({ request: asked() - 1, state: 'done' }); // an older run's result does not count
    if (step === 2) result({ request: asked(), state: 'running' });
    if (step === 4) result({ request: asked(), state: 'done', version: '1.2.3' });
    step++;
  };
  await inst.installCuaViaApp({ dir: d, now, sleep });
  assert.equal(step, 5);
  // Failed: its error comes through.
  await assert.rejects(inst.installCuaViaApp({ dir: d, now, sleep: async () => { t += 1000; result({ request: asked(), state: 'failed', error: 'checksum' }); } }), /did not install: checksum/);
  // No app picks it up: a clear error once the wait for its answer is over.
  await assert.rejects(inst.installCuaViaApp({ dir: d, now, sleep: async () => { t += 5000; }, ackMs: 30_000 }), /Open the Dreamshift app/);
});

test('the install log decodes a character split across two output chunks (#6397)', async () => {
  let out = '';
  const script = "const b=Buffer.from('✓');process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),50);";
  assert.equal(await inst.execArgv([process.execPath, '-e', script], { log: (s) => (out += s) }), 0);
  assert.ok(out.endsWith('✓'), JSON.stringify(out));
});
