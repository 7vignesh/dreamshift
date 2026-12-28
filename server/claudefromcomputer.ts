// "Use Claude from <computer>" (the AI-account screen of the first-start tour on a server, web/TourModel.tsx): the
// person's computer is signed in to Claude Code, so it makes a key for this server there, and the person confirms once
// in the browser on that computer (it is signed in to claude.ai already: one click on Authorize).
//
// Never Claude Code's own login: its refresh token rotates, and the computer and the server would sign each other out.
// Instead `claude setup-token` runs on the computer through the computer channel (macchannel.ts): it makes a long-lived
// token that never rotates, for this server alone; the computer's login stays as it is. The token comes back over the
// channel and goes straight into the token store as the person's own account (accounts.ts `adoptComputerAccount`, like
// a setup-token account that moved at the join), never into a log, an event, an API answer or a file besides the store.
//
// How `claude setup-token` behaves (Claude Code 2.1, checked on Linux without completing a login):
//   - it always opens the computer's default browser on Claude's authorize page with a callback to a port on localhost
//     (`redirect_uri=http://localhost:<port>/callback`): a click on Authorize there finishes it, no code to paste;
//   - in a terminal (a TTY) it also prints a second link whose page shows a code to paste ("Paste code here if
//     prompted"), for a browser that cannot reach that localhost (another device), and then prints the token;
//   - without a terminal it prints nothing at all while it waits (not even an error), so a TTY is needed to see the
//     link and the token. On a Mac and Linux the script runs it under `script` (a pseudo-terminal), and the code the
//     person pastes on the server's screen goes to its input (stdin of the channel's `spawn`, like the server's own
//     flow in tokenstore.ts). Windows has no `script` and the channel there only runs commands (no spawn, no stdin):
//     it runs without a terminal and relies on the localhost callback; whether the token then comes back is not
//     verified on a real Windows computer (if not, the flow fails with a plain line and the normal sign-in stays).
//
// Only offered when the computer is online and its hello says Claude Code is signed in there (claudethere.ts); only
// the person's own click starts it (routes/computerimport.ts refuses agents), and the computer asks once before it runs
// (purpose `claude-key`; on a Mac the Mac guard). Codex, Google and OpenRouter have no such way (their logins rotate
// too, or are a pay-per-use key): they keep their normal sign-in on this server, and only its page opens on the
// computer ("Sign in on <computer>", signinoncomputer.ts).
import { randomUUID } from 'node:crypto';
import { extractLoginUrl, extractToken, isClaudeToken, lastOutputLine, setupCodeError } from './tokenstore.ts';
import { PS_PATH, claudeStatus } from './computerimport.ts';
import type { ClaudeThere } from './claudethere.ts';
import type { ComputerPlatform } from '../web/device.ts';
import { clip } from '../web/imagerefs.ts';

/** POSIX sh, fed to `/bin/sh -s` on a Mac or Linux computer (any login shell starts it). Prints `td-auth<TAB><json>`
 *  (`claude auth status`: which account; no secret), then runs `claude setup-token` in a pseudo-terminal with a
 *  throwaway config folder (the person's own Claude Code config stays untouched), wide enough for one line per link.
 *  stdin stays open after the script: sh has read it all, the rest (a pasted code) goes to setup-token. */
export const KEY_SH = `c=$(command -v claude 2>/dev/null) || c="$HOME/.local/bin/claude"
[ -x "$c" ] || { echo td-noclaude; exit 9; }
printf 'td-auth\\t%s\\n' "$("$c" auth status --json 2>/dev/null | tr -d '\\n\\r\\t' | head -c 4000)"
t=$(mktemp -d 2>/dev/null || mktemp -d -t td-key) || exit 8
trap 'rm -rf "$t"' EXIT
trap 'rm -rf "$t"; exit 143' TERM INT HUP
export CLAUDE_CONFIG_DIR="$t" TD_CLAUDE="$c"
unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY
if [ "$(uname -s)" = Darwin ]; then
  # BSD script rejects Node's stdin socket. Give it a pipe without waiting for cat when the command exits.
  /bin/bash -c 'exec "$@" < <(cat)' sh script -q /dev/null /bin/sh -c 'stty cols 2000 rows 50 2>/dev/null; exec "$TD_CLAUDE" setup-token'
  exit $?
else
  SHELL=/bin/sh script -qfec 'stty cols 2000 rows 50 2>/dev/null; exec "$TD_CLAUDE" setup-token' /dev/null
fi
`;

/** The same on Windows (PowerShell through the desktop app's `run`): no terminal, the localhost callback only. */
export const KEY_PS = `${PS_PATH}$c = $null
$g = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($g) { $c = $g.Source }
if (-not $c) { $x = Join-Path $HOME '.local\\bin\\claude.exe'; if (Test-Path $x) { $c = $x } }
if (-not $c) { Write-Output 'td-noclaude'; exit 9 }
Write-Output ("td-auth\`t" + (((& $c auth status --json 2>$null) -join ' ') -replace '[\\r\\n\\t]+', ' '))
$t = Join-Path ([IO.Path]::GetTempPath()) ('td-key-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $t | Out-Null
$env:CLAUDE_CONFIG_DIR = $t
Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN, Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
try { & $c setup-token 2>&1 | ForEach-Object { "$_" } } finally { Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction SilentlyContinue }
`;

export type KeyRun = { via: 'spawn'; script: string; stdin: string } | { via: 'run'; command: string };
/** How the key is made on each computer. Pure. */
export const keyRun = (platform: ComputerPlatform): KeyRun => (platform === 'windows' ? { via: 'run', command: KEY_PS } : { via: 'spawn', script: '/bin/sh -s', stdin: KEY_SH });

export type KeyComputer = { id: string; name: string; platform: ComputerPlatform; online: boolean };
export type KeyOffer = { computer: { id: string; name: string; platform: ComputerPlatform }; email: string | null };

/** Whether the AI-account screen offers "Use Claude from <computer>": a shared server (accounts per person), the
 *  computer online, and its hello says Claude Code is installed and signed in there. Pure. */
export function offerOf(o: { multiplayer: boolean; computer: KeyComputer | null; claude: ClaudeThere | null }): KeyOffer | null {
  if (!o.multiplayer || !o.computer?.online || !o.claude?.cli || !o.claude.signedIn) return null;
  return { computer: { id: o.computer.id, name: o.computer.name, platform: o.computer.platform }, email: o.claude.email };
}

/** The account `claude auth status` named in the script's first line (`td-auth`), or null. Pure. */
export function authEmail(out: string): string | null {
  const line = out.split(/\r?\n/).find((l) => l.startsWith('td-auth\t'));
  return line ? claudeStatus(line.slice(8).trim()).email : null;
}
/** The script found no Claude Code. Pure. */
export const noClaude = (out: string) => /(^|\n)td-noclaude\r?(\n|$)/.test(out);

/** A paste link (its page shows a code): only setup-token's own, on Claude's sites, never the localhost callback. */
export function pasteUrl(out: string): string | null {
  const u = extractLoginUrl(out);
  if (!u) return null;
  try {
    const h = new URL(u).hostname;
    return /(^|\.)(claude\.com|claude\.ai|anthropic\.com)$/.test(h) && !/redirect_uri=http%3A%2F%2Flocalhost/i.test(u) ? u : null;
  } catch {
    return null;
  }
}

// ---- The flow ----

export type KeyState = 'waiting' | 'code-sent' | 'saving' | 'done' | 'failed' | 'cancelled';
/** What the app sees: never the output, never the token. `message` is one of the fixed lines below (translated there). */
export type KeyView = { id: string; state: KeyState; computer: string; platform: ComputerPlatform; url: string | null; email: string | null; line: KeyLine; message: string; detail: string | null; at: number };

/** One running process on the computer, as the flow needs it (the channel's spawn or run; a fake in tests). */
export type KeyProc = { onOut: (fn: (s: string) => void) => void; onExit: (fn: (why: string | null) => void) => void; write: (s: string) => void; kill: () => void };
export type KeyDeps = {
  start: (run: KeyRun) => KeyProc;
  /** Stores the token as the person's own account; returns the account's email, or throws with why. */
  save: (token: string, email: string | null) => Promise<string>;
};

export const KEY_LINES = {
  waiting: 'Allow it on {computer}, then click Authorize in the browser that opens there.',
  codeSent: 'Checking the code…',
  saving: 'Saving the key on this server…',
  done: 'Done. Your agents here use Claude as {email}.',
  noClaude: 'Claude Code is not on {computer} any more. Sign in with Claude here instead.',
  ended: 'No key came back from {computer}. Try again, or sign in with Claude here instead.',
  refused: '{computer} did not run it. Try again and allow it there, or sign in with Claude here instead.',
  slow: 'No key after 10 minutes. Try again, or sign in with Claude here instead.',
  cancelled: 'Cancelled.',
  saveFailed: 'The key came, but this server could not keep it.',
} as const;
/** Which of the lines: the app shows its own translated words for it (web/claudefromcomputer.ts). */
export type KeyLine = keyof typeof KEY_LINES;

type Flow = KeyView & { person: string; proc: KeyProc | null; out: string; afterCode: string; code: string; timer: NodeJS.Timeout | null; codeTimer: NodeJS.Timeout | null };
const flows = new Map<string, Flow>();
const FLOW_MS = 10 * 60_000;
const ENTER_DELAY_MS = 400;
const codeWaitMs = () => Number(process.env.TASKDESK_SETUP_CODE_MS) || 60_000;
const OUT_MAX = 256 * 1024;

const view = (f: Flow): KeyView => ({ id: f.id, state: f.state, computer: f.computer, platform: f.platform, url: f.url, email: f.email, line: f.line, message: KEY_LINES[f.line].replace('{computer}', f.computer).replace('{email}', f.email ?? ''), detail: f.detail, at: f.at });
const live = (f: Flow) => f.state === 'waiting' || f.state === 'code-sent' || f.state === 'saving';

function end(f: Flow, state: 'done' | 'failed' | 'cancelled', line: KeyLine, detail: string | null = null) {
  if (!live(f)) return;
  f.state = state;
  f.line = line;
  f.detail = detail;
  f.out = '';
  f.afterCode = '';
  f.code = '';
  if (f.timer) clearTimeout(f.timer);
  if (f.codeTimer) clearTimeout(f.codeTimer);
  try {
    f.proc?.kill();
  } catch {
    // gone already
  }
  f.proc = null;
  // Keep the end state a while for the app, then forget it.
  setTimeout(() => flows.delete(f.id), 10 * 60_000).unref?.();
}

/** Starts it on `computer` for `person` (the person's own click; the route checks who). One flow per person. */
export function startKeyFlow(person: string, computer: { id: string; name: string; platform: ComputerPlatform }, email: string | null, deps: KeyDeps): KeyView {
  for (const f of flows.values()) if (f.person === person && live(f)) end(f, 'cancelled', 'cancelled');
  const f: Flow = { id: randomUUID(), state: 'waiting', computer: computer.name, platform: computer.platform, url: null, email, line: 'waiting', message: '', detail: null, at: Date.now(), person, proc: null, out: '', afterCode: '', code: '', timer: null, codeTimer: null };
  flows.set(f.id, f);
  f.timer = setTimeout(() => end(f, 'failed', 'slow'), FLOW_MS);
  f.timer.unref?.();
  const run = keyRun(computer.platform);
  const proc = deps.start(run);
  f.proc = proc;
  proc.onOut((d) => {
    if (f.state !== 'waiting' && f.state !== 'code-sent') return;
    f.out = (f.out + d).slice(-OUT_MAX);
    if (f.state === 'code-sent') f.afterCode = (f.afterCode + d).slice(-64 * 1024);
    if (!f.email) f.email = authEmail(f.out);
    if (!f.url) f.url = pasteUrl(f.out);
    const token = extractToken(f.out);
    if (token && isClaudeToken(token)) {
      f.out = '';
      f.state = 'saving';
      f.line = 'saving';
      // The token is not needed on the computer any more: end setup-token there (it waits for Enter).
      try {
        f.proc?.kill();
      } catch {
        // gone
      }
      f.proc = null;
      deps
        .save(token, f.email)
        .then((email) => {
          f.email = email;
          end(f, 'done', 'done');
        })
        .catch((e) => {
          end(f, 'failed', 'saveFailed', clip(String((e as Error).message), 300));
        });
      return;
    }
    if (f.state === 'code-sent') {
      const err = setupCodeError(f.afterCode, f.code);
      if (err) end(f, 'failed', 'ended', err);
    }
  });
  proc.onExit((why) => {
    if (!live(f) || f.state === 'saving') return;
    if (noClaude(f.out)) return end(f, 'failed', 'noClaude');
    if (why && !f.out) return end(f, 'failed', 'refused', clip(why, 300));
    const said = why || lastOutputLine(f.out, f.code);
    end(f, 'failed', 'ended', said ? clip(said, 300) : null);
  });
  if (run.via === 'spawn') proc.write(run.stdin);
  return view(f);
}

function mine(person: string, id: string): Flow {
  const f = flows.get(id);
  if (!f || f.person !== person) throw new Error('No such sign-in.');
  return f;
}

/** The person's code from the paste page: into setup-token's prompt (a Mac or Linux computer only). */
export function keyCode(person: string, id: string, code: string): KeyView {
  const f = mine(person, id);
  if (f.state !== 'waiting' && f.state !== 'code-sent') throw new Error('This sign-in has ended.');
  if (!f.url || !f.proc) throw new Error('Click Authorize in the browser on your computer; there is no code to paste here.');
  const c = code.trim();
  if (!/^[A-Za-z0-9_#.~-]{8,1024}$/.test(c)) throw new Error('That does not look like the code from the sign-in page.');
  if (f.codeTimer) clearTimeout(f.codeTimer);
  f.code = c;
  f.afterCode = '';
  f.state = 'code-sent';
  f.line = 'codeSent';
  const proc = f.proc;
  proc.write(c);
  // Claude Code reads "code\r" in one write as a paste and keeps the \r: Enter goes a moment later (tokenstore.ts).
  setTimeout(() => {
    if (f.state === 'code-sent') proc.write('\r');
  }, ENTER_DELAY_MS).unref?.();
  f.codeTimer = setTimeout(() => {
    const last = lastOutputLine(f.afterCode, f.code);
    end(f, 'failed', 'ended', last || null);
  }, codeWaitMs());
  f.codeTimer.unref?.();
  return view(f);
}

export function keyCancel(person: string, id: string): KeyView {
  const f = mine(person, id);
  end(f, 'cancelled', 'cancelled');
  return view(f);
}

/** The person's flow (the newest), for the app's poll. */
export function keyFlowOf(person: string, id?: string): KeyView | null {
  if (id) return view(mine(person, id));
  let best: Flow | null = null;
  for (const f of flows.values()) if (f.person === person && (!best || f.at >= best.at)) best = f;
  return best ? view(best) : null;
}

export const _test = { flows, reset: () => flows.clear() };
