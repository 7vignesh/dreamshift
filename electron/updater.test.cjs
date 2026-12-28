const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { uninstallCleanup, windowsHomeFiles, wantsUpdateNow, squirrelEvent, repairMissingShortcuts, refreshInstalledIcon, regDisplayIcon, UNINSTALL_KEY, legacyShortcuts, removeLegacyShortcuts, pickRelease, newer, downloadedBytes, updateExe, loginItem, startupItem, windowsIdentity, SQUIRREL_ID } = require('./updater.cjs');

test('Windows installer hooks exit before loading normal desktop modules', () => {
  const main = compileFunction(fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8'), ['require', 'process']);
  const app = {};
  const argv = ['Taskdesk.exe', '--squirrel-install', '0.1.5'];
  let handled = false;
  main((id) => {
    if (id === 'electron') return { app };
    if (id === './updater.cjs') return {
      handleSquirrelEvent(actualApp) {
        assert.equal(actualApp, app);
        handled = squirrelEvent(argv) === 'install';
        return handled;
      },
    };
    assert.fail(`Loaded ${id} during the installer hook`);
  }, { platform: 'win32', argv });
  assert.equal(handled, true);
});

test('squirrelEvent reads the installer’s start arguments', () => {
  assert.equal(squirrelEvent(['Taskdesk.exe', '--squirrel-install', '0.1.5']), 'install');
  assert.equal(squirrelEvent(['Taskdesk.exe', '--squirrel-updated', '0.1.6']), 'updated');
  assert.equal(squirrelEvent(['Taskdesk.exe', '--squirrel-uninstall']), 'uninstall');
  assert.equal(squirrelEvent(['Taskdesk.exe', '--squirrel-obsolete']), 'obsolete');
  assert.equal(squirrelEvent(['Taskdesk.exe', '--squirrel-firstrun']), null);
  assert.equal(squirrelEvent(['Taskdesk.exe', '--server=https://example.com']), null);
  assert.equal(squirrelEvent(undefined), null);
});

test('repairMissingShortcuts recreates shortcuts the cancelled install hook did not leave', () => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'td-repair-'));
  const appDir = path.join(root, 'taskdesk', 'app-0.5.192');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'taskdesk', 'Update.exe'), '');
  const execPath = path.join(appDir, 'Taskdesk.exe');
  const app = { getPath: (w) => path.join(root, w), getVersion: () => '0.5.192' };
  const calls = [];
  const opts = { execPath, env: { APPDATA: root }, spawnFn: (file, args) => (calls.push([file, args]), { on() {} }) };
  assert.equal(repairMissingShortcuts(app, { ...opts, argv: ['Taskdesk.exe', '--squirrel-firstrun'] }), true);
  assert.deepEqual(calls, [[updateExe(execPath), ['--createShortcut=Taskdesk.exe', '--shortcut-locations=StartMenu,Desktop']]]);
  assert.equal(repairMissingShortcuts(app, { ...opts, argv: ['Taskdesk.exe'] }), false); // once per version
  fs.rmSync(root, { recursive: true, force: true });
});

test('a start replaces the Taskdesk shortcuts an update hook left with Dreamshift ones', () => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'td-replace-'));
  const appDir = path.join(root, 'taskdesk', 'app-0.6.1');
  const programs = path.join(root, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const desktop = path.join(root, 'desktop');
  const pinned = path.join(root, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar');
  for (const d of [appDir, path.join(programs, 'Taskdesk'), desktop, pinned]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'taskdesk', 'Update.exe'), '');
  fs.writeFileSync(path.join(programs, 'Taskdesk', 'Taskdesk.lnk'), '');
  fs.writeFileSync(path.join(desktop, 'Taskdesk.lnk'), '');
  fs.writeFileSync(path.join(pinned, 'Taskdesk.lnk'), '');
  const execPath = path.join(appDir, 'Taskdesk.exe');
  const app = { getPath: (w) => path.join(root, w), getVersion: () => '0.6.1' };
  // The marker says this version already started: a Taskdesk.lnk is not the app's shortcut, the swap still runs.
  fs.mkdirSync(path.join(root, 'userData'), { recursive: true });
  fs.writeFileSync(path.join(root, 'userData', 'shortcut-repair'), '0.6.1\n');
  let calls = [];
  let close = null;
  const spawnFn = (file, args) => (calls.push([file, args]), { on: (ev, fn) => ev === 'close' && (close = fn) });
  const opts = { execPath, env: { APPDATA: root }, spawnFn, argv: ['Taskdesk.exe'] };
  assert.equal(repairMissingShortcuts(app, opts), true);
  assert.deepEqual(calls, [[updateExe(execPath), ['--createShortcut=Taskdesk.exe', '--shortcut-locations=StartMenu,Desktop']]]);
  // Update.exe failed: the old ones stay, so the app keeps a shortcut.
  close(1);
  assert.equal(fs.existsSync(path.join(desktop, 'Taskdesk.lnk')), true);
  // It worked: the Dreamshift ones are there, the Taskdesk ones go, the taskbar pin stays.
  fs.mkdirSync(path.join(programs, 'Dreamshift'));
  fs.writeFileSync(path.join(programs, 'Dreamshift', 'Dreamshift.lnk'), '');
  fs.writeFileSync(path.join(desktop, 'Dreamshift.lnk'), '');
  close(0);
  assert.deepEqual(fs.readdirSync(desktop), ['Dreamshift.lnk']);
  assert.equal(fs.existsSync(path.join(programs, 'Taskdesk')), false);
  assert.equal(fs.existsSync(path.join(pinned, 'Taskdesk.lnk')), true);
  // Nothing left to replace: the next start does nothing.
  calls = [];
  assert.equal(repairMissingShortcuts(app, opts), false);
  assert.deepEqual(calls, []);
  // Only the Start menu one left over, next to a Dreamshift one (the hook made them, then was ended): it just goes.
  fs.mkdirSync(path.join(programs, 'Taskdesk'));
  fs.writeFileSync(path.join(programs, 'Taskdesk', 'Taskdesk.lnk'), '');
  assert.equal(repairMissingShortcuts(app, opts), false);
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(path.join(programs, 'Taskdesk')), false);
  // A person who deleted the desktop shortcut: only the Start menu one is made.
  fs.rmSync(path.join(programs, 'Dreamshift'), { recursive: true });
  fs.rmSync(path.join(desktop, 'Dreamshift.lnk'));
  fs.mkdirSync(path.join(programs, 'Taskdesk'));
  fs.writeFileSync(path.join(programs, 'Taskdesk', 'Taskdesk.lnk'), '');
  assert.equal(repairMissingShortcuts(app, opts), true);
  assert.deepEqual(calls, [[updateExe(execPath), ['--createShortcut=Taskdesk.exe', '--shortcut-locations=StartMenu']]]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('an install from before the rename keeps its Taskdesk shortcuts until its update made the Dreamshift ones', () => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'td-legacy-'));
  const programs = path.join(root, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const desktop = path.join(root, 'desktop');
  fs.mkdirSync(path.join(programs, 'Taskdesk'), { recursive: true });
  fs.mkdirSync(path.join(programs, 'Dreamshift'), { recursive: true });
  fs.mkdirSync(desktop, { recursive: true });
  fs.writeFileSync(path.join(programs, 'Taskdesk', 'Taskdesk.lnk'), '');
  fs.writeFileSync(path.join(programs, 'Dreamshift', 'Dreamshift.lnk'), '');
  fs.writeFileSync(path.join(desktop, 'Taskdesk.lnk'), '');
  fs.writeFileSync(path.join(desktop, 'Dreamshift.lnk'), '');
  fs.writeFileSync(path.join(desktop, 'Taskdesk notes.txt'), '');
  assert.deepEqual(legacyShortcuts({ APPDATA: root }, desktop).files, [path.join(desktop, 'Taskdesk.lnk'), path.join(programs, 'Taskdesk', 'Taskdesk.lnk')]);
  removeLegacyShortcuts({ getPath: () => desktop }, { APPDATA: root });
  assert.deepEqual(fs.readdirSync(desktop).sort(), ['Dreamshift.lnk', 'Taskdesk notes.txt']);
  assert.equal(fs.existsSync(path.join(programs, 'Taskdesk')), false, 'the empty Start menu folder goes too');
  assert.equal(fs.existsSync(path.join(programs, 'Dreamshift', 'Dreamshift.lnk')), true);
  // A folder that still holds something of the person's stays.
  fs.mkdirSync(path.join(programs, 'Taskdesk'));
  fs.writeFileSync(path.join(programs, 'Taskdesk', 'mine.lnk'), '');
  removeLegacyShortcuts({ getPath: () => desktop }, { APPDATA: root });
  assert.equal(fs.existsSync(path.join(programs, 'Taskdesk', 'mine.lnk')), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('newer compares X.Y.Z', () => {
  assert.equal(newer('0.1.10', '0.1.9'), true);
  assert.equal(newer('0.2.0', '0.1.99'), true);
  assert.equal(newer('0.1.9', '0.1.9'), false);
  assert.equal(newer('0.1.8', '0.1.9'), false);
  assert.equal(newer('bad', '0.1.0'), false);
});

const rel = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, assets: [{ name: 'RELEASES' }, { name: 'taskdesk-x-full.nupkg' }], ...extra });

test('pickRelease takes the newest desktop release with a RELEASES file', () => {
  const list = [
    rel('v0.3.0'), // a release of the service, not the app
    rel('desktop'), // the rolling download link
    rel('desktop-v0.1.12'),
    rel('desktop-v0.1.14', { assets: [{ name: 'TaskdeskSetup.exe' }] }), // still uploading
    rel('desktop-v0.1.15', { draft: true }),
    rel('desktop-v0.1.16', { prerelease: true }),
    rel('desktop-v0.1.13', { assets: [{ name: 'RELEASES' }, { name: 'taskdesk-0.1.13-full.nupkg', size: 104857600 }] }),
  ];
  assert.deepEqual(pickRelease(list, '0.1.10', 'o/r'), { version: '0.1.13', shown: '0.1.13', feed: 'https://github.com/o/r/releases/download/desktop-v0.1.13', size: 104857600 });
  assert.equal(pickRelease([rel('desktop-v0.1.12')], '0.1.10', 'o/r').size, 0); // no package listed: size unknown
  assert.equal(pickRelease(list, '0.1.13', 'o/r'), null);
  assert.equal(pickRelease(null, '0.1.0'), null);
});

test('updateExe sits one folder above app-<version>', () => {
  const p = updateExe('/x/taskdesk/app-0.1.5/Taskdesk.exe');
  assert.ok(p.replace(/\\/g, '/').endsWith('/x/taskdesk/Update.exe'), p);
});

test('the sign-in entry: Update.exe gets the bare exe name, Electron quotes the args itself', () => {
  const exe = path.join('/x', 'taskdesk', 'app-0.4.130', 'Taskdesk.exe');
  const item = loginItem(true, exe);
  assert.deepEqual(item, { openAtLogin: true, path: path.resolve('/x', 'taskdesk', 'Update.exe'), args: ['--processStart', 'Taskdesk.exe'] });
  assert.equal(loginItem(false, exe).openAtLogin, false);
  // Electron 45 writes each arg into the Run key quoted by its own rules (AddQuoteForArg in
  // shell/common/command_line_util_win.cc, here for args without a backslash), and Update.exe reads them back by
  // CommandLineToArgvW's.
  const runKey = (args) => args.map((a) => (/[ "]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
  const argv = (line) => [...line.matchAll(/(?:\\"|"(?:\\"|[^"])*"|[^\s"])+/g)].map((m) => m[0].replace(/\\"|"/g, (q) => (q === '"' ? '' : '"')));
  assert.deepEqual(argv(runKey(item.args)), ['--processStart', 'Taskdesk.exe']);
  // Quoted by hand, as before: the Run key said --processStart "\"Taskdesk.exe\"", Update.exe got the name with its
  // quotes and failed with "Illegal characters in path", so Dreamshift never started at sign-in.
  const before = ['--processStart', '"Taskdesk.exe"'];
  assert.equal(runKey(before), '--processStart "\\"Taskdesk.exe\\""');
  assert.deepEqual(argv(runKey(before)), before);
});

test('main.cjs takes the sign-in entry from loginItem and builds no Update.exe args itself', () => {
  const src = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  assert.match(src, /updater\.loginItem\(true\)/);
  assert.doesNotMatch(src, /--processStart/);
});

// Electron 45's Windows login item calls (shell/browser/browser_win.cc) on a fake registry: the Run key and
// Explorer\StartupApproved\Run, where Task Manager › Startup apps marks an entry on (02…) or off (03…).
function fakeWindows(name) {
  const run = new Map();
  const approved = new Map();
  const line = (s) => [s.path, ...(s.args || [])].join(' '); // stands in for FormatCommandLineString
  const on = (mark) => mark === undefined || /^0[02]00/.test(mark); // no mark, 00… or 02…: on
  const app = {
    setLoginItemSettings(s) {
      if (!s.openAtLogin) return void (approved.delete(name), run.delete(name));
      run.set(name, { path: s.path, args: s.args || [], line: line(s) });
      // `enabled` defaults to true, and true deletes the mark: the bug, Task Manager's off undone at every start.
      if (s.enabled === false) approved.set(name, '030000000000000000000000');
      else approved.delete(name);
    },
    getLoginItemSettings(o) {
      const launchItems = [...run]
        .filter(([, v]) => v.path.toLowerCase() === o.path.toLowerCase())
        .map(([k, v]) => ({ name: k, path: v.path, args: v.args, scope: 'user', enabled: on(approved.get(k)) }));
      const openAtLogin = run.get(name)?.line === line(o);
      return { openAtLogin, executableWillLaunchAtLogin: launchItems.some((i) => i.enabled), launchItems };
    },
  };
  return {
    app,
    approved,
    run,
    taskManager: {
      disable: () => approved.set(name, '030000001B71D1FDE08ADD01'),
      enable: () => approved.set(name, '020000000000000000000000'),
    },
  };
}
const exe = path.join('/x', 'taskdesk', 'app-0.5.192', 'Taskdesk.exe');
// What main.cjs does at every start of the installed app.
function start(w) {
  const item = loginItem(true, exe);
  const set = startupItem(item, w.app.getLoginItemSettings({ path: item.path, args: item.args }), SQUIRREL_ID);
  if (set) w.app.setLoginItemSettings(set);
}

test('start at sign-in: Disable in Task Manager stays off at the next start', () => {
  const w = fakeWindows(SQUIRREL_ID);
  start(w);
  assert.equal(w.run.get(SQUIRREL_ID).line, `${updateExe(exe)} --processStart Taskdesk.exe`);
  assert.equal(w.approved.has(SQUIRREL_ID), false, 'a new install starts at sign-in');
  w.taskManager.disable();
  start(w);
  assert.equal(w.approved.get(SQUIRREL_ID), '030000001B71D1FDE08ADD01', 'still off, untouched');
  // Before: every start wrote the entry with Electron's default enabled: true, and the off was gone.
  const before = fakeWindows(SQUIRREL_ID);
  before.app.setLoginItemSettings(loginItem(true, exe));
  before.taskManager.disable();
  before.app.setLoginItemSettings(loginItem(true, exe));
  assert.equal(before.approved.has(SQUIRREL_ID), false);
  // Turned on again in Task Manager: stays on.
  w.taskManager.enable();
  start(w);
  assert.equal(w.approved.get(SQUIRREL_ID), '020000000000000000000000');
});

test('start at sign-in: an old Run key is written anew, and an off stays off', () => {
  // 0.5.186 and older wrote --processStart "\"Taskdesk.exe\"" (#1688); the next start puts the right command in.
  const w = fakeWindows(SQUIRREL_ID);
  w.app.setLoginItemSettings({ openAtLogin: true, path: updateExe(exe), args: ['--processStart', '"Taskdesk.exe"'] });
  w.taskManager.disable();
  start(w);
  assert.equal(w.run.get(SQUIRREL_ID).line, `${updateExe(exe)} --processStart Taskdesk.exe`);
  assert.match(w.approved.get(SQUIRREL_ID), /^03/, 'off');
  const on = fakeWindows(SQUIRREL_ID);
  on.app.setLoginItemSettings({ openAtLogin: true, path: updateExe(exe), args: ['--processStart', '"Taskdesk.exe"'] });
  start(on);
  assert.equal(on.run.get(SQUIRREL_ID).line, `${updateExe(exe)} --processStart Taskdesk.exe`);
  assert.equal(on.approved.has(SQUIRREL_ID), false, 'on');
});

test('startupItem: only our own entry of this sign-in counts', () => {
  const item = loginItem(true, exe);
  const entry = { name: SQUIRREL_ID, path: item.path, args: item.args, scope: 'user', enabled: true };
  const other = (o) => ({ openAtLogin: false, launchItems: [{ ...entry, ...o }] });
  assert.equal(startupItem(item, { openAtLogin: true, launchItems: [] }, SQUIRREL_ID), null);
  assert.deepEqual(startupItem(item, { openAtLogin: false, launchItems: [] }, SQUIRREL_ID), item);
  assert.deepEqual(startupItem(item, undefined, SQUIRREL_ID), item);
  const off = { ...item, enabled: false };
  assert.deepEqual(startupItem(item, other({ enabled: false }), SQUIRREL_ID.toUpperCase()), off);
  assert.deepEqual(startupItem(item, other({ enabled: false, name: 'Another app' }), SQUIRREL_ID), item);
  assert.deepEqual(startupItem(item, other({ enabled: false, scope: 'machine' }), SQUIRREL_ID), item);
});

test('main.cjs writes the sign-in entry only through startupItem', () => {
  const src = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  assert.match(src, /updater\.startupItem\(item, now, WIN_ID\.appId\)/);
  assert.match(src, /if \(set\) app\.setLoginItemSettings\(set\)/);
  assert.doesNotMatch(src, /app\.setLoginItemSettings\(viaSquirrel/);
});

test('the installed app claims the id Squirrel writes into its shortcuts', () => {
  // Squirrel.Windows: com.squirrel.<nuspec id>.<exe without .exe>, from the installer options of build-desktop.mjs.
  const build = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-desktop.mjs'), 'utf8');
  const id = /createWindowsInstaller\(\{[\s\S]*?\n\s+name: '([^']+)'/.exec(build)?.[1];
  const exe = /const exeName = platform === 'win32' \? '([^']+)'/.exec(build)?.[1];
  assert.ok(id && exe, 'installer name and exe found in build-desktop.mjs');
  assert.equal(SQUIRREL_ID, `com.squirrel.${id.replace(/ /g, '')}.${exe.replace(/\.exe$/, '').replace(/ /g, '')}`);
});

test('windowsIdentity: installed by Squirrel, the shortcuts’ id and the install’s stable files', () => {
  const exe = path.join('/x', 'taskdesk', 'app-0.2.7', 'Taskdesk.exe');
  const id = windowsIdentity(exe, (p) => p === path.resolve('/x', 'taskdesk', 'Update.exe'));
  assert.equal(id.installed, true);
  assert.equal(id.appId, 'com.squirrel.taskdesk.Taskdesk');
  assert.deepEqual(id.details, {
    appId: 'com.squirrel.taskdesk.Taskdesk',
    appIconPath: path.resolve('/x', 'taskdesk', 'Taskdesk.exe'), // the stub, not app-0.2.7\ (an update deletes it)
    appIconIndex: 0,
    relaunchCommand: `"${path.resolve('/x', 'taskdesk', 'Update.exe')}" --processStart "Taskdesk.exe"`,
    relaunchDisplayName: 'Dreamshift',
  });
});

test('windowsIdentity: the zip (no Update.exe) never claims the Squirrel id', () => {
  const exe = path.join('/x', 'Downloads', 'Taskdesk-win32-x64', 'Taskdesk.exe');
  const id = windowsIdentity(exe, () => false);
  assert.equal(id.installed, false);
  assert.notEqual(id.appId, SQUIRREL_ID);
  assert.match(id.appId, /^Taskdesk\.Desktop\.Portable\.[0-9a-f]{10}$/);
  assert.deepEqual(id.details, { appId: id.appId, appIconPath: exe, appIconIndex: 0, relaunchCommand: `"${exe}"`, relaunchDisplayName: 'Dreamshift' });
  // The same folder keeps its id; another copy gets its own.
  assert.equal(windowsIdentity(exe, () => false).appId, id.appId);
  assert.notEqual(windowsIdentity(path.join('/y', 'Taskdesk-win32-x64', 'Taskdesk.exe'), () => false).appId, id.appId);
  // An app-<version> folder without Update.exe next to it is not an install.
  assert.equal(windowsIdentity(path.join('/x', 'app-0.2.7', 'Taskdesk.exe'), () => false).installed, false);
  // Update.exe one folder up but not in app-<version>\ (the zip unpacked into another folder): not an install either.
  assert.equal(windowsIdentity(path.join('/x', 'taskdesk', 'zip', 'Taskdesk.exe'), () => true).installed, false);
});

test('downloadedBytes: the biggest package of that version in the packages folder', () => {
  const entries = [
    { name: 'RELEASES', size: 90 },
    { name: 'taskdesk-0.1.12-full.nupkg', size: 99_000_000 }, // the version installed now
    { name: 'taskdesk-0.1.13-full.nupkg', size: 41_000_000 },
    { name: 'taskdesk-0.1.13-delta.nupkg', size: 2_000_000 },
  ];
  assert.equal(downloadedBytes(entries, '0.1.13'), 41_000_000);
  assert.equal(downloadedBytes(entries, '0.1.14'), 0);
  assert.equal(downloadedBytes(null, '0.1.13'), 0);
});

// ---- Linux ----
const { linuxAsset, pickLinuxRelease, parseSums, swapAppImage, setupLinux } = require('./updater.cjs');
const crypto = require('node:crypto');
const os = require('node:os');

test('linuxAsset names the file each install updates from', () => {
  assert.equal(linuxAsset('appimage', 'x64'), 'Taskdesk-x86_64.AppImage');
  assert.equal(linuxAsset('appimage', 'arm64'), 'Taskdesk-aarch64.AppImage');
  assert.equal(linuxAsset('deb', 'x64'), 'taskdesk_amd64.deb');
  assert.equal(linuxAsset('rpm', 'arm64'), 'taskdesk-aarch64.rpm');
  assert.equal(linuxAsset('portable'), null);
  // The packaging script writes the same names (scripts/desktop-linux.mjs).
  const pkg = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'desktop-linux.mjs'), 'utf8');
  assert.match(pkg, /`Taskdesk-\$\{names\.appimage\}\.AppImage`/);
  assert.match(pkg, /`taskdesk_\$\{names\.deb\}\.deb`/);
  assert.match(pkg, /`taskdesk-\$\{names\.rpm\}\.rpm`/);
});

const lrel = (tag, names = ['Taskdesk-x86_64.AppImage', 'SHA256SUMS'], extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, html_url: `https://example.com/${tag}`, assets: names.map((name) => ({ name, browser_download_url: `https://example.com/${tag}/${name}`, digest: name === 'SHA256SUMS' ? null : `sha256:${'a'.repeat(64)}` })), ...extra });

test('pickLinuxRelease: newest release with the file and SHA256SUMS', () => {
  const list = [
    lrel('desktop'),
    lrel('desktop-v0.2.9', ['Taskdesk-x86_64.AppImage']), // no sums: skipped
    lrel('desktop-v0.2.8'),
    lrel('desktop-v0.2.10', ['TaskdeskSetup.exe', 'RELEASES', 'SHA256SUMS']), // Windows only
    lrel('desktop-v0.2.11', undefined, { draft: true }),
    lrel('desktop-v0.2.7'),
  ];
  const p = pickLinuxRelease(list, '0.2.5', 'Taskdesk-x86_64.AppImage', 'o/r');
  assert.deepEqual(p, { version: '0.2.8', shown: '0.2.8', tag: 'desktop-v0.2.8', url: 'https://example.com/desktop-v0.2.8/Taskdesk-x86_64.AppImage', sums: 'https://example.com/desktop-v0.2.8/SHA256SUMS', digest: 'a'.repeat(64), page: 'https://example.com/desktop-v0.2.8' });
  assert.equal(pickLinuxRelease(list, '0.2.8', 'Taskdesk-x86_64.AppImage'), null);
  assert.equal(pickLinuxRelease(list, '0.2.0', 'taskdesk_amd64.deb'), null);
});

test('parseSums reads sha256sum output', () => {
  const t = `${'b'.repeat(64)}  Taskdesk-x86_64.AppImage\n${'C'.repeat(64)} *taskdesk_amd64.deb\n`;
  assert.equal(parseSums(t, 'Taskdesk-x86_64.AppImage'), 'b'.repeat(64));
  assert.equal(parseSums(t, 'taskdesk_amd64.deb'), 'c'.repeat(64));
  assert.equal(parseSums(t, 'Taskdesk-aarch64.AppImage'), null);
});

const bodyOf = (buf) => new Response(buf);

test('swapAppImage: checked by SHA-256, swapped in one rename, the old file kept on a mismatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-upd-'));
  const app = path.join(dir, 'Taskdesk-x86_64.AppImage');
  fs.writeFileSync(app, 'old');
  const fresh = Buffer.from('new version');
  const want = crypto.createHash('sha256').update(fresh).digest('hex');
  const fetch = async () => bodyOf(fresh);
  await assert.rejects(swapAppImage({ fetch, url: 'u', want: 'f'.repeat(64), appImage: app }), /SHA-256 does not match/);
  assert.equal(fs.readFileSync(app, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['Taskdesk-x86_64.AppImage']); // no partial file left
  await assert.rejects(swapAppImage({ fetch, url: 'u', want, digest: 'e'.repeat(64), appImage: app }), /disagree/);
  await assert.rejects(swapAppImage({ fetch, url: 'u', want: null, appImage: app }), /no SHA-256/);
  const seen = [];
  const sized = async () => new Response(fresh, { headers: { 'content-length': String(fresh.length) } });
  await swapAppImage({ fetch: sized, url: 'u', want, digest: want, appImage: app, onProgress: (p) => seen.push(p) });
  assert.equal(fs.readFileSync(app, 'utf8'), 'new version');
  assert.deepEqual(seen, [{ received: fresh.length, total: fresh.length }]); // Update Now's progress bar
  if (process.platform !== 'win32') assert.equal(fs.statSync(app).mode & 0o777, 0o755); // Windows has no exec bits
});

test('setupLinux: the AppImage downloads and is ready; a .deb only hears of it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-upd-'));
  const app = path.join(dir, 'Taskdesk-x86_64.AppImage');
  fs.writeFileSync(app, 'old');
  const fresh = Buffer.from('v2');
  const sum = crypto.createHash('sha256').update(fresh).digest('hex');
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const debArch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const list = [lrel('desktop-edge', [`Taskdesk-${arch}.AppImage`, `taskdesk_${debArch}.deb`, 'SHA256SUMS'], { prerelease: true, body: '<!-- desktop: desktop-v0.3.1 -->' })];
  list[0].assets.forEach((a) => (a.digest = null));
  const net = {
    fetch: async (u) => {
      if (u === 'api') return new Response(JSON.stringify(list), { headers: { etag: 'e1' } });
      if (u.endsWith('SHA256SUMS')) return new Response(`${sum}  Taskdesk-${arch}.AppImage\n`);
      return bodyOf(fresh);
    },
  };
  const relaunched = [];
  const fakeApp = { getVersion: () => '0.3.0', relaunch: (o) => relaunched.push(o), exit: () => relaunched.push('exit') };
  const u = setupLinux({ app: fakeApp, net, shell: {}, kind: 'appimage', appImage: app, api: 'api', every: 0, channel: () => 'edge' });
  assert.equal(u.state(), 'idle');
  assert.equal(await u.now(), 'restarting');
  assert.equal(fs.readFileSync(app, 'utf8'), 'v2');
  assert.equal(relaunched[0].execPath, app);
  assert.equal(relaunched[1], 'exit');
  // The app's own restart (main.cjs: linux.cjs restartApp) wins over Electron's relaunch.
  fs.writeFileSync(app, 'old');
  const restarted = [];
  const own = setupLinux({ app: fakeApp, net, shell: {}, kind: 'appimage', appImage: app, api: 'api', every: 0, channel: () => 'edge', restart: () => restarted.push('restart') });
  assert.equal(await own.now(), 'restarting');
  assert.deepEqual(restarted, ['restart']);
  assert.equal(relaunched.length, 2, 'no relaunch + exit of its own');

  const opened = [];
  const told = [];
  const d = setupLinux({ app: fakeApp, net, shell: { openExternal: async (p) => opened.push(p) }, kind: 'deb', api: 'api', every: 0, channel: () => 'edge', notify: (v, p) => told.push([v, p]) });
  assert.equal(await d.check(), true);
  assert.equal(d.state(), 'available');
  await d.check();
  assert.deepEqual(told, [['0.3.1', 'https://example.com/desktop-edge']]); // told once per version
  assert.equal(await d.now(), 'notice');
  assert.deepEqual(opened, ['https://example.com/desktop-edge']);

  assert.equal(setupLinux({ app: fakeApp, net, shell: {}, kind: 'portable', every: 0 }).state(), 'off');
  assert.equal(setupLinux({ app: fakeApp, net, shell: {}, kind: 'appimage', appImage: path.join(dir, 'gone'), every: 0 }).state(), 'off');
});

test('setupLinux: a stalled AppImage download aborts, removes .part, clears busy and lets the next check succeed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-upd-stall-'));
  const app = path.join(dir, 'Taskdesk-x86_64.AppImage');
  fs.writeFileSync(app, 'old');
  const fresh = Buffer.from('v2-recovered');
  const sum = crypto.createHash('sha256').update(fresh).digest('hex');
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const list = [lrel('desktop-edge', [`Taskdesk-${arch}.AppImage`, 'SHA256SUMS'], { prerelease: true, body: '<!-- desktop: desktop-v0.3.1 -->' })];
  list[0].assets.forEach((a) => (a.digest = null));
  let attempts = 0;
  let onChunk;
  const chunkSeen = new Promise((r) => { onChunk = r; });
  const net = {
    fetch: async (u) => {
      if (u === 'api') return new Response(JSON.stringify(list), { headers: { etag: 'e1' } });
      if (u.endsWith('SHA256SUMS')) return new Response(`${sum}  Taskdesk-${arch}.AppImage\n`);
      attempts += 1;
      if (attempts === 1) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(Buffer.from('partial')));
          },
        }));
      }
      return bodyOf(fresh);
    },
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const restarted = [];
  const fakeApp = { getVersion: () => '0.3.0', relaunch: () => {}, exit: () => {} };
  const u = setupLinux({ app: fakeApp, net, shell: {}, kind: 'appimage', appImage: app, api: 'api', every: 0, channel: () => 'edge', onProgress: () => onChunk(), restart: () => restarted.push('restart') });

  const first = u.check();
  await chunkSeen;
  t.mock.timers.tick(60_000);
  assert.equal(await first, false);
  assert.equal(u.state(), 'error');
  assert.equal(fs.readFileSync(app, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['Taskdesk-x86_64.AppImage']);

  assert.equal(await u.now(), 'restarting');
  assert.equal(u.state(), 'ready');
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(app, 'utf8'), 'v2-recovered');
  assert.deepEqual(restarted, ['restart']);
});

test('pickMacRelease: the newest release with this architecture\'s Mac zip and feed', () => {
  const { pickMacRelease, macAssets } = require('./updater.cjs');
  const rel = (tag, names, extra = {}) => ({ tag_name: tag, assets: names.map((name) => ({ name, size: 7 })), ...extra });
  const both = (a) => [`Taskdesk-darwin-${a}.zip`, `RELEASES-darwin-${a}.json`];
  const releases = [
    rel('desktop-v0.4.0', ['RELEASES', 'Taskdesk-darwin-arm64.zip']), // no feed yet: still uploading
    rel('desktop-v0.3.2', [...both('arm64'), ...both('x64'), 'RELEASES.json', 'Taskdesk-darwin-universal.zip']),
    rel('desktop-v0.3.5', both('arm64'), { draft: true }),
    rel('desktop-v0.3.1', both('arm64')),
    rel('desktop-v0.3.3', both('x64')), // an Intel-only release is nothing for an Apple silicon app
    rel('v9.9.9', both('arm64')),
  ];
  assert.deepEqual(macAssets('arm64'), { zip: 'Taskdesk-darwin-arm64.zip', feed: 'RELEASES-darwin-arm64.json' });
  assert.deepEqual(macAssets('x64'), { zip: 'Taskdesk-darwin-x64.zip', feed: 'RELEASES-darwin-x64.json' });
  assert.deepEqual(pickMacRelease(releases, '0.3.0', 'acme/td', 'arm64'), { version: '0.3.2', shown: '0.3.2', feed: 'https://github.com/acme/td/releases/download/desktop-v0.3.2/RELEASES-darwin-arm64.json', size: 7 });
  assert.deepEqual(pickMacRelease(releases, '0.3.0', 'acme/td', 'x64'), { version: '0.3.3', shown: '0.3.3', feed: 'https://github.com/acme/td/releases/download/desktop-v0.3.3/RELEASES-darwin-x64.json', size: 7 });
  assert.equal(pickMacRelease(releases, '0.3.3', undefined, 'x64'), null);
  assert.equal(pickMacRelease(releases, '0.3.2', undefined, 'arm64'), null);
  assert.equal(pickMacRelease(null, '0.0.1'), null);
});

test('macFallbackChannel: an Intel app on edge reads beta, since edge builds carry only the Apple silicon app', () => {
  const { macFallbackChannel } = require('./updater.cjs');
  assert.equal(macFallbackChannel('edge', 'x64'), 'beta');
  assert.equal(macFallbackChannel('edge', 'arm64'), null);
  assert.equal(macFallbackChannel('beta', 'x64'), null);
  assert.equal(macFallbackChannel('stable', 'x64'), null);
});

test('setup (Mac): an Intel app on edge updates from the newest beta; edge first when it has a newer Intel app', async () => {
  const { EventEmitter } = require('node:events');
  const { setup } = require('./updater.cjs');
  const mac = (a) => [`Taskdesk-darwin-${a}.zip`, `RELEASES-darwin-${a}.json`];
  const edgeOnlyArm = { tag_name: 'desktop-edge', prerelease: true, body: '<!-- desktop: desktop-v0.6.420 -->', assets: mac('arm64').map((name) => ({ name, size: 10 })) };
  const beta = { tag_name: 'v0.6.3-beta.1', prerelease: true, body: 'Notes\n\n<!-- desktop: desktop-v0.6.410 -->', assets: [...mac('arm64'), ...mac('x64')].map((name) => ({ name, size: 10 })) };
  const run = async ({ arch, edge, current = '0.6.400' }) => {
    const feeds = [];
    const autoUpdater = Object.assign(new EventEmitter(), { setFeedURL: (o) => feeds.push(o.url), checkForUpdates: () => {}, quitAndInstall: () => {} });
    const app = { getVersion: () => current, getPath: () => os.tmpdir() };
    const net = { fetch: async (u) => ({ ok: true, status: 200, headers: new Headers(), json: async () => (u.endsWith('/releases/tags/desktop-edge') ? edge : [beta]) }) };
    const u = setup({ app, autoUpdater, net, repo: 'o/r', mac: true, arch, isInstalled: true, channel: async () => 'edge', firstAfter: null, every: null, log: () => {} });
    const state = await u.now();
    return { state, feeds };
  };
  // Intel on edge, edge without an Intel app: the beta's Intel feed.
  assert.deepEqual(await run({ arch: 'x64', edge: edgeOnlyArm }), { state: 'downloading', feeds: ['https://github.com/o/r/releases/download/v0.6.3-beta.1/RELEASES-darwin-x64.json'] });
  // Apple silicon on edge stays on edge.
  assert.deepEqual(await run({ arch: 'arm64', edge: edgeOnlyArm }), { state: 'downloading', feeds: ['https://github.com/o/r/releases/download/desktop-edge/RELEASES-darwin-arm64.json'] });
  // An edge build with its Intel app (run by hand with `intel`) wins over the older beta.
  const edgeBoth = { ...edgeOnlyArm, assets: [...mac('arm64'), ...mac('x64')].map((name) => ({ name, size: 10 })) };
  assert.deepEqual((await run({ arch: 'x64', edge: edgeBoth })).feeds, ['https://github.com/o/r/releases/download/desktop-edge/RELEASES-darwin-x64.json']);
  // Already at the beta's build: nothing newer anywhere.
  assert.equal((await run({ arch: 'x64', edge: edgeOnlyArm, current: '0.6.410' })).state, 'latest');
});

test('the universal bridge: the names apps of the earlier universal releases look for stay in the signing script until 2026-12-20', () => {
  const { MAC_ZIP, MAC_FEED } = require('./updater.cjs');
  assert.equal(MAC_ZIP, 'Taskdesk-darwin-universal.zip');
  assert.equal(MAC_FEED, 'RELEASES.json');
});

const { channelOf, updateChannel, setUpdateChannel, pointerTag, releaseSource } = require('./updater.cjs');

test('channelOf reads the service channel words, trunk is edge', () => {
  assert.equal(channelOf('stable\n'), 'stable');
  assert.equal(channelOf(' Beta '), 'beta');
  assert.equal(channelOf('edge'), 'edge');
  assert.equal(channelOf('trunk'), 'edge');
  assert.equal(channelOf('nightly'), null);
  assert.equal(channelOf(undefined), null);
});

test('updateChannel: env first, then the file, else stable, and it never writes the file', () => {
  const files = new Map();
  const fsx = {
    readFileSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); },
    writeFileSync: () => assert.fail('updateChannel writes nothing (#1203)'),
    mkdirSync: () => {},
  };
  assert.equal(updateChannel({ env: { TASKDESK_UPDATE_CHANNEL: 'beta' }, file: '/c', fsx }), 'beta');
  assert.equal(updateChannel({ env: {}, file: '/c', fsx }), 'stable');
  assert.equal(files.has('/c'), false);
  files.set('/c', 'edge\n');
  assert.equal(updateChannel({ env: {}, file: '/c', fsx }), 'edge');
  files.set('/c', 'garbage\n');
  assert.equal(updateChannel({ env: {}, file: '/c', fsx }), 'stable');
});

test('setUpdateChannel writes the channel file, only a real channel, and says what the app follows', () => {
  const files = new Map();
  const fsx = {
    readFileSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); },
    writeFileSync: (f, t) => files.set(f, t),
    mkdirSync: () => {},
  };
  assert.equal(setUpdateChannel('beta', { env: {}, file: '/c', fsx }), 'beta');
  assert.equal(files.get('/c'), 'beta\n');
  assert.equal(setUpdateChannel('trunk', { env: {}, file: '/c', fsx }), 'edge');
  assert.equal(setUpdateChannel('nightly', { env: {}, file: '/c', fsx }), null);
  assert.equal(files.get('/c'), 'edge\n', 'a wrong word changes nothing');
  // TASKDESK_UPDATE_CHANNEL still wins: the answer says what the app really follows
  assert.equal(setUpdateChannel('stable', { env: { TASKDESK_UPDATE_CHANNEL: 'edge' }, file: '/c', fsx }), 'edge');
  // a file that can not be written
  assert.equal(setUpdateChannel('beta', { env: {}, file: '/c', fsx: { ...fsx, writeFileSync: () => { throw new Error('EACCES'); } } }), null);
});

test('pointerTag reads the build a pointer release names', () => {
  assert.equal(pointerTag({ body: 'Stable: v0.3.1.\n<!-- desktop: desktop-v0.3.60 -->' }), 'desktop-v0.3.60');
  assert.equal(pointerTag({ body: 'desktop-v0.3.60' }), null);
  assert.equal(pointerTag(null), null);
});

/** A fake GitHub: url → JSON (404 when missing), counting requests and answering 304 to a known ETag. */
function fakeGitHub(routes) {
  const calls = [];
  const fetch = async (url, o) => {
    calls.push(url);
    if (!(url in routes)) return { ok: false, status: 404, headers: { get: () => null } };
    const etag = `"${url}"`;
    if (o?.headers?.['if-none-match'] === etag) return { ok: false, status: 304, headers: { get: () => etag } };
    return { ok: true, status: 200, headers: { get: () => etag }, json: async () => routes[url] };
  };
  return { fetch, calls };
}

test('releaseSource: edge takes desktop-edge, beta the betas and releases, stable the releases with a desktop build', async () => {
  const api = 'https://api.github.com/repos/o/r';
  const withBuild = (tag, v, extra = {}) => ({ tag_name: tag, body: `Notes.\n<!-- desktop: desktop-v${v} -->`, assets: [{ name: 'RELEASES' }], ...extra });
  const routes = {
    [`${api}/releases?per_page=100`]: [
      withBuild('v0.5.0-beta.2', '0.5.61', { prerelease: true }),
      { tag_name: 'v0.5.0-beta.1', prerelease: true, body: 'No desktop files (before the v… releases carried them).' },
      withBuild('v0.4.1', '0.4.70'),
      withBuild('v0.4.0', '0.4.60'),
      withBuild('desktop-beta', '0.5.61', { prerelease: true }), // a pointer: only the apps from before read it
      { tag_name: 'desktop-v0.5.62', assets: [{ name: 'RELEASES' }] }, // the bridge, for the apps from before
      { tag_name: 'v0.6.0-rc1', body: '<!-- desktop: desktop-v0.6.1 -->' }, // no channel's tag
    ],
    [`${api}/releases/tags/desktop-edge`]: withBuild('desktop-edge', '0.5.64', { prerelease: true }),
  };
  const gh = fakeGitHub(routes);
  const src = releaseSource({ fetch: gh.fetch, repo: 'o/r' });
  assert.deepEqual((await src('edge')).map((r) => r.tag_name), ['desktop-edge']);
  assert.deepEqual((await src('beta')).map((r) => r.tag_name), ['v0.5.0-beta.2', 'v0.4.1', 'v0.4.0']);
  assert.deepEqual((await src('stable')).map((r) => r.tag_name), ['v0.4.1', 'v0.4.0']);
  assert.equal(pickRelease(await src('edge'), '0.5.61', 'o/r').version, '0.5.64');
  assert.equal(pickRelease(await src('beta'), '0.5.0', 'o/r').version, '0.5.61');
  assert.deepEqual(pickRelease(await src('stable'), '0.4.62', 'o/r'), { version: '0.4.70', shown: '0.4.1 (build 70)', feed: 'https://github.com/o/r/releases/download/v0.4.1', size: 0 });
  assert.equal(pickRelease(await src('stable'), '0.5.61', 'o/r'), null, 'no channel goes back to an older build');
  assert.equal(await src.pointer('stable'), 'desktop-v0.4.70');
  assert.equal(await src.pointer('beta'), 'desktop-v0.5.61');
  // nothing yet: nothing to update to
  const none = releaseSource({ fetch: fakeGitHub({}).fetch, repo: 'o/r' });
  assert.deepEqual(await none('stable'), []);
  assert.deepEqual(await none('edge'), []);
  assert.equal(await none.pointer('beta'), null);
  // a stable promoted from an older commit sits on a later page of the list; the pointers of before until the first
  const many = Array.from({ length: 100 }, (_, i) => ({ tag_name: `desktop-v0.5.${300 - i}`, assets: [{ name: 'RELEASES' }] }));
  const paged = releaseSource({ fetch: fakeGitHub({
    [`${api}/releases?per_page=100`]: many,
    [`${api}/releases?per_page=100&page=2`]: [withBuild('v0.4.1', '0.4.70')],
    [`${api}/releases/tags/desktop-beta`]: { tag_name: 'desktop-beta', prerelease: true, body: '<!-- desktop: desktop-v0.5.163 -->' },
  }).fetch, repo: 'o/r' });
  assert.deepEqual((await paged('stable')).map((r) => r.tag_name), ['v0.4.1']);
  assert.equal(await paged.pointer('stable'), 'desktop-v0.4.70');
  assert.equal(await paged.pointer('beta'), 'desktop-v0.4.70', 'a stable counts for beta too');
  const before = releaseSource({ fetch: fakeGitHub({ [`${api}/releases/tags/desktop-beta`]: { tag_name: 'desktop-beta', prerelease: true, body: '<!-- desktop: desktop-v0.5.163 -->' } }).fetch, repo: 'o/r' });
  assert.equal(await before.pointer('beta'), 'desktop-v0.5.163', 'before the first beta with files: the pointer of before');
  assert.equal(await before.pointer('stable'), null);
});

test('releaseSource sends the ETag again and reuses the answer of a 304', async () => {
  const url = 'https://api.github.com/repos/o/r/releases/tags/desktop-edge';
  const gh = fakeGitHub({ [url]: { tag_name: 'desktop-edge', body: '<!-- desktop: desktop-v0.3.62 -->' } });
  const src = releaseSource({ fetch: gh.fetch, repo: 'o/r' });
  assert.equal((await src('edge')).length, 1);
  assert.equal((await src('edge')).length, 1, 'the 304 gives the cached release');
  assert.equal(gh.calls.length, 2);
});

test('releaseSource gives up on a fetch that never answers', async () => {
  const { releaseSource } = require('./updater.cjs');
  let sawSignal = false;
  // The fetch honors `signal` like net.fetch: the timeout ends the call, so the check's busy flag clears and the
  // next 5-minute tick asks again.
  const hung = (u, o) => {
    sawSignal = o?.signal instanceof AbortSignal;
    return new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(o.signal.reason)));
  };
  const src = releaseSource({ fetch: hung, repo: 'o/r', timeout: 10 });
  // AbortSignal.timeout's own timer does not keep the event loop alive (the app's ticks do); the test needs a holder.
  const hold = setInterval(() => {}, 25);
  try {
    await assert.rejects(src('stable'), /abort|Timeout/i);
  } finally {
    clearInterval(hold);
  }
  assert.equal(sawSignal, true);
});

test('releaseSource with a list of its own (the install checks): desktop-edge comes from that list', async () => {
  const src = releaseSource({ fetch: fakeGitHub({ local: [{ tag_name: 'desktop-edge', body: '<!-- desktop: desktop-v0.3.9 -->' }, { tag_name: 'v0.3.0' }] }).fetch, repo: 'o/r', list: 'local' });
  assert.deepEqual((await src('edge')).map((r) => r.tag_name), ['desktop-edge']);
});

test('buildOf: the build a release names, or a build release of its own; the bridge stays until LEGACY_UNTIL', () => {
  const { buildOf, LEGACY_UNTIL } = require('./updater.cjs');
  assert.deepEqual(buildOf({ tag_name: 'v0.5.0', body: '<!-- desktop: desktop-v0.5.70 -->' }), { version: '0.5.70', tag: 'desktop-v0.5.70' });
  assert.deepEqual(buildOf({ tag_name: 'desktop-v0.5.62' }), { version: '0.5.62', tag: 'desktop-v0.5.62' });
  assert.equal(buildOf({ tag_name: 'desktop-v0.5.62', prerelease: true }), null);
  assert.equal(buildOf({ tag_name: 'v0.5.0', body: '<!-- desktop: desktop-v0.5.70 -->', draft: true }), null);
  assert.equal(buildOf({ tag_name: 'v0.5.0-beta.1', body: 'no files' }), null);
  assert.match(LEGACY_UNTIL, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(LEGACY_UNTIL >= '2027-03-13', 'apps from before keep updating for at least three months');
});

test('startChannel: a fresh install starts on the channel of its own build', () => {
  const { startChannel } = require('./updater.cjs');
  assert.equal(startChannel('0.3.60', '0.3.60', '0.3.64'), 'stable', 'the Stable download');
  assert.equal(startChannel('0.3.59', '0.3.60', '0.3.64'), 'stable', 'an older build');
  assert.equal(startChannel('0.3.64', '0.3.60', '0.3.64'), 'beta', 'the Beta download');
  assert.equal(startChannel('0.3.66', '0.3.60', '0.3.64'), 'edge', 'a build from the releases list');
  assert.equal(startChannel('0.3.66', null, null), 'stable', 'no stable yet');
  assert.equal(startChannel('0.3.66', '0.3.60', null), 'edge');
});

test('firstChannel: env and an existing file win; a missing file gets the build channel, offline nothing', async () => {
  const { firstChannel } = require('./updater.cjs');
  const files = new Map();
  const fsx = {
    readFileSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); },
    writeFileSync: (f, t) => files.set(f, t),
    mkdirSync: () => {},
  };
  const pointer = async (n) => (n === 'stable' ? 'desktop-v0.3.60' : 'desktop-v0.3.64');
  assert.equal(await firstChannel({ env: { TASKDESK_UPDATE_CHANNEL: 'edge' }, file: '/c', fsx, pointer, current: '0.3.64' }), 'edge');
  assert.equal(files.has('/c'), false);
  const offline = async () => { throw new Error('offline'); };
  assert.equal(await firstChannel({ env: {}, file: '/c', fsx, pointer: offline, current: '0.3.64' }), 'stable');
  assert.equal(files.has('/c'), false, 'offline: asks again next time');
  assert.equal(await firstChannel({ env: {}, file: '/c', fsx, pointer, current: '0.3.64' }), 'beta');
  assert.equal(files.get('/c'), 'beta\n');
  assert.equal(await firstChannel({ env: {}, file: '/c', fsx, pointer, current: '0.3.70' }), 'beta', 'the file stays');
  files.set('/c', 'garbage\n');
  assert.equal(await firstChannel({ env: {}, file: '/c', fsx, pointer, current: '0.3.64' }), 'stable');
  assert.equal(files.get('/c'), 'garbage\n');
});

test('ownChannel: a new beta install hands on beta before its first update check, writes nothing (#1104)', async () => {
  const { ownChannel } = require('./updater.cjs');
  const files = new Map();
  const fsx = {
    readFileSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); },
    writeFileSync: () => assert.fail('nothing written'),
    mkdirSync: () => {},
  };
  let asked = 0;
  const pointer = async (n) => (asked++, n === 'stable' ? 'desktop-v0.3.60' : 'desktop-v0.3.64');
  const own = ownChannel({ env: {}, file: '/c', fsx, pointer, current: '0.3.64' });
  assert.equal(own.now(), 'stable', 'not asked yet');
  assert.equal(await own.get(), 'beta', 'the Beta download, no channel file');
  assert.equal(own.now(), 'beta');
  assert.equal(await own.get(), 'beta');
  assert.equal(asked, 2, 'the pointers once');
  files.set('/c', 'edge\n');
  assert.equal(own.now(), 'edge', 'the file (Settings › Maintenance, the update check) wins');
  assert.equal(ownChannel({ env: { TASKDESK_UPDATE_CHANNEL: 'stable' }, file: '/c', fsx, pointer, current: '0.3.64' }).now(), 'stable');
  // Offline: stable for now, asked again next time.
  let up = false;
  const flaky = async (n) => { if (!up) throw new Error('offline'); return pointer(n); };
  const later = ownChannel({ env: {}, file: '/none', fsx, pointer: flaky, current: '0.3.64' });
  assert.equal(await later.get(), 'stable');
  up = true;
  assert.equal(await later.get(), 'beta');
  // A pointer that never answers: get() gives up after `wait`.
  const hung = ownChannel({ env: {}, file: '/none', fsx, pointer: () => new Promise(() => {}), current: '0.3.64', wait: 20 });
  assert.equal(await hung.get(), 'stable');
});

test('a release shows the name a person reads: the Dreamshift version and the build, not the updaters\' number', () => {
  const { shownOf, pickRelease } = require('./updater.cjs');
  assert.equal(shownOf({ name: 'Dreamshift desktop 0.3.3 (build 195)' }, '0.3.195'), '0.3.3 (build 195)');
  assert.equal(shownOf({ name: 'Dreamshift desktop 0.3.94' }, '0.3.94'), '0.3.94'); // a release from before #1008
  assert.equal(shownOf({ name: 'something else' }, '0.3.95'), '0.3.95');
  assert.equal(shownOf(null, '0.3.95'), '0.3.95');
  // The order stays the technical version's: desktop-v0.3.195 (shown 0.3.3) is newer than an install at 0.3.94.
  const list = [rel('desktop-v0.3.195', { name: 'Dreamshift desktop 0.3.3 (build 195)' }), rel('desktop-v0.3.94', { name: 'Dreamshift desktop 0.3.94' })];
  const p = pickRelease(list, '0.3.94', 'o/r');
  assert.equal(p.version, '0.3.195');
  assert.equal(p.shown, '0.3.3 (build 195)');
  // A beta or a release names its own version and the build; the rolling edge release its title.
  assert.equal(shownOf({ tag_name: 'v0.5.0-beta.2' }, '0.5.210'), '0.5.0-beta.2 (build 210)');
  assert.equal(shownOf({ tag_name: 'v0.5.0' }, '0.5.210'), '0.5.0 (build 210)');
  assert.equal(shownOf({ tag_name: 'desktop-edge', name: 'Dreamshift edge 0.5.0 (build 212)' }, '0.5.212'), '0.5.0 (build 212)');
});

test('reading the channel at start writes nothing, so a new Beta install still starts on beta (#1099)', async () => {
  const { ownChannel, firstChannel } = require('./updater.cjs');
  const mem = () => {
    const files = new Map();
    return {
      files,
      readFileSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); },
      writeFileSync: (f, t) => void files.set(f, t),
      mkdirSync: () => {},
    };
  };
  const pointer = async (n) => (n === 'stable' ? 'desktop-v0.3.60' : 'desktop-v0.3.64');
  const fresh = { env: {}, file: '/c', pointer, current: '0.3.64' };
  // What the app does now: the start-up read (ownChannel) and then the first update check.
  const fsx = mem();
  assert.equal(await ownChannel({ ...fresh, fsx }).get(), 'beta');
  assert.equal(fsx.files.has('/c'), false, 'the read writes no file');
  assert.equal(await firstChannel({ ...fresh, fsx }), 'beta');
  assert.equal(fsx.files.get('/c'), 'beta\n');
  // Why it must not write: a stable file before the first check keeps the Beta install on stable for good.
  const before = mem();
  before.writeFileSync('/c', 'stable\n'); // what the start-up read did before (updateChannel with write)
  assert.equal(await firstChannel({ ...fresh, fsx: before }), 'stable');
});

test("main.cjs answers ipc 'update:channel' with ownChannel, which writes nothing", () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, 'main.cjs'), 'utf8');
  const line = src.split('\n').find((l) => l.includes("ipcMain.handle('update:channel'"));
  assert.ok(line, "no ipc 'update:channel' handler");
  assert.match(line, /ownChannel\.get\(\)/);
  assert.doesNotMatch(line, /write: true/);
});

test('ownChannel.get() reflects an external edit to the channel file without restarting (#1347)', async () => {
  const { ownChannel } = require('./updater.cjs');
  const files = new Map([['/c', 'beta\n']]);
  const fsx = {
    readFileSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); },
    writeFileSync: () => assert.fail('nothing written'),
    mkdirSync: () => {},
  };
  const own = ownChannel({ env: {}, file: '/c', fsx, pointer: async () => assert.fail('no network needed'), current: '0.4.124' });
  assert.equal(await own.get(), 'beta');
  files.set('/c', '\uFEFFedge\r\n');
  assert.equal(await own.get(), 'edge');
});

test('hotfix desktop builds: a release/X.Y release is a lower build, so apps on the next minor never take it', async () => {
  const { isHotfixRelease, pickRelease } = require('./updater.cjs');
  assert.equal(isHotfixRelease({ body: 'Branch: release/0.4\n<!-- release-branch: release/0.4 -->' }), true);
  assert.equal(isHotfixRelease({ body: 'Built from master.' }), false);
  const api = 'https://api.github.com/repos/o/r';
  const src = releaseSource({
    fetch: fakeGitHub({
      [`${api}/releases?per_page=100`]: [
        { tag_name: 'v0.4.1', body: '<!-- desktop: desktop-v0.4.215 -->', assets: [{ name: 'RELEASES' }] },
        { tag_name: 'v0.5.0', body: '<!-- desktop: desktop-v0.5.200 -->', assets: [{ name: 'RELEASES' }] },
      ],
    }).fetch,
    repo: 'o/r',
  });
  assert.equal(pickRelease(await src('stable'), '0.4.190', 'o/r').version, '0.5.200');
  assert.equal(pickRelease(await src('stable'), '0.5.200', 'o/r'), null);
});

test('wantsUpdateNow: TaskdeskSetup.exe over an installed app passes --update-now', () => {
  assert.equal(wantsUpdateNow(['Taskdesk.exe', '--update-now']), true);
  assert.equal(wantsUpdateNow(['Taskdesk.exe', '--squirrel-install', '1.0.0']), false);
  assert.equal(wantsUpdateNow(undefined), false);
});

test('uninstallCleanup: the install folder goes after Update.exe ended; settings only when the person says so', () => {
  const exe = path.join('C:', 'Users', 'a', 'AppData', 'Local', 'taskdesk', 'app-1.0.0', 'Taskdesk.exe');
  const settings = path.join('C:', 'Users', 'a', 'AppData', 'Roaming', 'Taskdesk');
  const h = windowsHomeFiles(path.join('C:', 'Users', 'a'));
  const c = uninstallCleanup({ execPath: exe, exists: () => true, settings, homeFiles: h.files, homeDir: h.dir, parentPid: 42 });
  assert.equal(c.root, path.dirname(updateExe(exe)));
  assert.equal(path.basename(c.root), 'taskdesk');
  assert.equal(c.file, 'powershell.exe');
  // a launcher starts the script file through Start-Process. It goes in as plain text: McAfee stops an encoded
  // PowerShell that starts another hidden encoded one (RealProtect.DecodedPowershell, Node: spawn UNKNOWN), so the
  // uninstall neither asked nor cleaned up. Nothing in it needs quoting on the command line: no path, no double quote.
  assert.deepEqual(c.args, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', c.launcher]);
  const launcher = c.args.at(-1);
  assert.doesNotMatch(launcher, /"/);
  assert.ok(!launcher.includes(c.root) && !launcher.includes(c.scriptPath));
  assert.match(launcher, /Start-Process -FilePath powershell\.exe -WindowStyle Hidden/);
  // the launcher reads Update.exe's command line while it still runs; the script only reads the answer
  assert.match(launcher, /ProcessId=42/);
  assert.match(launcher, /TASKDESK_UNINSTALL_SILENT = '0'/);
  assert.ok(launcher.indexOf('Get-CimInstance') < launcher.indexOf('Start-Process'));
  const inner = Buffer.from(/'-EncodedCommand','([^']+)'/.exec(launcher)[1], 'base64').toString('utf16le');
  assert.equal(inner, `& ([scriptblock]::Create([IO.File]::ReadAllText('${c.scriptPath}')))`);
  assert.equal(path.basename(c.scriptPath), 'taskdesk-uninstall.ps1');
  const s = c.script;
  assert.ok(s.includes(`$r = '${c.root}'`));
  assert.match(s, /Get-Process -Name Update/);
  // it leaves the install folder before anything else (Windows keeps a process's working folder)
  assert.ok(s.startsWith('Set-Location -LiteralPath $env:TEMP'));
  // the question: keep is the default button; a silent uninstall (-s, winget) asks nothing
  assert.match(s, /'YesNo', 'Question', 'Button2'/);
  assert.match(s, /\$silent = \(\$env:TASKDESK_UNINSTALL_SILENT -ne '0'\)/);
  assert.doesNotMatch(s, /Get-CimInstance/);
  assert.match(s, /if \(-not \$silent\)/);
  assert.match(s, /Sollen auch deine Einstellungen gelöscht werden\?/);
  // the settings only inside if ($wipe), the install folder always
  const wipe = s.slice(s.indexOf('if ($wipe)'));
  assert.ok(wipe.includes(settings) && !s.slice(0, s.indexOf('if ($wipe)')).includes(settings));
  for (const f of h.files) assert.ok(wipe.includes(f));
  assert.ok(s.slice(0, s.indexOf('if ($wipe)')).includes('Remove-Item -LiteralPath $r'));
  // without a settings folder: no question at all
  assert.doesNotMatch(uninstallCleanup({ execPath: exe, exists: () => true }).script, /MessageBox|\$wipe = \(/);
  // not Squirrel's folder, or no Update.exe there: nothing
  assert.equal(uninstallCleanup({ execPath: path.join('C:', 'Program Files', 'Other', 'app-1.0.0', 'Taskdesk.exe'), exists: () => true }), null);
  assert.equal(uninstallCleanup({ execPath: exe, exists: () => false }), null);
  // a quote in a path cannot end the PowerShell string
  const odd = path.join('C:', "O'Neil", 'taskdesk', 'app-1.0.0', 'Taskdesk.exe');
  assert.ok(uninstallCleanup({ execPath: odd, exists: () => true }).script.includes("O''Neil"));
  assert.doesNotMatch(uninstallCleanup({ execPath: odd, exists: () => true }).launcher, /Neil|"/);
});

// updater.cjs as Squirrel's uninstall hook runs it: Update.exe faked (it ends at once), the hook's log in a temp
// folder.
async function uninstallHook(app) {
  const { EventEmitter } = require('node:events');
  const os = require('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-uninstall-'));
  const spawn = () => {
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  const file = path.join(__dirname, 'updater.cjs');
  const mod = { exports: {} };
  const fakes = { 'node:child_process': { spawn }, 'node:os': { ...os, tmpdir: () => tmp } };
  const own = (id) => fakes[id] || require(id);
  const params = ['require', 'module', 'exports', '__dirname', '__filename'];
  compileFunction(fs.readFileSync(file, 'utf8'), params)(own, mod, mod.exports, __dirname, file);
  const quit = new Promise((resolve) => (app.quit = resolve));
  app.getPath = () => path.join(tmp, 'userData');
  assert.equal(mod.exports.handleSquirrelEvent(app, ['Taskdesk.exe', '--squirrel-uninstall']), true);
  await quit;
  const log = fs.readFileSync(path.join(tmp, 'taskdesk-uninstall-hook.log'), 'utf8');
  fs.rmSync(tmp, { recursive: true, force: true });
  return log;
}

test('the uninstall hook takes the taskdesk:// handler back, like the sign-in entry', async () => {
  // Left behind, HKCU\Software\Classes\taskdesk named the deleted app-<version>\Taskdesk.exe: a taskdesk:// link
  // then got "Application not found" from Windows.
  const calls = [];
  const app = {
    setLoginItemSettings: (s) => calls.push(['sign-in', s.openAtLogin]),
    removeAsDefaultProtocolClient: (scheme) => (calls.push(['link', scheme]), true),
  };
  const log = await uninstallHook(app);
  assert.deepEqual(calls, [['sign-in', false], ['link', 'taskdesk'], ['link', 'dreamshift']]);
  assert.match(log, /taskdesk:\/\/ handler removed: true/);
  assert.match(log, /dreamshift:\/\/ handler removed: true/);
  // It fails: written down, and the uninstall goes on (the app still quits).
  const failing = await uninstallHook({
    setLoginItemSettings: () => {},
    removeAsDefaultProtocolClient: () => {
      throw new Error('registry busy');
    },
  });
  assert.match(failing, /taskdesk:\/\/ handler not removed: registry busy/);
});

test('setup: a failed Update Now does not force-restart on a later background download', async () => {
  const { EventEmitter } = require('node:events');
  const { until } = require('../server/testuntil.ts');
  const { setup } = require('./updater.cjs');
  const rel = {
    tag_name: 'desktop-edge',
    body: '<!-- desktop: desktop-v0.4.2 -->',
    assets: ['RELEASES', 'RELEASES-darwin-arm64.json', 'Taskdesk-darwin-arm64.zip', 'RELEASES-darwin-x64.json', 'Taskdesk-darwin-x64.zip'].map((name) => ({ name, size: 10 })),
  };
  const make = (current = '0.4.1', gate = null) => {
    let installs = 0;
    const autoUpdater = Object.assign(new EventEmitter(), {
      setFeedURL: () => {},
      checkForUpdates: () => {},
      quitAndInstall: () => { installs++; },
    });
    const app = { getVersion: () => current, getPath: () => os.tmpdir() };
    const net = {
      fetch: async (u) => (await gate, { ok: true, status: 200, headers: new Headers(), json: async () => (u.endsWith('/releases/tags/desktop-edge') ? rel : [rel]) }),
    };
    const u = setup({ app, autoUpdater, net, repo: 'o/r', isInstalled: true, channel: async () => 'edge', firstAfter: gate ? 0 : null, every: null, log: () => {} });
    return { u, autoUpdater, installs: () => installs };
  };

  // Download error after Update Now clears installWhenReady so a later background download stays ready without restarting.
  const a = make();
  assert.equal(await a.u.now(), 'downloading');
  a.autoUpdater.emit('error', new Error('network down'));
  assert.equal(a.u.state(), 'error');
  a.autoUpdater.emit('update-downloaded');
  assert.equal(a.u.state(), 'ready');
  assert.equal(a.installs(), 0);

  // update-not-available after Update Now also clears installWhenReady.
  const b = make();
  assert.equal(await b.u.now(), 'downloading');
  b.autoUpdater.emit('update-not-available');
  assert.equal(b.u.state(), 'latest');
  b.autoUpdater.emit('update-downloaded');
  assert.equal(b.installs(), 0);

  // Update Now while a background check runs that then finds nothing newer: that request ends with the check (#3120).
  let open;
  const d = make('0.4.2', new Promise((r) => (open = r)));
  await until('background check waiting on GitHub', () => d.u.state() === 'checking');
  assert.equal(await d.u.now(), 'downloading');
  open();
  await until('background check ends latest', () => d.u.state() === 'latest');
  d.autoUpdater.emit('update-downloaded');
  assert.equal(d.installs(), 0);

  // A successful Update Now still restarts once, then clears installWhenReady.
  const c = make();
  assert.equal(await c.u.now(), 'downloading');
  c.autoUpdater.emit('update-downloaded');
  assert.equal(c.installs(), 1);
  c.autoUpdater.emit('update-downloaded');
  assert.equal(c.installs(), 1);
});

test('windowsHomeFiles: the Dreamshift folder once moved, and the old name as the junction to take away last', () => {
  const os = require('node:os');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-win-')));
  fs.mkdirSync(path.join(home, '.taskdesk'));
  assert.deepEqual(windowsHomeFiles(home).dir, path.join(home, '.taskdesk'));
  assert.equal(windowsHomeFiles(home).link, null);
  fs.renameSync(path.join(home, '.taskdesk'), path.join(home, '.dreamshift'));
  fs.symlinkSync('.dreamshift', path.join(home, '.taskdesk'));
  const h = windowsHomeFiles(home);
  assert.equal(h.dir, path.join(home, '.dreamshift'));
  assert.equal(h.link, path.join(home, '.taskdesk'));
  assert.ok(h.files.every((f) => f.startsWith(h.dir)));
  const exe = path.join('C:', 'Users', 'a', 'AppData', 'Local', 'taskdesk', 'app-1.0.0', 'Taskdesk.exe');
  const c = uninstallCleanup({ execPath: exe, exists: () => true, settings: 'S', homeFiles: h.files, homeDir: h.dir, homeLink: h.link, parentPid: 1 });
  const lines = c.script.split('\n');
  const junction = lines.findIndex((l) => l.includes("LinkType -eq 'Junction'"));
  assert.ok(junction > lines.findIndex((l) => l.includes('Get-ChildItem')), 'the junction goes after its folder');
  assert.match(lines[junction], /\[IO\.Directory\]::Delete/);
  assert.doesNotMatch(lines[junction], /-Recurse/);
  fs.rmSync(home, { recursive: true });
});

test('refreshInstalledIcon: an install from before the rename gets Dreamshift.ico as its Installed apps icon (#5202)', () => {
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-icon-'));
  try {
    const install = path.join(root, 'taskdesk');
    const exe = path.join(install, 'app-0.6.328', 'Taskdesk.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(path.join(install, 'Update.exe'), '');
    const icon = path.join(root, 'Dreamshift.ico');
    fs.writeFileSync(icon, 'dreamshift');
    const target = path.join(install, 'app.ico');
    fs.writeFileSync(target, 'taskdesk ring');
    const named = [];
    const reg = (p) => named.push(p);
    assert.equal(refreshInstalledIcon(icon, { execPath: exe, reg }), true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'dreamshift');
    // Already the same: nothing is written again.
    assert.equal(refreshInstalledIcon(icon, { execPath: exe, reg }), false);
    // The Uninstall key is asked to name app.ico on every start of the install, also when the file was right.
    assert.deepEqual(named, [target, target]);
    // No temp file is left behind.
    assert.deepEqual(fs.readdirSync(install).sort(), ['Update.exe', 'app-0.6.328', 'app.ico']);
    // The zip (no Update.exe next to it) has no Installed apps entry: nothing is written.
    const zipExe = path.join(root, 'zip', 'app-0.6.328', 'Taskdesk.exe');
    fs.mkdirSync(path.dirname(zipExe), { recursive: true });
    assert.equal(refreshInstalledIcon(icon, { execPath: zipExe, reg }), false);
    assert.equal(fs.existsSync(path.join(root, 'zip', 'app.ico')), false);
    assert.equal(named.length, 2);
    // A missing icon file never throws.
    assert.equal(refreshInstalledIcon(path.join(root, 'nope.ico'), { execPath: exe, reg }), false);
    // A reg.exe that throws never stops the start either.
    assert.equal(refreshInstalledIcon(icon, { execPath: exe, reg: () => { throw new Error('no reg.exe'); } }), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('regDisplayIcon: a fresh install whose first start wrote app.ico before Squirrel still gets its Installed apps icon', () => {
  const calls = [];
  const fake = (has) => (cmd, args, opts, cb) => {
    calls.push([cmd, ...args]);
    assert.equal(opts.windowsHide, true);
    cb(args[0] === 'query' && !has ? new Error('ERROR: The system was unable to find the specified registry key or value.') : null);
  };
  const ico = 'C:\\Users\\alex\\AppData\\Local\\taskdesk\\app.ico';
  // Squirrel skipped DisplayIcon: it is added.
  regDisplayIcon(ico, fake(false));
  assert.deepEqual(calls, [
    ['reg', 'query', UNINSTALL_KEY, '/v', 'DisplayIcon'],
    ['reg', 'add', UNINSTALL_KEY, '/v', 'DisplayIcon', '/t', 'REG_SZ', '/d', ico, '/f'],
  ]);
  // The key already names one: it is left alone.
  calls.length = 0;
  regDisplayIcon(ico, fake(true));
  assert.deepEqual(calls, [['reg', 'query', UNINSTALL_KEY, '/v', 'DisplayIcon']]);
  // Squirrel's id, never the product name.
  assert.match(UNINSTALL_KEY, /\\Uninstall\\taskdesk$/);
});
