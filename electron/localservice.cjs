// The Dreamshift service the desktop app carries (macOS and Linux): scripts/build-desktop.mjs puts it into the app's
// resources as service/ (scripts/desktop-service.mjs: server/, the built web UI, the kit, node_modules and Node itself),
// so a person who only downloads the app gets Dreamshift with nothing else installed.
//
// macOS: the service is the launchd job dev.taskdesk.service, as scripts/install.sh makes it (always on, starts at
// login, restarts after a crash, keeps running while the app is closed; the link to a server, server/macagent.ts, needs
// it too). Its plist names the app's own Node and service and carries TASKDESK_DESKTOP, so a
// plist of install.sh (a Mac that runs a checkout) is never touched. A new app version writes a new plist (the version
// is in it) and the job is loaded again, so the service updates with the app. An app started from the disk image or a
// translocated copy (Gatekeeper) has no lasting path: the service then runs as a child of the app.
//
// Linux: the service runs as a child of the app while the app runs (an AppImage's files exist only while it runs). The
// app starts at sign-in (electron/linux.cjs), so it is there whenever the person is.
//
// An AppImage is mounted at a new random folder (/tmp/.mount_…) on every start, so nothing that outlives the app may name
// a path in it. ~/.local/share/taskdesk/service links to the current mount's service (`linkService`, at every start), and
// the kit writes that path into Claude Code's settings (kit/lib/util.mjs). Paths an older build wrote are moved to the
// link at start (`repairMounts`, until REPAIR_UNTIL).
//
// Data stays where every Dreamshift keeps it: ~/.taskdesk (TASKDESK_DATA), never inside the app.
// The pure parts are tested in localservice.test.cjs.

const fs = require('node:fs');
const path = require('node:path');
const { newer } = require('./updater.cjs');
const dreamshiftPaths = require('./dreamshift-paths.cjs');

const LABEL = 'dev.taskdesk.service';
const DEFAULT_PORT = 5270;

/** The service inside the app's resources, or null (a build without it: Windows, a dev run, install.sh's Mac app). */
function bundleOf(resourcesPath, exists = fs.existsSync) {
  if (!resourcesPath) return null;
  const root = path.join(resourcesPath, 'service');
  const node = path.join(root, 'runtime', 'bin', 'node');
  if (!exists(path.join(root, 'server', 'index.ts')) || !exists(node)) return null;
  return { root, node, bin: path.join(root, 'bin'), index: path.join(root, 'server', 'index.ts') };
}

/** The path of the AppImage's service that stays the same over restarts and updates (kit/lib/util.mjs reads it too):
 *  in ~/.local/share/dreamshift once that folder moved, before that in ~/.local/share/taskdesk. */
const serviceLink = (home, fsx = fs) => path.join(dreamshiftPaths.shareDir(home, fsx), 'service');

/**
 * Moves the person's Taskdesk folders to their Dreamshift names once (~/.taskdesk → ~/.dreamshift and the others, the
 * old names stay links; electron/dreamshift-paths.cjs, docs/dreamshift-paths.md). Only while no service of this person
 * runs on them: before the app starts its own service (child or launchd job, after the old job is gone) and on Windows
 * (no service) right at the start. Never throws: a failed move leaves the old folders in use. Returns the log lines.
 */
function moveFolders({ home, log = () => {}, env = process.env, move = dreamshiftPaths.movePerson } = {}) {
  const lines = [];
  try {
    const { results, sessions } = move(home, { env });
    for (const r of results) {
      if (r.result === 'kept' && !['conflict', 'mount', 'foreign'].includes(r.state)) continue;
      lines.push(...dreamshiftPaths.describe(r, home));
    }
    for (const l of sessions) lines.push(`Claude Code sessions: ${l}`);
  } catch (err) {
    lines.push(`folders not moved: ${err.message}`);
  }
  for (const l of lines) log(`dreamshift folders: ${l}`);
  return lines;
}

/**
 * Points the stable link at this start's mount. The new link replaces the old one in one step, so a connector that
 * starts meanwhile never finds it missing. Something there that is not a link is left alone. Returns whether the link
 * leads to `root` now.
 */
function linkService({ home, root, pid = process.pid, fs: fsx = fs }) {
  const link = serviceLink(home, fsx);
  const st = fsx.lstatSync(link, { throwIfNoEntry: false });
  if (st && !st.isSymbolicLink()) return false;
  if (st && fsx.readlinkSync(link) === root) return true;
  fsx.mkdirSync(path.dirname(link), { recursive: true });
  replaceLink(link, root, { pid, fs: fsx });
  return true;
}

/** Points a link somewhere else in one step. unlinkSync, not rmSync: newer Node refuses a link to a folder there. */
function replaceLink(link, target, { pid = process.pid, fs: fsx = fs } = {}) {
  const tmp = `${link}.${pid}.tmp`;
  if (fsx.lstatSync(tmp, { throwIfNoEntry: false })) fsx.unlinkSync(tmp);
  fsx.symlinkSync(target, tmp);
  fsx.renameSync(tmp, link);
}

/**
 * The service folder of a Dreamshift AppImage mount, where it is followed by something the kit starts or links to. Only at
 * the start of a value or after a quote or an @ (a shell command, an import in CLAUDE.md), so never inside other text.
 */
const IN_MOUNT = /(?<=^|['"@])\/(?:[^/'"\n]*[^/'"\n ]\/)*\.mount_[^/'"\n]+\/taskdesk\/resources\/service(?=\/(?:runtime\/bin\/node|kit\/))/gm;
const PACKAGE_SERVICE = '/opt/Dreamshift/resources/service';
const IN_OLD_PACKAGE = /(?<=^|['"@])\/opt\/Taskdesk\/resources\/service(?=\/(?:runtime\/bin\/node|kit\/))/gm;

/**
 * Old paths are repaired at start until REPAIR_UNTIL: AppImage mounts of builds before the stable link (since
 * 2026-12-17) and /opt/Taskdesk of the package before the rename (since 2026-12-26), so everyone who starts an updated
 * app in that time gets them moved once. A later change removes repairMounts, IN_MOUNT and IN_OLD_PACKAGE; linkService
 * stays. Someone who first starts a very old build after that has broken hooks until the next `taskdesk apply`.
 */
const REPAIR_UNTIL = '2027-03-31';
const repairWanted = (now = new Date()) => now.getTime() <= Date.parse(`${REPAIR_UNTIL}T23:59:59Z`);

/**
 * Moves old service folder paths (by default, an AppImage mount that is gone, to the stable link) in connectors in
 * ~/.claude.json, hooks and the status line in ~/.claude/settings.json, the profiles' rules in ~/.claude/CLAUDE.md, the
 * skills' links and ~/.local/bin/dreamshift (and its old name taskdesk). Only the folder in those paths changes, so own options and logins stay. Call
 * it before the service starts. A file Claude Code is saving right now is left for the next start. Returns what changed.
 */
function repairMounts({ home, from = IN_MOUNT, to, pid = process.pid, fs: fsx = fs, log = () => {} }) {
  const target = to ?? serviceLink(home, fsx);
  const fix = (s) => (typeof s === 'string' ? s.replace(from, () => target) : s);
  const changed = [];
  const step = (what, run) => {
    try {
      if (run()) changed.push(what);
    } catch (err) {
      if (err.code !== 'ENOENT') log(`${what}: ${err.message}`);
    }
  };
  const rewrite = (what, change) =>
    step(what, () => {
      const file = fsx.realpathSync(path.join(home, what)); // the file itself when it is a link (dotfiles)
      const before = fsx.statSync(file);
      const text = fsx.readFileSync(file, 'utf8');
      const next = change(text);
      if (next === text) return false;
      const tmp = `${file}.${pid}.tmp`;
      try {
        fsx.writeFileSync(tmp, next, { mode: before.mode & 0o777 });
        const now = fsx.statSync(file);
        if (now.ino !== before.ino || now.mtimeMs !== before.mtimeMs || now.size !== before.size || fsx.existsSync(`${file}.lock`)) {
          log(`${what} is being saved: its old paths are repaired at the next start`);
          return false;
        }
        fsx.renameSync(tmp, file);
      } finally {
        fsx.rmSync(tmp, { force: true });
      }
      return true;
    });
  const rewriteJson = (what, change) =>
    rewrite(what, (text) => {
      const data = JSON.parse(text);
      const had = JSON.stringify(data);
      change(data);
      return JSON.stringify(data) === had ? text : `${JSON.stringify(data, null, 2)}\n`;
    });
  const relink = (what) =>
    step(what, () => {
      const at = path.join(home, what);
      if (!fsx.lstatSync(at).isSymbolicLink()) return false;
      const target = fsx.readlinkSync(at);
      if (fix(target) === target) return false;
      replaceLink(at, fix(target), { pid, fs: fsx });
      return true;
    });

  rewriteJson('.claude.json', (data) => {
    for (const s of Object.values(data?.mcpServers ?? {})) {
      if (s?.command) s.command = fix(s.command);
      if (s?.headersHelper) s.headersHelper = fix(s.headersHelper);
      if (Array.isArray(s?.args)) s.args = s.args.map(fix);
    }
  });
  rewriteJson('.claude/settings.json', (data) => {
    const hooks = Object.values(data?.hooks ?? {}).flatMap((groups) => (Array.isArray(groups) ? groups.flatMap((g) => g?.hooks ?? []) : []));
    for (const h of [...hooks, data?.statusLine]) if (h?.command) h.command = fix(h.command);
  });
  rewrite('.claude/CLAUDE.md', (text) => text.replace(/^@.*$/gm, fix));
  let skills = [];
  step('.claude/skills', () => void (skills = fsx.readdirSync(path.join(home, '.claude', 'skills'))));
  for (const s of skills) relink(`.claude/skills/${s}`);
  relink('.local/bin/dreamshift');
  relink('.local/bin/taskdesk');
  return changed;
}

/** The port of the app's address (the service listens there), 5270 by default. */
function portOf(url) {
  try {
    const u = new URL(url);
    return Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch {
    return DEFAULT_PORT;
  }
}

/** Whether the Linux loopback listener belongs to this user. A wildcard listener may also accept loopback. */
function ownsListener(port, uid, read = fs.readFileSync) {
  const local = new Set([
    '00000000', '0100007F',
    '00000000000000000000000000000000', '00000000000000000000000001000000',
    '0000000000000000FFFF00000100007F',
  ]);
  let found = false;
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let rows;
    try {
      rows = read(table, 'utf8').trim().split('\n').slice(1);
    } catch (err) {
      // The kernel omits tcp6 when IPv6 is disabled. Other failures cannot establish ownership.
      if (table.endsWith('tcp6') && err.code === 'ENOENT') continue;
      return false;
    }
    for (const row of rows) {
      const fields = row.trim().split(/\s+/);
      const [address, hexPort] = fields[1]?.split(':') ?? [];
      if (fields[3] !== '0A' || !local.has(address) || Number.parseInt(hexPort, 16) !== port) continue;
      if (Number(fields[7]) !== uid) return false;
      found = true;
    }
  }
  return found;
}

// What the service takes over from the app's environment: the person's session (display, D-Bus, language), nothing of
// Electron's or of a terminal the app was started from (never TASKDESK_SOCKET / TASKDESK_ADMIN_SOCKET: those belong to
// another service; CLAUDE.md "A test instance must never use the service's unix sockets").
const PASS = ['USER', 'LOGNAME', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'DBUS_SESSION_BUS_ADDRESS', 'TMPDIR', 'TASKDESK_DATA', 'TASKDESK_MOBILE_PORT', 'TASKDESK_REPORT_URL'];

/**
 * The service's environment. PATH: the app's Node (node, npm, npx for connectors) and `taskdesk` first, then the
 * person's ~/.local/bin (Claude Code's installer puts `claude` there), Homebrew and the system. `helpers`: the Mac's
 * Touch ID helpers and the Apple speech helper inside the app, when the build has them (server/macguardmac.ts,
 * server/loginsmac.ts, server/speech/apple.ts).
 */
function serviceEnv({ bundle, home, port = DEFAULT_PORT, version, base = {}, platform = process.platform, helpers = {} }) {
  const env = {};
  for (const k of PASS) if (base[k]) env[k] = base[k];
  env.HOME = home;
  env.SHELL = base.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  env.LANG = env.LANG || 'en_US.UTF-8';
  const dirs = [path.join(bundle.root, 'runtime', 'bin'), bundle.bin, path.join(home, '.local', 'bin')];
  if (platform === 'darwin') dirs.push('/opt/homebrew/bin');
  dirs.push('/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin');
  env.PATH = dirs.join(':');
  // Tells the service it runs from the desktop app (updates come with the app, not from scripts/update-mac.sh).
  env.TASKDESK_DESKTOP = String(version || 'dev');
  if (port !== DEFAULT_PORT) env.TASKDESK_PORT = String(port);
  if (helpers.guard) env.TASKDESK_GUARD_HELPER = helpers.guard;
  if (helpers.logins) env.TASKDESK_LOGINS_HELPER = helpers.logins;
  // Apple's on-device speech to text (native/applespeech.swift, server/speech/apple.ts), when the build has it.
  if (helpers.speech) env.TASKDESK_APPLE_SPEECH_BIN = helpers.speech;
  return env;
}

// The app's bundle id: macOS' Login Items and its "can run in the background" notice then name the job Dreamshift, with
// its icon, instead of the signer of the bundled node ("Node.js Foundation").
const APP_ID = 'dev.taskdesk.app';

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The launchd job of the app's service (the same label and log as install.sh's, ~/.taskdesk/service.log). */
function launchdPlist({ bundle, env, home }) {
  const vars = Object.keys(env)
    .sort()
    .map((k) => `    <key>${xml(k)}</key><string>${xml(env[k])}</string>`)
    .join('\n');
  const log = xml(path.join(home, '.taskdesk', 'service.log'));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(bundle.node)}</string><string>${xml(bundle.index)}</string></array>
  <key>AssociatedBundleIdentifiers</key><array><string>${APP_ID}</string></array>
  <key>WorkingDirectory</key><string>${xml(bundle.root)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
  <key>EnvironmentVariables</key><dict>
${vars}
  </dict>
</dict></plist>
`;
}

/**
 * What to do with the plist that is there: 'write' (none, or the app's own from another version or place), 'same'
 * (nothing to do) or 'foreign' (install.sh's: a Mac that runs a Dreamshift checkout keeps it; the app then shows that
 * service).
 */
function plistAction(existing, wanted) {
  if (existing == null || existing === '') return 'write';
  const desktop = (xml) => /<key>TASKDESK_DESKTOP<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)?.[1];
  const current = desktop(existing);
  if (!current) return 'foreign';
  if (newer(current, desktop(wanted))) return 'newer';
  return existing === wanted ? 'same' : 'write';
}

/**
 * How the Mac app runs its service: 'launchd' from a lasting place (/Applications, ~/Applications, …), 'child' from
 * the disk image or a translocated copy (Gatekeeper runs a downloaded app from a random read-only folder until it is
 * moved), whose path is gone after the app quits.
 */
function macWhere(appPath) {
  const p = String(appPath || '');
  return p.startsWith('/Volumes/') || p.includes('/AppTranslocation/') ? 'child' : 'launchd';
}

/** Whether a child that ended should start again now: not more often than every `gapMs`, and not while quitting. */
function mayRestart({ quitting, lastStart, now, gapMs = 10_000 }) {
  return !quitting && now - (lastStart || 0) >= gapMs;
}

/**
 * Whether the app starts its own service when it starts: always while it shows that service (no server set,
 * `selfService`); on the Mac also while it shows a server (`beside`), in the background without a window, since
 * the Mac's link to the server (server/macagent.ts, "Connect your computer") runs in it. Linux needs none with a
 * server: its link to the server runs inside the app (computeragent.cjs). The smoke test with a server makes no
 * launchd job.
 */
function shouldStart({ bundle, selfService, platform = process.platform, beside, smoke = false }) {
  if (!bundle) return false;
  if (selfService) return true;
  return platform === 'darwin' && !!beside && !smoke;
}

/**
 * Starts and keeps the app's service. `canReplace(url)` checks that the current launchd service can be restarted.
 * `appImage`: the app runs from an AppImage, whose paths are gone after it quits (`linkService`).
 * Returns { mode, retry(), stop() }: retry() (the start page's retry loop) starts a child again that ended; stop()
 * ends a child (launchd's job keeps running, like install.sh's).
 */
const LOAD_TRIES = 5;

function start({ bundle, url, version, home, platform = process.platform, appPath, appImage = false, env: base = process.env, uid, deps }) {
  const { spawn, execFile, log } = deps;
  const fsx = deps.fs || fs;
  const port = portOf(url);
  const helpers = {};
  // The logins helper is a signed bundle (its keychain group binds the key to it, docs/logins.md); an older build had a
  // plain binary.
  for (const [k, f] of [['guard', 'taskdesk-guard'], ['logins', 'TaskdeskLogins.app/Contents/MacOS/taskdesk-logins'], ['logins', 'taskdesk-logins'], ['speech', 'taskdesk-applespeech']]) {
    if (helpers[k]) continue;
    const p = path.join(bundle.bin, f);
    if (platform === 'darwin' && fsx.existsSync(p)) helpers[k] = p;
  }
  const env = serviceEnv({ bundle, home, port, version, base, platform, helpers });
  const logFile = path.join(home, '.taskdesk', 'service.log');
  fsx.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });

  if (platform === 'darwin' && port === DEFAULT_PORT && macWhere(appPath) === 'launchd') {
    const plist = path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    let existing = null;
    try {
      existing = fsx.readFileSync(plist, 'utf8');
    } catch {}
    const wanted = launchdPlist({ bundle, env, home });
    const action = plistAction(existing, wanted);
    log(`launchd: ${action}`);
    let stopped = false;
    let checking = false;
    let loading = false;
    // `installed`: the app's plist is on disk and launchd has loaded it. Only a bootstrap that worked sets it, so a
    // failed load (a transient launchd error) is tried again by retry() and at the next start, never skipped as "same".
    let installed = false;
    const domain = `gui/${uid}`;
    const wait = deps.wait || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const run = (args) => new Promise((resolve) => execFile('launchctl', args, (err) => resolve(err || null)));
    // A bootstrap right after a bootout fails with "5: Input/output error" while launchd still tears the old job down
    // (#1422: 3 of 3 times after an app update, the service then gone for a minute). So: wait until launchd no longer
    // has the job, then bootstrap, and try the bootstrap again a few times on an error.
    const load = async (fresh) => {
      loading = true;
      try {
        if (fresh) {
          await run(['bootout', `${domain}/${LABEL}`]);
          let gone = false;
          for (let i = 0; i < 20 && !(gone = !!(await run(['print', `${domain}/${LABEL}`]))); i++) await wait(250);
          // The job is gone: the one moment the folders may move (the plist names the old paths, links by then).
          if (gone) (deps.moveFolders || moveFolders)({ home, log });
        }
        let err = null;
        for (let i = 0; i < LOAD_TRIES; i++) {
          if (i) await wait(1000 * i);
          err = await run(['bootstrap', domain, plist]);
          // Loaded meanwhile (keepServiceLoaded, a second app): that is what we wanted.
          if (err && !(await run(['print', `${domain}/${LABEL}`]))) err = null;
          if (!err) break;
          log(`launchd: could not load (try ${i + 1}): ${err.message}`);
        }
        if (err) return;
        log('launchd: loaded');
        installed = true;
        await run(['kickstart', `${domain}/${LABEL}`]);
      } finally {
        loading = false;
      }
    };
    const install = () => {
      fsx.mkdirSync(path.dirname(plist), { recursive: true });
      fsx.writeFileSync(`${plist}.tmp`, wanted, { mode: 0o600 });
      fsx.renameSync(`${plist}.tmp`, plist);
      return load(true);
    };
    // The plist on disk is already the app's newest: load it when launchd does not have it (an earlier load failed).
    const ensureLoaded = async () => {
      if (loading) return;
      loading = true;
      const err = await run(['print', `${domain}/${LABEL}`]);
      loading = false;
      if (!err) {
        installed = true;
        return;
      }
      log('launchd: the job is not loaded: loading it');
      await load(false);
    };
    // No plist yet: write the job only when nothing answers on the port. A service someone runs by hand there (a
    // checkout, no launchd job) would make the app's job fail to bind and launchd restart it again and again.
    const installFresh = async () => {
      if (checking) return;
      checking = true;
      try {
        if (await Promise.resolve(deps.fetchOk?.(url)).catch(() => false)) {
          log(`launchd: a service already answers at ${url}: using it, no job written`);
          return;
        }
        if (!stopped) await install();
      } finally {
        checking = false;
      }
    };
    const retry = async () => {
      if (installed || stopped || checking || loading) return;
      let now = null;
      try {
        now = fsx.readFileSync(plist, 'utf8');
      } catch {}
      // Ours and current, only not loaded: nothing runs that could be replaced, so load it at once.
      if (now !== null && plistAction(now, wanted) === 'same') return ensureLoaded();
      if (now === null) return installFresh();
      checking = true;
      try {
        if (await deps.canReplace?.(url) && !stopped) {
          // A second Dreamshift app may have replaced the plist while this app was waiting.
          const again = fsx.readFileSync(plist, 'utf8');
          if (plistAction(again, wanted) === 'write') await install();
          else if (plistAction(again, wanted) === 'same') await ensureLoaded();
          else installed = true;
        }
      } catch (err) {
        log(`launchd: waiting to replace the service: ${err.message}`);
      } finally {
        checking = false;
      }
    };
    if (action === 'write' && !existing) void installFresh();
    else if (action === 'write') void retry();
    else if (action === 'same') ensureLoaded();
    else installed = true;
    // busy(): a load runs now: keepServiceLoaded (main.cjs) must not bootstrap the job a second time meanwhile.
    return { mode: action === 'foreign' ? 'install.sh' : 'launchd', retry, busy: () => loading || checking, stop: () => { stopped = true; } };
  }

  // Before the service starts: its kit already writes the stable path then, and no session has read the old ones yet.
  // Without the link the service runs all the same.
  if (platform === 'linux' && appImage) {
    try {
      if (linkService({ home, root: bundle.root, fs: fsx })) {
        const changed = repairWanted(deps.now?.()) ? repairMounts({ home, fs: fsx, log }) : [];
        if (changed.length) log(`moved paths of an old AppImage mount to ${serviceLink(home)}: ${changed.join(', ')}`);
      } else log(`${serviceLink(home)} is not a link: left alone, hooks and connectors break when the app restarts`);
    } catch (err) {
      log(`could not link the service: ${err.message}`);
    }
  } else if (platform === 'linux' && bundle.root === PACKAGE_SERVICE && repairWanted(deps.now?.())) {
    try {
      const changed = repairMounts({ home, from: IN_OLD_PACKAGE, to: PACKAGE_SERVICE, fs: fsx, log });
      if (changed.length) log(`moved paths of the old package folder to ${PACKAGE_SERVICE}: ${changed.join(', ')}`);
    } catch (err) {
      log(`could not repair old package paths: ${err.message}`);
    }
  }

  // A child of the app.
  let child = null;
  let quitting = false;
  let lastStart = 0;
  const launch = async () => {
    // Another Dreamshift already answers there (a checkout run by hand, the app's own job from before): use it.
    if (await deps.fetchOk(url).catch(() => false)) {
      log(`a service already answers at ${url}: using it`);
      return;
    }
    if (child || quitting) return;
    // No service of ours runs (nothing answered): the folders may move now, before the child opens them.
    (deps.moveFolders || moveFolders)({ home, log });
    lastStart = Date.now();
    const out = fsx.openSync(logFile, 'a', 0o600);
    try {
      if (platform === 'linux') fsx.fchmodSync(out, 0o600);
      child = spawn(bundle.node, [bundle.index], { cwd: bundle.root, env, stdio: ['ignore', out, out] });
    } finally {
      fsx.closeSync(out);
    }
    log(`started (pid ${child.pid}, port ${port}, log ${logFile})`);
    const mine = child;
    mine.on('error', (err) => {
      if (child === mine) child = null;
      log(`could not start: ${err.message}`);
    });
    mine.on('exit', (code, sig) => {
      log(`ended (${code ?? sig})`);
      if (child === mine) child = null;
    });
  };
  const tryLaunch = () => void launch().catch((err) => log(`could not start: ${err.message}`));
  tryLaunch();
  return {
    mode: 'child',
    retry: () => {
      if (!child && mayRestart({ quitting, lastStart, now: Date.now() })) tryLaunch();
    },
    stop: () => {
      quitting = true;
      try {
        child?.kill('SIGTERM');
      } catch {}
    },
  };
}

module.exports = { LABEL, DEFAULT_PORT, bundleOf, serviceLink, moveFolders, linkService, repairMounts, REPAIR_UNTIL, repairWanted, portOf, serviceEnv, launchdPlist, plistAction, macWhere, mayRestart, ownsListener, shouldStart, start };
