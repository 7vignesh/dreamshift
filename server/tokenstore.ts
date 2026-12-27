// Multiplayer (server mode with people.json): the secrets the service keeps for the people, as files only the service
// user can read. Claude account tokens (one per account) and provider API keys (one per person and key name):
//   <TASKDESK_SECRETS_DIR>/claude/<accountId>.token        (default dir /srv/taskdesk/secrets)
//   <TASKDESK_SECRETS_DIR>/providers/<personId>/<NAME>
// Directories are 0700, files 0600, written atomically. Values never go into logs, API responses, events or argv.
//
// Also the way a new Claude account token gets here without copy and paste: `claude setup-token` runs in a PTY as the
// service user with a throwaway CLAUDE_CONFIG_DIR (in /dev/shm when there is one). The app shows the sign-in link, the
// person pastes the code from the sign-in page into the app, and the token is read from the PTY output straight into
// the store. The output never goes to a terminal, a WebSocket or a log; the temp dir is wiped afterwards.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isLoginToken } from './pwmanagers.ts';
import { resolveClaude } from './claudebin.ts';
import { homeData } from './datahome.ts';
import { stripAnsi } from '../web/ansi.ts';

// On a computer (not server mode) the same files live under the data folder: Dreamshift's own vaults (pwstore.ts) run
// there too, for Settings › Passwords and keys › Keys. A Mac keeps a vault's key in the Keychain instead (vaultKeychain below).
export const secretsDir = () =>
  process.env.TASKDESK_SECRETS_DIR || (process.env.TASKDESK_MODE === 'server' ? '/srv/taskdesk/secrets' : path.join(process.env.TASKDESK_DATA || homeData(), 'secrets'));

/** Account ids and person ids: lower case letters, digits and dashes (file names). */
export const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Provider key names, e.g. OPENROUTER_API_KEY. */
export const KEY_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
/** A Claude token: one line, no spaces. */
const TOKEN = /^sk-ant-[A-Za-z0-9_-]{20,}$/;

function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // a directory set up by root for the service: its mode is the installer's job
  }
}

/** Writes a secret file atomically with mode 0600 (never readable by anyone else, not even for a moment). */
function writeSecret(file: string, value: string) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, value);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function readSecret(file: string): string | null {
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    return v || null;
  } catch {
    return null;
  }
}

function removeSecret(file: string): boolean {
  try {
    fs.rmSync(file);
    return true;
  } catch {
    return false;
  }
}

// ---- Claude account tokens ----

const tokenFile = (accountId: string) => {
  if (!SAFE_ID.test(accountId)) throw new Error('Bad account id.');
  return path.join(secretsDir(), 'claude', `${accountId}.token`);
};

export const isClaudeToken = (t: string) => TOKEN.test(t);
export const readToken = (accountId: string): string | null => (SAFE_ID.test(accountId) ? readSecret(tokenFile(accountId)) : null);
export const hasToken = (accountId: string) => readToken(accountId) !== null;
export function writeToken(accountId: string, token: string) {
  const t = token.trim();
  if (!TOKEN.test(t)) throw new Error('That is not a Claude token.');
  ensureDir(secretsDir());
  writeSecret(tokenFile(accountId), t);
}
export const deleteToken = (accountId: string) => SAFE_ID.test(accountId) && removeSecret(tokenFile(accountId));

// A full Claude login (claudelogin.ts): the refresh token and the scopes next to the account's access token, which
// stays in <accountId>.token, so everything that reads a token works unchanged. Only Dreamshift renews it.
//   <TASKDESK_SECRETS_DIR>/claude/<accountId>.login   {"refreshToken","expiresAt","scopes"}
export type FullLogin = { refreshToken: string; expiresAt: number; scopes: string[]; refreshTokenExpiresAt?: number | null };
const loginFile = (accountId: string) => {
  if (!SAFE_ID.test(accountId)) throw new Error('Bad account id.');
  return path.join(secretsDir(), 'claude', `${accountId}.login`);
};
export function readFullLogin(accountId: string): FullLogin | null {
  if (!SAFE_ID.test(accountId)) return null;
  const raw = readSecret(loginFile(accountId));
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as Partial<FullLogin>;
    return typeof j.refreshToken === 'string' && j.refreshToken && Array.isArray(j.scopes) ? { refreshToken: j.refreshToken, expiresAt: Number(j.expiresAt) || 0, scopes: j.scopes.map(String), refreshTokenExpiresAt: typeof j.refreshTokenExpiresAt === 'number' ? j.refreshTokenExpiresAt : null } : null;
  } catch {
    return null;
  }
}
/** The access token and the rest of a full login. The refresh token first: Claude may have rotated it, and losing the
 *  new one (a crash between the two writes) would end the login; an old access token next to it does no harm. */
export function writeFullLogin(accountId: string, accessToken: string, login: FullLogin) {
  writeSecret(loginFile(accountId), JSON.stringify(login));
  writeToken(accountId, accessToken);
}
export const deleteFullLogin = (accountId: string) => SAFE_ID.test(accountId) && removeSecret(loginFile(accountId));

// ---- Provider keys per person ----

const keyFile = (person: string, name: string) => {
  if (!SAFE_ID.test(person)) throw new Error('Bad person id.');
  if (!KEY_NAME.test(name)) throw new Error('Bad key name.');
  return path.join(secretsDir(), 'providers', person, name);
};

export const readProviderKey = (person: string, name: string): string | null => (SAFE_ID.test(person) && KEY_NAME.test(name) ? readSecret(keyFile(person, name)) : null);
export function writeProviderKey(person: string, name: string, value: string) {
  const v = value.trim();
  if (!v || /[\s\0]/.test(v) || v.length > 4096) throw new Error('The key must be one line without spaces.');
  ensureDir(secretsDir());
  ensureDir(path.join(secretsDir(), 'providers'));
  writeSecret(keyFile(person, name), v);
}
export const deleteProviderKey = (person: string, name: string) => removeSecret(keyFile(person, name));
/** The key names a person has (no values). */
export function providerKeyNames(person: string): string[] {
  if (!SAFE_ID.test(person)) return [];
  try {
    return fs
      .readdirSync(path.join(secretsDir(), 'providers', person))
      .filter((n) => KEY_NAME.test(n))
      .sort();
  } catch {
    return [];
  }
}

// ---- Reading `claude setup-token` output ----


/**
 * The token in setup-token's output (the last one), as a server's token helper reads it. The output comes in pieces,
 * and a piece can end inside the token: a token counts only once a character that cannot be part of it follows
 * (setup-token prints a line end after it), so the first part of one is never saved (#2755).
 */
export function extractToken(out: string): string | null {
  const all = stripAnsi(out).replace(/\r/g, '').match(/sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{20,}(?=[^A-Za-z0-9_-])/g);
  return all ? all[all.length - 1] : null;
}

/** The sign-in link in setup-token's output (also inside OSC 8 hyperlinks). */
export function extractLoginUrl(out: string): string | null {
  const urls = out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '').match(/https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g) ?? [];
  const login = urls.filter((u) => /oauth|authorize/i.test(u));
  return login.length ? login[login.length - 1] : null;
}

/**
 * The readable lines of TUI output: cursor moves become spaces, spinner frames and blank lines are skipped.
 * `hide` (the pasted code) is cut out, and nothing that looks like a token is ever returned.
 */
function outputLines(out: string, hide = ''): string[] {
  let t = out.replace(/\x1b\[\d*[CG]/g, ' ').replace(/\x1b\[\d*(;\d*)?[ABHfJK]/g, '\n');
  t = stripAnsi(t).replace(/\r/g, '\n');
  if (hide) t = t.split(hide).join('');
  return t
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => /[A-Za-z]{2}/.test(l) && !/sk-ant-/.test(l) && !/^press ?enter/i.test(l))
    .map((l) => l.slice(0, 300));
}

/** The last readable line of TUI output (see outputLines). */
export function lastOutputLine(out: string, hide = ''): string {
  const lines = outputLines(out, hide);
  return lines.length ? lines[lines.length - 1] : '';
}

/** setup-token's answer to a code it did not accept (it then waits for Enter to retry). */
export function setupCodeError(out: string, hide = ''): string | null {
  const errs = outputLines(out, hide).filter((l) => /error|invalid|expired|wasn.?t accepted|not accepted|failed/i.test(l));
  return errs.length ? errs[errs.length - 1] : null;
}

/** Overwrites every file below `dir` and removes it. */
export function wipeDir(dir: string) {
  const walk = (d: string) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          const size = fs.statSync(p).size;
          if (size > 0) fs.writeFileSync(p, Buffer.alloc(Math.min(size, 16 * 1024 * 1024)));
        } catch {
          // removed below anyway
        }
      }
    }
  };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---- The sign-in flow ----

export type SetupState = 'starting' | 'url' | 'code-sent' | 'done' | 'failed' | 'cancelled';
/** What the app sees of a flow: never the output, never the token. */
export type SetupView = { id: string; state: SetupState; url: string | null; message: string; startedBy: string; accountId: string | null; startedAt: number; loopback?: boolean };

type Flow = SetupView & { kill: () => void; write: (s: string) => void; timer: NodeJS.Timeout; tmp: string; code: string; afterCode: string; codeTimer: NodeJS.Timeout | null };
const flows = new Map<string, Flow>();
const FLOW_MS = 15 * 60_000;
const MAX_FLOWS = 4;
/**
 * Claude Code's input reads one write of "code\r" as a paste and keeps the \r as text, so Enter goes separately,
 * a moment later. After that, setup-token prints the token or an error; without either within this time the flow fails.
 */
const ENTER_DELAY_MS = 400;
const codeWaitMs = () => Number(process.env.TASKDESK_SETUP_CODE_MS) || 60_000;

const view = (f: Flow): SetupView => ({ id: f.id, state: f.state, url: f.url, message: f.message, startedBy: f.startedBy, accountId: f.accountId, startedAt: f.startedAt });

/** Claude Code on this machine (the shared resolver, claudebin.ts), or null. */
export function claudeForSetup(): string | null {
  return resolveClaude();
}

function tmpBase(): string {
  if (process.env.TASKDESK_SETUP_TMP) return process.env.TASKDESK_SETUP_TMP;
  return fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
}

/**
 * Starts `claude setup-token`. `onToken` stores the token (the caller decides the account) and returns the account id;
 * it may throw (the flow fails with that message). Only the returned view leaves this module.
 */
export async function startSetupToken(opts: { startedBy: string; onToken: (token: string) => string }): Promise<SetupView> {
  for (const f of flows.values()) if (f.startedBy === opts.startedBy && (f.state === 'starting' || f.state === 'url' || f.state === 'code-sent')) endFlow(f, 'cancelled', 'A new sign-in started.');
  if ([...flows.values()].filter((f) => f.state === 'starting' || f.state === 'url' || f.state === 'code-sent').length >= MAX_FLOWS) throw new Error('Too many sign-ins at once; try again in a few minutes.');
  const bin = claudeForSetup();
  if (!bin) throw new Error('Claude Code is not installed for the service user.');
  const { default: pty } = await import('node-pty'); // lazy: only when someone adds an account
  const tmp = fs.mkdtempSync(path.join(tmpBase(), 'td-setup-'));
  fs.chmodSync(tmp, 0o700);
  // A small, fixed environment: nothing of the service's own (its tokens and keys stay out).
  const env: Record<string, string> = {
    PATH: `${path.dirname(bin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    HOME: os.homedir(),
    CLAUDE_CONFIG_DIR: tmp,
    TMPDIR: tmp,
    TERM: 'xterm-256color',
    LANG: process.env.LANG || 'C.UTF-8',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  // Very wide, so the link and the token are printed on one line each.
  const proc = pty.spawn(bin, ['setup-token'], { name: 'xterm-256color', cols: 2000, rows: 50, cwd: tmp, env });
  const id = randomUUID();
  let out = '';
  const f: Flow = {
    id,
    state: 'starting',
    url: null,
    message: 'Starting the Claude sign-in…',
    startedBy: opts.startedBy,
    accountId: null,
    startedAt: Date.now(),
    tmp,
    code: '',
    afterCode: '',
    codeTimer: null,
    kill: () => {
      try {
        proc.kill();
      } catch {
        // gone already
      }
    },
    write: (s) => proc.write(s),
    timer: setTimeout(() => endFlow(f, 'failed', 'The sign-in took too long. Start it again.'), FLOW_MS),
  };
  f.timer.unref?.();
  flows.set(id, f);
  proc.onData((d) => {
    if (f.state !== 'starting' && f.state !== 'url' && f.state !== 'code-sent') return;
    out = (out + d).slice(-256 * 1024);
    if (f.state === 'code-sent') f.afterCode = (f.afterCode + d).slice(-64 * 1024);
    if (!f.url) {
      const url = extractLoginUrl(out);
      if (url) {
        f.url = url;
        f.state = 'url';
        f.message = 'Open the link, sign in with the Claude account, then paste the code the page shows.';
      }
    }
    const token = extractToken(out);
    if (token) {
      out = '';
      try {
        f.accountId = opts.onToken(token);
        endFlow(f, 'done', 'Saved. New chats can use this account now.');
      } catch (e) {
        endFlow(f, 'failed', (e as Error).message);
      }
      return;
    }
    if (f.state === 'code-sent') {
      const err = setupCodeError(f.afterCode, f.code);
      if (err) endFlow(f, 'failed', /again/i.test(err) ? err : `${err} Start the sign-in again.`);
    }
  });
  proc.onExit(() => {
    out = '';
    if (f.state === 'starting' || f.state === 'url' || f.state === 'code-sent') endFlow(f, 'failed', 'The sign-in ended without a token. Start it again.');
  });
  return view(f);
}

function endFlow(f: Flow, state: SetupState, message: string) {
  if (f.state === 'done' || f.state === 'failed' || f.state === 'cancelled') return;
  f.state = state;
  f.message = message;
  clearTimeout(f.timer);
  if (f.codeTimer) clearTimeout(f.codeTimer);
  f.code = '';
  f.afterCode = '';
  f.kill();
  try {
    wipeDir(f.tmp);
  } catch (e) {
    console.error(`taskdesk: could not remove a sign-in temp dir (${(e as Error).message})`);
  }
  // Keep the end state a while so the app can show it, then forget the flow.
  setTimeout(() => flows.delete(f.id), 10 * 60_000).unref?.();
}

export const getSetupFlow = (id: string): SetupView | undefined => {
  const f = flows.get(id);
  return f ? view(f) : undefined;
};

/** The code from the sign-in page goes into setup-token's prompt. */
export function submitSetupCode(id: string, code: string): SetupView {
  const f = flows.get(id);
  if (!f) throw new Error('No such sign-in.');
  if (f.state !== 'url' && f.state !== 'code-sent') throw new Error(f.state === 'starting' ? 'Wait for the link first.' : 'This sign-in has ended.');
  const c = code.trim();
  if (!/^[A-Za-z0-9_#.~-]{8,1024}$/.test(c)) throw new Error('That does not look like the code from the sign-in page.');
  if (f.codeTimer) clearTimeout(f.codeTimer);
  f.code = c;
  f.afterCode = '';
  f.state = 'code-sent';
  f.message = 'Checking the code…';
  f.write(c);
  setTimeout(() => {
    if (f.state === 'code-sent') f.write('\r');
  }, ENTER_DELAY_MS).unref?.();
  f.codeTimer = setTimeout(() => {
    const last = lastOutputLine(f.afterCode, f.code);
    endFlow(f, 'failed', last ? `No answer to the code. Claude Code said: ${last}` : 'No answer to the code. Start the sign-in again.');
  }, codeWaitMs());
  f.codeTimer.unref?.();
  return view(f);
}

export function cancelSetupFlow(id: string): SetupView | undefined {
  const f = flows.get(id);
  if (f) endFlow(f, 'cancelled', 'Cancelled.');
  return f ? view(f) : undefined;
}

// ---- 1Password service-account tokens of the free tier (website logins, sitelogins.ts) ----
//   <TASKDESK_SECRETS_DIR>/onepassword/<personId or _single>/<vault slug>
// Only tokens of free vaults live here. Tokens of on-request vaults never do: the server keeps only their ciphertext,
// sealed to the person's iPhone (sealed.ts).

const loginTokenFile = (person: string, slug: string) => {
  const p = person || '_single';
  if (p !== '_single' && !SAFE_ID.test(p)) throw new Error('Bad person id.');
  if (!SAFE_ID.test(slug)) throw new Error('Bad vault id.');
  return path.join(secretsDir(), 'onepassword', p, slug);
};
/** A service-account token: one line, no spaces (1Password's start with "ops_"). */
export const isServiceAccountToken = (t: string) => /^ops_[A-Za-z0-9_\-+/=.]{40,4000}$/.test(t);
/** A Mac (not server mode): a vault's token goes into the login Keychain (service `taskdesk-vault`, account
 *  `<person or _single>/<slug>`), as the kit keeps its keys there; the vault file itself holds only sealed fields.
 *  TASKDESK_KIT_SECRETS=file keeps it in the file store (tests). */
const vaultKeychain = () => process.platform === 'darwin' && process.env.TASKDESK_MODE !== 'server' && process.env.TASKDESK_KIT_SECRETS !== 'file';
const VAULT_SERVICE = 'taskdesk-vault';
const keychainAccount = (person: string, slug: string) => {
  loginTokenFile(person, slug); // checks both names
  return `${person || '_single'}/${slug}`;
};
function keychain(args: string[]): string | null {
  try {
    return execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}
export const readLoginToken = (person: string, slug: string): string | null => {
  if (vaultKeychain()) {
    try {
      const v = keychain(['find-generic-password', '-s', VAULT_SERVICE, '-a', keychainAccount(person, slug), '-w'])?.trim();
      if (v) return v;
    } catch {
      return null;
    }
  }
  try {
    return readSecret(loginTokenFile(person, slug));
  } catch {
    return null;
  }
};
export function writeLoginToken(person: string, slug: string, token: string) {
  const t = token.trim();
  if (!isLoginToken(t)) throw new Error('That is not a token of a password manager Dreamshift reads.');
  if (vaultKeychain()) {
    // -U replaces an item there; the value goes in as hex (never cut, never shown in a process list as text).
    if (keychain(['add-generic-password', '-U', '-s', VAULT_SERVICE, '-a', keychainAccount(person, slug), '-X', Buffer.from(t, 'utf8').toString('hex')]) === null) throw new Error('The Keychain refused the vault key.');
    return;
  }
  ensureDir(secretsDir());
  ensureDir(path.join(secretsDir(), 'onepassword'));
  writeSecret(loginTokenFile(person, slug), t);
}
export const deleteLoginToken = (person: string, slug: string) => {
  if (vaultKeychain()) {
    try {
      if (keychain(['delete-generic-password', '-s', VAULT_SERVICE, '-a', keychainAccount(person, slug)]) !== null) return true;
    } catch {
      return false;
    }
  }
  try {
    return removeSecret(loginTokenFile(person, slug));
  } catch {
    return false;
  }
};
