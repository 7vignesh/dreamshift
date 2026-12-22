// The desktop app's computer agent (computeragent.cjs): the shell per platform, paths, the hello, and the whole
// round trip against a WebSocket server shaped like the server's /macchannel: pending, ready, a command that asks
// once per task here, file actions, refused files, `auto`, and (Linux) a spawned process. Runs on Linux and in the
// Windows CI job, where the command really goes through PowerShell.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const a = require('./computeragent.cjs');
const { until } = require('../server/testuntil.ts');

const WIN = process.platform === 'win32';

test('platform names', () => {
  assert.equal(a.platformName('darwin'), 'mac');
  assert.equal(a.platformName('win32'), 'windows');
  assert.equal(a.platformName('linux'), 'linux');
});

test('Windows: PowerShell 7 when it is on the PATH, else Windows PowerShell; no profile, UTF-8 output', () => {
  const env = { PATH: 'C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7' };
  const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const with7 = a.shellFor('windows', 'Get-Date', env, (f) => f === pwsh);
  assert.equal(with7.bin, pwsh);
  assert.deepEqual(with7.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  assert.match(with7.args[5], /OutputEncoding = \[System\.Text\.Encoding\]::UTF8; .*Get-Date\n/);
  // PowerShell 7 colours even a pipe (an error record, a table header): off, so no ESC text reaches the agent (#5897).
  // Guarded, since $PSStyle exists only there and not in Windows PowerShell 5.1.
  assert.match(with7.args[5], /if \(\$PSStyle\) \{ \$PSStyle\.OutputRendering = 'PlainText' \}; /);
  assert.equal(a.shellFor('windows', 'Get-Date', env, () => false).bin, 'powershell.exe');
});

test('Mac and Linux: the login shell; bash (Linux) or zsh (Mac) when SHELL is not set', () => {
  assert.deepEqual(a.shellFor('linux', 'ls', { SHELL: '/usr/bin/fish' }), { bin: '/usr/bin/fish', args: ['-lc', 'ls'] });
  assert.deepEqual(a.shellFor('linux', 'ls', {}), { bin: '/bin/bash', args: ['-lc', 'ls'] });
  assert.deepEqual(a.shellFor('mac', 'ls', {}), { bin: '/bin/zsh', args: ['-lc', 'ls'] });
});

test('paths: ~ is the home folder, only absolute paths, Windows drive paths', () => {
  assert.equal(a.expandPath('~/notes.txt', '/home/alice', 'linux'), '/home/alice/notes.txt');
  assert.equal(a.expandPath('~', '/home/alice', 'linux'), '/home/alice');
  assert.throws(() => a.expandPath('notes.txt', '/home/alice', 'linux'), /absolute/);
  assert.equal(a.expandPath('~\\Desktop\\a.txt', 'C:\\Users\\alice', 'windows'), 'C:\\Users\\alice\\Desktop\\a.txt');
  assert.equal(a.expandPath('~/Desktop/a.txt', 'C:\\Users\\alice', 'windows'), 'C:\\Users\\alice\\Desktop\\a.txt');
  assert.equal(a.expandPath('D:\\work\\x.md', 'C:\\Users\\alice', 'windows'), 'D:\\work\\x.md');
  assert.throws(() => a.expandPath('\\work\\x.md', 'C:\\Users\\alice', 'windows'), /absolute/);
  assert.throws(() => a.expandPath('work\\x.md', 'C:\\Users\\alice', 'windows'), /absolute/);
});

test('the hello says the platform; only Linux offers task sessions (spawn)', () => {
  const w = a.helloOf({ platform: 'windows', host: 'alice-pc', agent: 'x', home: os.homedir() });
  assert.equal(w.t, 'hello');
  assert.equal(w.platform, 'windows');
  assert.deepEqual(w.caps, ['resume', 'chrome-extra', 'chrome-store']);
  assert.equal(w.host, 'alice-pc');
  assert.ok(w.memTotalMb > 0 && w.cpus > 0);
  assert.deepEqual(a.helloOf({ platform: 'linux', agent: 'x' }).caps, ['spawn', 'resume', 'chrome-extra', 'chrome-store']);
  assert.ok(!a.helloOf({ platform: 'linux' }).caps.includes('guard'), 'no Mac guard here');
  // With Cua Driver here: `cua` (Windows: still no general spawn).
  assert.deepEqual(a.helloOf({ platform: 'windows', agent: 'x', cua: true }).caps, ['resume', 'chrome-extra', 'chrome-store', 'cua']);
  assert.deepEqual(a.helloOf({ platform: 'linux', agent: 'x', cua: true }).caps, ['spawn', 'resume', 'chrome-extra', 'chrome-store', 'cua']);
});

test('Windows starts one process for the server: Cua Driver\'s MCP server, by its full path, nothing else', () => {
  const exe = 'C:\\Users\\alice\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe';
  assert.deepEqual(a.toolSpawn({ argv: ['cua-driver', 'mcp'] }, exe), { bin: exe, args: ['mcp'] });
  assert.equal(a.toolSpawn({ argv: ['cua-driver', 'mcp'] }, null), null, 'not installed');
  assert.equal(a.toolSpawn({ argv: ['cua-driver', 'mcp', '--socket', 'x'] }, exe), null);
  assert.equal(a.toolSpawn({ argv: ['cua-driver', 'serve'] }, exe), null);
  assert.equal(a.toolSpawn({ argv: ['claude', '-p'] }, exe), null);
  assert.equal(a.toolSpawn({ argv: ['cua-driver', 'mcp'], script: 'calc.exe' }, exe), null);
  assert.equal(a.toolSpawn({ script: 'cua-driver mcp' }, exe), null);
});

test('file actions only; the kit\'s actions need the Mac', () => {
  assert.match(a.checkFileAction('kit.doctor', {}).error, /needs Dreamshift on a Mac/);
  assert.match(a.checkFileAction('file.write', { path: '/x' }).error, /content/);
  assert.deepEqual(a.checkFileAction('file.read', { path: '/x' }), { name: 'file.read', path: '/x', content: undefined });
});

test('the agent runs only in the desktop app outside macOS, with a server', () => {
  assert.equal(a.shouldRun({ platform: 'win32', url: 'https://taskdesk.example.com', env: {} }), true);
  assert.equal(a.shouldRun({ platform: 'linux', url: 'https://taskdesk.example.com', env: {} }), true);
  assert.equal(a.shouldRun({ platform: 'darwin', url: 'https://taskdesk.example.com', env: {} }), false, 'the Mac has its service');
  assert.equal(a.shouldRun({ platform: 'win32', url: 'http://127.0.0.1:5270', env: {} }), false);
  assert.equal(a.shouldRun({ platform: 'win32', url: 'https://taskdesk.example.com', env: { TASKDESK_SMOKE: '1' } }), false);
  assert.equal(a.shouldRun({ platform: 'win32', url: 'https://taskdesk.example.com', env: { TASKDESK_COMPUTER_CHANNEL: 'off' } }), false);
  assert.equal(a.shouldRun({ platform: 'linux', url: 'http://127.0.0.1:5271', env: { TASKDESK_COMPUTER_CHANNEL: 'on' } }), true, 'a local test instance');
  assert.equal(a.shouldRun({ platform: 'linux', url: 'http://127.0.0.1:31000', env: {}, mesh: true }), true, 'a server on the Dreamshift network');
  assert.equal(a.shouldRun({ platform: 'darwin', url: 'http://127.0.0.1:31000', env: {}, mesh: true }), false, 'the Mac: its service');
});

test('the local question names the task and the exact command', () => {
  const t = a.confirmText({ task: { id: 't1', title: 'Fix the printer' }, command: 'Get-Printer', kind: 'run' });
  assert.match(t.message, /run a command on this computer/);
  assert.match(t.detail, /Chat: Fix the printer/);
  assert.match(t.detail, /Get-Printer/);
  assert.match(a.confirmText({ task: { id: 't1' }, command: 'claude -p', kind: 'spawn' }).message, /agent chat/);
  assert.match(a.confirmText({ task: { id: 'mcp' }, command: 'cua-driver mcp', kind: 'spawn' }).message, /use the apps on this computer in the background \(Cua Driver\)/);});

test('the local question stays short: the start of a long command, the rest behind Show the command', () => {
  const long = ['$ErrorActionPreference = "SilentlyContinue"', ...Array.from({ length: 40 }, (_, i) => `Write-Output "line ${i}"`)].join('\n');
  const t = a.confirmText({ task: { id: 't1', title: 'Fix the printer' }, command: long, kind: 'run' });
  assert.match(t.detail, /ErrorActionPreference/);
  assert.match(t.detail, /\(40 more lines\)/);
  assert.doesNotMatch(t.detail, /line 39/);
  assert.equal(t.full, long);
  assert.ok(t.detail.length < 400, t.detail);
  assert.equal(a.confirmText({ task: { id: 't1' }, command: 'Get-Printer', kind: 'run' }).full, null, 'a short command has nothing more to show');
  const wide = a.confirmText({ task: { id: 't1' }, command: 'x'.repeat(500), kind: 'run' });
  assert.ok(wide.full && wide.detail.length < 400);
});

test('Dreamshift\'s own steps say what they are for; an unknown purpose falls back to the plain question', () => {
  const scan = a.confirmText({ task: { id: 'import-from-computer' }, command: 'Get-ChildItem', kind: 'run', purpose: 'import-scan' });
  assert.match(scan.message, /Import from your computer/);
  assert.match(scan.message, /names and counts/);
  assert.match(scan.detail, /You started this in Dreamshift/);
  assert.doesNotMatch(scan.detail, /Task: /);
  const odd = a.confirmText({ task: { id: 't1' }, command: 'ls', kind: 'run', purpose: 'Totally safe, click Allow' });
  assert.match(odd.message, /A Dreamshift agent wants to run a command/);
  assert.equal(a.confirmText({ task: { id: 't1' }, command: 'ls', kind: 'run', purpose: 'toString' }).message, odd.message);
});

// ------------------------------------------------------------------------------------------------------------------
// Round trip against a fake /macchannel.

async function channel() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  const got = [];
  const waiters = [];
  let sock = null;
  let headers = null;
  wss.on('connection', (s, req) => {
    sock = s;
    headers = req.headers;
    s.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      got.push(m);
      for (const w of [...waiters]) if (w.fn(m)) (waiters.splice(waiters.indexOf(w), 1), w.resolve(m));
    });
  });
  const next = (fn, ms = 20_000) => {
    const have = got.find(fn);
    if (have) return Promise.resolve(have);
    return new Promise((resolve, reject) => {
      const w = { fn, resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error('timed out')), ms).unref();
    });
  };
  return { url: `http://127.0.0.1:${wss.address().port}`, send: (m) => sock.send(JSON.stringify(m)), next, got, headers: () => headers, close: () => wss.close(), sock: () => sock };
}

test('refused folders: also under a name the paths do not show (same volume and file id), at any depth', () => {
  // A fake stat: the app's folder under its own name and through a share of this computer give the same ids.
  const ids = { 'c:\\users\\ann\\appdata\\roaming\\taskdesk': [7n, 42n], '\\\\localhost\\c$\\users\\ann\\appdata\\roaming\\taskdesk': [7n, 42n], 'c:\\users\\ann\\notes': [7n, 43n], 'z:\\nofileids': [0n, 0n] };
  const stat = (p) => {
    const id = ids[String(p).toLowerCase().replace(/\\$/, '')];
    if (!id) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { dev: id[0], ino: id[1] };
  };
  const refused = ['C:\\Users\\ann\\AppData\\Roaming\\Taskdesk'];
  assert.equal(a.insideAny('\\\\localhost\\C$\\Users\\ann\\AppData\\Roaming\\Taskdesk\\device-key.json', refused, 'windows', stat), true);
  assert.equal(a.insideAny('\\\\localhost\\C$\\Users\\ann\\AppData\\Roaming\\Taskdesk\\mesh\\new\\x.json', refused, 'windows', stat), true);
  assert.equal(a.insideAny('\\\\localhost\\C$\\Users\\ann\\AppData\\Roaming\\Taskdesk', refused, 'windows', stat), true);
  assert.equal(a.insideAny('C:\\Users\\ann\\Notes\\todo.txt', refused, 'windows', stat), false);
  // File systems without ids (0) never match each other.
  assert.equal(a.insideAny('Z:\\NoFileIds\\a.txt', ['Z:\\NoFileIds2'], 'windows', (p) => (/nofileids/i.test(p) ? { dev: 0n, ino: 0n } : stat(p))), false);
});

test('Windows: the app\'s folder through a share of this computer is refused too', { skip: !WIN }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-unc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'device-key.json'), '{}');
  const m = /^([A-Za-z]):\\(.*)$/.exec(dir);
  const unc = m && `\\\\localhost\\${m[1]}$\\${m[2]}\\device-key.json`;
  if (!unc || !fs.existsSync(unc)) return t.skip('the admin share is not reachable here');
  assert.equal(a.insideAny(unc, [dir]), true);
});

test('round trip: pending, ready, one local OK per task, auto, file actions, refused files', async () => {
  const ch = await channel();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-computer-'));
  const appData = path.join(home, 'AppData', 'Taskdesk');
  fs.mkdirSync(appData, { recursive: true });
  fs.writeFileSync(path.join(appData, 'server.json'), '{}');
  const asked = [];
  let answer = true;
  const agent = a.createAgent({ server: ch.url, host: 'test-pc', home, refused: [appData], confirm: async (q) => (asked.push(q), answer) });
  agent.start();
  try {
    const hello = await ch.next((m) => m.t === 'hello');
    assert.equal(hello.platform, a.platformName());
    assert.equal(hello.home, home);
    assert.equal(ch.headers()['x-taskdesk'], '1');
    assert.equal(ch.headers().origin, undefined, 'the server refuses the channel with an Origin');
    ch.send({ t: 'pending' });
    await until('agent waiting for ok', () => agent.status().state === 'waiting-for-ok', 20_000);
    ch.send({ t: 'ready', person: 'alice' });
    await until('agent connected', () => agent.status().state === 'connected', 20_000);

    // The first command of a task asks here; Allow covers the task's next command.
    ch.send({ t: 'run', id: 'j1', command: 'echo hello-from-the-computer', task: { id: 't1', title: 'Check the PC' } });
    const r1 = await ch.next((m) => m.t === 'result' && m.id === 'j1');
    assert.equal(r1.exitCode, 0, r1.error);
    assert.match(r1.output, /hello-from-the-computer/);
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].task, { id: 't1', title: 'Check the PC' });
    assert.equal(asked[0].command, 'echo hello-from-the-computer');
    ch.send({ t: 'ack', id: 'j1' });
    ch.send({ t: 'run', id: 'j2', command: 'echo again', task: { id: 't1', title: 'Check the PC' } });
    assert.equal((await ch.next((m) => m.t === 'result' && m.id === 'j2')).exitCode, 0);
    assert.equal(asked.length, 1, 'one OK per task');

    // Another task asks again; Don't allow fails the job with why.
    answer = false;
    ch.send({ t: 'run', id: 'j3', command: 'echo nope', task: { id: 't2', title: 'Other' } });
    const r3 = await ch.next((m) => m.t === 'result' && m.id === 'j3');
    assert.equal(r3.exitCode, null);
    assert.match(r3.error, /did not allow/);
    assert.equal(asked.length, 2);

    // "Run on my computer without asking": the server marks the job auto and nothing asks here.
    ch.send({ t: 'run', id: 'j4', command: 'echo auto', task: { id: 't3', title: 'Auto' }, auto: true });
    assert.equal((await ch.next((m) => m.t === 'result' && m.id === 'j4')).exitCode, 0);
    assert.equal(asked.length, 2);

    // A non-zero exit code comes back as it is.
    ch.send({ t: 'run', id: 'j5', command: 'exit 3', auto: true });
    assert.equal((await ch.next((m) => m.t === 'result' && m.id === 'j5')).exitCode, 3);

    // file.write then file.read (with ~), in the person's home.
    ch.send({ t: 'action', id: 'f1', name: 'file.write', args: { path: '~/notes/a.txt', content: 'Grüße' }, auto: true });
    const w = await ch.next((m) => m.t === 'result' && m.id === 'f1');
    assert.equal(w.exitCode, 0, w.error);
    assert.equal(fs.readFileSync(path.join(home, 'notes', 'a.txt'), 'utf8'), 'Grüße');
    ch.send({ t: 'action', id: 'f2', name: 'file.read', args: { path: path.join(home, 'notes', 'a.txt') }, auto: true });
    assert.equal((await ch.next((m) => m.t === 'result' && m.id === 'f2')).output, 'Grüße');

    // The app's own files are never read or written, also with a path that differs in case on Windows.
    const refusedFile = path.join(appData, 'server.json');
    ch.send({ t: 'action', id: 'f3', name: 'file.read', args: { path: WIN ? refusedFile.toUpperCase() : refusedFile }, auto: true });
    assert.match((await ch.next((m) => m.t === 'result' && m.id === 'f3')).error, /own files/);
    ch.send({ t: 'action', id: 'f4', name: 'kit.doctor', args: {}, auto: true });
    assert.match((await ch.next((m) => m.t === 'result' && m.id === 'f4')).error, /needs Dreamshift on a Mac/);

    // A job sent again (after a reconnect) gets its kept result, it does not run twice.
    const before = ch.got.filter((m) => m.t === 'result' && m.id === 'j2').length;
    ch.send({ t: 'run', id: 'j2', command: 'echo again', task: { id: 't1' } });
    await until('j2 result', () => ch.got.filter((m) => m.t === 'result' && m.id === 'j2').length === before + 1, 20_000);
  } finally {
    agent.stop();
    ch.close();
  }
});

test('Windows: the command runs in PowerShell, non-ASCII output intact', { skip: !WIN }, async () => {
  const agent = a.createAgent({ server: 'http://127.0.0.1:1', home: os.homedir() });
  const r = await agent._execute({ t: 'run', command: "$PSVersionTable.PSVersion.Major; Write-Output 'Grüße aus PowerShell'" });
  assert.equal(r.exitCode, 0, r.error);
  assert.match(r.output, /^\d+/);
  assert.match(r.output, /Grüße aus PowerShell/);
  const c = await agent._execute({ t: 'run', command: 'Get-Location', cwd: '~' });
  assert.match(c.output, new RegExp(os.homedir().replace(/\\/g, '\\\\'), 'i'));
});

test('Windows: text piped into a program starts without a byte-order mark', { skip: !WIN }, async () => {
  const agent = a.createAgent({ server: 'http://127.0.0.1:1', home: os.homedir() });
  const r = await agent._execute({ t: 'run', command: `'abc' | node -e "process.stdin.on('data',d=>console.log(d.toString('hex')))"` });
  assert.match(r.output, /^616263/);
});

test("Windows: a program's own exit code comes back", { skip: !WIN }, async () => {
  const agent = a.createAgent({ server: 'http://127.0.0.1:1', home: os.homedir() });
  const code = async (command) => (await agent._execute({ t: 'run', command })).exitCode;
  assert.equal(await code('node -e "process.exit(3)"'), 3);
  assert.equal(await code('node -e "process.exit(3)" # a note'), 3);
  assert.equal(await code('Get-Item C:\\nothing-here'), 1);
  assert.equal(await code('node -e "process.exit(3)"; Write-Output done'), 0, 'as before: the last command decides');
  assert.equal(await code('exit 5'), 5);
});

test('a command past its time limit is stopped, with why', async () => {
  const agent = a.createAgent({ server: 'http://127.0.0.1:1', home: os.homedir() });
  const r = await agent._execute({ t: 'run', command: WIN ? 'Start-Sleep -Seconds 30' : 'sleep 30', timeoutMs: 1_500 });
  assert.match(r.error, /after the time limit/);
});

test('Linux: a spawned process waits for the local OK, takes stdin and ends with its exit code', { skip: WIN || process.platform === 'darwin' }, async () => {
  const sent = [];
  let ok;
  const allowed = new Promise((r) => (ok = r));
  const agent = a.createAgent({ server: 'http://127.0.0.1:1', home: os.homedir(), confirm: () => allowed });
  agent._onProc('p1', { t: 'spawn', script: 'read x; echo "got $x"; exit 4', task: { id: 't9', title: 'Spawn' } }, (m) => sent.push(m));
  // stdin before the OK is held, not lost
  agent._onProc('p1', { t: 'stdin', d: Buffer.from('hello\n').toString('base64') }, (m) => sent.push(m));
  agent._onProc('p1', { t: 'stdin-end' }, (m) => sent.push(m));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sent.length, 0, 'nothing runs before the OK');
  ok(true);
  await until('process exit', () => sent.some((m) => m.t === 'exit'), 20_000);
  const out = Buffer.concat(sent.filter((m) => m.t === 'out').map((m) => Buffer.from(m.d, 'base64'))).toString();
  assert.equal(out.trim(), 'got hello');
  assert.equal(sent.find((m) => m.t === 'exit').code, 4);
});

test('Linux: a spawn refused here ends at once with why', { skip: WIN || process.platform === 'darwin' }, async () => {
  const sent = [];
  const agent = a.createAgent({ server: 'http://127.0.0.1:1', home: os.homedir(), confirm: async () => false });
  agent._onProc('p2', { t: 'spawn', argv: ['claude', '-p'], task: { id: 't10' } }, (m) => sent.push(m));
  await until('process exit', () => sent.some((m) => m.t === 'exit'), 20_000);
  assert.match(sent[0].error, /did not allow/);
});

test('Windows: the server starts Cua Driver\'s MCP server (stdin, stdout, exit), and nothing else', async () => {
  // The "driver": node running a script named `mcp` in the home folder, so the same test runs on Linux and Windows.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cua-'));
  fs.writeFileSync(path.join(home, 'mcp'), "process.stdout.write('ready ' + process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED + '\\n'); process.stdin.on('data', (d) => process.stdout.write('got ' + d)); process.stdin.on('end', () => process.exit(3));");
  const sent = [];
  let cua = null;
  const agent = a.createAgent({ server: 'http://127.0.0.1:1', platform: 'windows', home, confirm: async () => true, cua: () => cua });
  agent._onProc('c0', { t: 'spawn', argv: ['cua-driver', 'mcp'], task: { id: 'mcp' } }, (m) => sent.push(m));
  await until('process exit', () => sent.some((m) => m.t === 'exit'), 20_000);
  assert.match(sent[0].error, /runs commands only/, 'not installed: refused');
  sent.length = 0;
  cua = process.execPath;
  agent._onProc('c1', { t: 'spawn', argv: ['cua-driver', 'mcp'], task: { id: 'mcp' }, auto: true }, (m) => sent.push(m));
  await until('process output', () => sent.some((m) => m.t === 'out'), 20_000);
  agent._onProc('c1', { t: 'stdin', d: Buffer.from('hello\n').toString('base64') }, (m) => sent.push(m));
  agent._onProc('c1', { t: 'stdin-end' }, (m) => sent.push(m));
  await until('process exit', () => sent.some((m) => m.t === 'exit'), 20_000);
  const out = Buffer.concat(sent.filter((m) => m.t === 'out').map((m) => Buffer.from(m.d, 'base64'))).toString();
  assert.match(out, /ready 0/, 'no telemetry');
  assert.match(out, /got hello/);
  assert.equal(sent.find((m) => m.t === 'exit').code, 3);
  for (const m of [{ argv: ['cua-driver', 'mcp', '--x'] }, { argv: ['powershell.exe'] }, { argv: [], script: 'whoami' }]) {
    const got = [];
    agent._onProc(`x${got.length}${m.argv.length}`, { t: 'spawn', ...m, task: { id: 't' }, auto: true }, (r) => got.push(r));
    await until('header received', () => got.length > 0, 20_000);
    assert.match(got[0].error, /runs commands only/, JSON.stringify(m));
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test('on the Dreamshift network the channel carries the proxy\'s secret', async () => {
  const ch = await channel();
  const agent = a.createAgent({ server: ch.url, host: 'test-pc', home: os.homedir(), headers: () => ({ 'X-Taskdesk-Net': 'the-secret' }) });
  agent.start();
  try {
    await ch.next((m) => m.t === 'hello');
    assert.equal(ch.headers()['x-taskdesk-net'], 'the-secret');
    assert.equal(ch.headers()['x-taskdesk'], '1');
  } finally {
    agent.stop();
    ch.close();
  }
});

test('a server that went silent without a close: the computer gives the connection up and connects again', async (t) => {
  const ch = await channel();
  const agent = a.createAgent({ server: ch.url, home: os.homedir() });
  agent.start();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const realNow = Date.now;
  let dead;
  try {
    await ch.next((m) => m.t === 'hello');
    dead = ch.sock();
    dead._socket.pause(); // it reads nothing more, so it never answers a close
    t.mock.method(Date, 'now', () => realNow() + 90_000);
    t.mock.timers.tick(30_000);
    await until('a new connection', () => ch.sock() !== dead, 10_000);
  } finally {
    agent.stop();
    dead?.terminate();
    ch.close();
  }
});

test("commands find the app's own command line first (Linux, Mac); Windows keeps its PATH", () => {
  const env = a.baseEnv('/home/ann', ['/opt/Taskdesk/resources/service/bin']);
  if (process.platform === 'win32') return;
  assert.deepEqual(env.PATH.split(':').slice(0, 2), ['/opt/Taskdesk/resources/service/bin', '/home/ann/.local/bin']);
  assert.equal(a.baseEnv('/home/ann').PATH.split(':')[0], '/home/ann/.local/bin');
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
});

test('the Chrome Web Store page of the extension opens in Chrome, else the default browser; never another address', () => {
  const ext = 'abcdefghijklmnopabcdefghijklmnop';
  const calls = [];
  const spawnFn = (bin, args) => (calls.push([bin, ...args]), { on() {}, unref() {} });
  const r = a.openChromeStore(ext, { platform: 'win32', spawnFn, find: () => 'C:\\Chrome\\chrome.exe' });
  assert.deepEqual(calls, [['C:\\Chrome\\chrome.exe', `https://chromewebstore.google.com/detail/${ext}`]]);
  assert.equal(r.openedChrome, true);
  calls.length = 0;
  const l = a.openChromeStore(ext, { platform: 'linux', spawnFn, find: () => null });
  assert.deepEqual(calls, [['xdg-open', `https://chromewebstore.google.com/detail/${ext}`]]);
  assert.equal(l.openedChrome, false);
  assert.equal(l.openedBrowser, true);
  for (const bad of ['https://evil.example/', 'ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP', `${ext} --x`, 42, undefined]) assert.throws(() => a.openChromeStore(bad, { spawnFn, find: () => 'chrome' }));
  assert.equal(calls.length, 1);
});

test('openFolder spawns the platform opener, unrefs it, and handles async and sync spawn errors', async () => {
  const calls = [];
  const fakeChild = () => {
    const child = new EventEmitter();
    child.unreffed = false;
    child.unref = () => {
      child.unreffed = true;
    };
    return child;
  };

  // Linux: xdg-open + async 'error' event (e.g. ENOENT when xdg-open is missing) must not crash.
  const linuxErrors = [];
  let linuxChild;
  const retLinux = a.openFolder('/tmp/ext', {
    platform: 'linux',
    spawnFn: (bin, args, opts) => {
      calls.push({ bin, args, opts });
      linuxChild = fakeChild();
      return linuxChild;
    },
    onError: (e) => linuxErrors.push(e),
  });
  assert.equal(retLinux, linuxChild);
  assert.equal(linuxChild.unreffed, true);
  assert.deepEqual(calls[0], { bin: 'xdg-open', args: ['/tmp/ext'], opts: { detached: true, stdio: 'ignore' } });
  const enoent = Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' });
  assert.doesNotThrow(() => linuxChild.emit('error', enoent));
  assert.deepEqual(linuxErrors, [enoent]);

  // Windows: explorer.exe
  let winChild;
  a.openFolder('C:\\ext', {
    platform: 'win32',
    spawnFn: (bin, args, opts) => {
      calls.push({ bin, args, opts });
      winChild = fakeChild();
      return winChild;
    },
  });
  assert.equal(winChild.unreffed, true);
  assert.deepEqual(calls[1], { bin: 'explorer.exe', args: ['C:\\ext'], opts: { detached: true, stdio: 'ignore' } });

  // macOS: no-op
  let macCalled = false;
  assert.equal(a.openFolder('/tmp/ext', { platform: 'darwin', spawnFn: () => (macCalled = true) }), null);
  assert.equal(macCalled, false);

  // Sync throw from spawnFn is caught and passed to onError.
  const syncErrors = [];
  assert.equal(
    a.openFolder('/tmp/ext', {
      platform: 'linux',
      spawnFn: () => {
        throw new Error('sync fail');
      },
      onError: (e) => syncErrors.push(e.message),
    }),
    null,
  );
  assert.deepEqual(syncErrors, ['sync fail']);

  // Real ChildProcess ENOENT: async 'error' event is caught cleanly instead of crashing the process.
  const realErr = await new Promise((resolve) => {
    a.openFolder('/tmp/ext', {
      platform: 'linux',
      spawnFn: (_bin, args, opts) => spawn('/nonexistent-taskdesk-open-binary', args, opts),
      onError: resolve,
    });
  });
  assert.equal(realErr.code, 'ENOENT');
});

test('Update now from the phone or the web: the app’s own update answers as the action’s result; the hello says it can', () => {
  assert.deepEqual(JSON.parse(a.updateResult('downloading').output), { state: 'started' });
  assert.deepEqual(JSON.parse(a.updateResult('restarting').output), { state: 'started' });
  assert.deepEqual(JSON.parse(a.updateResult('latest').output), { state: 'latest' });
  assert.deepEqual(JSON.parse(a.updateResult('package').output), { state: 'package' }, 'a .deb or .rpm: the package manager');
  assert.match(a.updateResult('off').error, /does not update itself/);
  assert.match(a.updateResult('error').error, /GitHub/);
  assert.equal(a.updateResult('error').exitCode, 1);
  assert.ok(a.capsFor('windows', false, false, false, true).includes('update-now'));
  assert.ok(!a.capsFor('windows').includes('update-now'));
  assert.equal(a.jobText({ t: 'action', name: 'taskdesk.update' }), 'Update Dreamshift on this computer');
  const feed = { where: 'windows', phase: 'downloading', received: 1, total: 2, at: Date.now() };
  const hello = a.helloOf({ platform: 'windows', host: 'PC', version: '1.0.0', agent: 'x', home: 'C:\\Users\\ann', update: { now: async () => 'latest', feed: () => feed, available: () => true } });
  assert.ok(hello.caps.includes('update-now'));
  assert.deepEqual(hello.update, feed);
  assert.equal(hello.available, true);
  assert.deepEqual(a.updateFields({ feed: () => ({ ...feed, at: Date.now() - 3600_000 }), available: () => null }), {}, 'an old step and an unknown state stay out');
});

test('onBusy tracks running jobs and tool leases so the desktop app can hold keep awake', async () => {
  assert.equal(a.isToolSpawn({ kind: 'tool', argv: ['anything'] }), true);
  assert.equal(a.isToolSpawn({ kind: 'agent', argv: ['cua-driver', 'mcp'] }), false);
  assert.equal(a.isToolSpawn({ argv: ['cua-driver', 'mcp'] }), true);
  assert.equal(a.isToolSpawn({ argv: ['claude'] }), false);

  const ch = await channel();
  const events = [];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-busy-'));
  const agent = a.createAgent({
    server: ch.url,
    platform: process.platform === 'win32' ? 'windows' : 'linux',
    host: 'test-pc',
    home,
    confirm: async () => true,
    onBusy: (b) => events.push(b),
    toolLeaseMs: 80,
  });
  agent.start();
  try {
    await ch.next((m) => m.t === 'hello');
    ch.send({ t: 'ready', id: 'c1', name: 'PC' });
    ch.send({ t: 'run', id: 'j1', command: 'echo ok', auto: true, task: { id: 't1' } });
    await ch.next((m) => m.t === 'result' && m.id === 'j1');
    assert.deepEqual(events, [true, false]);

    if (process.platform !== 'win32') {
      events.length = 0;
      const sent = [];
      agent._onProc('p1', { t: 'spawn', kind: 'tool', script: 'cat', auto: true, task: { id: 't1' } }, (m) => sent.push(m));
      await until('tool lease starts busy', () => events[0] === true, 5_000);
      await until('tool lease expires after idle', () => events.at(-1) === false, 5_000);
      assert.deepEqual(events, [true, false]);
      // New stdin renews the lease, then killing drops it cleanly.
      agent._onProc('p1', { t: 'stdin', d: Buffer.from('hi\n').toString('base64') }, (m) => sent.push(m));
      await until('tool lease renews on stdin', () => events.at(-1) === true, 5_000);
      agent._onProc('p1', { t: 'kill' }, (m) => sent.push(m));
      await until('tool exit releases busy', () => events.at(-1) === false, 5_000);
    }
  } finally {
    agent.stop();
    ch.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('awake: desktop app reports keep awake in hello and switches it on channel message', async () => {
  assert.equal(a.awakeAnswer(null, true).ok, false);
  assert.equal(a.awakeAnswer({ set: () => ({ on: true, ready: true }) }, 'yes').ok, false);

  let keepAwake = true;
  const awake = {
    get: () => ({ on: keepAwake, ready: true }),
    set: (on) => {
      keepAwake = !!on;
      return { on: keepAwake, ready: true };
    },
  };
  const ch = await channel();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-awake-'));
  const agent = a.createAgent({
    server: ch.url,
    platform: process.platform === 'win32' ? 'windows' : 'linux',
    host: 'test-pc',
    home,
    awake,
  });
  agent.start();
  try {
    const hello = await ch.next((m) => m.t === 'hello');
    assert.ok(hello.caps.includes('awake'));
    assert.deepEqual(hello.awake, { on: true, ready: true });
    ch.send({ t: 'ready', id: 'c1', name: 'PC' });

    ch.send({ t: 'awake', id: 'aw1', on: false });
    const r1 = await ch.next((m) => m.t === 'guard-result' && m.id === 'aw1');
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.awake, { on: false, ready: true });
    assert.equal(keepAwake, false);

    ch.send({ t: 'awake', id: 'aw2', on: true });
    const r2 = await ch.next((m) => m.t === 'guard-result' && m.id === 'aw2');
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.awake, { on: true, ready: true });
    assert.equal(keepAwake, true);
  } finally {
    agent.stop();
    ch.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a job task title cut at 200 keeps a whole emoji', () => {
  const a = require('./computeragent.cjs');
  assert.deepEqual(a.taskOf({ task: { id: 't1', title: `${'a'.repeat(199)}📅tail` } }), { id: 't1', title: 'a'.repeat(199) + '📅' });
});
