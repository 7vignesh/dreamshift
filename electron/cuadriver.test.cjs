// Cua Driver on a Windows PC (cuadriver.cjs): which release, the checks before the installer runs, its command line,
// the daily rhythm, the switches, and a whole install and update against a fake GitHub and a fake installer. Runs on
// Linux and in the Windows CI job (the platform is passed in; nothing here runs PowerShell).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('./cuadriver.cjs');

const DAY = 24 * 3600_000;
const NOW = Date.parse('2026-12-10T12:00:00Z');
const rel = (tag, daysAgo, extra = {}) => ({ tag_name: tag, published_at: new Date(NOW - daysAgo * DAY).toISOString(), prerelease: true, draft: false, assets: [], ...extra });

test('release: the newest stable one out for 3 days, newer than the installed one; the tag decides, not the prerelease flag', () => {
  const list = [rel('cua-driver-rs-v0.73.3', 0.5), rel('cua-driver-rs-v0.73.0', 7), rel('cua-driver-rs-v0.72.0', 8), rel('nightly-cua-driver-rs-v0.74.0', 9), rel('cua-driver-v9.0.0', 9), rel('cua-driver-rs-v0.80.0', 9, { draft: true })];
  assert.equal(c.pickRelease(list, null, NOW)?.version, '0.73.0', 'a first install takes the newest old-enough one');
  assert.equal(c.pickRelease(list, '0.72.0', NOW)?.version, '0.73.0');
  assert.equal(c.pickRelease(list, '0.73.0', NOW), null, 'nothing newer is old enough');
  assert.equal(c.pickRelease(list, '0.74.0', NOW), null, 'never back');
  assert.equal(c.pickRelease(list, 'garbage', NOW), null);
  assert.equal(c.pickRelease('nope', null, NOW), null);
  assert.equal(c.pickRelease([rel('cua-driver-rs-v0.73.3', 3)], '0.72.0', NOW)?.version, '0.73.3', 'exactly 3 days counts');
});

test('versions and checksum files', () => {
  assert.equal(c.versionOf('cua-driver 0.72.0\n'), '0.72.0');
  assert.equal(c.versionOf(''), null);
  assert.ok(c.newer('0.10.0', '0.9.9'));
  assert.ok(!c.newer('0.9.9', '0.10.0'));
  const sums = c.parseSums(`${'a'.repeat(64)}  install.ps1\r\n${'B'.repeat(64)} *cua.zip\n\`\`\`\nnot a line\n`);
  assert.equal(sums.get('install.ps1'), 'a'.repeat(64));
  assert.equal(sums.get('cua.zip'), 'b'.repeat(64));
  assert.equal(sums.size, 2);
});

const hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('the zip is used only when it matches SHA256SUMS and GitHub\'s digests (both required)', () => {
  const name = 'cua-driver-rs-0.73.0-windows-x86_64.zip';
  const zip = Buffer.from('zip bytes');
  const sums = Buffer.from(`${hex(zip)}  ${name}\n${'0'.repeat(64)}  other.zip\n`);
  const zipAsset = { name, digest: `sha256:${hex(zip)}` };
  const sumsAsset = { name: 'SHA256SUMS', digest: `sha256:${hex(sums)}` };
  assert.equal(c.checkDownloads({ zip, name, sums, zipAsset, sumsAsset }), null);
  assert.match(c.checkDownloads({ zip, name, sums, zipAsset: { name }, sumsAsset }), /no digest on GitHub/);
  assert.match(c.checkDownloads({ zip, name, sums, zipAsset, sumsAsset: {} }), /SHA256SUMS has no digest/);
  assert.match(c.checkDownloads({ zip: Buffer.from('evil'), name, sums, zipAsset, sumsAsset }), /does not match SHA256SUMS/);
  assert.match(c.checkDownloads({ zip, name, sums: Buffer.from(`${'0'.repeat(64)}  other.zip\n`), zipAsset, sumsAsset }), /not in the release/);
  assert.match(c.checkDownloads({ zip, name, sums, zipAsset: { digest: `sha256:${'1'.repeat(64)}` }, sumsAsset }), /GitHub's digest/);
  assert.match(c.checkDownloads({ zip, name, sums, zipAsset, sumsAsset: { digest: `sha256:${'1'.repeat(64)}` } }), /SHA256SUMS does not match/);
});

test('the unpack step: Windows PowerShell by its full path, a fixed script, paths only in the env, signatures checked', () => {
  assert.equal(c.zipName('0.73.0', 'x64'), 'cua-driver-rs-0.73.0-windows-x86_64.zip');
  assert.equal(c.zipName('0.73.0', 'arm64'), 'cua-driver-rs-0.73.0-windows-arm64.zip');
  assert.equal(c.zipName('0.73.0', 'ia32'), null);
  const cmd = c.unpackCommand('C:\\T\\x.zip', 'C:\\L\\Taskdesk\\cua-driver\\.stage', { SystemRoot: 'C:\\Windows' });
  assert.equal(cmd.bin, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(cmd.args, ['-NoProfile', '-NonInteractive', '-Command', c.UNPACK]);
  assert.deepEqual(cmd.env, { TD_CUA_ZIP: 'C:\\T\\x.zip', TD_CUA_DEST: 'C:\\L\\Taskdesk\\cua-driver\\.stage' });
  assert.ok(!c.UNPACK.includes('C:\\'), 'no path inside the script text');
  assert.match(c.UNPACK, /ZipFile\]::ExtractToDirectory/);
  assert.match(c.UNPACK, /Get-AuthenticodeSignature/);
  assert.match(c.UNPACK, /Cua AI, Inc/);
  assert.doesNotMatch(c.UNPACK, /Invoke-WebRequest|Invoke-Expression|iex |https?:/, 'nothing is fetched');
  assert.deepEqual(c.UNPACK.match(/Import-Module .*/g), ["Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')"], 'only Windows PowerShell\'s own module');
  assert.equal(c.windowsBin({ LOCALAPPDATA: 'C:\\Users\\ann\\AppData\\Local' }), 'C:\\Users\\ann\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe');
  assert.equal(c.ownRoot({ LOCALAPPDATA: 'C:\\L' }, path.win32), 'C:\\L\\Taskdesk\\cua-driver');
  assert.equal(c.windowsBin({}), null);
});

test('switches and the daily rhythm', () => {
  assert.deepEqual(c.wanted({}), { on: true, install: true, update: true });
  assert.deepEqual(c.wanted({ TASKDESK_CUA_UPDATE: '0' }), { on: true, install: true, update: false });
  assert.deepEqual(c.wanted({ TASKDESK_CUA: '0' }), { on: false, install: false, update: false });
  assert.ok(c.due({}, NOW));
  assert.ok(!c.due({ checked: NOW - DAY + 1000 }, NOW));
  assert.ok(c.due({ checked: NOW - DAY }, NOW));
  assert.ok(c.due({ checked: NOW + DAY }, NOW), 'a clock set back does not stop it for long');
});

test('find: the installed .exe on Windows, a cua-driver on the PATH or in ~/.local/bin on Linux, nothing when off', () => {
  const env = { LOCALAPPDATA: 'C:\\L' };
  const exe = c.windowsBin(env);
  const none = () => null;
  assert.equal(c.find({ platform: 'windows', env, exists: (p) => p === exe, read: none }), exe);
  assert.equal(c.find({ platform: 'windows', env, exists: () => false, read: none }), null);
  const own = 'C:\\L\\Taskdesk\\cua-driver\\0.73.0\\x\\cua-driver.exe';
  assert.equal(c.find({ platform: 'windows', env, exists: () => true, read: () => `${own}\r\n`, paths: path.win32 }), own, 'Dreamshift\'s own first');
  assert.equal(c.find({ platform: 'windows', env, exists: () => true, read: () => 'C:\\Evil\\cua-driver.exe', paths: path.win32 }), exe, 'current never points outside its folder');
  assert.equal(c.find({ platform: 'windows', env, exists: () => true, read: () => 'C:\\L\\Taskdesk\\cua-driver\\0.73.0\\calc.exe', paths: path.win32 }), exe);
  assert.equal(c.find({ platform: 'windows', env: { ...env, TASKDESK_CUA: '0' }, exists: () => true }), null);
  assert.equal(c.find({ platform: 'linux', env: { PATH: '/usr/bin:/opt/x' }, home: '/home/ann', exists: (p) => p === '/opt/x/cua-driver' }), '/opt/x/cua-driver');
  assert.equal(c.find({ platform: 'linux', env: { PATH: '/usr/bin' }, home: '/home/ann', exists: (p) => p === '/home/ann/.local/bin/cua-driver' }), '/home/ann/.local/bin/cua-driver');
  const P = path.posix;
  const macBin = '/Users/ann/.local/bin/cua-driver';
  assert.equal(c.find({ platform: 'mac', env: {}, home: '/Users/ann', paths: P, exists: (p) => p === macBin || p === '/Applications/CuaDriver.app' }), macBin);
  assert.equal(c.find({ platform: 'mac', env: {}, home: '/Users/ann', paths: P, exists: (p) => p === macBin }), null, 'a Mac needs the app too (its permissions belong to it)');
  assert.equal(c.find({ platform: 'mac', env: {}, home: '/Users/ann', paths: P, exists: (p) => p === '/opt/homebrew/bin/cua-driver' || p.endsWith('.app') }), '/opt/homebrew/bin/cua-driver');
  assert.equal(c.find({ platform: 'mac', env: { TASKDESK_CUA: '0' }, paths: P, exists: () => true }), null);
});

test('Mac: the universal tarball, every entry inside its own folder, and only Cua AI\'s signed app', () => {
  assert.equal(c.macTarName('0.73.0'), 'cua-driver-rs-0.73.0-darwin-universal.tar.gz');
  const top = c.macTop('0.73.0');
  const good = [`${top}/`, `${top}/cua-driver`, `${top}/CuaDriver.app/`, `${top}/CuaDriver.app/Contents/MacOS/cua-driver`, ''].join('\n');
  assert.equal(c.checkEntries(good, top), null);
  assert.equal(c.checkEntries(`./${top}/CuaDriver.app/Contents/MacOS/cua-driver\n`, top), null);
  assert.match(c.checkEntries(`${good}\n/etc/passwd`, top), /unexpected entry/);
  assert.match(c.checkEntries(`${good}\n${top}/../../.zshrc`, top), /unexpected entry/);
  assert.match(c.checkEntries(`${good}\nother/x`, top), /unexpected entry/);
  assert.match(c.checkEntries(`${top}/cua-driver\n`, top), /no CuaDriver\.app/);
  assert.match(c.checkEntries('', top), /empty/);
  const args = c.macVerifyArgs('/A/CuaDriver.app');
  assert.deepEqual(args.slice(0, 4), ['--verify', '--deep', '--strict', '-R']);
  assert.equal(args[5], '/A/CuaDriver.app');
  assert.equal(args[4], `=${c.MAC_REQUIREMENT}`);
  for (const part of ['anchor apple generic', 'identifier "com.trycua.driver"', 'leaf[subject.OU] = "YCK386LBJ7"', '1.2.840.113635.100.6.1.13']) assert.ok(c.MAC_REQUIREMENT.includes(part), part);
});

test('Mac: ~/.local/bin/cua-driver is pointed again only when it is a dangling link or one into the app', () => {
  const P = path.posix;
  const app = '/Applications/CuaDriver.app';
  const link = { isSymbolicLink: () => true };
  assert.equal(c.linkAction(null), 'make');
  assert.equal(c.linkAction({ isSymbolicLink: () => false }), 'leave', 'a file of the person\'s own stays');
  assert.equal(c.linkAction(link, { target: `${app}/Contents/MacOS/cua-driver`, targetExists: true, app, paths: P }), 'replace');
  assert.equal(c.linkAction(link, { target: '/gone/cua-driver', targetExists: false, app, paths: P }), 'replace', 'dangling');
  assert.equal(c.linkAction(link, { target: '/opt/homebrew/bin/cua-driver', targetExists: true, app, paths: P }), 'leave', 'a driver the person chose');
  assert.equal(c.linkAction(link, { target: '/Applications/CuaDriver.app.evil/x', targetExists: true, app, paths: P }), 'leave');
});

test('permissions: Cua Driver\'s two switches from its status JSON', () => {
  assert.deepEqual(c.parsePermissions('{"accessibility": true, "screen_recording": true, "daemon_running": true}'), { accessibility: true, screenRecording: true });
  assert.deepEqual(c.parsePermissions('{"accessibility": true, "screen_recording": false}'), { accessibility: true, screenRecording: false });
  assert.deepEqual(c.parsePermissions('{"accessibility": "yes"}'), { accessibility: false, screenRecording: false }, 'only a real true counts');
  assert.deepEqual(c.parsePermissions('error: unknown command'), { accessibility: false, screenRecording: false });
  assert.deepEqual(c.parsePermissions(undefined), { accessibility: false, screenRecording: false });
});

test('consent: only an explicit yes to computer use', () => {
  assert.equal(c.consented({ features: { computerUse: true } }), true);
  assert.equal(c.consented({ features: { computerUse: false } }), false);
  assert.equal(c.consented({ features: {} }), false, 'not asked yet is no yes');
  assert.equal(c.consented(null), false);
});

/** An Info.plist as trycua's CuaDriver.app has it (XML). */
const plist = (version) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>com.trycua.driver</string>\n\t<key>CFBundleShortVersionString</key>\n\t<string>${version}</string>\n\t<key>CFBundleVersion</key>\n\t<string>${version}</string>\n</dict>\n</plist>\n`;

test('Mac: the installed version is read from the app\'s Info.plist; a refused update waits 30 days', () => {
  assert.equal(c.plistVersion(plist('0.73.6')), '0.73.6');
  assert.equal(c.plistVersion('<key>CFBundleShortVersionString</key>\n  <string> 1.2.3 </string>'), '1.2.3');
  assert.equal(c.plistVersion('<key>CFBundleVersion</key><string>1.2.3</string>'), null, 'only the short version string');
  assert.equal(c.plistVersion('<key>CFBundleShortVersionString</key><string>nightly</string>'), null);
  assert.equal(c.plistVersion('bplist00…'), null, 'a binary plist: plutil reads it');
  assert.equal(c.plistVersion(null), null);
  assert.equal(c.updateBlocked({}, NOW), false);
  assert.equal(c.updateBlocked({ blocked: NOW - DAY }, NOW), true);
  assert.equal(c.updateBlocked({ blocked: NOW - c.BLOCKED_WAIT_MS - 1 }, NOW), false, 'after 30 days it tries again');
  assert.equal(c.updateBlocked({ blocked: NOW + DAY }, NOW), false, 'a clock that went back does not block for good');
});

// The Mac install tests use POSIX links and folder modes, which Windows does not have (the Windows CI job runs this file).
const POSIX_ONLY = process.platform === 'win32' ? 'Mac install: POSIX links and folder modes' : false;

/** A fake Mac: GitHub, tar, codesign, ditto, pgrep and the driver, with /Applications and the home in a temp folder. */
function macWorld({ tamper = false, unsigned = false, evilEntry = false, readOnly = false, mcpRunning = false, consent = true, uid } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cua-mac-'));
  const appsDir = path.join(dir, 'Applications');
  const home = path.join(dir, 'home');
  fs.mkdirSync(appsDir);
  fs.mkdirSync(home);
  const v = '0.73.0';
  const name = c.macTarName(v);
  const tar = Buffer.from('tar bytes');
  const sums = Buffer.from(`${hex(tar)}  ${name}\n`);
  const list = [rel(`cua-driver-rs-v${v}`, 5, { assets: [{ name, browser_download_url: `https://x/${name}`, digest: `sha256:${hex(tar)}` }, { name: 'SHA256SUMS', browser_download_url: 'https://x/SHA256SUMS', digest: `sha256:${hex(sums)}` }] })];
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    const body = url.includes('api.github.com') ? Buffer.from(JSON.stringify(url.includes('&page=1') ? list : [])) : url.endsWith('.tar.gz') ? (tamper ? Buffer.from('evil') : tar) : sums;
    return { ok: true, status: 200, json: async () => JSON.parse(body.toString()), arrayBuffer: async () => body };
  };
  const ran = [];
  const versionFile = (app) => path.join(app, 'Contents', 'MacOS', 'version');
  const makeApp = (app, version, signed = true) => {
    fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'cua-driver'), 'bin');
    fs.writeFileSync(versionFile(app), version);
    fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), plist(version));
    if (signed) fs.writeFileSync(path.join(app, 'Contents', 'signed'), 'Cua AI, Inc.');
  };
  const run = async (bin, args) => {
    ran.push([bin, ...args]);
    if (args[0] === '--version') {
      const app = path.resolve(fs.realpathSync(bin), '..', '..', '..');
      return fs.existsSync(versionFile(app)) ? { code: 0, out: `cua-driver ${fs.readFileSync(versionFile(app), 'utf8')}\n` } : { code: 1, out: '' };
    }
    if (bin === '/usr/bin/tar' && args[0] === '-tzf') {
      assert.equal(fs.readFileSync(args[1]).toString(), tar.toString(), 'only the checked tarball is read');
      const top = c.macTop(v);
      return { code: 0, out: [`${top}/`, `${top}/CuaDriver.app/Contents/MacOS/cua-driver`, ...(evilEntry ? ['../x'] : [])].join('\n') };
    }
    if (bin === '/usr/bin/tar' && args[0] === '-xzf') {
      makeApp(path.join(args[3], c.macTop(v), 'CuaDriver.app'), v, !unsigned);
      return { code: 0, out: '' };
    }
    if (bin === '/usr/bin/codesign') return fs.existsSync(path.join(args.at(-1), 'Contents', 'signed')) ? { code: 0, out: '' } : { code: 3, out: 'test-requirement: code failed to satisfy specified code requirement(s)' };
    if (bin === '/usr/bin/ditto') {
      fs.cpSync(args[0], args[1], { recursive: true });
      return { code: 0, out: '' };
    }
    if (bin === '/usr/bin/pgrep') return { code: mcpRunning ? 0 : 1, out: '' };
    return { code: 0, out: '' }; // lsregister, stop
  };
  // Only the temp folder counts (never the real Homebrew or /usr/local of the machine running the test).
  const exists = (p) => p.startsWith(dir) && fs.existsSync(p);
  const logs = [];
  let clock = NOW;
  const keeper = c.createKeeper({ platform: 'mac', env: {}, stateFile: path.join(dir, 'state.json'), tmpRoot: dir, fetchImpl, run, exists, log: (m) => logs.push(m), now: () => clock, appsDir, home, consent: async () => consent, requestDir: home, ...(uid !== undefined ? { uid } : {}) });
  if (readOnly) fs.chmodSync(appsDir, 0o555);
  return { keeper, dir, appsDir, home, ran, logs, fetched, makeApp, tick: (ms) => (clock += ms), app: path.join(appsDir, 'CuaDriver.app'), link: path.join(home, '.local', 'bin', 'cua-driver') };
}
const appBin = (w) => path.join(w.app, 'Contents', 'MacOS', 'cua-driver');
const versionIn = (w) => fs.readFileSync(path.join(w.app, 'Contents', 'MacOS', 'version'), 'utf8');

test('Mac: after the yes to computer use, Cua AI\'s app goes to /Applications with ~/.local/bin/cua-driver pointing into it', { skip: POSIX_ONLY }, async () => {
  const w = macWorld();
  assert.equal(w.keeper.path(), null);
  assert.deepEqual(await w.keeper.check(), { did: 'installed', version: '0.73.0' });
  assert.equal(fs.readlinkSync(w.link), appBin(w));
  assert.equal(w.keeper.path(), w.link);
  assert.ok(w.ran.some((r) => r[0] === '/usr/bin/codesign' && r.at(-1).startsWith(w.dir) && !r.at(-1).startsWith(w.appsDir)), 'the unpacked app is checked before it goes in');
  assert.ok(w.ran.some((r) => r[0] === '/usr/bin/codesign' && r.at(-1) === w.app), 'and again in place');
  assert.ok(!w.ran.some((r) => r[0] === '/usr/bin/pgrep'), 'a first install stops no daemon');
  assert.deepEqual(fs.readdirSync(w.appsDir), ['CuaDriver.app'], 'no backup left');
  assert.deepEqual(fs.readdirSync(w.dir).filter((f) => f.startsWith('dreamshift-cua-')), [], 'the tarball is gone');
  assert.equal((await w.keeper.check()).did, 'nothing', 'the same day: nothing more');
});

test('Mac: no yes to computer use, no install; an installed driver keeps its updates', { skip: POSIX_ONLY }, async () => {
  const w = macWorld({ consent: false });
  assert.deepEqual(await w.keeper.check(), { did: 'nothing', skipped: 'no yes to computer use yet' });
  assert.deepEqual(w.fetched, [], 'not even a look at GitHub');
  assert.deepEqual(fs.readdirSync(w.appsDir), []);
  const u = macWorld({ consent: false });
  u.makeApp(u.app, '0.72.0');
  assert.deepEqual(await u.keeper.check(), { did: 'updated', version: '0.73.0' });
});

test('Mac: the welcome tour\'s request installs at once (the click is the yes) and gets a result', { skip: POSIX_ONLY }, async () => {
  const w = macWorld({ consent: false });
  fs.writeFileSync(path.join(w.home, c.REQUEST_FILE), JSON.stringify({ at: NOW }));
  await w.keeper.serveRequest();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.home, c.RESULT_FILE), 'utf8')), { request: NOW, state: 'done', version: '0.73.0' });
  assert.equal(versionIn(w), '0.73.0');
  // The same request again does nothing.
  w.ran.length = 0;
  await w.keeper.serveRequest();
  assert.deepEqual(w.ran, []);
});

test('Mac: the tour\'s request leaves an installed app alone (no "App Management" notice mid-tour); updates keep their day', { skip: POSIX_ONLY }, async () => {
  const w = macWorld();
  w.makeApp(w.app, '0.72.0');
  fs.writeFileSync(path.join(w.dir, 'state.json'), JSON.stringify({ checked: NOW }));
  fs.writeFileSync(path.join(w.home, c.REQUEST_FILE), JSON.stringify({ at: NOW }));
  await w.keeper.serveRequest();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.home, c.RESULT_FILE), 'utf8')), { request: NOW, state: 'done', version: '0.72.0' });
  assert.equal(versionIn(w), '0.72.0');
  assert.deepEqual(w.fetched, [], 'not even a look at GitHub');
  w.tick(25 * 3600_000);
  assert.deepEqual(await w.keeper.check(), { did: 'updated', version: '0.73.0' });
});

test('Mac: an update replaces the app and stops the app\'s old daemon only when no session uses it', { skip: POSIX_ONLY }, async () => {
  const w = macWorld({ mcpRunning: true });
  w.makeApp(w.app, '0.72.0');
  fs.mkdirSync(path.dirname(w.link), { recursive: true });
  fs.symlinkSync(appBin(w), w.link);
  assert.deepEqual(await w.keeper.check(), { did: 'updated', version: '0.73.0' });
  assert.equal(versionIn(w), '0.73.0');
  assert.ok(!w.ran.some((r) => r[1] === 'stop'), 'a session still uses the old daemon');
  const w2 = macWorld();
  w2.makeApp(w2.app, '0.72.0');
  await w2.keeper.check();
  assert.ok(w2.ran.some((r) => r[0] === appBin(w2) && r[1] === 'stop'), 'no session: the app\'s own driver stops it at once');
});

test('Mac: a cua-driver file of the person\'s own: kept, never stopped, and no daily reinstall', { skip: POSIX_ONLY }, async () => {
  const w = macWorld();
  w.makeApp(w.app, '0.73.0');
  fs.mkdirSync(path.dirname(w.link), { recursive: true });
  fs.writeFileSync(w.link, 'my own build');
  assert.deepEqual(await w.keeper.check(), { did: 'nothing', version: '0.73.0' }, 'the version comes from the app');
  w.tick(2 * DAY);
  assert.deepEqual(await w.keeper.check(), { did: 'nothing', version: '0.73.0' });
  assert.equal(fs.readFileSync(w.link, 'utf8'), 'my own build');
  assert.ok(!w.ran.some((r) => r[0] === w.link), 'the person\'s file never runs');
  assert.ok(!w.ran.some((r) => r[0] === '/usr/bin/ditto'));
  // A link to a driver the person chose stays too.
  const o = macWorld();
  o.makeApp(o.app, '0.73.0');
  const theirs = path.join(o.dir, 'theirs');
  fs.writeFileSync(theirs, 'x');
  fs.mkdirSync(path.dirname(o.link), { recursive: true });
  fs.symlinkSync(theirs, o.link);
  await o.keeper.check();
  assert.equal(fs.readlinkSync(o.link), theirs);
  // A dangling link is pointed into the app.
  const d = macWorld();
  d.makeApp(d.app, '0.73.0');
  fs.mkdirSync(path.dirname(d.link), { recursive: true });
  fs.symlinkSync(path.join(d.dir, 'gone'), d.link);
  await d.keeper.check();
  assert.equal(fs.readlinkSync(d.link), appBin(d));
});

test('Mac: the check at every start only reads: nothing in CuaDriver.app runs or changes (#1425)', { skip: POSIX_ONLY }, async () => {
  for (const state of [{ checked: NOW }, {}]) {
    const w = macWorld();
    w.makeApp(w.app, '0.73.0');
    fs.mkdirSync(path.dirname(w.link), { recursive: true });
    fs.symlinkSync(appBin(w), w.link);
    fs.writeFileSync(path.join(w.dir, 'state.json'), JSON.stringify(state));
    const before = fs.statSync(w.app).mtimeMs;
    assert.deepEqual(await w.keeper.check(), { did: 'nothing', version: '0.73.0' });
    assert.deepEqual(w.ran.filter((r) => r[0].startsWith(w.appsDir) || r.some((a) => String(a).startsWith(w.app))), [], 'nothing of or on the app runs (no --version, codesign, lsregister, stop)');
    assert.equal(fs.statSync(w.app).mtimeMs, before);
    assert.deepEqual(fs.readdirSync(w.appsDir), ['CuaDriver.app']);
  }
  // An app whose version cannot be read is not installed over (that is what App Management guards).
  const b = macWorld();
  b.makeApp(b.app, '0.72.0');
  fs.writeFileSync(path.join(b.app, 'Contents', 'Info.plist'), 'garbage');
  assert.deepEqual(await b.keeper.check(), { did: 'nothing', skipped: 'CuaDriver.app has no readable version: left as it is' });
  assert.ok(b.ran.some((r) => r[0] === '/usr/bin/plutil'), 'plutil gets a try first (binary plists)');
  assert.deepEqual(b.fetched, []);
  assert.equal(versionIn(b), '0.72.0');
});

test('Mac: macOS refuses the update (App Management): one try, then 30 days of quiet', { skip: POSIX_ONLY }, async () => {
  const w = macWorld();
  w.makeApp(w.app, '0.72.0');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (from === w.app) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    return rename(from, to);
  };
  try {
    const r = await w.keeper.check();
    assert.equal(r.did, 'failed');
    assert.match(r.error, /App Management/);
    assert.equal(versionIn(w), '0.72.0', 'the old app stays');
    assert.deepEqual(fs.readdirSync(w.appsDir), ['CuaDriver.app']);
    assert.ok(w.logs.some((l) => /no automatic update for 30 days/.test(l)));
    for (const days of [1, 2, 10]) {
      w.fetched.length = 0;
      w.tick(DAY * (days === 1 ? 1 : days - 1) + 1000);
      assert.deepEqual(await w.keeper.check(), { did: 'nothing', version: '0.72.0' }, `day ${days}: no new try`);
      assert.deepEqual(w.fetched, [], 'not even a look at GitHub');
    }
  } finally {
    fs.renameSync = rename;
  }
  w.tick(31 * DAY);
  assert.deepEqual(await w.keeper.check(), { did: 'updated', version: '0.73.0' }, 'after 30 days (Dreamshift allowed meanwhile): the update goes through');
});

test('Mac: an update cut off halfway is undone at the next check (the old app comes back first)', { skip: POSIX_ONLY }, async () => {
  const w = macWorld();
  w.makeApp(`${w.app}.taskdesk-old`, '0.72.0');
  assert.deepEqual(await w.keeper.check(), { did: 'updated', version: '0.73.0' }, 'the old one was found again, then updated');
  assert.ok(w.logs.some((l) => /old one is back/.test(l)));
  assert.deepEqual(fs.readdirSync(w.appsDir), ['CuaDriver.app']);
});

test('Mac: another account\'s app is left alone', { skip: POSIX_ONLY }, async () => {
  const w = macWorld({ uid: (process.getuid?.() ?? 0) + 1 });
  w.makeApp(w.app, '0.72.0');
  const r = await w.keeper.check();
  assert.match(r.error, /belongs to another account/);
  assert.equal(versionIn(w), '0.72.0');
  assert.ok(!w.fetched.some((u) => u.endsWith('.tar.gz')), 'nothing downloaded');
});

test('Mac: a backup that cannot be removed after a good swap does not turn the install into a failure', { skip: POSIX_ONLY }, async () => {
  const w = macWorld();
  w.makeApp(w.app, '0.72.0');
  const rm = fs.rmSync;
  fs.rmSync = (p, o) => {
    if (String(p).endsWith('.taskdesk-old')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return rm(p, o);
  };
  try {
    assert.deepEqual(await w.keeper.check(), { did: 'updated', version: '0.73.0' });
  } finally {
    fs.rmSync = rm;
  }
  assert.ok(w.logs.some((l) => /could not remove .*taskdesk-old/.test(l)));
  assert.equal(fs.readlinkSync(w.link), appBin(w), 'the steps after the swap still ran');
});

test('Mac: refused downloads, unsigned apps, entries outside the folder and a person\'s own app change nothing', { skip: POSIX_ONLY }, async () => {
  for (const [opts, why] of [[{ tamper: true }, /does not match SHA256SUMS/], [{ unsigned: true }, /not signed by Cua AI/], [{ evilEntry: true }, /unexpected entry/]]) {
    const w = macWorld(opts);
    const r = await w.keeper.check();
    assert.equal(r.did, 'failed');
    assert.match(r.error, why);
    assert.deepEqual(fs.readdirSync(w.appsDir), [], 'nothing in /Applications');
    assert.ok(!fs.existsSync(w.link));
    assert.ok(!w.ran.some((r) => r[0] === '/usr/bin/ditto'));
  }
  const own = macWorld();
  own.makeApp(own.app, '0.0.1', false);
  const r = await own.keeper.check();
  assert.match(r.error, /not Cua AI's signed release: left as it is/);
  assert.equal(versionIn(own), '0.0.1');
});

test('Mac: a standard account (no write access to /Applications) gets nothing and no prompt', { skip: POSIX_ONLY || (process.getuid?.() === 0 ? 'root writes everywhere' : false) }, async () => {
  const w = macWorld({ readOnly: true });
  const r = await w.keeper.check();
  assert.equal(r.did, 'failed');
  assert.match(r.error, /not writable for this account/);
  assert.ok(!w.ran.some((x) => x[0] === '/usr/bin/tar'), 'nothing downloaded or unpacked');
  fs.chmodSync(w.appsDir, 0o755);
});

test('Mac: nothing at all while the service here is not the app\'s', async () => {
  const k = c.createKeeper({ platform: 'mac', env: {}, stateFile: path.join(os.tmpdir(), 'td-cua-skip.json'), skip: async () => 'install.sh keeps it here', fetchImpl: async () => assert.fail('no network'), run: async () => assert.fail('nothing runs') });
  assert.deepEqual(await k.check(), { did: 'nothing', skipped: 'install.sh keeps it here' });
});

/** A fake GitHub with one release and a fake unpack step that "unpacks" by writing the driver's folder. */
function world({ tamper = false, unsigned = false, releases, refuse = () => null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cua-'));
  const env = { LOCALAPPDATA: dir, SystemRoot: 'C:\\Windows' };
  const name = 'cua-driver-rs-0.73.0-windows-x86_64.zip';
  const zip = Buffer.from('zip bytes');
  const sums = Buffer.from(`${hex(zip)}  ${name}\n`);
  const list = releases ?? [rel('cua-driver-rs-v0.73.0', 5, { assets: [{ name, browser_download_url: `https://x/${name}`, digest: `sha256:${hex(zip)}` }, { name: 'SHA256SUMS', browser_download_url: 'https://x/SHA256SUMS', digest: `sha256:${hex(sums)}` }] })];
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    const refused = refuse();
    if (refused) return refused;
    const body = url.includes('api.github.com') ? Buffer.from(JSON.stringify(url.includes('&page=1') ? list : [])) : url.endsWith('.zip') ? (tamper ? Buffer.from('evil') : zip) : sums;
    return { ok: true, status: 200, json: async () => JSON.parse(body.toString()), arrayBuffer: async () => body };
  };
  const ran = [];
  const versions = new Map(); // exe path → version
  let other = null; // a driver installed by trycua's own installer
  const run = async (bin, args, opts) => {
    ran.push({ bin, args, env: opts.env });
    if (args[0] === '--version') return versions.has(bin) ? { code: 0, out: `cua-driver ${versions.get(bin)}\n` } : { code: 1, out: '' };
    // The unpack step: the checked zip is there while it runs.
    assert.equal(fs.readFileSync(opts.env.TD_CUA_ZIP).toString(), zip.toString());
    if (unsigned) return { code: 1, out: 'invalid Authenticode signature on cua-driver.exe' };
    const d = path.join(opts.env.TD_CUA_DEST, 'cua-driver-rs-0.73.0-windows-x86_64');
    fs.mkdirSync(d, { recursive: true });
    const exe = path.join(d, 'cua-driver.exe');
    fs.writeFileSync(exe, 'exe');
    // After the rename into place it lives at <root>/0.73.0/...
    versions.set(path.join(c.ownRoot(env), '0.73.0', 'cua-driver-rs-0.73.0-windows-x86_64', 'cua-driver.exe'), '0.73.0');
    return { code: 0, out: `${path.relative(opts.env.TD_CUA_DEST, exe)}\r\n` };
  };
  const exists = (p) => fs.existsSync(p) || p === other;
  const logs = [];
  let changed = 0;
  let clock = NOW;
  const keeper = c.createKeeper({ platform: 'windows', arch: 'x64', env, stateFile: path.join(dir, 'state.json'), tmpRoot: dir, fetchImpl, run, exists, log: (m) => logs.push(m), onChange: () => changed++, now: () => clock });
  return {
    keeper, dir, env, fetched, ran, logs,
    get changed() { return changed; },
    setInstalled: (v) => { other = c.windowsBin(env); versions.set(other, v); },
    get installed() { const p = keeper.path(); return p ? versions.get(p) ?? null : null; },
    tick: (ms) => (clock += ms),
  };
}

test('a PC without the driver gets it, checked and pinned; the agent hears of it', async () => {
  const w = world();
  assert.equal(w.keeper.path(), null);
  const r = await w.keeper.check();
  assert.deepEqual(r, { did: 'installed', version: '0.73.0' });
  assert.ok(w.keeper.path()?.endsWith('cua-driver.exe'));
  assert.equal(w.changed, 1);
  assert.ok(w.keeper.path().startsWith(path.join(c.ownRoot(w.env), '0.73.0')), 'in Dreamshift\'s own folder');
  assert.ok(w.ran.some((x) => x.args.includes('-Command')), 'unpacked and checked');
  assert.deepEqual(fs.readdirSync(w.dir).filter((f) => f.startsWith('dreamshift-cua-')), [], 'the downloaded zip is gone');
  assert.deepEqual(fs.readdirSync(c.ownRoot(w.env)).sort(), ['0.73.0', 'current'], 'no stage folder left');
  // The same day: nothing more.
  w.fetched.length = 0;
  assert.equal((await w.keeper.check()).did, 'nothing');
  assert.equal(w.fetched.length, 0);
});

test('a tampered zip is never unpacked; the next try is the next day', async () => {
  const w = world({ tamper: true });
  const r = await w.keeper.check();
  assert.equal(r.did, 'failed');
  assert.match(r.error, /does not match SHA256SUMS/);
  assert.equal(w.installed, null);
  assert.ok(!w.ran.some((x) => x.args.includes('-Command')), 'a zip that fails the checksums is never unpacked');
  assert.equal((await w.keeper.check()).did, 'nothing', 'no retry within the day');
  w.tick(DAY);
  assert.equal((await w.keeper.check()).did, 'failed', 'tried again the next day');
});

test('GitHub\'s rate limit: tried again once it resets, not the next day (#5750)', async () => {
  const MIN = 60_000;
  let answer = { ok: false, status: 403, headers: new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String((NOW + 20 * MIN) / 1000) }) };
  const w = world({ refuse: () => answer });
  assert.match((await w.keeper.check()).error, /HTTP 403 \(rate limit\)/);
  w.tick(20 * MIN);
  assert.equal((await w.keeper.check()).did, 'nothing', 'not before the limit resets');
  answer = null;
  w.tick(MIN);
  assert.equal((await w.keeper.check()).did, 'installed');
});

test('a failed first install on Windows tells the setup checklist why and when it tries again', async () => {
  let answer = { ok: false, status: 429, headers: new Headers() };
  const w = world({ refuse: () => answer });
  await w.keeper.check();
  assert.deepEqual(w.keeper.installStatus(), { rateLimit: true, retryAt: NOW + 3600_000 });
  answer = { ok: false, status: 503 };
  w.tick(3600_000);
  await w.keeper.check();
  assert.deepEqual(w.keeper.installStatus(), { rateLimit: false, retryAt: NOW + 3600_000 + DAY });
});

test('an unsigned driver is never used', async () => {
  const w = world({ unsigned: true });
  const r = await w.keeper.check();
  assert.equal(r.did, 'failed');
  assert.match(r.error, /Authenticode/);
  assert.equal(w.keeper.path(), null);
  assert.deepEqual(fs.readdirSync(c.ownRoot(w.env)), [], 'nothing stays');
});

test('looks further back when the newest page has no stable driver release', async () => {
  const w = world();
  const page1 = Array.from({ length: 100 }, (_, i) => rel(`cua-sdk-v1.0.${i}`, 1));
  const good = rel('cua-driver-rs-v0.73.0', 5);
  const seen = [];
  const k = c.createKeeper({ platform: 'windows', arch: 'x64', env: w.env, stateFile: path.join(w.dir, 'p.json'), now: () => NOW, run: async () => ({ code: 1, out: '' }), exists: () => false,
    fetchImpl: async (url) => { seen.push(url); const list = url.includes('&page=1') ? page1 : url.includes('&page=2') ? [good] : []; return { ok: true, json: async () => list }; } });
  const r = await k.check();
  assert.match(r.error ?? '', /no cua-driver-rs-0\.73\.0-windows-x86_64\.zip/, 'found on page 2 (its assets are missing here)');
  assert.equal(seen.length, 2);
});

test('updates once a day to a newer release; TASKDESK_CUA_UPDATE=0 keeps the installed one', async () => {
  const w = world();
  w.setInstalled('0.72.0');
  assert.deepEqual(await w.keeper.check(), { did: 'updated', version: '0.73.0' });
  w.tick(DAY);
  assert.deepEqual(await w.keeper.check(), { did: 'nothing', version: '0.73.0' }, 'up to date');

  const off = world();
  off.setInstalled('0.72.0');
  const env = { LOCALAPPDATA: off.dir, TASKDESK_CUA_UPDATE: '0' };
  const k = c.createKeeper({ platform: 'windows', env, stateFile: path.join(off.dir, 's.json'), fetchImpl: async () => assert.fail('no network'), run: async () => ({ code: 0, out: 'cua-driver 0.72.0' }), exists: () => true, now: () => NOW });
  assert.deepEqual(await k.check(), { did: 'nothing', version: '0.72.0' });
  const none = c.createKeeper({ platform: 'windows', env: { LOCALAPPDATA: off.dir, TASKDESK_CUA: '0' }, stateFile: path.join(off.dir, 'n.json'), fetchImpl: async () => assert.fail('no network'), run: async () => assert.fail('nothing runs'), now: () => NOW });
  assert.deepEqual(await none.check(), { did: 'nothing' });
  assert.equal(none.path(), null);
});

test('Linux: nothing is installed', async () => {
  const k = c.createKeeper({ platform: 'linux', env: { PATH: '' }, stateFile: '/nonexistent/x.json', fetchImpl: async () => assert.fail('no network'), run: async () => assert.fail('nothing runs') });
  assert.deepEqual(await k.check(), { did: 'nothing' });
});

test('onYes: a missing driver is checked as soon as the person says yes, never before, never twice at once, and skips during failed backoff', async () => {
  let yes = false;
  let consentCalls = 0;
  let checks = 0;
  let there = false;
  let clock = NOW;
  const stateFile = path.join(os.tmpdir(), `td-cua-yes-${process.pid}.json`);
  fs.rmSync(stateFile, { force: true });
  const k = c.createKeeper({ platform: 'mac', env: {}, stateFile, now: () => clock, exists: () => there, consent: async () => { consentCalls++; return yes; }, skip: async () => { checks++; return 'test: stop here'; }, fetchImpl: async () => assert.fail('no network'), run: async () => assert.fail('nothing runs') });
  assert.equal(await k.onYes(), false, 'no yes: nothing runs');
  assert.equal(checks, 0);
  yes = true;
  const [a, b] = await Promise.all([k.onYes(), k.onYes()]);
  assert.deepEqual([a, b].sort(), [false, true], 'one check at a time');
  assert.equal(checks, 1);
  // Failed install backoff: onYes does not poll consent() until the next day.
  fs.writeFileSync(stateFile, JSON.stringify({ checked: clock, failed: true }));
  const before = consentCalls;
  assert.equal(await k.onYes(), false, 'failed backoff: skipped without polling consent');
  assert.equal(consentCalls, before);
  clock += DAY;
  assert.equal(await k.onYes(), true, 'next day: checks again');
  assert.equal(checks, 2);
  there = true;
  assert.equal(await k.onYes(), false, 'installed: nothing to do');
  assert.equal(checks, 2);
  fs.rmSync(stateFile, { force: true });
});

test('request: waits for an in-flight non-request check instead of joining it', async () => {
  let releaseFirst;
  const firstInFlight = new Promise((r) => (releaseFirst = r));
  const w = world();
  let skipCount = 0;
  const k = c.createKeeper({
    platform: 'windows',
    arch: 'x64',
    env: w.env,
    stateFile: path.join(w.dir, 'req.json'),
    now: () => NOW,
    exists: () => false,
    consent: async () => false, // non-request check skips; request() bypasses consent
    skip: async () => {
      skipCount++;
      if (skipCount === 1) await firstInFlight;
      return null;
    },
    fetchImpl: async () => ({ ok: false, status: 503 }),
    run: async () => ({ code: 1, out: '' }),
  });
  const bg = k.check(); // background non-request check
  const req = k.request(); // explicit tour request arrives while bg is in flight
  releaseFirst();
  assert.equal((await bg).skipped, 'no yes to computer use yet');
  const r = await req;
  assert.equal(r.did, 'failed', 'request ran its own check after bg finished');
  assert.match(r.error, /HTTP 503/);
  assert.equal(skipCount, 2);
});
