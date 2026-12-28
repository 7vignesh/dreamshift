// The desktop app's updates outside the Mac. Windows: install and updates through Squirrel.Windows (the installer
// scripts/build-desktop.mjs --installer makes). Linux: the AppImage updates itself (setupLinux, below), a .deb or .rpm
// install only hears of a new version (its package manager installs it).
//
// Windows (Squirrel.Windows):
// Setup.exe installs Dreamshift per person into %LOCALAPPDATA%\taskdesk (no admin): Update.exe there and the app in
// app-<version>\. New versions come from GitHub Releases: every release with a desktop build (the rolling desktop-edge,
// the betas and releases vX.Y.Z; below) carries RELEASES and the full .nupkg. The app asks GitHub's API for the newest
// such release of its channel, points Electron's autoUpdater (Squirrel) at that release's download folder
// and lets it download in the background; the new version starts at the next start of the app, or at once with
// Update Now (File › Update Now, ⇧U, ⌘K). Pure parts are tested in updater.test.cjs.

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { homeDataDir } = require('./dreamshift-paths.cjs');

const REPO = 'dreamshiftdev/dreamshift';
const TAG = /^desktop-v(\d+)\.(\d+)\.(\d+)$/;
const EVERY = 5 * 60 * 1000; // a check every 5 min, like the Mac app's update job (scripts/install.sh StartInterval 300)
// net.fetch waits forever for a connection that is open but never answers (a dropped VPN, a dead proxy), and the
// check latches its busy flag while it asks GitHub: one such request ended every later check until a restart, though
// the app says it retries in 5 min. Every request below is bounded (main.cjs bounds its fetches the same way).
const API_TIMEOUT = 30_000;
// An AppImage download can take several minutes on a slow link, so it bounds both inactivity (no headers or bytes) and
// total time rather than using the short API timeout: a stalled stream aborts, removes its .part file and clears busy.
const DOWNLOAD_IDLE_TIMEOUT = 60_000;
const DOWNLOAD_TIMEOUT = 30 * 60_000;

// Update channels, the same three as the service's (docs/RELEASING.md, "Update channels"). Every build of
// desktop-release.yml is on edge: its files replace those of the one rolling pre-release `desktop-edge` (no release per
// build; the build keeps only its git tag desktop-v<version>). A promotion puts the build of its commit on the
// service's own release: the beta vX.Y.Z-beta.N and the release vX.Y.Z carry the desktop files (desktop-channel.yml).
// Each release with desktop files names its build in its body (<!-- desktop: desktop-v<version> -->). The app follows
// the person's channel, the file the service and Settings › Maintenance use (~/.taskdesk/update-channel,
// TASKDESK_UPDATE_CHANNEL first): edge the desktop-edge build, beta the newest beta or release, stable the newest
// release. An app without a channel file starts on the channel of its own build and writes that file, so Settings ›
// Maintenance can switch it. No channel goes back: only a newer build than the running one is taken.
// Apps from before this (until 0.5.0-beta.1) read the releases desktop-v<version> and the pointer releases
// desktop-beta/desktop-stable instead: desktop-channel.yml keeps a bridge for them until LEGACY_UNTIL (below).
const CHANNELS = ['stable', 'beta', 'edge'];

/** A channel word as the service reads it: stable, beta or edge (`trunk` is edge's old name), else null. */
function channelOf(text) {
  const c = String(text || '').trim().toLowerCase();
  if (c === 'trunk') return 'edge';
  return CHANNELS.includes(c) ? c : null;
}

/** The channel file of this person: <TASKDESK_DATA or ~/.dreamshift (~/.taskdesk before the move)>/update-channel
 *  (server/serverupdate.ts). */
function channelFile(env = process.env, home = require('node:os').homedir()) {
  return env.TASKDESK_UPDATE_CHANNEL_FILE || path.join(env.TASKDESK_DATA || homeDataDir(home), 'update-channel');
}

/**
 * The channel the app updates on: TASKDESK_UPDATE_CHANNEL, else the channel file, else stable. It never writes: a
 * stable file written before the first update check (firstChannel) would keep a new Beta install on stable (#1203).
 */
function updateChannel({ env = process.env, file = channelFile(env), fsx = fs } = {}) {
  const fromEnv = channelOf(env.TASKDESK_UPDATE_CHANNEL);
  if (fromEnv) return fromEnv;
  let text = null;
  try {
    text = fsx.readFileSync(file, 'utf8');
  } catch {}
  return channelOf(text) || 'stable';
}

/**
 * Writes the channel the app follows from now on (the channel file, like the service's POST /api/update-channel).
 * Returns the channel, or null for a word that is no channel or a file that can not be written. A channel set by
 * TASKDESK_UPDATE_CHANNEL still wins when the app reads it, so the answer is what `updateChannel` says afterwards.
 */
function setUpdateChannel(channel, { env = process.env, file = channelFile(env), fsx = fs } = {}) {
  const c = channelOf(channel);
  if (!c) return null;
  try {
    fsx.mkdirSync(path.dirname(file), { recursive: true });
    fsx.writeFileSync(file, `${c}\n`);
  } catch {
    return null;
  }
  return updateChannel({ env, file, fsx });
}

/**
 * The channel a fresh install starts on: the channel of the build it was installed from (`current`), given the builds
 * the pointer releases name (versions, or null). The website's Stable download is stable's build, its Beta download
 * beta's (desktop-channel.yml), so the person starts where they chose: not newer than stable → stable; newer, but not
 * newer than beta → beta; newer than both (a build taken from the releases list) → edge.
 */
function startChannel(current, stable, beta) {
  if (!stable || !newer(current, stable)) return 'stable';
  if (beta && !newer(current, beta)) return 'beta';
  return 'edge';
}

/**
 * The channel to update on, like updateChannel, but an install without a channel file (its first check) starts on the
 * channel of its own build (startChannel) and writes it, so Settings › Maintenance shows it. `pointer(name)` gives the build
 * a pointer release names (releaseSource's .pointer). When GitHub does not answer: stable, nothing written (the next
 * check asks again).
 */
async function firstChannel({ env = process.env, file = channelFile(env), fsx = fs, pointer, current }) {
  const fromEnv = channelOf(env.TASKDESK_UPDATE_CHANNEL);
  if (fromEnv) return fromEnv;
  let text = null;
  try {
    text = fsx.readFileSync(file, 'utf8');
  } catch {}
  if (text !== null) return channelOf(text) || 'stable';
  let c;
  try {
    const [stable, beta] = await Promise.all([pointer('stable'), pointer('beta')]);
    c = startChannel(current, versionOfTag(stable), versionOfTag(beta));
  } catch {
    return 'stable';
  }
  try {
    fsx.mkdirSync(path.dirname(file), { recursive: true });
    fsx.writeFileSync(file, `${c}\n`);
  } catch {}
  return c;
}

/**
 * The channel this app hands on to a server it sets up (#1104): the env or the channel file when they name one, else
 * the build's own channel (startChannel, as firstChannel), so a new install knows it before its first update check
 * writes the file. Nothing is written here. `get()` asks the pointers when needed (at most `wait` ms, then what is
 * known); `now()` is the same without waiting (stable until the pointers answered).
 */
function ownChannel({ env = process.env, file = channelFile(env), fsx = fs, pointer, current, wait = 5000 }) {
  let guess = null;
  let asking = null;
  const known = () => {
    const fromEnv = channelOf(env.TASKDESK_UPDATE_CHANNEL);
    if (fromEnv) return fromEnv;
    let text = null;
    try {
      text = fsx.readFileSync(file, 'utf8');
    } catch {}
    return text !== null ? channelOf(text) || 'stable' : null;
  };
  const ask = () =>
    (asking ??= (async () => {
      const [stable, beta] = await Promise.all([pointer('stable'), pointer('beta')]);
      guess = startChannel(current, versionOfTag(stable), versionOfTag(beta));
    })()
      .catch(() => {})
      .finally(() => (asking = null)));
  const now = () => known() || guess || 'stable';
  async function get() {
    if (known() || guess) return now();
    let timer;
    await Promise.race([ask(), new Promise((r) => (timer = setTimeout(r, wait)))]);
    clearTimeout(timer);
    return now();
  }
  return { now, get };
}

/** The build a pointer release (desktop-beta, desktop-stable) names: the tag in its body, else null. */
function pointerTag(release) {
  const m = /<!--\s*desktop:\s*(desktop-v\d+\.\d+\.\d+)\s*-->/.exec(String(release?.body || ''));
  return m ? m[1] : null;
}

// The releases the channels read (docs/RELEASING.md, "Channels and promotion").
const EDGE_TAG = 'desktop-edge';
const STABLE_TAG = /^v\d+\.\d+\.\d+$/;
const BETA_TAG = /^v\d+\.\d+\.\d+-beta\.\d+$/;
// Until this date desktop-channel.yml keeps the bridge for apps from before the v… releases carried the desktop files
// (they read desktop-v<version> releases and the pointer releases desktop-beta / desktop-stable; LEGACY_UNTIL in
// scripts/desktop-files.mjs, the same date). After it: delete the bridge step there and these lines.
const LEGACY_UNTIL = '2027-03-31';
// How many pages of 100 releases a channel reads at most before it gives up (releaseSource).
const PAGES = 3;

/**
 * The desktop build a release carries, { version, tag }, else null: the build its body names (a v… release, the
 * rolling desktop-edge, a pointer), else a build release of its own (desktop-v<version>, published, not a pre-release:
 * the releases from before and the bridge).
 */
function buildOf(release) {
  if (!release || release.draft) return null;
  const named = pointerTag(release);
  const tag = named || (!release.prerelease && TAG.test(String(release.tag_name || '')) ? release.tag_name : null);
  return tag ? { version: versionOfTag(tag), tag } : null;
}

/** Whether a desktop release was built from a hotfix release/X.Y branch (not for the edge channel). */
function isHotfixRelease(release) {
  return /<!--\s*release-branch:\s*release\/\d+\.\d+\s*-->/.test(String(release?.body || ''));
}

const versionOfTag = (tag) => (TAG.exec(String(tag || '')) || []).slice(1).join('.');

/**
 * Where the releases come from for a channel: `fetch` (net.fetch), `list` the URL of the releases list (a test points
 * it at its own list, which then also holds desktop-edge). Returns async (channel) => [release, …] for the pick
 * functions below: edge the rolling release desktop-edge, beta the beta and service releases (vX.Y.Z-beta.N, vX.Y.Z)
 * that carry a desktop build, stable only vX.Y.Z. Each URL keeps its ETag: GitHub answers 304 to an unchanged one,
 * which does not count against its rate limit.
 */
function releaseSource({ fetch, repo = REPO, list = null, timeout = API_TIMEOUT }) {
  const own = !list;
  const base = `https://api.github.com/repos/${repo}/releases`;
  list = list || `${base}?per_page=100`;
  const cache = new Map();
  const get = async (url) => {
    const c = cache.get(url);
    const res = await fetch(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Dreamshift', ...(c?.etag ? { 'if-none-match': c.etag } : {}) }, signal: AbortSignal.timeout(timeout) });
    if (res.status === 304 && c) return c.data;
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    const data = await res.json();
    cache.set(url, { etag: res.headers.get('etag'), data });
    return data;
  };
  // GitHub orders the list by the date of each release's commit, so a stable promoted from an older commit can sit
  // below newer betas, builds from before and pointers: further pages are read until the channel finds a release.
  const page = async (n) => {
    const l = await get(n === 1 || !own ? list : `${list}&page=${n}`);
    return Array.isArray(l) ? l : [];
  };
  const source = async (channel) => {
    if (channel === 'edge') {
      // The rolling release is old by date, so it is asked for by its tag (a test's own list holds it).
      if (!own) return (await all()).filter((r) => r?.tag_name === EDGE_TAG && buildOf(r));
      const r = await get(`https://api.github.com/repos/${repo}/releases/tags/${EDGE_TAG}`);
      return r && buildOf(r) ? [r] : [];
    }
    const fits = (t) => STABLE_TAG.test(t) || (channel === 'beta' && BETA_TAG.test(t));
    for (let n = 1; n <= (own ? PAGES : 1); n++) {
      const l = await page(n);
      const found = l.filter((r) => fits(String(r?.tag_name || '')) && buildOf(r));
      if (found.length || l.length < 100) return found;
    }
    return [];
  };
  const all = () => page(1);
  // The build a channel has now (firstChannel, ownChannel): the newest build of stable or beta, as desktop-v<version>.
  source.pointer = async (name) => {
    let best = null;
    for (const r of await source(name)) {
      const b = buildOf(r);
      if (b && (!best || newer(b.version, best.version))) best = b;
    }
    if (best) return best.tag;
    // Until a beta or stable carries the desktop files (and until LEGACY_UNTIL), the pointer releases of before name
    // the channel's build, so a new install from the Beta links still starts on beta.
    if (new Date().toISOString().slice(0, 10) > LEGACY_UNTIL) return null;
    const p = own ? await get(`${base}/tags/desktop-${name}`) : (await all()).find((r) => r?.tag_name === `desktop-${name}`);
    return pointerTag(p) || null;
  };
  return source;
}

/** The Squirrel event this start is for (Setup.exe and Update.exe start the app with one), else null. */
function squirrelEvent(argv) {
  const a = (argv || []).find((x) => /^--squirrel-(install|updated|uninstall|obsolete)$/.test(String(x)));
  return a ? String(a).slice('--squirrel-'.length) : null;
}

/**
 * Whether `dir` (or one folder in it) holds a Dreamshift shortcut; symlinks are not followed. A "Taskdesk.lnk" from
 * before the rename does not count: an install that only has those gets the Dreamshift ones (repairMissingShortcuts).
 */
function hasDreamshiftShortcut(dir, fsx = fs, depth = 1) {
  let entries;
  try {
    entries = fsx.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((e) => /^Dreamshift.*\.lnk$/i.test(e.name) || (depth > 0 && e.isDirectory() && !e.isSymbolicLink() && hasDreamshiftShortcut(path.join(dir, e.name), fsx, depth - 1)));
}

/**
 * The shortcuts Squirrel made before the rename to Dreamshift: their name came from the exe's ProductName and
 * CompanyName, "Taskdesk" (Desktop\Taskdesk.lnk, Start Menu\Programs\Taskdesk\Taskdesk.lnk). The first update to a
 * Dreamshift build makes "Dreamshift.lnk" next to them (--createShortcut), then these go, so nobody has the app twice.
 * Squirrel ends that hook after 15 seconds, sometimes before they went: a normal start finishes it
 * (repairMissingShortcuts, replaceLegacyShortcuts). Only those exact files; the Start menu folder only when it is empty then. A taskbar pin stays (it still starts the
 * app). Remove this after 2027-06-30, once every install has updated past the rename.
 */
function legacyShortcuts(env = process.env, desktop = null) {
  const files = [];
  if (desktop) files.push(path.join(desktop, 'Taskdesk.lnk'));
  const folder = env.APPDATA ? path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Taskdesk') : null;
  if (folder) files.push(path.join(folder, 'Taskdesk.lnk'));
  return { files, folder };
}

/** Removes legacyShortcuts; never throws. */
function removeLegacyShortcuts(app, env = process.env, fsx = fs) {
  let desktop = null;
  try {
    desktop = app.getPath('desktop');
  } catch {}
  const { files, folder } = legacyShortcuts(env, desktop);
  for (const f of files) {
    try {
      fsx.rmSync(f, { force: true });
    } catch {}
  }
  try {
    if (folder && fsx.readdirSync(folder).length === 0) fsx.rmdirSync(folder);
  } catch {}
}

/**
 * An install from before the rename whose update hook ended before it was done still has Taskdesk.lnk: in the Start
 * menu and on the desktop, each one without a Dreamshift shortcut next to it gets one, and once Update.exe made them
 * the Taskdesk ones go (removeLegacyShortcuts). Nothing happens when no Taskdesk.lnk is left, so it runs at every start
 * (two file checks). Returns true when it started Update.exe. Never touches a taskbar pin. Remove with legacyShortcuts.
 */
function replaceLegacyShortcuts(app, { update, exe, env, fsx, spawnFn }) {
  let desktop = null;
  try {
    desktop = app.getPath('desktop');
  } catch {}
  const programs = path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const has = (f) => {
    try {
      return fsx.existsSync(f);
    } catch {
      return false;
    }
  };
  const oldStart = has(path.join(programs, 'Taskdesk', 'Taskdesk.lnk'));
  const oldDesktop = !!desktop && has(path.join(desktop, 'Taskdesk.lnk'));
  if (!oldStart && !oldDesktop) return false;
  const locations = [];
  if (oldStart && !hasDreamshiftShortcut(programs, fsx)) locations.push('StartMenu');
  if (oldDesktop && !hasDreamshiftShortcut(desktop, fsx, 0)) locations.push('Desktop');
  if (!locations.length) {
    removeLegacyShortcuts(app, env, fsx);
    return false;
  }
  const child = spawnFn(update, [`--createShortcut=${exe}`, `--shortcut-locations=${locations.join(',')}`], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.on('close', (code) => {
    if (code === 0) removeLegacyShortcuts(app, env, fsx);
  });
  return true;
}

/**
 * Squirrel cancels `--squirrel-install` after 15 seconds, sometimes before `--createShortcut` finished (#1474).
 * The first start after an install creates missing shortcuts; a later start a missing Start menu shortcut once
 * per version (one the person deleted stays deleted). Shortcuts from before the rename are replaced first
 * (replaceLegacyShortcuts). Never throws.
 */
function repairMissingShortcuts(app, { argv = process.argv, execPath = process.execPath, env = process.env, fsx = fs, exists = fs.existsSync, spawnFn = spawn } = {}) {
  try {
    const update = updateExe(execPath);
    const exe = path.basename(execPath);
    if (!windowsIdentity(execPath, exists).installed || path.basename(path.dirname(update)).toLowerCase() !== 'taskdesk') return false;
    if (!/^[A-Za-z0-9._-]+\.exe$/i.test(exe) || !env.APPDATA) return false;
    const version = app.getVersion();
    const marker = path.join(app.getPath('userData'), 'shortcut-repair');
    let seen = null;
    try {
      seen = fsx.readFileSync(marker, 'utf8').trim();
    } catch {}
    const replaced = replaceLegacyShortcuts(app, { update, exe, env, fsx, spawnFn });
    const startMenu = hasDreamshiftShortcut(path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), fsx);
    const first = argv.includes('--squirrel-firstrun');
    const repair = !replaced && (first ? !startMenu || !hasDreamshiftShortcut(app.getPath('desktop'), fsx) : seen !== version && !startMenu);
    if (seen !== version) {
      fsx.mkdirSync(path.dirname(marker), { recursive: true });
      fsx.writeFileSync(marker, `${version}\n`);
    }
    if (repair) spawnFn(update, [`--createShortcut=${exe}`, '--shortcut-locations=StartMenu,Desktop'], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {});
    return replaced || repair;
  } catch {
    return false;
  }
}

/** "1.2.3" → [1, 2, 3], else null. */
function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || ''));
  return m ? m.slice(1).map(Number) : null;
}

function newer(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/**
 * The name a person reads for a release: its title says "Taskdesk desktop 0.3.3 (build 195)" (desktop-release.yml;
 * docs/RELEASING.md, "Version names"), so "0.3.3 (build 195)"; a release from before names only its technical
 * version, which then shows. The technical `version` stays what the updaters compare.
 */
function shownOf(release, version) {
  // A beta or a release: its own version and the build (the technical version's last number).
  const tag = String(release?.tag_name || '');
  if ((STABLE_TAG.test(tag) || BETA_TAG.test(tag)) && parse(version)) return `${tag.slice(1)} (build ${parse(version)[2]})`;
  const m = /^(?:Dreamshift|Taskdesk) (?:desktop|edge) (\d+\.\d+\.\d+(?: \(build \d+\))?)$/.exec(String(release?.name || '').trim());
  return m ? m[1] : version;
}

/**
 * The newest desktop release of GitHub's release list that is newer than `current`, as {version, shown, feed, size}, else null.
 * Only releases with a desktop build (buildOf) that carry a RELEASES file count (a release still uploading does not).
 */
function pickRelease(releases, current, repo = REPO) {
  let best = null;
  for (const r of Array.isArray(releases) ? releases : []) {
    const b = buildOf(r);
    if (!b) continue;
    if (!(r.assets || []).some((a) => a?.name === 'RELEASES')) continue;
    const version = b.version;
    if (!newer(version, current)) continue;
    // The full package Squirrel downloads: its size is the download's 100 % (Update Now's progress bar).
    const full = (r.assets || []).find((a) => /-full\.nupkg$/i.test(String(a?.name || '')));
    if (!best || newer(version, best.version)) best = { version, shown: shownOf(r, version), feed: `https://github.com/${repo}/releases/download/${r.tag_name}`, size: Number(full?.size) || 0 };
  }
  return best;
}

// macOS (Squirrel.Mac, Electron's autoUpdater): each release with a desktop build carries the signed and notarized app of
// each architecture as a zip and its JSON feed (scripts/mac-sign.mjs makes them: Taskdesk-darwin-arm64.zip with
// RELEASES-darwin-arm64.json, and the same for x64). The app picks the newest release like on Windows and points
// autoUpdater at the feed of its own architecture (serverType 'json'); Squirrel.Mac downloads the zip, checks that it is
// signed by the same Developer ID and swaps the app at the next start (or at once with Update Now). The service the app
// carries (electron/localservice.cjs) updates with it. An unsigned app (a local build) cannot update: 'error'.
// The earlier releases were one universal app (Taskdesk-darwin-universal.zip, RELEASES.json) and the apps installed from
// them look for exactly these two names: the release keeps publishing them until 2026-12-20 (LEGACY_UNIVERSAL_UNTIL in
// scripts/mac-sign.mjs); the app inside already updates into its own architecture's zip.
const MAC_ZIP = 'Taskdesk-darwin-universal.zip';
const MAC_FEED = 'RELEASES.json';

/** The zip and feed names of this Mac app's architecture (`arch`: process.arch; Intel apps on Apple silicon say x64). */
function macAssets(arch = process.arch) {
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  return { zip: `Taskdesk-darwin-${a}.zip`, feed: `RELEASES-darwin-${a}.json` };
}

/** The newest desktop release newer than `current` that carries this architecture's Mac zip and feed: {version, shown, feed, size}. */
function pickMacRelease(releases, current, repo = REPO, arch = process.arch) {
  let best = null;
  const names = macAssets(arch);
  for (const r of Array.isArray(releases) ? releases : []) {
    const b = buildOf(r);
    if (!b) continue;
    const zip = (r.assets || []).find((a) => a?.name === names.zip);
    if (!zip || !(r.assets || []).some((a) => a?.name === names.feed)) continue;
    const version = b.version;
    if (!newer(version, current)) continue;
    if (!best || newer(version, best.version)) best = { version, shown: shownOf(r, version), feed: `https://github.com/${repo}/releases/download/${r.tag_name}/${names.feed}`, size: Number(zip.size) || 0 };
  }
  return best;
}

/**
 * The channel an Intel Mac app reads when its own has no newer Intel app, else null. Edge builds carry only the Apple
 * silicon app (desktop-release.yml); the Intel app is built when a promotion puts a build on beta or stable
 * (desktop-channel.yml). So an Intel app on edge takes the newest beta (or release) instead of standing still.
 */
function macFallbackChannel(channel, arch = process.arch) {
  return channel === 'edge' && arch !== 'arm64' ? 'beta' : null;
}

/**
 * How much of version `version`'s package Squirrel has downloaded so far: the biggest .nupkg of that version in the
 * install's packages\ folder (it writes the file there while it downloads). `entries`: [{name, size}].
 */
function downloadedBytes(entries, version) {
  let most = 0;
  for (const e of Array.isArray(entries) ? entries : []) {
    const name = String(e?.name || '');
    if (!/\.nupkg$/i.test(name) || !name.includes(`-${version}-`)) continue;
    most = Math.max(most, Number(e.size) || 0);
  }
  return most;
}

/** Started with --update-now (TaskdeskSetup.exe run over an installed Dreamshift): Update Now at once. */
function wantsUpdateNow(argv) {
  return (argv || []).some((a) => String(a) === '--update-now');
}

/** Update.exe of a Squirrel install: one folder above the running app-<version>\ folder. */
function updateExe(execPath = process.execPath) {
  return path.resolve(path.dirname(execPath), '..', 'Update.exe');
}

/**
 * Windows › Installed apps shows the Uninstall key's DisplayIcon, %LOCALAPPDATA%\taskdesk\app.ico. Squirrel writes that
 * file only at install, so an install from before the rename kept the Taskdesk ring there after every update (#5202),
 * while its shortcuts and taskbar pin already showed Dreamshift. Like every icon Windows itself shows, it does not wait
 * for the in-app reveal: every start (main.cjs, after repairMissingShortcuts) puts `iconFile` (assets/Dreamshift.ico)
 * there when the file there differs. Only in a Squirrel install; returns true when it wrote the file; never throws.
 * Remove after 2027-06-30 with legacyShortcuts.
 */
function refreshInstalledIcon(iconFile, { execPath = process.execPath, exists = fs.existsSync, fsx = fs, reg = regDisplayIcon } = {}) {
  try {
    if (!windowsIdentity(execPath, exists).installed) return false;
    const target = path.join(path.dirname(updateExe(execPath)), 'app.ico');
    // Squirrel names the icon in the Uninstall key only when it downloads app.ico itself, and it skips that when the
    // file is already there. A fresh install's first start (--squirrel-firstrun, before Squirrel writes the key) put
    // the file there first, so Installed apps showed a blank icon: the key gets its DisplayIcon from here too.
    try {
      reg(target);
    } catch {}
    const want = fsx.readFileSync(iconFile);
    let have = null;
    try {
      have = fsx.readFileSync(target);
    } catch {}
    if (have && Buffer.compare(have, want) === 0) return false;
    // Through a temp file and a rename, so a crash mid-write never leaves Installed apps a broken icon.
    const tmp = `${target}.tmp-${process.pid}`;
    fsx.writeFileSync(tmp, want);
    fsx.renameSync(tmp, target);
    return true;
  } catch {
    return false;
  }
}

/** Squirrel's Uninstall key (its id `taskdesk`, never renamed: build-desktop.mjs). */
const UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\taskdesk';

/**
 * Names `icon` as the Uninstall key's DisplayIcon when the key has none (refreshInstalledIcon). In the background,
 * through reg.exe: a start never waits for it, and a failure only leaves the icon as it was.
 */
function regDisplayIcon(icon, run = require('node:child_process').execFile) {
  const opts = { windowsHide: true, timeout: 10_000 };
  run('reg', ['query', UNINSTALL_KEY, '/v', 'DisplayIcon'], opts, (err) => {
    if (!err) return;
    run('reg', ['add', UNINSTALL_KEY, '/v', 'DisplayIcon', '/t', 'REG_SZ', '/d', icon, '/f'], opts, () => {});
  });
}

/**
 * The sign-in entry of a Squirrel install (app.setLoginItemSettings): Update.exe --processStart Taskdesk.exe, which
 * starts the newest app-<version>\ folder. The args go in bare: Electron quotes each one itself when it writes the
 * Run key (AddQuoteForArg), so a name quoted here reached Update.exe as "Taskdesk.exe", quotes included, and Squirrel
 * failed with "Illegal characters in path": Dreamshift never started at sign-in.
 */
function loginItem(openAtLogin, execPath = process.execPath) {
  return { openAtLogin, path: updateExe(execPath), args: ['--processStart', path.basename(execPath)] };
}

/**
 * What a Windows start writes for the sign-in entry `item` (app.setLoginItemSettings), or null for nothing.
 * `current` is app.getLoginItemSettings for that path and args, `name` the entry's name (the app's AppUserModelID).
 * The person turns the entry off in Task Manager › Startup apps or Settings › Apps › Startup: Windows keeps the Run
 * key and marks it off in Explorer\StartupApproved\Run. Electron's `enabled` defaults to true, and then it deletes
 * that mark (SetLoginItemSettings in shell/browser/browser_win.cc), so writing the entry at every start switched it on
 * again. An entry that is already right is left alone; one that gets a new command (an older Run key) keeps the
 * person's off, like XDG autostart's Hidden=true on Linux (linux.cjs).
 */
function startupItem(item, current, name) {
  if (current?.openAtLogin) return null;
  const off = (current?.launchItems || []).some(
    (i) => i.scope === 'user' && String(i.name).toLowerCase() === String(name).toLowerCase() && i.enabled === false,
  );
  return off ? { ...item, enabled: false } : item;
}

// The AppUserModelID Squirrel writes into the shortcuts it makes: com.squirrel.<nuspec id>.<exe without .exe>
// (scripts/build-desktop.mjs: name 'taskdesk', exe Taskdesk.exe). The installed app must claim exactly this id, so
// the taskbar finds its shortcut (icon, name, how to start it again) and notifications work.
const SQUIRREL_ID = 'com.squirrel.taskdesk.Taskdesk';

/**
 * Who this Windows start is on the taskbar: `appId` for the process and `details` for each window
 * (BrowserWindow.setAppDetails: the window's own AppUserModelID plus the icon, command and name the taskbar uses for
 * its button and a pin).
 *
 * Installed by Squirrel (Update.exe one folder above app-<version>\): the shortcuts' id, and the stable files of the
 * install (the Taskdesk.exe stub in the install folder carries our icon, Update.exe --processStart starts the newest
 * version), never the app-<version>\ folder an update deletes.
 *
 * Anything else (the zip unpacked somewhere, a dev run): no shortcut carries Squirrel's id there, so claiming it gave
 * the taskbar an id without a shortcut and the button showed Windows' generic icon (and a pin of an earlier copy could
 * take the id over). Such a start gets an id of its own per folder, and the window names this exe as its icon and
 * command.
 */
function windowsIdentity(execPath = process.execPath, exists = fs.existsSync) {
  const exe = path.basename(execPath);
  const update = updateExe(execPath);
  const name = 'Dreamshift';
  if (/^app-\d/i.test(path.basename(path.dirname(execPath))) && exists(update)) {
    const root = path.dirname(update);
    return {
      installed: true,
      appId: SQUIRREL_ID,
      details: { appId: SQUIRREL_ID, appIconPath: path.join(root, exe), appIconIndex: 0, relaunchCommand: `"${update}" --processStart "${exe}"`, relaunchDisplayName: name },
    };
  }
  const folder = require('node:crypto').createHash('sha256').update(path.dirname(execPath).toLowerCase()).digest('hex').slice(0, 10);
  const appId = `Taskdesk.Desktop.Portable.${folder}`;
  return {
    installed: false,
    appId,
    details: { appId, appIconPath: execPath, appIconIndex: 0, relaunchCommand: `"${execPath}"`, relaunchDisplayName: name },
  };
}

/**
 * An uninstall through Windows, done as Windows apps do it (Firefox, Inno Setup and NSIS uninstallers): the program
 * goes completely, and the person decides about their data, kept by default.
 *
 * - The install folder `%LOCALAPPDATA%\taskdesk` goes completely. Squirrel's Update.exe cannot delete itself (it runs
 *   the uninstall) and left it, sometimes with an app folder and a .dead mark, behind; a later TaskdeskSetup.exe then
 *   found "Dreamshift" there. Only that folder with its Update.exe, never anything else.
 * - One question: delete the settings too (the server connection and sign-ins in `settings`, Electron's userData
 *   `%APPDATA%\Taskdesk`, and the app's own files in `%USERPROFILE%\.taskdesk`, `homeFiles`)? No is the default:
 *   a new install is set up again at once. A silent uninstall (`-s`/`--silent`, winget) asks nothing and keeps them.
 *
 * Squirrel ends an uninstall hook after a few seconds, so a hidden PowerShell of its own asks and cleans up: it waits
 * for that Update.exe (`parentPid`, at most 2 min) before it deletes anything. Null when the folder is not Squirrel's.
 */
function uninstallCleanup({ execPath = process.execPath, exists = fs.existsSync, settings = null, homeFiles = [], homeDir = null, homeLink = null, parentPid = process.ppid, tmp = require('node:os').tmpdir() } = {}) {
  const update = updateExe(execPath);
  const root = path.dirname(update);
  if (path.basename(root).toLowerCase() !== 'taskdesk' || !exists(update)) return null;
  const q = (x) => `'${String(x).replace(/'/g, "''")}'`;
  const de = 'Dreamshift wird deinstalliert. Sollen auch deine Einstellungen gelöscht werden?\n\nDazu gehören die Verbindung zu deinem Server und deine Anmeldungen. Behältst du sie, ist Dreamshift nach einer neuen Installation gleich wieder eingerichtet.';
  const en = 'Dreamshift is being uninstalled. Delete your settings too?\n\nThey hold the connection to your server and your sign-ins. Keep them, and Dreamshift is set up again right after a new install.';
  const lines = [
    // Out of the install folder first: Windows never deletes a folder a process works in, and the app (so this
    // script) started in app-<version>\. A log of the run in %TEMP% for when something stays behind.
    'Set-Location -LiteralPath $env:TEMP',
    "Start-Transcript -Path (Join-Path $env:TEMP 'taskdesk-uninstall.log') -Force | Out-Null",
    `$u = ${q(update)}; $r = ${q(root)}`,
    // A silent uninstall (winget, scripts) asks nothing and keeps the settings. The launcher found that out while
    // Update.exe still ran (by now it may have ended, and an unanswered question would wait forever).
    "$silent = ($env:TASKDESK_UNINSTALL_SILENT -ne '0')",
    '$wipe = $false',
  ];
  if (settings) {
    lines.push(
      'if (-not $silent) {',
      '  Add-Type -AssemblyName System.Windows.Forms',
      // The person's language; a hidden topmost window as the owner, so the question is not behind other windows.
      `  $t = if ((Get-UICulture).TwoLetterISOLanguageName -eq 'de') { ${q(de)} } else { ${q(en)} }`,
      '  $o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }',
      "  $a = [System.Windows.Forms.MessageBox]::Show($o, $t, 'Dreamshift', 'YesNo', 'Question', 'Button2')",
      "  $wipe = ($a -eq 'Yes')",
      '}',
    );
  }
  lines.push(
    'for ($i = 0; $i -lt 120; $i++) { if (-not (Get-Process -Name Update -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $u })) { break }; Start-Sleep -Seconds 1 }',
    'Start-Sleep -Seconds 2',
    'Remove-Item -LiteralPath $r -Recurse -Force -ErrorAction SilentlyContinue',
  );
  if (settings) {
    lines.push(
      'if ($wipe) {',
      `  Remove-Item -LiteralPath ${q(settings)} -Recurse -Force -ErrorAction SilentlyContinue`,
      ...homeFiles.map((f) => `  Remove-Item -LiteralPath ${q(f)} -Recurse -Force -ErrorAction SilentlyContinue`),
      ...(homeDir ? [`  if ((Test-Path -LiteralPath ${q(homeDir)}) -and -not (Get-ChildItem -LiteralPath ${q(homeDir)} -Force)) { Remove-Item -LiteralPath ${q(homeDir)} -Force -ErrorAction SilentlyContinue }`] : []),
      // The old name's junction once its folder is gone: only the junction itself, never what it leads to.
      ...(homeLink ? [`  $l = Get-Item -LiteralPath ${q(homeLink)} -Force -ErrorAction SilentlyContinue; if ($l -and $l.LinkType -eq 'Junction' -and -not (Test-Path -LiteralPath ${q(homeDir || homeLink)})) { [IO.Directory]::Delete(${q(homeLink)}) }`] : []),
      '}',
    );
  }
  const scriptPath = path.join(tmp, 'taskdesk-uninstall.ps1');
  lines.push(`Remove-Item -LiteralPath ${q(scriptPath)} -Force -ErrorAction SilentlyContinue`, 'Stop-Transcript | Out-Null');
  const script = lines.join('\n');
  // How it starts (tried on the Windows runner): a PowerShell started with Node's `detached` (DETACHED_PROCESS, no
  // console at all) ends at once, before its first line. One started without it gets a hidden console of its own but
  // sits in libuv's job, which ends it with the app. So a short launcher (not detached, hidden) starts the real one
  // with Start-Process: a new hidden console, and as a grandchild it leaves that job (libuv's job allows silent
  // breakaway). The script lives in a file (the caller writes `scriptPath`) and is read as a script block, so no
  // execution policy and no quoting through two command lines.
  const enc = (text) => Buffer.from(text, 'utf16le').toString('base64');
  const inner = enc(`& ([scriptblock]::Create([IO.File]::ReadAllText(${q(scriptPath)})))`);
  // The launcher runs while the hook (so Update.exe, `parentPid`) waits for it: it reads Update.exe's command line
  // (-s/--silent: ask nothing) and hands the answer on in the environment. Unreadable counts as silent: better keep
  // the settings than a question nobody answers.
  const silentCheck = `$env:TASKDESK_UNINSTALL_SILENT = '1'; try { $cl = (Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(parentPid) || 0}').CommandLine; if ($cl -and $cl -notmatch '(^|\\s)(-s|--silent)(\\s|$)') { $env:TASKDESK_UNINSTALL_SILENT = '0' } } catch {}`;
  const launcher = `${silentCheck}; Start-Process -FilePath powershell.exe -WindowStyle Hidden -WorkingDirectory $env:TEMP -ArgumentList '-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','${inner}'`;
  // The launcher goes in as plain text (-Command), not encoded: McAfee's Real Protect stops an encoded PowerShell that
  // starts another hidden encoded one as malware (RealProtect.DecodedPowershell), CreateProcess fails (Node: spawn
  // UNKNOWN), and the uninstall neither asked nor cleaned up. Plain, nothing in it needs quoting: no path, no double
  // quote, only a pid and the inner command's base64.
  return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', launcher], root, script, scriptPath, launcher };
}

/** The app's own files in `%USERPROFILE%\.dreamshift` (`.taskdesk` before the move) on Windows (no service runs there),
 *  for "delete my settings". `link`: the old name, a junction to `dir` once moved (electron/dreamshift-paths.cjs). */
function windowsHomeFiles(home = require('node:os').homedir(), fsx = fs) {
  const dir = homeDataDir(home, fsx);
  const old = path.join(home, '.taskdesk');
  return { dir, link: dir === old ? null : old, files: ['update-channel', 'dictation.json', 'chrome-extension'].map((f) => path.join(dir, f)) };
}

/**
 * A Squirrel event start: make or remove the shortcuts (Start menu, desktop) and quit. True when the app must not go
 * on (the caller returns at once).
 */
function handleSquirrelEvent(app, argv = process.argv) {
  const event = squirrelEvent(argv);
  if (!event) return false;
  const exe = path.basename(process.execPath);
  const run = (args) => {
    try {
      spawn(updateExe(), args, { detached: true }).on('close', () => app.quit());
    } catch {
      app.quit();
    }
  };
  if (event === 'install') run([`--createShortcut=${exe}`, '--shortcut-locations=StartMenu,Desktop']);
  else if (event === 'updated') {
    // The Dreamshift shortcuts first, then the ones named Taskdesk from before the rename go (legacyShortcuts).
    try {
      spawn(updateExe(), [`--createShortcut=${exe}`, '--shortcut-locations=StartMenu,Desktop'], { detached: true }).on('close', () => {
        removeLegacyShortcuts(app);
        app.quit();
      });
    } catch {
      app.quit();
    }
  }
  else if (event === 'uninstall') {
    // Dreamshift no longer starts at sign-in, then the shortcuts go (and below, the taskdesk:// handler).
    try {
      app.setLoginItemSettings(loginItem(false));
    } catch {}
    // The app quits once the shortcuts are gone and the cleanup's launcher handed over (at most 10 s).
    let open = 2;
    const done = () => {
      if (--open === 0) app.quit();
    };
    removeLegacyShortcuts(app);
    try {
      spawn(updateExe(), [`--removeShortcut=${exe}`, '--shortcut-locations=StartMenu,Desktop'], { detached: true }).on('close', done);
    } catch {
      done();
    }
    // Then the whole install folder goes, and the settings too when the person says so (uninstallCleanup). Each step
    // goes into %TEMP%\taskdesk-uninstall-hook.log: an uninstall leaves nothing else to look at afterwards.
    const os = require('node:os');
    const note = (line) => {
      try {
        fs.appendFileSync(path.join(os.tmpdir(), 'taskdesk-uninstall-hook.log'), `${new Date().toISOString()} ${line}\n`);
      } catch {}
    };
    note(`uninstall hook ${process.execPath} parent ${process.ppid}`);
    // taskdesk:// links: every start names its own exe in HKCU\Software\Classes\taskdesk (main.cjs). Left behind, the
    // entry names a deleted exe, and Windows answers an invite link with "Application not found" instead of offering
    // the browser or the next install. Electron removes the entry only while it names this exe.
    // The same for dreamshift://, the scheme's new name (deeplink.cjs SCHEMES).
    for (const scheme of ['taskdesk', 'dreamshift']) {
      try {
        note(`${scheme}:// handler removed: ${app.removeAsDefaultProtocolClient(scheme)}`);
      } catch (err) {
        note(`${scheme}:// handler not removed: ${err && err.message}`);
      }
    }
    try {
      const h = windowsHomeFiles();
      const c = uninstallCleanup({ settings: app.getPath('userData'), homeFiles: h.files, homeDir: h.dir, homeLink: h.link });
      if (!c) {
        note(`no cleanup: ${updateExe()} is not Squirrel's taskdesk folder or missing`);
        done();
      } else {
        // With a byte order mark, so Windows PowerShell reads the German question right.
        fs.writeFileSync(c.scriptPath, `\ufeff${c.script}`, 'utf8');
        const child = spawn(c.file, c.args, { cwd: os.tmpdir(), stdio: 'ignore', windowsHide: true });
        const timer = setTimeout(() => {
          note('cleanup launcher still runs after 10 s');
          done();
        }, 10_000);
        let ended = false;
        const end = (what) => {
          if (ended) return;
          ended = true;
          clearTimeout(timer);
          note(what);
          done();
        };
        child.on('error', (err) => end(`cleanup did not start: ${err.message}`));
        child.on('exit', (code) => end(`cleanup handed over, launcher exit ${code}`));
        note(`cleanup launcher started, pid ${child.pid}`);
      }
    } catch (err) {
      note(`cleanup failed: ${err && err.message}`);
      done();
    }
  } else app.quit(); // obsolete: an older version after an update
  return true;
}

/**
 * The updater of the installed Windows app. `state()`: idle | checking | downloading | ready | latest | error | off.
 * `now()` checks at once and, once the new version is downloaded, restarts into it.
 */
function setup({ app, autoUpdater, net, log = () => {}, onChange = () => {}, onProgress = () => {}, repo = REPO, mac = false, arch = process.arch, channel = null, beforeInstall = () => {}, installFailed = () => {}, isInstalled = null, every = EVERY, firstAfter = 60_000 }) {
  // beforeInstall: called right before the app quits to install (Electron closes the windows before before-quit, and
  // nothing may start the app again from then on: main.cjs quitGuard, mesh.portPlan). installFailed: the updater
  // reported an error after that, so no quit follows and the app goes on (quitguard.cjs cancel).
  let installing = false;
  const install = () => {
    installing = true;
    try {
      beforeInstall();
    } catch {}
    autoUpdater.quitAndInstall();
  };
  // mac: the Mac app that carries its service (Squirrel.Mac, see pickMacRelease); else Windows (Squirrel.Windows).
  // `isInstalled`: the tests'.
  const installed = isInstalled ?? (mac ? process.platform === 'darwin' && app.isPackaged : process.platform === 'win32' && app.isPackaged && fs.existsSync(updateExe()));
  let state = installed ? 'idle' : 'off';
  let version = null; // the technical version (Squirrel's package names, the comparisons)
  let shown = null; // what a person reads: "0.3.3 (build 195)" (shownOf)
  let installWhenReady = false;
  let busy = false;
  const releases = releaseSource({ fetch: (u, o) => net.fetch(u, o), repo });
  channel = channel || (() => firstChannel({ pointer: releases.pointer, current: app.getVersion() }));
  let size = 0; // the full package's size, from the release
  let watch = null;
  // While Squirrel downloads: the bytes so far, read from the packages folder twice a second (Electron's autoUpdater
  // reports no progress of its own on Windows).
  const stopWatch = () => {
    if (watch) clearInterval(watch);
    watch = null;
  };
  const startWatch = () => {
    stopWatch();
    const dir = path.join(path.dirname(updateExe()), 'packages');
    watch = setInterval(() => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir).map((name) => ({ name, size: fs.statSync(path.join(dir, name)).size }));
      } catch {}
      onProgress({ received: downloadedBytes(entries, version), total: size });
    }, 500);
  };
  const set = (s, v) => {
    state = s;
    if (v) version = v;
    if (s === 'downloading' && !mac) startWatch(); // Squirrel.Mac writes no packages folder to watch
    else stopWatch();
    onChange(state, shown || version);
  };
  if (!installed) return { state: () => state, version: () => version, shown: () => shown || version, now: async () => 'off' };

  autoUpdater.on('error', (err) => {
    busy = false;
    installWhenReady = false;
    log('error', err?.message || err);
    if (installing) {
      installing = false;
      try {
        installFailed(err);
      } catch {}
    }
    set('error');
  });
  autoUpdater.on('update-not-available', () => {
    busy = false;
    installWhenReady = false;
    set('latest');
  });
  autoUpdater.on('update-available', () => set('downloading'));
  autoUpdater.on('update-downloaded', () => {
    busy = false;
    set('ready');
    log('downloaded', version);
    if (installWhenReady) {
      installWhenReady = false;
      install();
    }
  });

  async function check() {
    if (busy || state === 'ready') return state === 'ready';
    busy = true;
    set('checking');
    try {
      const pickOn = async (c) => (mac ? pickMacRelease(await releases(c), app.getVersion(), repo, arch) : pickRelease(await releases(c), app.getVersion(), repo));
      const ch = await channel();
      let pick = await pickOn(ch);
      // An Intel Mac app on edge, which has only the Apple silicon app: the newest beta (macFallbackChannel).
      const fallback = mac ? macFallbackChannel(ch, arch) : null;
      if (!pick && fallback) pick = await pickOn(fallback);
      if (!pick) {
        busy = false;
        installWhenReady = false; // an Update Now pressed while this check ran ends here too
        set('latest');
        return false;
      }
      log('new version', pick.version, 'from', pick.feed);
      version = pick.version;
      shown = pick.shown || pick.version;
      size = pick.size || 0;
      autoUpdater.setFeedURL(mac ? { url: pick.feed, serverType: 'json' } : { url: pick.feed });
      autoUpdater.checkForUpdates(); // Squirrel downloads it; 'update-downloaded' follows
      return true;
    } catch (err) {
      busy = false;
      installWhenReady = false;
      log('check failed', err?.message || err);
      set('error');
      return false;
    }
  }

  if (firstAfter !== null) setTimeout(check, firstAfter); // not at the first second: the window comes first
  if (every !== null) setInterval(check, every); // `null`: the tests

  return {
    state: () => state,
    version: () => version,
    shown: () => shown || version,
    // Update Now: a downloaded version starts at once; else check, and restart when the download is done.
    // Answers 'restarting', 'downloading', 'latest' or 'error'.
    now: async () => {
      if (state === 'ready') {
        install();
        return 'restarting';
      }
      installWhenReady = true;
      const found = await check();
      if (found || busy) return 'downloading';
      installWhenReady = false;
      return state === 'latest' ? 'latest' : 'error';
    },
  };
}

// ---- Linux ----------------------------------------------------------------------------------------------------------
// Electron's autoUpdater has no Linux. Each release with a desktop build (desktop-edge, vX.Y.Z-beta.N, vX.Y.Z) carries, next to the Windows files, the Linux
// packages under fixed names (linuxAsset) and SHA256SUMS. The AppImage checks every 5 min like Windows: it downloads
// the new AppImage next to the running one, checks its SHA-256 (SHA256SUMS of the release, and GitHub's own digest of
// the asset when the API gives one), and swaps it in with one rename. The running app keeps its old file open (the
// rename only replaces the name), so nothing breaks; Update Now (⇧U) restarts into the new file, else the next start
// runs it. A .deb or .rpm install belongs to the package manager: the app only says a new version is out, with a link.

/** The release asset this Linux install updates from: the AppImage, or the package for a .deb/.rpm install. */
function linuxAsset(kind, arch = process.arch) {
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  if (kind === 'appimage') return a === 'arm64' ? 'Taskdesk-aarch64.AppImage' : 'Taskdesk-x86_64.AppImage';
  if (kind === 'deb') return a === 'arm64' ? 'taskdesk_arm64.deb' : 'taskdesk_amd64.deb';
  if (kind === 'rpm') return a === 'arm64' ? 'taskdesk-aarch64.rpm' : 'taskdesk-x86_64.rpm';
  return null;
}

/**
 * The newest desktop release newer than `current` that carries `asset` and SHA256SUMS, as
 * {version, shown, tag, url, sums, digest, page}, else null. `digest` is GitHub's "sha256:<hex>" of the asset, when known.
 */
function pickLinuxRelease(releases, current, asset, repo = REPO) {
  let best = null;
  for (const r of Array.isArray(releases) ? releases : []) {
    const b = buildOf(r);
    if (!b) continue;
    const assets = r.assets || [];
    const file = assets.find((a) => a?.name === asset);
    const sums = assets.find((a) => a?.name === 'SHA256SUMS');
    if (!file || !sums) continue;
    const version = b.version;
    if (!newer(version, current)) continue;
    if (best && !newer(version, best.version)) continue;
    const dl = `https://github.com/${repo}/releases/download/${r.tag_name}`;
    const digest = /^sha256:([0-9a-f]{64})$/.exec(String(file.digest || ''))?.[1] || null;
    best = { version, shown: shownOf(r, version), tag: r.tag_name, url: file.browser_download_url || `${dl}/${asset}`, sums: sums.browser_download_url || `${dl}/SHA256SUMS`, digest, page: r.html_url || `https://github.com/${repo}/releases/tag/${r.tag_name}` };
  }
  return best;
}

/** The SHA-256 of `name` in a SHA256SUMS file (`<hex>  <name>`, also `<hex> *<name>`), else null. */
function parseSums(text, name) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim());
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return null;
}

/** Where the new AppImage is downloaded: next to the running one (same folder, so the swap is one rename). */
const partFile = (appImage) => path.join(path.dirname(appImage), `.${path.basename(appImage)}.part`);

/**
 * Download `url` to the AppImage's folder, check its SHA-256 against `want` (and `digest`), then rename it over the
 * AppImage. Throws with a reason in words; on any failure (including a stalled or timed-out download) the partial file
 * is removed and the running AppImage stays as it was.
 */
async function swapAppImage({ fetch, url, want, digest, appImage, fsx = fs, onProgress = () => {}, idleTimeout = DOWNLOAD_IDLE_TIMEOUT, timeout = DOWNLOAD_TIMEOUT }) {
  if (!want) throw new Error('the release has no SHA-256 for this file');
  if (digest && digest !== want) throw new Error('SHA256SUMS and GitHub disagree on the file');
  const part = partFile(appImage);
  try {
    fsx.accessSync(path.dirname(appImage), fs.constants.W_OK);
  } catch {
    throw new Error(`cannot write to ${path.dirname(appImage)}`);
  }
  const ac = new AbortController();
  let idleTimer = null;
  let totalTimer = null;
  const resetIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    if (idleTimeout > 0) {
      idleTimer = setTimeout(() => ac.abort(new Error('download stalled')), idleTimeout);
      idleTimer.unref?.();
    }
  };
  if (timeout > 0) {
    totalTimer = setTimeout(() => ac.abort(new Error('download timed out')), timeout);
    totalTimer.unref?.();
  }
  resetIdle();
  let out = null;
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Dreamshift' }, signal: ac.signal });
    if (!res.ok || !res.body) {
      res?.body?.cancel?.().catch(() => {});
      throw new Error(`download answered ${res.status}`);
    }
    resetIdle();
    const { Readable, Transform } = require('node:stream');
    const { pipeline } = require('node:stream/promises');
    const source = Readable.fromWeb(res.body);
    const hash = crypto.createHash('sha256');
    const total = Number(res.headers?.get?.('content-length')) || 0;
    let received = 0;
    let told = 0;
    out = fsx.createWriteStream(part, { mode: 0o755 });
    await pipeline(
      source,
      new Transform({
        transform(chunk, _enc, cb) {
          if (chunk.length > 0) resetIdle();
          hash.update(chunk);
          received += chunk.length;
          if (Date.now() - told > 250) {
            told = Date.now();
            onProgress({ received, total });
          }
          cb(null, chunk);
        },
      }),
      out,
      { signal: ac.signal },
    );
    const got = hash.digest('hex');
    if (got !== want) throw new Error(`SHA-256 does not match (got ${got.slice(0, 12)}…, want ${want.slice(0, 12)}…)`);
    fsx.chmodSync(part, 0o755);
    fsx.renameSync(part, appImage);
  } catch (err) {
    if (out && !out.destroyed) out.destroy();
    try {
      fsx.rmSync(part, { force: true });
    } catch {}
    if (ac.signal.aborted && ac.signal.reason instanceof Error) throw ac.signal.reason;
    throw err;
  } finally {
    if (idleTimer !== null) clearTimeout(idleTimer);
    if (totalTimer !== null) clearTimeout(totalTimer);
  }
}

/**
 * The Linux updater. `kind`: 'appimage' (updates itself), 'deb' / 'rpm' (says a new version is out), anything else
 * off. States: idle | checking | downloading | ready | latest | available | error | off. `now()` answers
 * 'restarting', 'downloading', 'notice' (a .deb/.rpm: the download page opened), 'latest', 'error' or 'off'.
 * `api`: a releases list to read instead of GitHub's (the install check of CI points it at a local one, which holds desktop-edge too).
 */
function setupLinux({ app, net, shell, kind, appImage = process.env.APPIMAGE, restart: restartApp = null, log = () => {}, onChange = () => {}, onProgress = () => {}, notify = () => {}, repo = REPO, api = null, every = EVERY, firstAfter = 60_000, channel = null }) {
  const asset = linuxAsset(kind);
  const on = !!asset && (kind !== 'appimage' || (!!appImage && fs.existsSync(appImage)));
  let state = on ? 'idle' : 'off';
  let version = null;
  let shown = null; // what a person reads (shownOf)
  let page = null;
  let busy = null;
  const releases = releaseSource({ fetch: (u, o) => net.fetch(u, o), repo, list: api });
  channel = channel || (() => firstChannel({ pointer: releases.pointer, current: app.getVersion() }));
  let told = null;
  const set = (s) => {
    state = s;
    onChange(state, shown || version);
  };
  const fetch = (u, o) => net.fetch(u, o);
  const restart = () => {
    // main.cjs passes the app's one restart (linux.cjs restartApp: a waiter starts the AppImage's file once this
    // process is gone, #1110). Without it: the AppImage's own path (the mounted copy goes away with this process).
    if (restartApp) return void restartApp();
    app.relaunch({ execPath: appImage, args: process.argv.slice(1) });
    app.exit(0);
  };

  async function check() {
    if (!on || state === 'ready') return state === 'ready';
    if (busy) return busy;
    busy = (async () => {
      set('checking');
      try {
        const pick = pickLinuxRelease(await releases(await channel()), app.getVersion(), asset, repo);
        if (!pick) {
          set('latest');
          return false;
        }
        version = pick.version;
        shown = pick.shown || pick.version;
        page = pick.page;
        if (kind !== 'appimage') {
          set('available');
          if (told !== version) {
            told = version;
            notify(shown, page);
          }
          return true;
        }
        log('new version', version, 'from', pick.url);
        set('downloading');
        const sums = await fetch(pick.sums, { headers: { 'user-agent': 'Dreamshift' }, signal: AbortSignal.timeout(API_TIMEOUT) });
        if (!sums.ok) throw new Error(`SHA256SUMS answered ${sums.status}`);
        await swapAppImage({ fetch, url: pick.url, want: parseSums(await sums.text(), asset), digest: pick.digest, appImage, onProgress });
        log('ready', version);
        set('ready');
        return true;
      } catch (err) {
        log('check failed', err?.message || err);
        set('error');
        return false;
      } finally {
        busy = null;
      }
    })();
    return busy;
  }

  if (on && every) {
    setTimeout(check, firstAfter).unref?.();
    setInterval(check, every).unref?.();
  }

  return {
    state: () => state,
    version: () => version,
    shown: () => shown || version,
    page: () => page,
    check,
    restart,
    now: async () => {
      if (!on) return 'off';
      if (state === 'ready') {
        restart();
        return 'restarting';
      }
      const found = await check();
      if (state === 'available' && page) {
        void shell.openExternal(page);
        return 'notice';
      }
      if (state === 'ready') {
        restart();
        return 'restarting';
      }
      if (found) return 'downloading';
      return state === 'latest' ? 'latest' : 'error';
    },
  };
}

module.exports = { buildOf, EDGE_TAG, LEGACY_UNTIL, uninstallCleanup, windowsHomeFiles, wantsUpdateNow, shownOf, channelOf, channelFile, updateChannel, setUpdateChannel, startChannel, firstChannel, ownChannel, pointerTag, isHotfixRelease, releaseSource, squirrelEvent, repairMissingShortcuts, refreshInstalledIcon, regDisplayIcon, UNINSTALL_KEY, legacyShortcuts, removeLegacyShortcuts, pickRelease, pickMacRelease, macAssets, macFallbackChannel, MAC_ZIP, MAC_FEED, newer, downloadedBytes, updateExe, loginItem, startupItem, windowsIdentity, handleSquirrelEvent, setup, linuxAsset, pickLinuxRelease, parseSums, swapAppImage, setupLinux, REPO, SQUIRREL_ID };
