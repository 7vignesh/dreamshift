// The desktop app on Linux: how it was installed, and what makes it a real desktop app there (XDG). Pure parts are
// tested in linux.test.cjs; `integrate` writes the files.
//
//   - install kind: 'appimage' (APPIMAGE points at the running AppImage), 'deb' / 'rpm' (the package writes
//     resources/package-type, scripts/build-desktop.mjs), else 'portable' (the zip, a dev run);
//   - the menu entry with the taskdesk:// handler: a .deb/.rpm ships /usr/share/applications/taskdesk.desktop; the
//     AppImage writes its own into ~/.local/share/applications (Exec = the AppImage's path, kept current: the file
//     can move) and its icon into ~/.local/share/icons; a .deb/.rpm removes that home entry once its AppImage is
//     gone, else it hides the package's entry;
//   - start at sign-in: ~/.config/autostart/taskdesk.desktop (XDG autostart), like the Mac and Windows apps. A person
//     who turned it off in their desktop's settings (Hidden=true or X-GNOME-Autostart-enabled=false) keeps it off,
//     and Settings › App › Start at sign-in turns it off and on the same way (`setAutostart`, startatlogin.cjs).
'use strict';

const { SCHEMES, canonicalLink, isAppLink } = require('./deeplink.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

/** The desktop file's id; package.json's desktopName says the same, so the window belongs to this entry. */
const DESKTOP_ID = 'taskdesk.desktop';
/** The launcher a .deb/.rpm puts on the PATH. Not `dreamshift`: that is the kit's command line. */
const LAUNCHER = 'dreamshift-desktop';
/**
 * The launcher's name before the packages were renamed to dreamshift (0.6.3): the packages keep it as a link to the
 * app until OLD_NAMES_UNTIL (scripts/desktop-linux.mjs), so a sign-in entry, a menu shortcut or a script of the
 * person's that starts it keeps working. Remove both after that date.
 */
const OLD_LAUNCHER = 'taskdesk-desktop';
const OLD_NAMES_UNTIL = '2027-03-31';
/** Do the packages built at `now` still carry the old names (the launcher link, the transitional taskdesk .deb)? */
const oldNamesWanted = (now = new Date()) => now.getTime() <= Date.parse(`${OLD_NAMES_UNTIL}T23:59:59Z`);

/** 'appimage' | 'deb' | 'rpm' | 'portable'. */
function installKind({ env = process.env, resourcesPath = process.resourcesPath, exists = fs.existsSync, read = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  if (env.APPIMAGE && exists(env.APPIMAGE)) return 'appimage';
  try {
    const t = String(read(path.join(resourcesPath || '', 'package-type'))).trim();
    if (t === 'deb' || t === 'rpm') return t;
  } catch {}
  return 'portable';
}

/** A value for Exec= (the Desktop Entry spec's quoting: double quotes when needed, \ " ` $ escaped). */
function execQuote(s) {
  const v = String(s);
  if (/^[A-Za-z0-9_\-./=:+,@]+$/.test(v)) return v;
  return `"${v.replace(/([\\"`$])/g, '\\$1')}"`;
}

/** The program of a desktop entry's Exec= line (execQuote undone), else null. */
function execProgram(text) {
  const m = /^Exec=(?:"((?:\\.|[^"\\])*)"|(\S+))/m.exec(String(text || ''));
  return m ? (m[1] != null ? m[1].replace(/\\(.)/g, '$1') : m[2]) : null;
}

/** The text of a desktop entry. `exec`: the program; `autostart`: the sign-in entry (no handler, no %U). */
function desktopEntry({ exec, icon = 'taskdesk', autostart = false }) {
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Dreamshift',
    'GenericName=Background agents',
    'Comment=Background Claude Code agents that work until they are done or need you',
    `Exec=${execQuote(exec)}${autostart ? '' : ' %U'}`,
    `Icon=${icon}`,
    'Terminal=false',
    'Categories=Development;Utility;',
    'StartupWMClass=taskdesk',
  ];
  if (autostart) lines.push('X-GNOME-Autostart-enabled=true');
  // Both names of the scheme (deeplink.cjs).
  else lines.push(`MimeType=${SCHEMES.map((s) => `x-scheme-handler/${s};`).join('')}`, 'StartupNotify=true');
  return `${lines.join('\n')}\n`;
}

/** Did the person turn the sign-in start off in their desktop's settings? */
function autostartOff(text) {
  return /^\s*Hidden\s*=\s*true\s*$/im.test(String(text || '')) || /^\s*X-GNOME-Autostart-enabled\s*=\s*false\s*$/im.test(String(text || ''));
}

/** The text to write for the sign-in entry, or null to leave the file as it is (turned off, or already right). */
function autostartPlan(existing, exec) {
  if (existing != null && autostartOff(existing)) return null;
  const want = desktopEntry({ exec, autostart: true });
  return existing === want ? null : want;
}

/**
 * The text to write when the person turns the sign-in start on or off in Settings › App › Start at sign-in (#5582),
 * or null to leave the file as it is. Off keeps the entry and marks it off the way the desktops do themselves
 * (Hidden=true, and X-GNOME-Autostart-enabled=false for GNOME), so `autostartPlan` keeps it off at every start.
 */
function autostartSwitch(existing, exec, on) {
  const want = desktopEntry({ exec, autostart: true });
  if (on) return existing === want ? null : want;
  if (existing != null && autostartOff(existing)) return null;
  return `${want.replace('X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-enabled=false')}Hidden=true\n`;
}

/** The sign-in entry's file. */
const autostartFile = (env = process.env, home = os.homedir()) => path.join(xdg(env, home).config, 'autostart', DESKTOP_ID);

/** Does this install start at sign-in? Only while the entry is there and not turned off. */
function autostartOn({ env = process.env, home = os.homedir() } = {}) {
  try {
    return !autostartOff(fs.readFileSync(autostartFile(env, home), 'utf8'));
  } catch {
    return false;
  }
}

/** Turn the sign-in start on or off (Settings › App › Start at sign-in). Throws when the file cannot be written. */
function setAutostart({ kind, on, env = process.env, home = os.homedir() }) {
  const exec = kind === 'portable' ? null : launcher(kind, { env });
  if (!exec) throw new Error('This copy of Dreamshift cannot start at sign-in.');
  const file = autostartFile(env, home);
  let existing = null;
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch {}
  const text = autostartSwitch(existing, exec, on);
  if (text) writeIfChanged(file, text);
  return autostartOn({ env, home });
}

/** The taskdesk:// address the app was started with (the desktop opens a link with it), else null. */
function protocolUrl(argv) {
  // Either name of the scheme (deeplink.cjs); the handlers read its taskdesk:// form.
  for (const a of argv || []) if (isAppLink(a)) return canonicalLink(a);
  return null;
}

/** What starts this install: the AppImage's file, the package's launcher, else the executable itself. */
function launcher(kind, { env = process.env, execPath = process.execPath } = {}) {
  if (kind === 'appimage') return env.APPIMAGE;
  if (kind === 'deb' || kind === 'rpm') return `/usr/bin/${LAUNCHER}`;
  return execPath;
}

/** XDG folders. */
function xdg(env = process.env, home = os.homedir()) {
  return {
    config: env.XDG_CONFIG_HOME || path.join(home, '.config'),
    data: env.XDG_DATA_HOME || path.join(home, '.local', 'share'),
  };
}

function writeIfChanged(file, text) {
  let old = null;
  try {
    old = fs.readFileSync(file, 'utf8');
  } catch {}
  if (old === text) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

/**
 * Make this install a desktop app: the sign-in start for every packaged kind, and for the AppImage also the menu
 * entry, its icon and the taskdesk:// handler. `icon`: the app's PNG. Never throws; `log` hears what changed.
 */
function integrate({ kind, icon, env = process.env, home = os.homedir(), log = () => {}, run = execFile }) {
  if (kind === 'portable') return;
  const dirs = xdg(env, home);
  const exec = launcher(kind, { env });
  if (!exec) return;
  try {
    const file = path.join(dirs.config, 'autostart', DESKTOP_ID);
    let existing = null;
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch {}
    const text = autostartPlan(existing, exec);
    if (text) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      log('autostart', file);
    }
  } catch (err) {
    log('autostart failed', err?.message || err);
  }
  if (kind !== 'appimage') {
    // A .deb/.rpm after the AppImage (#7690): the AppImage's home entry hides the package's one of the same id, so
    // once its Exec points at a file that is gone the menu has no Dreamshift. Ours by id and StartupWMClass only.
    try {
      const apps = path.join(dirs.data, 'applications');
      const text = fs.readFileSync(path.join(apps, DESKTOP_ID), 'utf8');
      const prog = execProgram(text);
      if (/^StartupWMClass=taskdesk$/m.test(text) && prog && !fs.existsSync(prog)) {
        fs.rmSync(path.join(apps, DESKTOP_ID));
        log('dead menu entry removed', path.join(apps, DESKTOP_ID));
        run('update-desktop-database', [apps], () => {});
      }
    } catch {}
    return;
  }
  try {
    const apps = path.join(dirs.data, 'applications');
    const iconFile = path.join(dirs.data, 'icons', 'hicolor', '512x512', 'apps', 'taskdesk.png');
    if (icon && fs.existsSync(icon)) {
      const png = fs.readFileSync(icon);
      let same = false;
      try {
        same = fs.readFileSync(iconFile).equals(png);
      } catch {}
      if (!same) {
        fs.mkdirSync(path.dirname(iconFile), { recursive: true });
        fs.writeFileSync(iconFile, png);
        log('icon', iconFile);
        // A new picture under the same name (the Taskdesk ring before, #5174): the dock and the app grid read the
        // theme's cache, so they show it only once that is made again. No gtk-update-icon-cache: harmless.
        run('gtk-update-icon-cache', ['-q', '-t', '-f', path.join(dirs.data, 'icons', 'hicolor')], () => {});
      }
    }
    if (writeIfChanged(path.join(apps, DESKTOP_ID), desktopEntry({ exec, icon: 'taskdesk' }))) {
      log('menu entry', path.join(apps, DESKTOP_ID));
      run('update-desktop-database', [apps], () => {});
      for (const s of SCHEMES) run('xdg-mime', ['default', DESKTOP_ID, `x-scheme-handler/${s}`], () => {});
    }
  } catch (err) {
    log('menu entry failed', err?.message || err);
  }
}

/**
 * How the app starts itself again on Linux (a join, a server switch, a new port, the Allow panel's restart, the
 * AppImage's Update Now). Not through Electron's app.relaunch + app.exit: its relauncher only starts the new process
 * once this one ended cleanly, and app.exit() could die in a Chromium CHECK (SIGTRAP) while it tore the windows down
 * right after a join: the app was gone and never came back (#1110). Instead a small `sh` of its own session (detached:
 * a crash, the process group or the windows going cannot take it along) waits until this process is gone (at most
 * RESTART_WAIT_S), then starts the app again; the app itself quits the normal way (app.quit: windows close, before-quit
 * ends the helpers), with app.exit only as the fallback after RESTART_GRACE_MS.
 *
 * What it starts: an AppImage its .AppImage file (`appImage`, the APPIMAGE the app saw at its start; the binary in the
 * AppImage's mount is gone with this process, and after an update the file is the new version), else the app's own
 * binary (.deb/.rpm: /opt/Taskdesk/taskdesk, the same file /usr/bin/taskdesk-desktop links to). The arguments are the
 * caller's (`args`), else this process's own. Pure.
 */
const RESTART_WAIT_S = 30;
const RESTART_GRACE_MS = 10_000;
const RESTART_SH = `pid="$1"; shift; n=0; while kill -0 "$pid" 2>/dev/null && [ "$n" -lt ${RESTART_WAIT_S * 10} ]; do sleep 0.1; n=$((n+1)); done; exec "$@"`;
function restartPlan({ appImage = null, execPath = process.execPath, argv = process.argv, args, pid = process.pid } = {}) {
  const file = appImage || execPath;
  const rest = args ?? argv.slice(1);
  return { command: '/bin/sh', args: ['-c', RESTART_SH, 'taskdesk-restart', String(pid), file, ...rest], file, rest };
}

/**
 * Start the waiter of `plan` (restartPlan) and quit. `app`: Electron's app (quit, exit, relaunch). The waiter shares
 * the app's stdout/stderr, so the new start logs where this one did. Should the waiter not start at all, Electron's
 * own relaunch of the same file is the fallback.
 */
function restartApp({ app, plan, spawn = require('node:child_process').spawn, log = () => {}, graceMs = RESTART_GRACE_MS, timer = setTimeout }) {
  try {
    const child = spawn(plan.command, plan.args, { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on?.('error', (err) => log(`the restart could not start: ${err?.message || err}`));
    child.unref?.();
    log(`starting again: ${plan.file}`);
  } catch (err) {
    log(`the restart could not start (${err?.message || err}): Electron's relaunch instead`);
    app.relaunch({ execPath: plan.file, args: plan.rest });
  }
  timer(() => app.exit(0), graceMs)?.unref?.();
  app.quit();
}

module.exports = { DESKTOP_ID, LAUNCHER, OLD_LAUNCHER, OLD_NAMES_UNTIL, oldNamesWanted, RESTART_WAIT_S, RESTART_GRACE_MS, restartPlan, restartApp, installKind, execQuote, desktopEntry, autostartOff, autostartPlan, autostartSwitch, autostartFile, autostartOn, setAutostart, protocolUrl, launcher, xdg, integrate };
