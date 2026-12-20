#!/usr/bin/env node
// Builds the Dreamshift desktop app from the Electron of node_modules: Electron's own files, its executable renamed to
// Taskdesk (on Windows with our icon and version info, rcedit), our electron/ files as its app. The macOS and Linux
// apps also carry the Dreamshift service (scripts/desktop-service.mjs: server, web UI, kit, node_modules and a Node of
// their own in resources/service) and start it themselves when no server is set (electron/localservice.cjs), so the
// app is all a person needs. The Windows app stays a window on a Dreamshift server (start page, `--server=https://…`).
// The installer (Windows) installs it per person and keeps it up to date (electron/updater.cjs); on Linux the AppImage
// does the same, next to a .deb and an .rpm (scripts/desktop-linux.mjs); on macOS Squirrel.Mac (the signed release).
//
//   node scripts/build-desktop.mjs [--out dist-desktop] [--version X.Y.Z] [--smoke] [--zip] [--installer]
//   node scripts/build-desktop.mjs [--out dist-desktop] [--version X.Y.Z] [--smoke] [--zip] --linux
//   node scripts/build-desktop.mjs [--out dist-desktop] [--version X.Y.Z] [--smoke] [--zip] [--installer] --mac
//   node scripts/build-desktop.mjs --fingerprint
//
// Run it on the platform it builds for (pnpm installs that platform's Electron). --version sets the app's technical
// version, the one the updaters compare (default: package.json's); --build N the build number the app shows next to
// the Taskdesk version: "0.3.3 (build 195)" (electron/appversion.cjs; docs/RELEASING.md, "Version names"). --zip packs the folder (Taskdesk-<platform>-<arch>.zip, with the tar of Windows 10+, zip
// on Linux, ditto on macOS). --smoke starts the built app once (TASKDESK_SMOKE=1: it draws its first page and quits)
// and fails when it did not; an app with the service starts it (a fresh home, a free port) and waits for its page.
// --installer (Windows) makes the Squirrel installer in <out>/installer: TaskdeskSetup.exe, and the RELEASES file and
// full .nupkg the updates come from (.github/workflows/desktop-release.yml publishes them).
// Code signing (Windows, scripts/windows-sign.mjs): with Azure Artifact Signing (AZURE_SIGNING_*) or a .pfx
// (WINDOWS_CERT_FILE, WINDOWS_CERT_PASSWORD) every .exe and .dll of the app, Squirrel's own and TaskdeskSetup.exe are
// signed (signtool, timestamped); without them it is unsigned and SmartScreen warns on the first start.
// The Dreamshift network's helper (electron/mesh.cjs, mesh/cmd/taskdesk-net) is built with Go next to the app's files;
// --require-net fails without Go (the release and CI do), else a build without Go only has no invite links.
// --linux (Linux): Taskdesk-<arch>.AppImage, taskdesk_<arch>.deb (the package dreamshift), taskdesk-transitional_<arch>.deb
// (until 2027-03-31), taskdesk-<arch>.rpm (when rpmbuild is installed)
// and SHA256SUMS-linux in <out>; --smoke then also starts the AppImage once.
// --mac (macOS, scripts/desktop-mac.mjs): <out>/Taskdesk-darwin-<arch>/Taskdesk.app, ad hoc signed, for one
// architecture: --mac-arch arm64 | x64 (default: this Mac's own) or universal (both in one app, twice the size: only
// the bridge for installed apps of the earlier universal releases); --installer adds an unsigned
// <out>/Taskdesk-<arch>.dmg to try it. The release builds arm64 and x64 and signs and notarizes each app with
// scripts/mac-sign.mjs (electron/entitlements.mac.plist), which makes its own dmg, zip and feed from it.
// (./scripts/install.sh still builds the Mac app of a checkout, without the service: that Mac runs its own copy.)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createSigner, peFiles } from './windows-sign.mjs';
import { buildSetup } from './windows-setup.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const platform = process.platform;
const MAC_BUILD = args.includes('--mac');
if (!args.includes('--fingerprint') && (platform === 'darwin') !== MAC_BUILD) {
  console.error(MAC_BUILD ? 'The Mac app is built on a Mac.' : 'On a Mac: --mac (the app with the service), or ./scripts/install.sh (this checkout\'s app).');
  process.exit(1);
}
const exeName = platform === 'win32' ? 'Taskdesk.exe' : 'taskdesk';
const electronExe = platform === 'win32' ? 'electron.exe' : 'electron';
const outRoot = path.resolve(root, opt('--out') || 'dist-desktop');
const name = `Taskdesk-${platform}-${process.arch}`;
const out = path.join(outRoot, name);

const electronDir = path.dirname(require.resolve('electron/package.json'));

// --fingerprint: one hash of what the app is made of (its electron/ files, icons, the build scripts, the packages'
// repository files in deploy/linux, the service it carries (server, web, kit, the lockfile, the pinned Node), the Mac's
// Swift helpers and entitlements, Electron's version).
// The release workflow publishes a new version only when it differs from the newest release's.
if (args.includes('--fingerprint')) {
  const { createHash } = await import('node:crypto');
  const h = createHash('sha256');
  const files = [
    ...fs.readdirSync(path.join(root, 'electron')).filter((f) => !/\.test\.cjs$/.test(f) && /\.(cjs|html)$/.test(f)).sort().map((f) => `electron/${f}`),
    'assets/Taskdesk.ico',
    'assets/Taskdesk.png',
    'assets/Taskdesk.icns',
    'assets/Dreamshift.ico',
    'assets/Dreamshift.png',
    'assets/Dreamshift.icns',
    'scripts/build-desktop.mjs',
    'scripts/desktop-linux.mjs',
    'scripts/desktop-mac.mjs',
    'scripts/desktop-service.mjs',
    'electron/entitlements.mac.plist',
    // The disk image: its window's art and how mac-sign.mjs lays it out.
    'assets/dmg/background.png',
    'assets/dmg/background@2x.png',
    'scripts/mac-sign.mjs',
    'scripts/dmg-volume-icon.swift',
    'scripts/dmg-requirements.txt',
    ...fs.readdirSync(path.join(root, 'native')).filter((f) => f.endsWith('.swift')).sort().map((f) => `native/${f}`),
    // What the .deb/.rpm carry of our package repository.
    ...fs.readdirSync(path.join(root, 'deploy', 'linux')).sort().map((f) => `deploy/linux/${f}`),
    'scripts/windows-sign.mjs',
    // The Windows download's starter around Squirrel's setup.
    'scripts/windows-setup.mjs',
    'scripts/windows-setup/TaskdeskSetup.cs',
    'assets/windows-install.gif',
    // The Dreamshift network's helper (Go), built into the app.
    ...meshSources(),
    // The service the macOS and Linux apps carry.
    ...(await import('./desktop-service.mjs')).fingerprintFiles(root),
  ];
  for (const f of files) h.update(`${f}\0`).update(fs.readFileSync(path.join(root, f))).update('\0');
  h.update(`electron@${JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version}`);
  console.log(h.digest('hex').slice(0, 16));
  process.exit(0);
}
/** The Go files the helper is built from (its module, the client package and the command, its build tags), sorted. */
function meshSources() {
  const out = ['mesh/go.mod', 'mesh/go.sum', 'mesh/cmd/taskdesk-net/build-tags'];
  for (const d of ['mesh/meshclient', 'mesh/cmd/taskdesk-net']) {
    for (const f of fs.readdirSync(path.join(root, d)).sort()) if (f.endsWith('.go') && !f.endsWith('_test.go')) out.push(`${d}/${f}`);
  }
  return out;
}

/**
 * Build taskdesk-net for this platform and `arch` into `dir` (Go from PATH or GO); false when there is no Go. With the
 * tags of mesh/cmd/taskdesk-net/build-tags: no socket beyond loopback, so Windows' firewall never asks about it (#1165).
 */
function buildNet(dir, arch = process.arch) {
  const go = process.env.GO || 'go';
  if (spawnSync(go, ['version'], { stdio: 'ignore' }).status !== 0) return false;
  const bin = path.join(dir, platform === 'win32' ? 'taskdesk-net.exe' : 'taskdesk-net');
  const tags = fs.readFileSync(path.join(root, 'mesh', 'cmd', 'taskdesk-net', 'build-tags'), 'utf8').trim();
  const r = spawnSync(go, ['build', '-trimpath', '-tags', tags, '-ldflags=-s -w', '-o', bin, './cmd/taskdesk-net'], {
    cwd: path.join(root, 'mesh'),
    stdio: 'inherit',
    env: { ...process.env, CGO_ENABLED: '0', GOOS: platform === 'win32' ? 'windows' : platform, GOARCH: arch === 'x64' ? 'amd64' : arch },
  });
  if (r.status !== 0 || !fs.existsSync(bin)) throw new Error('Building the Dreamshift network helper failed.');
  return true;
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = opt('--version') || pkg.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`--version must be X.Y.Z (got ${version}).`);
  process.exit(1);
}
const electronVersion = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version;
// What the app shows a person (About, Settings): package.json's version, the same on every platform, and the build.
const build = opt('--build') ?? null;
if (build !== null && !/^\d+$/.test(build)) {
  console.error(`--build must be a number (got ${build}).`);
  process.exit(1);
}
const shown = { version: pkg.version, ...(build !== null ? { build: Number(build) } : {}) };

/** Our app into `app` (Electron's resources/app): every file of electron/ except tests (as in install.sh), the icons, and a package.json that names it. */
function copyApp(app) {
  fs.mkdirSync(path.join(app, 'electron'), { recursive: true });
  for (const f of fs.readdirSync(path.join(root, 'electron'))) {
    if (/\.test\.cjs$/.test(f) || !/\.(cjs|html)$/.test(f)) continue;
    fs.copyFileSync(path.join(root, 'electron', f), path.join(app, 'electron', f));
  }
  fs.mkdirSync(path.join(app, 'assets'), { recursive: true });
  for (const f of ['Taskdesk.ico', 'Taskdesk.png', 'Dreamshift.ico', 'Dreamshift.png']) fs.copyFileSync(path.join(root, 'assets', f), path.join(app, 'assets', f));
  fs.writeFileSync(
    path.join(app, 'package.json'),
    // desktopName: the Linux desktop entry the window belongs to (electron/linux.cjs).
    // taskdesk: the version and build a person sees (electron/appversion.cjs); `version` stays the updaters' number.
    `${JSON.stringify({ name: 'taskdesk', productName: 'Taskdesk', version, description: 'Dreamshift', author: 'Dreamshift', license: pkg.license, main: 'electron/main.cjs', desktopName: 'taskdesk.desktop', taskdesk: shown }, null, 2)}\n`,
  );
}

/**
 * The smoke test's environment. An app with the service starts its own on a free port with a fresh home (no person's
 * data, never the service's sockets), and the test waits for the service's page; without one the start page is enough.
 */
async function smokeEnv(withService) {
  const env = { ...process.env, TASKDESK_SMOKE: '1', TASKDESK_URL: 'http://127.0.0.1:9' };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'TASKDESK_SOCKET', 'TASKDESK_ADMIN_SOCKET', 'TASKDESK_DATA', 'TASKDESK_PORT']) delete env[k];
  if (!withService) return { env, done: () => {} };
  const { createServer } = await import('node:net');
  const free = () =>
    new Promise((ok, no) => {
      const s = createServer().once('error', no);
      s.listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => ok(port));
      });
    });
  const home = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'td-smoke-home-'));
  Object.assign(env, { HOME: home, TASKDESK_URL: `http://127.0.0.1:${await free()}`, TASKDESK_MOBILE_PORT: String(await free()), TASKDESK_SMOKE_SERVICE: '1' });
  // The service child may still write its last files while the app quits: retry, and never let the clean-up of a
  // temp folder fail the smoke test itself (its result is what counts).
  return {
    env,
    done: () => {
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (err) {
        console.log(`Left the smoke test's temp home ${home} (${err.code || err.message}).`);
      }
    },
  };
}

/** Starts the built app (or the AppImage) once in smoke mode; ends the build when its page did not draw. */
async function smoke(exe, extra, withService, label) {
  const { env, done } = await smokeEnv(withService);
  // The service the app started as its child ends with the app (electron/localservice.cjs). 150 s: its first start.
  // Its own profile folder: on a computer where Dreamshift already runs, the single-instance lock would otherwise hand
  // the smoke run over to that app, which then quits at once with no output.
  const profile = withService ? [`--user-data-dir=${path.join(env.HOME, 'profile')}`] : [];
  const r = spawnSync(exe, [...extra, ...profile], { env, encoding: 'utf8', timeout: withService ? 150_000 : 90_000 });
  done();
  process.stdout.write(r.stdout || '');
  const ok = r.status === 0 && /\[smoke\] ok/.test(r.stdout || '') && (!withService || /\[smoke\] ok: .*page drawn \(\d+ chars, service/.test(r.stdout || ''));
  if (!ok) {
    process.stderr.write(r.stderr || '');
    console.error(`${label} smoke test failed (exit ${r.status ?? r.signal}).`);
    process.exit(1);
  }
}

// macOS: the app of one architecture with the service (scripts/desktop-mac.mjs), then the smoke test, the zip and the dmg.
if (MAC_BUILD) {
  const M = await import('./desktop-mac.mjs');
  const macArch = opt('--mac-arch') || M.hostArch();
  if (!M.ARCHS.includes(macArch)) {
    console.error(`--mac-arch ${macArch}: arm64, x64 or universal.`);
    process.exit(1);
  }
  let built;
  try {
    built = await M.buildMac({ root, electronDir, outRoot, version, arch: macArch, copyApp, buildNet, requireNet: args.includes('--require-net') });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (args.includes('--smoke')) await smoke(path.join(built.app, 'Contents', 'MacOS', 'Taskdesk'), [], true, 'Mac app');
  if (args.includes('--zip')) {
    const zip = path.join(outRoot, `${M.outName(macArch)}.zip`);
    fs.rmSync(zip, { force: true });
    const r = spawnSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', built.app, zip], { stdio: 'inherit' });
    if (r.status !== 0) {
      console.error('Could not zip the app.');
      process.exit(1);
    }
    console.log(`Packed ${path.relative(root, zip)}`);
  }
  if (args.includes('--installer')) console.log(`Disk image (unsigned): ${path.relative(root, M.dmg(built.app, path.join(outRoot, `Taskdesk-${macArch}.dmg`)))}`);
  process.exit(0);
}

const dist = path.join(electronDir, 'dist');
if (!fs.existsSync(path.join(dist, electronExe))) {
  // pnpm can skip Electron's download (its build script, from the store's cache): fetch it now.
  const r = spawnSync(process.execPath, [path.join(electronDir, 'install.js')], { stdio: 'inherit' });
  if (r.status !== 0 || !fs.existsSync(path.join(dist, electronExe))) {
    console.error(`Electron for ${platform} is not in node_modules: node node_modules/electron/install.js`);
    process.exit(1);
  }
}

// 1. Electron itself, its executable renamed.
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(outRoot, { recursive: true });
fs.cpSync(dist, out, { recursive: true, verbatimSymlinks: true });
fs.renameSync(path.join(out, electronExe), path.join(out, exeName));
fs.rmSync(path.join(out, 'resources', 'default_app.asar'), { force: true });

// 2. Our app.
const app = path.join(out, 'resources', 'app');
copyApp(app);
// 2a. The Dreamshift network's helper, next to main.cjs (mesh.cjs finds it there).
try {
  if (buildNet(path.join(app, 'electron'))) console.log('Built the Dreamshift network helper (taskdesk-net).');
  else if (args.includes('--require-net')) throw new Error('No Go here: the Dreamshift network helper needs it (--require-net). Install Go (mesh/go.mod names the version).');
  else console.log('No Go here: this build has no Dreamshift network helper (invite links do not work).');
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

// 2a2. Linux: the service the app starts when no server is set (scripts/desktop-service.mjs). Windows: not yet (the
// Windows app stays a window on a server).
const WITH_SERVICE = platform === 'linux';
if (WITH_SERVICE) {
  const S = await import('./desktop-service.mjs');
  try {
    await S.stageService({ dest: path.join(out, 'resources', 'service'), platform, cpus: [process.arch], version, root, node: (dir) => S.fetchNode(dir, platform, process.arch) });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

// 2a3. Windows: the web UI for the app's own first screen, the welcome tour's "Where should your agents work?"
// (web/where.tsx, electron/apppage.cjs), since this app has no service to serve it.
if (platform === 'win32') {
  const web = path.join(out, 'resources', 'web');
  // Vite's own bin with this Node: no pnpm.cmd, which Node runs only through a shell on Windows.
  const vite = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
  const r = spawnSync(process.execPath, [vite, 'build', '--logLevel', 'warn', '--outDir', web, '--emptyOutDir'], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0 || !fs.existsSync(path.join(web, 'where.html'))) {
    console.error('Could not build the web UI for the first screen (vite build).');
    process.exit(1);
  }
}

// Every icon Windows itself shows (the exe, so the shortcuts, the taskbar pin and notifications; the setup; Apps &
// features) is Dreamshift's. Only the window's own icon follows the in-app reveal (electron/brand.cjs, win.setIcon).
const WIN_ICON = path.join(root, 'assets', 'Dreamshift.ico');

// 2b. Windows: our icon and name in the executable (Explorer, the taskbar, Task Manager), instead of Electron's.
let squirrelVendor = null;
if (platform === 'win32') {
  const { rcedit } = await import('rcedit');
  await rcedit(path.join(out, exeName), {
    icon: WIN_ICON,
    'file-version': version,
    'product-version': version,
    'version-string': {
      // The name a person reads (Explorer, the taskbar, Task Manager, and Squirrel's shortcut and Start menu folder:
      // "Dreamshift.lnk" under Programs\Dreamshift). The exe, Squirrel's id and its folder keep the name taskdesk
      // (electron/updater.cjs legacyShortcuts and replaceLegacyShortcuts replace an older install's Taskdesk.lnk).
      ProductName: 'Dreamshift',
      FileDescription: 'Dreamshift',
      CompanyName: 'Dreamshift',
      LegalCopyright: `MIT License, Dreamshift contributors`,
      OriginalFilename: exeName,
      InternalFilename: 'Taskdesk',
    },
  });
  // The network helper too: a Go binary has no version info, and Windows then shows it as "taskdesk-net" by
  // "Publisher: Unknown" (Task Manager, a firewall question), whatever its signature says (#1165).
  const netExe = path.join(app, 'electron', 'taskdesk-net.exe');
  if (fs.existsSync(netExe)) {
    await rcedit(netExe, {
      'file-version': version,
      'product-version': version,
      'version-string': {
        ProductName: 'Dreamshift',
        FileDescription: 'Dreamshift network',
        CompanyName: 'Dreamshift',
        LegalCopyright: `MIT License, Dreamshift contributors`,
        OriginalFilename: 'taskdesk-net.exe',
        InternalFilename: 'taskdesk-net',
      },
    });
    // Still a working program after the edit: without its arguments it names what it needs and ends with 1.
    const r = spawnSync(netExe, [], { encoding: 'utf8', timeout: 20000 });
    if (r.status !== 1 || !/required/.test(r.stderr || '')) {
      console.error(`The network helper does not run after its version info was set (exit ${r.status}): ${r.stderr || r.error}`);
      process.exit(1);
    }
  }
  // Squirrel's Update.exe too (vendor/Squirrel.exe, installed and self-updated as Update.exe): the sign-in entry starts
  // it, and without version info Windows' Startup apps call Dreamshift "Update" with no publisher (#5737). Stamped in a
  // copy of electron-winstaller's vendor/ (node_modules stays as it is) that the installer (5) builds with.
  if (args.includes('--installer')) {
    // electron-winstaller picks its 7-Zip for this machine in its install script, which `--ignore-scripts` skips.
    const winstaller = path.dirname(require.resolve('electron-winstaller/package.json'));
    if (!fs.existsSync(path.join(winstaller, 'vendor', '7z.exe'))) {
      const r = spawnSync(process.execPath, [path.join(winstaller, 'script', 'select-7z-arch.js')], { cwd: winstaller, stdio: 'inherit' });
      if (r.status !== 0) {
        console.error('Could not set up 7-Zip for the installer.');
        process.exit(1);
      }
    }
    squirrelVendor = path.join(outRoot, 'squirrel-vendor');
    fs.rmSync(squirrelVendor, { recursive: true, force: true });
    fs.cpSync(path.join(winstaller, 'vendor'), squirrelVendor, { recursive: true });
    await rcedit(path.join(squirrelVendor, 'Squirrel.exe'), {
      'file-version': version,
      'product-version': version,
      'version-string': {
        ProductName: 'Dreamshift',
        FileDescription: 'Dreamshift',
        CompanyName: 'Dreamshift',
        LegalCopyright: `MIT License, Dreamshift contributors`,
        OriginalFilename: 'Update.exe',
        InternalFilename: 'Update',
      },
    });
  }
}
console.log(`Built ${path.relative(root, out)} ${version}, shown as ${shown.version}${build !== null ? ` (build ${build})` : ''} (Electron ${electronVersion})`);

// 2c. Windows: sign the app's own files (before the zip and the installer take them).
let signer = null;
if (platform === 'win32') {
  try {
    signer = createSigner();
    if (signer) {
      const signed = signer.sign(peFiles(out));
      console.log(`Signed ${signed.length} files with ${signer.label} (${signer.signtool}).`);
    }
  } catch (err) {
    console.error(`Signing failed: ${err.message}`);
    process.exit(1);
  }
}

// 3. Smoke test: the built app starts, draws its first page and quits: Windows the start page (no server here), Linux
// the page of the service it started itself.
if (args.includes('--smoke')) await smoke(path.join(out, exeName), platform === 'linux' ? ['--no-sandbox'] : [], WITH_SERVICE, 'The app');

// 4. One file to hand on.
if (args.includes('--zip')) {
  const zip = path.join(outRoot, `${name}.zip`);
  fs.rmSync(zip, { force: true });
  // Windows' own tar (bsdtar) writes zip; on Linux zip(1).
  const r = platform === 'win32' ? spawnSync('tar', ['-a', '-c', '-f', zip, name], { cwd: outRoot, stdio: 'inherit' }) : spawnSync('zip', ['-qry', zip, name], { cwd: outRoot, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('Could not zip the app.');
    process.exit(1);
  }
  console.log(`Packed ${path.relative(root, zip)}`);
}

// 5. The installer (Windows): Squirrel's Setup.exe, plus RELEASES and the full .nupkg for the updates.
if (args.includes('--installer')) {
  if (platform !== 'win32') {
    console.error('The installer is built on Windows.');
    process.exit(1);
  }
  const { createWindowsInstaller } = await import('electron-winstaller');
  const installer = path.join(outRoot, 'installer');
  fs.rmSync(installer, { recursive: true, force: true });
  await createWindowsInstaller({
    // Signing: Squirrel signs what it adds (Update.exe, the stubs, Setup.exe) through its signtool.exe, here the SDK's.
    ...(signer ? { vendorDirectory: signer.squirrelVendor(squirrelVendor), signWithParams: signer.squirrelParams } : { vendorDirectory: squirrelVendor }),
    appDirectory: out,
    outputDirectory: installer,
    name: 'taskdesk',
    // name: Squirrel's id (%LOCALAPPDATA%\taskdesk, the uninstall key, com.squirrel.taskdesk.Taskdesk): never renamed.
    title: 'Dreamshift',
    exe: exeName,
    version,
    authors: 'Dreamshift',
    description: 'Dreamshift: background Claude Code agents',
    setupExe: 'TaskdeskSetup.exe',
    setupIcon: WIN_ICON,
    // The window while Squirrel installs: our pulsing dot instead of Squirrel's own animation (scripts/windows-setup/install-gif.py).
    loadingGif: path.join(root, 'assets', 'windows-install.gif'),
    // Apps & features shows this icon; Squirrel fetches it at install time (an https address, no file).
    iconUrl: 'https://raw.githubusercontent.com/dreamshiftdev/dreamshift/master/assets/Dreamshift.ico',
    noMsi: true,
    noDelta: true, // every update is the full package: simpler, and no older package needed at build time
  });
  // The download is our starter around Squirrel's setup (scripts/windows-setup.mjs): a second run while one installs
  // says so, and a run over an installed Dreamshift starts it with --update-now instead of installing it again.
  const squirrelSetup = path.join(outRoot, 'SquirrelSetup.exe');
  fs.renameSync(path.join(installer, 'TaskdeskSetup.exe'), squirrelSetup);
  try {
    buildSetup({ out: path.join(installer, 'TaskdeskSetup.exe'), squirrelSetup, version, icon: WIN_ICON });
    if (signer) signer.sign([path.join(installer, 'TaskdeskSetup.exe')]);
  } catch (err) {
    console.error(`The setup starter failed: ${err.message}`);
    process.exit(1);
  } finally {
    fs.rmSync(squirrelSetup, { force: true });
  }
  for (const f of fs.readdirSync(installer)) console.log(`Installer: ${path.relative(root, path.join(installer, f))}`);
  if (!signer) console.log('Not signed (no AZURE_SIGNING_* or WINDOWS_CERT_FILE): SmartScreen warns on the first start.');
}

// 6. Linux packages: the AppImage (updates itself), .deb, .rpm, and their SHA-256 sums.
if (args.includes('--linux')) {
  if (platform !== 'linux') {
    console.error('The Linux packages are built on Linux.');
    process.exit(1);
  }
  const L = await import('./desktop-linux.mjs');
  // Dreamshift's icon, as on Windows (WIN_ICON): the AppImage's own icon and the packages' menu icon are what the system
  // shows; only the window's own icon follows the in-app reveal (#5174).
  const icon = path.join(root, 'assets', 'Dreamshift.png');
  const built = [];
  try {
    built.push(await L.appImage({ app: out, outRoot, icon }));
    built.push(L.deb({ app: out, outRoot, icon, version }));
    // The transitional taskdesk .deb (apt upgrade from the old package name), until linux.OLD_NAMES_UNTIL.
    const t = L.debTransitional({ outRoot, version });
    if (t) built.push(t);
    const r = L.rpm({ app: out, outRoot, icon, version });
    if (r) built.push(r);
    else console.log('No rpmbuild here: no .rpm (apt install rpm).');
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  fs.writeFileSync(path.join(outRoot, 'SHA256SUMS-linux'), L.sums(built));
  for (const f of built) console.log(`Package: ${path.relative(root, f)} (${Math.round(fs.statSync(f).size / 2 ** 20)} MB)`);
  if (args.includes('--smoke')) await smoke(built[0], [], WITH_SERVICE, 'AppImage');
}

signer?.done();
