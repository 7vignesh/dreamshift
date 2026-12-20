// Is Google Chrome installed on this computer? The setup checklist's "Chrome for agents" item reads it from
// GET /api/setup (`chrome`, server/routes/system.ts), on every computer (Mac, Windows, Linux). Chrome on purpose: the
// item is about the person's own Chrome (tabs and sign-ins), so Chromium and Playwright's browser do not count
// (findChrome in browser.ts counts them for the server browser, which is another question).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Linux: the deb and rpm packages, a snap, and the Flathub app (system-wide or per user); then the PATH.
const LINUX_BINS = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome', '/snap/bin/google-chrome', '/var/lib/flatpak/exports/bin/com.google.Chrome'];
const LINUX_NAMES = ['google-chrome-stable', 'google-chrome'];
const WIN_EXE = path.win32.join('Google', 'Chrome', 'Application', 'chrome.exe');

export type ChromeLookup = {
  platform?: NodeJS.Platform;
  home?: string;
  /** PATH on Linux, ProgramFiles, ProgramFiles(x86) and LOCALAPPDATA on Windows (default: this process's). */
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
};

export function chromeInstalled(o: ChromeLookup = {}): boolean {
  const exists = o.exists ?? fs.existsSync;
  const env = o.env ?? process.env;
  const home = o.home ?? os.homedir();
  const platform = o.platform ?? process.platform;
  // A Mac's path with a Mac's rules (path.posix, as the Linux branch below), whatever the host running this is.
  if (platform === 'darwin') return exists('/Applications/Google Chrome.app') || exists(path.posix.join(home, 'Applications/Google Chrome.app'));
  if (platform === 'win32') return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].some((dir) => !!dir && exists(path.win32.join(dir, WIN_EXE)));
  if ([...LINUX_BINS, path.posix.join(home, '.local/share/flatpak/exports/bin/com.google.Chrome')].some((p) => exists(p))) return true;
  return (env.PATH ?? '').split(':').filter(Boolean).some((dir) => LINUX_NAMES.some((name) => exists(path.posix.join(dir, name))));
}
