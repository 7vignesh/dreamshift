// Cua Driver (github.com/trycua/cua) on this computer, kept by the desktop app, so agents can use its apps in the
// background: on a Windows PC `cua_pc` for the server's agents, on a Mac `cua_mac` (the server's agents through the
// Mac's own service, server/macagent.ts) and the Mac's own tasks. Windows: started by main.cjs while the app shows a
// Dreamshift server (computeragent.cjs). Mac: started by main.cjs in the app from the download (the disk image), which
// has no scripts/install.sh; a Mac that runs a checkout keeps its driver with install.sh and scripts/cua-maintain.sh.
//
//   - Missing: installed. Present: once a day, updated to the newest stable release (`cua-driver-rs-v<x.y.z>`, the
//     tag decides: trycua marks every release as a prerelease on GitHub) that is out for 3 days (the repo's
//     supply-chain rule), never an older one.
//   - Windows: the release's own zip of exactly that version for this PC (`cua-driver-rs-<v>-windows-<arch>.zip`),
//     checked against the release's SHA256SUMS and GitHub's digest of both files, unpacked by .NET's ZipFile (it
//     refuses entries outside the folder) into a folder of Dreamshift's own (%LOCALAPPDATA%\Taskdesk\cua-driver\<version>),
//     and used only when every .exe in it carries a valid Authenticode signature of Cua AI, Inc. (as trycua's
//     install.ps1 checks). No script of trycua runs: install.ps1 loads a helper module from the cua.ai website,
//     unpinned and unchecked. No admin, no UAC prompt, no daemon (a bare `cua-driver mcp` owns its runtime on
//     Windows), no change to the PATH or to other agents' settings. `current` in that folder names the driver in use;
//     older versions go.
//   - Mac: the release's universal tarball (`cua-driver-rs-<v>-darwin-universal.tar.gz`, the one trycua's own
//     installer uses), checked the same way (SHA256SUMS and both GitHub digests), every entry inside the release's own
//     folder, unpacked by the system's tar, and its CuaDriver.app used only when codesign says it is Cua AI, Inc.'s
//     (Developer ID, their signing team, bundle id com.trycua.driver: MAC_REQUIREMENT). It goes to
//     /Applications/CuaDriver.app with ~/.local/bin/cua-driver pointing into it, the layout trycua's installer makes:
//     macOS ties Accessibility and Screen Recording to that app (bundle id and signing team), so the person's
//     permissions stay across updates, and the server's agents start `cua-driver` from the service's PATH. No script
//     of trycua runs here either: its installer also sources a helper from the cua.ai website, unpinned and
//     unchecked. No admin prompt: /Applications is writable for an admin account (the first account of every Mac);
//     for a standard account it is not, and then nothing is installed (the log says why; the welcome tour's install
//     step, server/installer.ts, or an admin can install it). An app already there that is not Cua AI's signed
//     release (a build of the person's own) is never replaced. After an update the running daemon keeps the old
//     binary: it is stopped once no `cua-driver mcp` runs (as scripts/cua-maintain.sh does), the next session starts
//     the new one.
//   - Quiet: never blocks the app, never asks; one line per step in the app's log. A failed try is tried again the
//     next day; when GitHub's rate limit refused it (#5750), once that limit resets.
//     TASKDESK_CUA=0: nothing (no install, no computer use); TASKDESK_CUA_UPDATE=0: no updates.
//
// Linux desktops: nothing is installed (no signed Linux installer we can run unattended); a `cua-driver` the person
// installed themselves is found and offered all the same (`find`). Pure parts are exported for cuadriver.test.cjs.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const MINUTE = 60_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** A release is used only once it is out this long (pnpm's minimumReleaseAge, Dependabot's cooldown). */
const MIN_AGE_MS = 3 * DAY;
const RELEASES = 'https://api.github.com/repos/trycua/cua/releases?per_page=100';
/** trycua's monorepo publishes many kinds of releases (100 are about 10 days): look further back, up to this many pages. */
const RELEASE_PAGES = 5;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

const parse = (v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? '').trim())?.slice(1).map(Number) ?? null;
/** a > b (x.y.z). */
function newer(a, b) {
  const x = parse(a), y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/**
 * The release to install: the newest stable one out for 3 days, newer than `installed` (none installed: the newest
 * such one), or null. The same rule as scripts/cua-update.mjs on a Mac: no check of GitHub's prerelease flag (trycua
 * sets it on every cua-driver-rs release), the tag tells stable (`cua-driver-rs-v1.2.3`) from nightly.
 */
function pickRelease(releases, installed, now = Date.now()) {
  if (!Array.isArray(releases)) return null;
  if (installed != null && !parse(installed)) return null;
  let best = null;
  for (const r of releases) {
    const v = /^cua-driver-rs-v(\d+\.\d+\.\d+)$/.exec(r?.tag_name ?? '')?.[1];
    if (!v || r.draft) continue;
    const at = Date.parse(r.published_at ?? '');
    if (!Number.isFinite(at) || now - at < MIN_AGE_MS) continue;
    if (installed != null && !newer(v, installed)) continue;
    if (!best || newer(v, best.version)) best = { version: v, release: r };
  }
  return best;
}

/** The version in `cua-driver --version`'s output ("cua-driver 0.72.0"), or null. */
const versionOf = (out) => /(\d+\.\d+\.\d+)/.exec(String(out ?? ''))?.[1] ?? null;

/** SHA256SUMS ("<hex>  <name>" lines; also the older checksums.txt inside a Markdown fence) as name → hex. */
function parseSums(text) {
  const out = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^([a-f0-9]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
    if (m) out.set(m[2], m[1].toLowerCase());
  }
  return out;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
/** GitHub's own digest of an asset ("sha256:<hex>"), or null when the release has none. */
const digestOf = (asset) => /^sha256:([a-f0-9]{64})$/i.exec(asset?.digest ?? '')?.[1].toLowerCase() ?? null;

/** The zip of this PC's build ("x64" → x86_64, "arm64"), or null when trycua has none for it. */
function zipName(version, arch = process.arch) {
  const a = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'arm64' : null;
  return a ? `cua-driver-rs-${version}-windows-${a}.zip` : null;
}

/**
 * Why these downloads must not be used, or null: the zip must be listed in SHA256SUMS with its exact hash, and both
 * files must match GitHub's own digest of the asset (required: every cua-driver-rs release has them).
 */
function checkDownloads({ zip, name, sums, zipAsset, sumsAsset }) {
  const want = parseSums(sums.toString('utf8')).get(name);
  if (!want) return `${name} is not in the release's SHA256SUMS`;
  if (sha256(zip) !== want) return `${name} does not match SHA256SUMS`;
  const d1 = digestOf(zipAsset);
  if (!d1) return `${name} has no digest on GitHub`;
  if (sha256(zip) !== d1) return `${name} does not match GitHub's digest`;
  const d2 = digestOf(sumsAsset);
  if (!d2) return 'SHA256SUMS has no digest on GitHub';
  if (sha256(sums) !== d2) return 'SHA256SUMS does not match GitHub\'s digest';
  return null;
}

// ---- Mac ----------------------------------------------------------------------------------------------------------

/** The app's name in /Applications (trycua's installer uses the same path; macOS ties the permissions to it). */
const MAC_APP = 'CuaDriver.app';
/** Cua AI, Inc.'s signed release and nothing else: Apple's chain, Developer ID, their team, the driver's bundle id. */
const MAC_REQUIREMENT = 'anchor apple generic and identifier "com.trycua.driver" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "YCK386LBJ7"';
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister';

/** The Mac tarball of a version (universal: one for Apple silicon and Intel, the one trycua's installer uses). */
const macTarName = (version) => `cua-driver-rs-${version}-darwin-universal.tar.gz`;
/** The folder the tarball unpacks into. */
const macTop = (version) => `cua-driver-rs-${version}-darwin-universal`;

/**
 * Why a tarball's listing (`tar -tzf`) must not be unpacked, or null: every entry inside the release's own folder,
 * nothing absolute, no `..`, and a CuaDriver.app in it.
 */
function checkEntries(listing, top) {
  const entries = String(listing ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!entries.length) return 'the tarball is empty';
  for (const e of entries) {
    const parts = e.replace(/^\.\//, '').split('/');
    if (e.startsWith('/') || parts.includes('..') || parts[0] !== top) return `unexpected entry ${e}`;
  }
  if (!entries.some((e) => e.replace(/^\.\//, '').startsWith(`${top}/${MAC_APP}/Contents/MacOS/cua-driver`))) return `no ${MAC_APP} in the tarball`;
  return null;
}

/**
 * The version in an app's Info.plist (CFBundleShortVersionString of the XML plist trycua ships), or null. The Mac reads
 * the installed driver's version here: the check at every app start never runs anything inside /Applications/CuaDriver.app
 * (#1425: macOS counts what Dreamshift's children do there as Dreamshift changing another developer's app).
 */
function plistVersion(xml) {
  const v = /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<]*?)\s*<\/string>/.exec(String(xml ?? ''))?.[1];
  return v && parse(v) ? v : null;
}

/** After macOS refused to let Dreamshift replace the app (App Management), no automatic update for this long. */
const BLOCKED_WAIT_MS = 30 * DAY;
/** Whether the automatic update waits because macOS refused the last one (App Management): one notice, not one a day. */
const updateBlocked = (state, now = Date.now()) => Number(state?.blocked) > 0 && now - Number(state.blocked) < BLOCKED_WAIT_MS && Number(state.blocked) <= now;

/** codesign's check that an app is Cua AI's signed release (exit 0: it is). */
const macVerifyArgs = (app) => ['--verify', '--deep', '--strict', '-R', `=${MAC_REQUIREMENT}`, app];

/**
 * What to do with ~/.local/bin/cua-driver: make it (none), point it again (a link into `app`, or a dangling one), or
 * leave it (a file of the person's own, or a link to another driver they chose). `target`: the link's target, resolved
 * against the link's folder; `targetExists`: whether it is there.
 */
function linkAction(lstat, { target = null, targetExists = false, app = '', paths = path } = {}) {
  if (!lstat) return 'make';
  if (!lstat.isSymbolicLink()) return 'leave';
  if (!targetExists) return 'replace';
  const rel = target && app ? paths.relative(app, target) : '..';
  return rel === '' || (!rel.startsWith('..') && !paths.isAbsolute(rel)) ? 'replace' : 'leave';
}

/** Whether the person said yes to computer use: only an explicit yes (the tour's "on", Settings › Your computer › Computer use). */
const consented = (settings) => settings?.features?.computerUse === true;

/** Cua Driver's two macOS switches out of `cua-driver permissions status --json` (read-only, never prompts); anything
 *  else (an old version, an error text) counts as off. The welcome tour's permissions screen in the Mac app on a server
 *  reads them here, on the person's Mac (server/macperms.ts is the same for a Mac's own service). */
function parsePermissions(out) {
  try {
    const j = JSON.parse(String(out ?? ''));
    return { accessibility: j?.accessibility === true, screenRecording: j?.screen_recording === true };
  } catch {
    return { accessibility: false, screenRecording: false };
  }
}

/** The welcome tour asks the app to install (server/installer.ts on the desktop app's service): file names in ~/.taskdesk. */
const REQUEST_FILE = 'cua-install-request.json';
const RESULT_FILE = 'cua-install-result.json';

/** Where trycua's own installer puts the driver (a person who installed it themselves), or null. */
function windowsBin(env = process.env) {
  return env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe') : null;
}

/** Dreamshift's own folder for the driver: one folder per version, `current` names the .exe in use. */
function ownRoot(env = process.env, paths = path) {
  return env.LOCALAPPDATA ? paths.join(env.LOCALAPPDATA, 'Taskdesk', 'cua-driver') : null;
}

/** Windows PowerShell by its full path (always there on Windows 10 and 11): no program of the PATH stands in for it. */
function powershellPath(env = process.env) {
  return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Unpacks the checked zip into `dest` and checks it: nothing outside `dest`, a cua-driver.exe, and every .exe signed
 * by Cua AI, Inc. (valid Authenticode). A fixed script; the paths go in through the environment, never into its text.
 */
const UNPACK = [
  "$ErrorActionPreference = 'Stop'",
  // From Windows PowerShell's own folder: a PSModulePath inherited from PowerShell 7 (the app started from pwsh)
  // otherwise hides Get-AuthenticodeSignature.
  "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')",
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '[System.IO.Compression.ZipFile]::ExtractToDirectory($env:TD_CUA_ZIP, $env:TD_CUA_DEST)',
  "$root = [System.IO.Path]::GetFullPath($env:TD_CUA_DEST).TrimEnd('\\') + '\\'",
  '$files = @(Get-ChildItem -LiteralPath $env:TD_CUA_DEST -Recurse -File -Force)',
  'foreach ($f in $files) { if (-not $f.FullName.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { throw "outside the folder: $($f.FullName)" } }',
  "$exes = @($files | Where-Object { $_.Extension -eq '.exe' })",
  "$main = @($exes | Where-Object { $_.Name -eq 'cua-driver.exe' })",
  "if ($main.Count -ne 1) { throw 'no single cua-driver.exe in the zip' }",
  'foreach ($f in $exes) {',
  '  $s = Get-AuthenticodeSignature -LiteralPath $f.FullName',
  '  if ($s.Status -ne \'Valid\') { throw "invalid Authenticode signature on $($f.Name): $($s.StatusMessage)" }',
  '  if ($s.SignerCertificate.Subject -notmatch \'CN="?Cua AI, Inc\\."?\') { throw "unexpected signer on $($f.Name): $($s.SignerCertificate.Subject)" }',
  '}',
  // Relative to the folder: Windows may name the same folder in its short (8.3) and long form.
  'Write-Output $main[0].FullName.Substring($root.Length)',
].join('\n');

/** The unpack step's command line: Windows PowerShell by its full path, the fixed script, the paths in the env. */
function unpackCommand(zip, dest, env = process.env) {
  return {
    bin: powershellPath(env),
    args: ['-NoProfile', '-NonInteractive', '-Command', UNPACK],
    env: { TD_CUA_ZIP: zip, TD_CUA_DEST: dest },
  };
}

/** Cua Driver sends no telemetry from Dreamshift's runs (as the Mac's own service does). */
const TELEMETRY_OFF = { CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', DO_NOT_TRACK: '1' };

/** What the person turned off: TASKDESK_CUA=0 everything, TASKDESK_CUA_UPDATE=0 the updates. */
function wanted(env = process.env) {
  const on = env.TASKDESK_CUA !== '0';
  return { on, install: on, update: on && env.TASKDESK_CUA_UPDATE !== '0' };
}

/** A check is due once a day (from the last try, failed or not); after a rate limit already at `retryAt`. */
const due = (state, now = Date.now()) => !(Number(state?.checked) > 0) || now - Number(state.checked) >= DAY || Number(state.checked) > now || (Number(state.retryAt) > 0 && now >= Number(state.retryAt));

/**
 * When to ask GitHub again after it refused a call for its rate limit (60 calls an hour per public IP without a login,
 * shared by everyone behind an office NAT or a VPN), or null when the answer is no rate limit. `retry-after` or
 * `x-ratelimit-reset` plus a minute; an hour (the limit's window) when neither makes sense, e.g. with a wrong clock.
 */
function rateLimitedUntil(res, now = Date.now()) {
  if (res?.status !== 403 && res?.status !== 429) return null;
  const header = (name) => res.headers?.get?.(name) ?? null;
  const after = Number(header('retry-after'));
  if (after > 0) return now + Math.min(after * 1000 + MINUTE, DAY);
  if (res.status !== 429 && header('x-ratelimit-remaining') !== '0') return null;
  const wait = Number(header('x-ratelimit-reset')) * 1000 - now;
  return now + (wait > 0 && wait <= HOUR ? wait + MINUTE : HOUR);
}

const readText = (p) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/**
 * The driver here: Windows the one Dreamshift keeps (`current`, only a path inside its own folder), else one trycua's
 * installer put there; a Mac ~/.local/bin/cua-driver (or Homebrew's) with /Applications/CuaDriver.app (as
 * server/installer.ts counts it); Linux a `cua-driver` on the PATH or in ~/.local/bin. null when none.
 */
function find({ platform, env = process.env, home = os.homedir(), exists = fs.existsSync, read = readText, paths = path, appsDir = '/Applications' } = {}) {
  if (!wanted(env).on) return null;
  if (platform === 'mac') {
    if (!exists(paths.join(appsDir, MAC_APP))) return null;
    return [paths.join(home, '.local', 'bin', 'cua-driver'), '/opt/homebrew/bin/cua-driver', '/usr/local/bin/cua-driver'].find((p) => exists(p)) ?? null;
  }
  if (platform === 'windows') {
    const root = ownRoot(env, paths);
    const cur = root ? String(read(paths.join(root, 'current')) ?? '').trim() : '';
    const rel = cur && paths.isAbsolute(cur) ? paths.relative(root, cur) : '';
    if (rel && !rel.startsWith('..') && !paths.isAbsolute(rel) && paths.basename(cur).toLowerCase() === 'cua-driver.exe' && exists(cur)) return cur;
    const p = windowsBin(env);
    return p && exists(p) ? p : null;
  }
  if (platform !== 'linux') return null;
  for (const dir of [...String(env.PATH || '').split(':').filter(Boolean), path.posix.join(home, '.local', 'bin')]) {
    const p = path.posix.join(dir, 'cua-driver');
    if (exists(p)) return p;
  }
  return null;
}

function runFile(bin, args, { env, timeout }) {
  return new Promise((resolve) => {
    execFile(bin, args, { env: { ...process.env, ...env }, timeout, windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, out: `${stdout || ''}${stderr || ''}`, error: err && typeof err.code !== 'number' ? err.message : null });
    });
  });
}

async function download(fetchImpl, url) {
  const res = await fetchImpl(url, { redirect: 'follow', headers: { 'user-agent': 'taskdesk-desktop' }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** The platforms where the app installs the driver itself (Linux only finds one the person installed). */
const INSTALLS = new Set(['windows', 'mac']);

/**
 * Keeps the driver on this computer. `onChange` after an install or update (the computer agent then tells the server
 * at once). Everything is injectable for the tests (`appsDir`, `home`: the Mac's /Applications and home folder).
 * `consent()`: whether a missing driver may be installed (the Mac: only after the person's yes to computer use; an
 * installed one keeps its updates). `skip()`: a reason not to run now (the Mac: the service here is not the app's).
 * `requestDir`: where the welcome tour's install request comes in (the Mac's ~/.taskdesk).
 */
function createKeeper({ platform, arch = process.arch, env = process.env, stateFile, tmpRoot = os.tmpdir(), fetchImpl = globalThis.fetch, run = runFile, exists = fs.existsSync, read = readText, log = () => {}, onChange = () => {}, now = Date.now, firstAfter = 60_000, every = 3600_000, appsDir = '/Applications', home = os.homedir(), uid = process.getuid?.(), consent = async () => true, skip = async () => null, requestDir = null, consentEvery = 0 } = {}) {
  let busy = null;
  let timer = null;
  let first = null;
  let watch = null;
  let yes = null;
  const readState = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {};
    } catch {
      return {};
    }
  };
  const writeState = (s) => {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(s));
    } catch {
      // next time
    }
  };
  const bin = () => find({ platform, env, exists, read, home, appsDir });

  /** A failed first install on Windows, for the setup checklist: whether GitHub's rate limit refused it and when the
   *  next try by itself is (`retryAt`, else a day after the try). Null when the driver is there or nothing failed. */
  function installStatus() {
    if (platform !== 'windows' || !wanted(env).install || bin()) return null;
    const state = readState();
    if (!state.failed) return null;
    const limited = Number(state.retryAt) > 0;
    return { rateLimit: limited, retryAt: limited ? Number(state.retryAt) : Number(state.checked) + DAY };
  }

  async function installedVersion(p) {
    const r = await run(p, ['--version'], { env: TELEMETRY_OFF, timeout: 20_000 });
    return r.code === 0 ? versionOf(r.out) : null;
  }

  /** The release's file for this computer, downloaded and checked (SHA256SUMS and both GitHub digests). */
  async function fetchChecked(pick, name) {
    const assets = Array.isArray(pick.release.assets) ? pick.release.assets : [];
    const zipAsset = assets.find((x) => x?.name === name);
    const sumsAsset = assets.find((x) => x?.name === 'SHA256SUMS');
    if (!zipAsset || !sumsAsset) throw new Error(`${pick.version} has no ${name} or SHA256SUMS`);
    const [zip, sums] = await Promise.all([download(fetchImpl, zipAsset.browser_download_url), download(fetchImpl, sumsAsset.browser_download_url)]);
    const bad = checkDownloads({ zip, name, sums, zipAsset, sumsAsset });
    if (bad) throw new Error(`refused: ${bad}`);
    return zip;
  }

  async function installWindows(pick) {
    const name = zipName(pick.version, arch);
    if (!name) throw new Error(`Cua Driver has no Windows build for ${arch}`);
    const root = ownRoot(env);
    if (!root) throw new Error('no LOCALAPPDATA');
    const zip = await fetchChecked(pick, name);
    // A folder of its own for the checked zip; the driver goes into a fresh folder, renamed into place once checked.
    const tmp = fs.mkdtempSync(path.join(tmpRoot, 'dreamshift-cua-'));
    fs.mkdirSync(root, { recursive: true });
    const stage = fs.mkdtempSync(path.join(root, `.stage-${pick.version}-`));
    const dest = path.join(root, pick.version);
    let exe;
    try {
      const file = path.join(tmp, name);
      fs.writeFileSync(file, zip);
      const cmd = unpackCommand(file, stage, env);
      const r = await run(cmd.bin, cmd.args, { env: cmd.env, timeout: INSTALL_TIMEOUT_MS });
      if (r.code !== 0) throw new Error(`unpack exit ${r.code ?? 'none'}${r.error ? ` (${r.error})` : ''}: ${String(r.out).trim().split(/\r?\n/).slice(-3).join(' | ')}`);
      const rel = (String(r.out).trim().split(/\r?\n/).pop() ?? '').trim();
      if (!rel || path.isAbsolute(rel) || path.normalize(rel).split(/[\\/]/).includes('..') || path.basename(rel).toLowerCase() !== 'cua-driver.exe') throw new Error(`unpack named ${rel || 'nothing'}`);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(stage, dest);
      exe = path.join(dest, rel);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(stage, { recursive: true, force: true });
    }
    const got = await installedVersion(exe);
    if (got !== pick.version) throw new Error(`unpacked, but cua-driver reports ${got ?? 'nothing'} instead of ${pick.version}`);
    fs.writeFileSync(path.join(root, 'current'), exe);
    // Older versions go (one still running keeps its files locked: it goes the next time).
    for (const d of fs.readdirSync(root)) {
      if (d === pick.version || d === 'current') continue;
      try {
        fs.rmSync(path.join(root, d), { recursive: true, force: true });
      } catch {
        // in use
      }
    }
    return got;
  }

  const failed = (what, r) => new Error(`${what} exit ${r.code ?? 'none'}${r.error ? ` (${r.error})` : ''}: ${String(r.out ?? '').trim().split(/\r?\n/).slice(-3).join(' | ')}`);
  const signedByCua = async (app) => (await run('/usr/bin/codesign', macVerifyArgs(app), { timeout: 120_000 })).code === 0;
  const macDest = () => path.join(appsDir, MAC_APP);
  const macBackup = () => `${macDest()}.taskdesk-old`;
  /** The driver inside the app: the Mac's installed version is read here, never from a `cua-driver` of the person's own. */
  const macAppBin = () => path.join(macDest(), 'Contents', 'MacOS', 'cua-driver');
  /**
   * The installed app's version without running it: its Info.plist (plutil for a binary plist). Read-only, so the check
   * at every start changes nothing in /Applications/CuaDriver.app and starts nothing from it (#1425).
   */
  async function macVersion() {
    const plist = path.join(macDest(), 'Contents', 'Info.plist');
    const v = plistVersion(read(plist));
    if (v) return v;
    if (!exists(plist)) return null;
    const r = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], { timeout: 20_000 });
    return r.code === 0 && parse(String(r.out).trim()) ? String(r.out).trim() : null;
  }
  const quietRm = (p) => {
    try {
      fs.rmSync(p, { recursive: true, force: true });
      return true;
    } catch (e) {
      log(`could not remove ${p}: ${e?.message || e}`);
      return false;
    }
  };

  /** A swap cut off halfway (the app quit, the Mac slept): the app is gone but its backup is there. Put it back. */
  function restoreBackup() {
    if (platform !== 'mac' || exists(macDest()) || !exists(macBackup())) return;
    try {
      fs.renameSync(macBackup(), macDest());
      log(`${MAC_APP} was missing after a cut-off update: the old one is back`);
    } catch (e) {
      log(`could not put ${macBackup()} back: ${e?.message || e}`);
    }
  }

  /** ~/.local/bin/cua-driver into the app: made when missing, pointed again when it is a dangling link or ours. */
  function ensureLink() {
    const target = macAppBin();
    const link = path.join(home, '.local', 'bin', 'cua-driver');
    let st = null;
    try {
      st = fs.lstatSync(link);
    } catch {
      // none yet
    }
    let to = null;
    let toExists = false;
    if (st?.isSymbolicLink()) {
      to = path.resolve(path.dirname(link), fs.readlinkSync(link));
      toExists = fs.existsSync(to);
    }
    const act = linkAction(st, { target: to, targetExists: toExists, app: macDest() });
    if (act === 'leave') return;
    if (act === 'replace' && to === target) return;
    fs.mkdirSync(path.dirname(link), { recursive: true });
    if (act === 'replace') fs.unlinkSync(link);
    fs.symlinkSync(target, link);
  }

  async function installMac(pick) {
    const name = macTarName(pick.version);
    const dest = macDest();
    // No admin prompt: only where this account may write (an admin account may; a standard one may not).
    try {
      fs.accessSync(appsDir, fs.constants.W_OK);
    } catch {
      throw new Error(`${appsDir} is not writable for this account (a standard account): Cua Driver needs an admin to install it there, since macOS keeps its permissions for that app`);
    }
    if (exists(dest)) {
      // Another account's app (installed by another admin of this Mac): its files are not ours to move or remove.
      let mine = false;
      try {
        mine = uid == null || fs.statSync(dest).uid === uid;
        fs.accessSync(dest, fs.constants.W_OK);
      } catch {
        mine = false;
      }
      if (!mine) throw new Error(`${dest} belongs to another account of this Mac: left as it is`);
      // An app there that is not Cua AI's release (a build of the person's own) stays as it is.
      if (!(await signedByCua(dest))) throw new Error(`${dest} is not Cua AI's signed release: left as it is`);
    }
    const tar = await fetchChecked(pick, name);
    const tmp = fs.mkdtempSync(path.join(tmpRoot, 'dreamshift-cua-'));
    const backup = macBackup();
    let moved = false;
    try {
      const file = path.join(tmp, name);
      fs.writeFileSync(file, tar);
      const list = await run('/usr/bin/tar', ['-tzf', file], { timeout: INSTALL_TIMEOUT_MS });
      if (list.code !== 0) throw failed('tar -t', list);
      const bad = checkEntries(list.out, macTop(pick.version));
      if (bad) throw new Error(`refused: ${bad}`);
      const stage = path.join(tmp, 'x');
      fs.mkdirSync(stage);
      const x = await run('/usr/bin/tar', ['-xzf', file, '-C', stage], { timeout: INSTALL_TIMEOUT_MS });
      if (x.code !== 0) throw failed('tar -x', x);
      const candidate = path.join(stage, macTop(pick.version), MAC_APP);
      if (!(await signedByCua(candidate))) throw new Error(`refused: ${MAC_APP} is not signed by Cua AI, Inc.`);
      // The old app aside until the new one is in place and checked; back again when anything fails (and at the next
      // start, restoreBackup, when the app quits in between).
      if (exists(backup) && !quietRm(backup)) throw new Error(`an old ${backup} is in the way`);
      if (exists(dest)) {
        try {
          fs.renameSync(dest, backup);
        } catch (e) {
          // macOS' App Management: replacing another developer's app needs the person's switch for Dreamshift (System
          // Settings › Privacy & Security › App Management). It refused and showed its notice: no new try every day.
          if (e?.code === 'EPERM' || e?.code === 'EACCES') throw Object.assign(new Error(`macOS did not let Dreamshift replace ${dest} (App Management): ${e.message}`), { blocked: true });
          throw e;
        }
        moved = true;
      }
      // ditto keeps the bundle's metadata and links, as Apple's installer does.
      const copy = await run('/usr/bin/ditto', [candidate, dest], { timeout: INSTALL_TIMEOUT_MS });
      if (copy.code !== 0 || !(await signedByCua(dest))) {
        quietRm(dest);
        if (moved) fs.renameSync(backup, dest);
        moved = false;
        throw copy.code === 0 ? new Error(`${MAC_APP} did not keep its signature in ${appsDir}: the old one is back`) : failed('ditto', copy);
      }
    } finally {
      quietRm(tmp);
      // After a good swap the backup only goes; a failure here never turns the install into a failed one.
      if (moved) quietRm(backup);
    }
    // LaunchServices finds the new app by its bundle id at once (`cua-driver permissions grant` opens it). Best effort.
    await run(LSREGISTER, ['-f', dest], { timeout: 60_000 });
    ensureLink();
    const got = await installedVersion(macAppBin());
    if (got !== pick.version) throw new Error(`installed, but cua-driver reports ${got ?? 'nothing'} instead of ${pick.version}`);
    return got;
  }

  /** Mac, after an update: the old daemon goes once no agent session uses Cua Driver (the next one starts the new). */
  async function restartIfIdle(state) {
    if (platform !== 'mac' || !state.restart) return state;
    // Only the app's own driver is told to stop, never a `cua-driver` of the person's own.
    const p = exists(macAppBin()) ? macAppBin() : null;
    // pgrep: 0 found, 1 none.
    const inUse = await run('/usr/bin/pgrep', ['-f', 'cua-driver mcp'], { timeout: 10_000 });
    if (inUse.code !== 1 || !p) return state;
    await run(p, ['stop'], { env: TELEMETRY_OFF, timeout: 30_000 });
    log('old daemon stopped; the next session starts the new version');
    const next = { ...state };
    delete next.restart;
    writeState(next);
    return next;
  }

  /** `request`: the person asked for it now (the welcome tour): no wait for the next day, their yes is the click. */
  async function checkNow({ request = false } = {}) {
    const want = wanted(env);
    if (!INSTALLS.has(platform) || !want.install) return { did: 'nothing' };
    const why = await skip();
    if (why) return { did: 'nothing', skipped: why };
    restoreBackup();
    const have = platform === 'mac' ? (exists(macAppBin()) ? macAppBin() : null) : bin();
    // The Mac reads the version from the app's Info.plist and runs nothing of it here (#1425).
    const version = have ? (platform === 'mac' ? await macVersion() : await installedVersion(have)) : null;
    // An app there whose version cannot be read is not installed over: replacing it is what App Management guards.
    if (platform === 'mac' && have && !version) return { did: 'nothing', skipped: `${MAC_APP} has no readable version: left as it is` };
    if (platform === 'mac' && version) {
      try {
        ensureLink();
      } catch (e) {
        log(`could not link ${path.join(home, '.local', 'bin', 'cua-driver')}: ${e?.message || e}`);
      }
    }
    const state = await restartIfIdle(readState());
    // Not there yet: only after the person's yes to computer use (an installed one keeps its updates).
    if (!version && !request && !(await consent())) return { did: 'nothing', skipped: 'no yes to computer use yet' };
    // Installed but unreadable (a broken install; Windows, the Mac leaves its app above): install again like a missing one.
    // A request (the welcome tour) only installs a missing one: replacing an installed app (Cua AI's, not ours) is what
    // macOS' "App Management" guards, so its notice must not come in the middle of the tour; updates keep their day.
    // macOS refused the last update (App Management): wait (BLOCKED_WAIT_MS) instead of its notice every day.
    if (have && version && (!want.update || !due(state, now()) || updateBlocked(state, now()))) return { did: 'nothing', version };
    // Missing (or broken): at once, but after a failed try only the next day (after a rate limit: once it resets).
    if (!version && state.failed && !request && !due(state, now())) return { did: 'nothing' };
    // `retryAt` belongs to the last try only: kept, it would make every later check due.
    const { retryAt: _last, ...rest } = state;
    writeState({ ...rest, checked: now() });
    let pick = null;
    for (let page = 1; page <= RELEASE_PAGES && !pick; page++) {
      const res = await fetchImpl(`${RELEASES}&page=${page}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'taskdesk-desktop' }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        const retryAt = rateLimitedUntil(res, now());
        throw Object.assign(new Error(`GitHub releases: HTTP ${res.status}${retryAt ? ' (rate limit)' : ''}`), retryAt ? { retryAt } : {});
      }
      const list = await res.json();
      pick = pickRelease(list, version, now());
      // A newer stable release on a later page than an older one is not possible (newest first): the first hit wins.
      if (!Array.isArray(list) || list.length < 100) break;
    }
    if (!pick) return { did: 'nothing', version };
    log(`${version ? `updating ${version} →` : 'installing'} ${pick.version}`);
    const got = platform === 'mac' ? await installMac(pick) : await installWindows(pick);
    writeState({ checked: now(), version: got, ...(platform === 'mac' && version ? { restart: true } : {}) });
    log(`ready: ${got}`);
    if (platform === 'mac' && version) await restartIfIdle(readState());
    onChange({ did: version ? 'updated' : 'installed', version: got });
    return { did: version ? 'updated' : 'installed', version: got };
  }

  /** One check (never two at once); errors go to the log, never further. */
  function check(opts = {}) {
    busy ??= checkNow(opts)
      .catch((e) => {
        const s = readState();
        writeState({ ...s, failed: true, ...(e?.blocked ? { blocked: now() } : {}), ...(e?.retryAt ? { retryAt: e.retryAt } : {}) });
        log(`failed: ${e?.message || e} (${e?.blocked ? 'no automatic update for 30 days; allowing Dreamshift under Privacy & Security › App Management lets the next one through' : e?.retryAt ? `trying again after ${new Date(e.retryAt).toISOString()}` : 'trying again tomorrow'})`);
        return { did: 'failed', error: String(e?.message || e) };
      })
      .finally(() => (busy = null));
    return busy;
  }

  /** Explicit install request (welcome tour): wait for any in-flight check, then run with { request: true }. */
  async function request() {
    await busy?.catch(() => {});
    return check({ request: true });
  }

  // `consentEvery`: while the driver is missing, look this often for the person's yes to computer use (the settings
  // read only, no network beyond it), so a yes installs within that time instead of at the next hourly check. A failed
  // install waits for the next day (or the rate limit's reset), so a missing admin right never loops or
  // polls the server.
  let asking = false;
  async function onYes() {
    if (asking || busy || bin()) return false;
    const state = readState();
    if (state.failed && !due(state, now())) return false;
    asking = true;
    try {
      if (!(await consent())) return false;
      await check();
      return true;
    } catch {
      return false;
    } finally {
      asking = false;
    }
  }

  // The welcome tour's install on the desktop app's service (server/installer.ts) asks the app through two files in
  // ~/.taskdesk instead of running trycua's script: one installer for /Applications/CuaDriver.app, never two at once.
  let lastRequest = 0;
  async function serveRequest() {
    if (!requestDir) return;
    let at = 0;
    try {
      at = Number(JSON.parse(fs.readFileSync(path.join(requestDir, REQUEST_FILE), 'utf8'))?.at) || 0;
    } catch {
      return;
    }
    if (!at || at <= lastRequest) return;
    lastRequest = at;
    const write = (r) => {
      try {
        fs.writeFileSync(path.join(requestDir, RESULT_FILE), JSON.stringify({ request: at, ...r }));
      } catch {
        // the tour times out
      }
    };
    write({ state: 'running' });
    const r = await request();
    write({ state: r.did === 'failed' ? 'failed' : 'done', ...(r.error ? { error: r.error } : {}), ...(r.skipped ? { error: r.skipped } : {}), version: r.version ?? null });
  }

  return {
    check,
    request,
    serveRequest,
    onYes,
    installStatus,
    /** The driver's path when it is there (and not turned off), else null. */
    path: bin,
    start() {
      if (!INSTALLS.has(platform) || !wanted(env).install || timer || first) return;
      first = setTimeout(() => void check(), firstAfter);
      first.unref?.();
      timer = setInterval(() => void check(), every);
      timer.unref?.();
      if (requestDir) {
        watch = setInterval(() => void serveRequest(), 2000);
        watch.unref?.();
      }
      if (consentEvery > 0) {
        yes = setInterval(() => void onYes(), consentEvery);
        yes.unref?.();
      }
    },
    stop() {
      clearTimeout(first);
      clearInterval(timer);
      clearInterval(watch);
      clearInterval(yes);
      first = timer = watch = yes = null;
    },
  };
}

module.exports = { plistVersion, updateBlocked, BLOCKED_WAIT_MS, MIN_AGE_MS, newer, pickRelease, versionOf, parseSums, zipName, checkDownloads, windowsBin, ownRoot, powershellPath, unpackCommand, UNPACK, wanted, due, rateLimitedUntil, find, createKeeper, TELEMETRY_OFF, MAC_APP, MAC_REQUIREMENT, macTarName, macTop, checkEntries, macVerifyArgs, linkAction, consented, parsePermissions, REQUEST_FILE, RESULT_FILE };
