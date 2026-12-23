// What server agents may run on the person's Mac (run_on_mac, macchannel.ts): shell commands and named actions.
// Pure functions shared by the server (cards, the log) and the Mac (macagent.ts runs them).
//
// Named actions are the Mac-only parts of the kit (kit/): Keychain logins, the desktop app's account, the Chrome
// profiles, the launchd jobs. The server sends the name and the arguments; the Mac builds the argv itself (no shell),
// so an argument can never become a second command.

import type { ComputerPlatform } from '../web/device.ts';

export type MacAction = { name: string; args?: Record<string, string> };

type ActionDef = {
  /** One line for the card and the agents' tool description. */
  about: string;
  /** Argument names (all strings). Required unless they end with "?". */
  args: string[];
  /** The kit command line (argv after `taskdesk`), or null for actions the Mac does itself (file.read/file.write). */
  argv: ((a: Record<string, string>) => string[]) | null;
  /** Changes something on the Mac. */
  writes: boolean;
  /** How much of its output comes back (characters, the end kept), when more than a command's `OUTPUT_MAX`: actions
   *  that answer with one JSON document, and a file read, must arrive whole, or the server cannot read them. */
  output?: number;
};

/** What a command's or action's output keeps (the end), on the computer and on the server. */
export const OUTPUT_MAX = 20_000;
/** The JSON actions' room: a long session list (300 sessions) or a session with its last 80 messages, well below the
 *  channel's 4 MB message limit (macchannel.ts, macagent.ts). */
const JSON_OUTPUT = 2_000_000;
/** file.read's room: the computer sends a file's first 200 KB and a line with how many bytes more (macagent.ts,
 *  electron/computeragent.cjs). A Windows PC's import reads its parts of 180 KB with it (winfile.ts). */
const FILE_OUTPUT = 200_100;

export const ACTIONS: Record<string, ActionDef> = {
  'account.list': { about: 'The saved Claude logins of the Mac (* = active).', args: [], argv: () => ['account', 'list'], writes: false },
  'account.add': { about: 'Save the current login, then log in to another account in the browser and save it.', args: ['email?'], argv: (a) => ['account', 'add', ...(a.email ? ['--email', a.email] : [])], writes: true },
  'account.rm': { about: 'Forget a saved login.', args: ['account'], argv: (a) => ['account', 'rm', a.account], writes: true },
  'account.use': { about: 'Switch the terminal, the desktop app and Claude in Chrome to a saved account.', args: ['account'], argv: (a) => ['use', a.account], writes: true },
  'desktop.use': { about: 'Switch the terminal and the desktop app (not Chrome) to a saved account.', args: ['account'], argv: (a) => ['use', a.account, '--no-chrome'], writes: true },
  'chrome.use': { about: 'Switch only Claude in Chrome to a saved account.', args: ['account'], argv: (a) => ['chrome', 'use', a.account], writes: true },
  'chrome.profiles': { about: 'Which Chrome profiles a switch touches (space-separated names, or "all").', args: ['profiles'], argv: (a) => ['chrome', 'profiles', ...a.profiles.split(/\s+/).filter(Boolean)], writes: true },
  'jobs.setup': { about: "Install or update the kit's launchd jobs (taskdesk setup).", args: [], argv: () => ['setup'], writes: true },
  'kit.doctor': { about: "Check the kit's setup on the Mac.", args: [], argv: () => ['doctor'], writes: false },
  'sessions.list': { about: "The computer's own Claude Code, Codex and Antigravity sessions (titles, folders, times) as JSON, to bring into Dreamshift.", args: ['days?'], argv: (a) => ['sessions', 'list', ...(a.days ? ['--days', a.days] : []), '--json'], writes: false, output: JSON_OUTPUT },
  'sessions.show': { about: 'One of those sessions with its messages (the last 80) as JSON.', args: ['engine', 'id'], argv: (a) => ['sessions', 'show', a.engine, a.id, '--json'], writes: false, output: JSON_OUTPUT },
  'file.read': { about: 'Read a text file on the computer (at most 200 KB).', args: ['path'], argv: null, writes: false, output: FILE_OUTPUT },
  'file.write': { about: 'Write a text file on the computer (creates folders). Asks first unless the person lets their computer run without asking.', args: ['path', 'content'], argv: null, writes: true },
  // The computer does it itself (no shell, no argument): a Mac's service runs its own update script
  // (~/.taskdesk/app/scripts/update-mac.sh --now) or asks the Mac app that carries it to update; the desktop app on
  // Windows and Linux runs its own updater (electron/updater.cjs). Only the newest release of the install's own channel
  // comes in, never code from the server. Settings › Maintenance › Your computers › Update now (POST /api/mac/update).
  'taskdesk.update': { about: "Update Dreamshift on the computer now to the newest version of its channel (its own install: the Mac's service, the desktop app on Windows and Linux).", args: [], argv: null, writes: true },
};

/** How much output a job keeps: its action's own room, else `OUTPUT_MAX` (pure). */
export const outputMaxOf = (name: unknown): number => (typeof name === 'string' && Object.hasOwn(ACTIONS, name) ? ACTIONS[name].output : undefined) ?? OUTPUT_MAX;

const ARG_MAX = 100_000;
// An argument of a kit action: one value, no option of its own (no leading dash), no control characters.
const ARG = /^[^\s\u0000-\u001f\u007f-][^\u0000-\u001f\u007f]*$/;

/** The action with checked arguments, or an error message. */
export function checkAction(input: unknown): { action: MacAction } | { error: string } {
  if (!input || typeof input !== 'object') return { error: 'action must be { name, args }' };
  const { name, args } = input as { name?: unknown; args?: unknown };
  const def = typeof name === 'string' && Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : undefined;
  if (!def || typeof name !== 'string') return { error: `Unknown action. Known: ${Object.keys(ACTIONS).join(', ')}` };
  const given = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const out: Record<string, string> = {};
  const known = new Set(def.args.map((a) => a.replace(/\?$/, '')));
  for (const k of Object.keys(given)) if (!known.has(k)) return { error: `${name}: unknown argument ${k}` };
  for (const a of def.args) {
    const key = a.replace(/\?$/, '');
    const v = given[key];
    if (v === undefined || v === '') {
      if (a.endsWith('?')) continue;
      return { error: `${name} needs ${key}` };
    }
    if (typeof v !== 'string' || v.length > ARG_MAX) return { error: `${name}: ${key} must be a string` };
    // file.write's content is free text; everything else is one value on a command line or a path.
    if (!(name === 'file.write' && key === 'content') && (!ARG.test(v) || v.length > 1000)) return { error: `${name}: invalid ${key}` };
    if (name === 'chrome.profiles' && key === 'profiles' && v.split(/\s+/).filter(Boolean).some((tok) => !ARG.test(tok))) return { error: `${name}: invalid ${key}` };
    out[key] = v;
  }
  return { action: { name, ...(Object.keys(out).length ? { args: out } : {}) } };
}

/** The argv after `taskdesk` for a kit action, or null (file actions, unknown names). */
export function actionArgv(a: MacAction): string[] | null {
  const def = ACTIONS[a.name];
  return def?.argv ? def.argv(a.args ?? {}) : null;
}

/** How a card and the log show an action: the kit command line, or "read <path>" / "write <path> (n bytes)". */
export function actionLabel(a: MacAction): string {
  if (a.name === 'file.read') return `read ${a.args?.path ?? ''}`;
  if (a.name === 'file.write') return `write ${a.args?.path ?? ''} (${Buffer.byteLength(a.args?.content ?? '')} bytes)`;
  if (a.name === 'taskdesk.update') return 'update Dreamshift on the computer (its own install)';
  const argv = actionArgv(a);
  return argv ? ['taskdesk', ...argv.map(quote)].join(' ') : a.name;
}

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The actions a paired computer runs: every one on a Mac; Windows and Linux (the desktop app, electron/computeragent.cjs)
 *  have no kit, so only the ones it does itself: file.read, file.write and taskdesk.update (the kit actions have an argv). */
export function actionNames(platform: ComputerPlatform = 'mac'): string[] {
  return Object.keys(ACTIONS).filter((n) => platform === 'mac' || ACTIONS[n].argv === null);
}

/** The text agents read about the actions (tool description), for the paired computer's platform. */
export function actionsHelp(platform: ComputerPlatform = 'mac'): string {
  const names = new Set(actionNames(platform));
  return Object.entries(ACTIONS)
    .filter(([n]) => names.has(n))
    .map(([n, d]) => `${n}${d.args.length ? ` {${d.args.join(', ')}}` : ''}: ${d.about}`)
    .join('\n');
}

