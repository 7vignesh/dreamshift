// Codex browser sign-in through `codex app-server` `account/login/start { type: "chatgpt" }` (login rework, phase 3).
//
// Starts a short-lived `codex app-server` as the person (or locally on a single computer), sends `account/login/start`
// type `chatgpt`, and gets OpenAI's authorize URL (whose `redirect_uri` points at Codex's own loopback listener on
// 127.0.0.1:<port>/auth/callback, usually 1455 or the next free port).
//   - Same computer: the browser redirects straight to Codex's listener -> `account/login/completed`.
//   - Desktop app on a remote server: Electron catches the redirect on the user's computer and posts the callback URL
//     to `submitCodexCallback`, which forwards an HTTP GET to Codex's 127.0.0.1:<port> listener on this server.
//   - Phone / remote browser: the person copies the dead `http://127.0.0.1:…/auth/callback?…` URL from the address bar
//     and pastes it; `submitCodexCallback` forwards it the same way.
//   - Device code (`codex login --device-auth`) remains available as a fallback.
//
// Security: `submitCodexCallback` NEVER connects to a user-supplied host or port; it validates `state` against the
// flow's own `oauthState` and sends a local GET strictly to `127.0.0.1:<f.loopbackPort><f.callbackPath>` learned from
// Codex's own `authUrl`. Tests: server/codexlogin.test.ts.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import readline from 'node:readline';
import { personHome } from './authz.ts';
import { cleanEnv } from './env.ts';
import { getPerson } from './people.ts';
import { type Provider, accountOf, codexAccountEnv, codexBin, codexCli, perPerson } from './providers.ts';
import { runAs, stopRunAs } from './runas.ts';
import { clip, clipEnd } from '../web/imagerefs.ts';

export type CodexLoginState = 'starting' | 'url' | 'done' | 'failed' | 'cancelled';

/** What the app sees of a Codex browser sign-in flow: never secrets or tokens. */
export type CodexLoginView = {
  id: string;
  providerId: string;
  state: CodexLoginState;
  url: string | null;
  loopbackPort: number | null;
  message: string;
  startedBy: string | null;
  startedAt: number;
};

type ParsedAuthUrl = { url: string; state: string; port: number; path: string };

/** Validates OpenAI's authorize URL returned by `codex app-server` and extracts its state and loopback listener port. */
export function parseCodexAuthUrl(raw: unknown): ParsedAuthUrl | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (u.hostname !== 'auth.openai.com' && u.hostname !== 'chatgpt.com') return null;
  const state = u.searchParams.get('state')?.trim();
  const redirRaw = u.searchParams.get('redirect_uri')?.trim();
  if (!state || !redirRaw) return null;
  let redir: URL;
  try {
    redir = new URL(redirRaw);
  } catch {
    return null;
  }
  if (redir.protocol !== 'http:' || (redir.hostname !== '127.0.0.1' && redir.hostname !== 'localhost')) return null;
  if (redir.username || redir.password || redir.search || redir.hash) return null;
  if (!/^\/[A-Za-z0-9/_-]{1,64}$/.test(redir.pathname)) return null;
  const port = Number(redir.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { url: raw, state, port, path: redir.pathname };
}

/** Parses a callback URL copied from the browser or forwarded by Electron (`http://127.0.0.1:1455/auth/callback?…`). */
export function parseCodexCallback(pasted: string): { state: string; code: string | null; error: string | null; query: string } | null {
  const v = pasted.trim();
  if (!v || v.length > 8192) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const state = u.searchParams.get('state')?.trim();
  const code = u.searchParams.get('code')?.trim() || null;
  const error = u.searchParams.get('error')?.trim() || null;
  if (!state || (!code && !error)) return null;
  // Rebuild only safe OAuth query parameters (trimmed) to forward to Codex's local loopback listener.
  const out = new URLSearchParams();
  for (const k of ['code', 'state', 'scope', 'error', 'error_description']) {
    const val = u.searchParams.get(k)?.trim();
    if (val) out.set(k, val);
  }
  return { state, code, error, query: out.toString() };
}

/** Sends the OAuth callback GET strictly to Codex's own `127.0.0.1:<port><path>` listener on this machine. */
export function forwardToCodexLoopback(port: number, cbPath: string, query: string, timeoutMs = 15_000): Promise<{ status: number; ok: boolean }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (r: { status: number; ok: boolean }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: `${cbPath}?${query}`,
        headers: { host: `127.0.0.1:${port}` },
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        res.once('error', fail);
        res.once('end', () => ok({ status, ok: status >= 200 && status < 400 }));
        res.once('close', () => {
          if (!res.complete) fail(new Error('Codex closed the callback connection early.'));
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Codex did not answer the sign-in callback in time.'));
    });
    req.on('error', fail);
    req.end();
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SpawnChild = Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr' | 'kill'> & { once: (ev: string, fn: (...a: any[]) => void) => unknown; unit?: string };
export type CodexLoginDeps = {
  spawnAppServer?: (p: Provider, person: string | null) => SpawnChild;
  forward?: (port: number, cbPath: string, query: string) => Promise<{ status: number; ok: boolean }>;
  stopUnit?: (unit: string) => Promise<void>;
  flowMs?: number;
  startMs?: number;
  completeWaitMs?: number;
  exitWaitMs?: number;
};

type Flow = CodexLoginView & {
  loginId: string | null;
  oauthState: string | null;
  callbackPath: string | null;
  child: SpawnChild | null;
  rl: readline.Interface | null;
  killTimer: NodeJS.Timeout | null;
  exited: Promise<void>;
  markExited: () => void;
  timer: NodeJS.Timeout;
  stopUnit: (unit: string) => Promise<void>;
  forward: (port: number, cbPath: string, query: string) => Promise<{ status: number; ok: boolean }>;
  onSuccess?: () => void;
  readyResolve?: (v: CodexLoginView) => void;
  doneWaiters: Array<(v: CodexLoginView) => void>;
  submitting: Promise<CodexLoginView> | null;
};

const flows = new Map<string, Flow>();
const FLOW_MS = 15 * 60_000;
const START_MS = 20_000;
const COMPLETE_WAIT_MS = 15_000;
const EXIT_WAIT_MS = 2_000;
const SIGKILL_AFTER_MS = 3_000;

const view = (f: Flow): CodexLoginView => ({
  id: f.id,
  providerId: f.providerId,
  state: f.state,
  url: f.url,
  loopbackPort: f.loopbackPort,
  message: f.message,
  startedBy: f.startedBy,
  startedAt: f.startedAt,
});

function stopChild(f: Flow) {
  if (f.rl) {
    try {
      f.rl.close();
    } catch {
      // already closed
    }
    f.rl = null;
  }
  const c = f.child;
  f.child = null;
  if (!c) {
    f.markExited();
    return;
  }
  try {
    c.stdin?.end();
  } catch {
    // already closed
  }
  if (c.unit) {
    // In multiplayer mode `stopRunAs(unit)` sends SIGTERM then SIGKILL after systemd's timeout; do not double-call.
    void f.stopUnit(c.unit).catch(() => {});
    return;
  }
  try {
    c.kill('SIGTERM');
  } catch {
    // already exited
  }
  f.killTimer = setTimeout(() => {
    try {
      c.kill('SIGKILL');
    } catch {
      // already exited
    }
    f.markExited();
  }, SIGKILL_AFTER_MS);
  f.killTimer.unref?.();
}

function finish(f: Flow, state: 'done' | 'failed' | 'cancelled', message: string) {
  if (f.state === 'done' || f.state === 'failed' || f.state === 'cancelled') return;
  f.state = state;
  f.message = message;
  clearTimeout(f.timer);
  stopChild(f);
  const v = view(f);
  f.readyResolve?.(v);
  f.readyResolve = undefined;
  for (const w of f.doneWaiters.splice(0)) w(v);
  if (state === 'done') {
    try {
      f.onSuccess?.();
    } catch {
      // caller handles its own logging
    }
  }
  setTimeout(() => flows.delete(f.id), 10 * 60_000).unref?.();
}

function defaultSpawn(p: Provider, person: string | null): SpawnChild {
  const account = accountOf(p);
  const args = ['app-server', '-c', 'mcp_servers={}', '--listen', 'stdio://'];
  if (perPerson()) {
    const who = person ? getPerson(person) : undefined;
    if (!who) throw new Error('No person to run as.');
    if (!codexCli()) throw new Error('Codex is not installed on this server.');
    const unit = `td-codexlogin-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    return runAs(who, 'codex', args, {
      cwd: personHome(who),
      unit,
      ...(account ? { account } : {}),
    });
  }
  const bin = codexBin();
  if (!bin) throw new Error('Codex is not installed.');
  return spawn(bin, args, {
    env: { ...cleanEnv(), ...codexAccountEnv(account) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function waitBounded(p: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
    p.then(
      () => (clearTimeout(t), resolve()),
      () => (clearTimeout(t), resolve()),
    );
  });
}

/**
 * Starts a ChatGPT browser sign-in through `codex app-server` (`account/login/start { type: "chatgpt" }`).
 * Resolves once Codex returned the authorize URL (state `url`) or failed before it (state `failed`).
 */
export async function startCodexLogin(opts: { provider: Provider; person: string | null; onSuccess?: () => void; deps?: CodexLoginDeps }): Promise<CodexLoginView> {
  const { provider, person, onSuccess, deps = {} } = opts;
  const stopping: Promise<void>[] = [];
  for (const prev of flows.values()) {
    if (prev.startedBy === person && prev.providerId === provider.id && (prev.state === 'starting' || prev.state === 'url')) {
      finish(prev, 'cancelled', 'A new sign-in started.');
      stopping.push(prev.exited);
    }
  }
  // Wait briefly for any previous app-server to release its loopback port (usually 1455) before spawning the retry.
  if (stopping.length) await waitBounded(Promise.all(stopping).then(() => {}), deps.exitWaitMs ?? EXIT_WAIT_MS);

  const id = `codex-${randomUUID()}`;
  const flowMs = deps.flowMs ?? FLOW_MS;
  const startMs = deps.startMs ?? START_MS;
  let markExited!: () => void;
  const exited = new Promise<void>((r) => {
    markExited = r;
  });
  const f: Flow = {
    id,
    providerId: provider.id,
    state: 'starting',
    url: null,
    loopbackPort: null,
    message: 'Starting ChatGPT sign-in…',
    startedBy: person,
    startedAt: Date.now(),
    loginId: null,
    oauthState: null,
    callbackPath: null,
    child: null,
    rl: null,
    killTimer: null,
    exited,
    markExited,
    timer: setTimeout(() => finish(f, 'failed', 'The sign-in took too long. Start it again.'), flowMs),
    stopUnit: deps.stopUnit ?? stopRunAs,
    forward: deps.forward ?? forwardToCodexLoopback,
    onSuccess,
    doneWaiters: [],
    submitting: null,
  };
  f.timer.unref?.();
  flows.set(id, f);

  let child: SpawnChild;
  try {
    child = (deps.spawnAppServer ?? defaultSpawn)(provider, person);
  } catch (e) {
    finish(f, 'failed', (e as Error).message);
    return view(f);
  }
  f.child = child;
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) {
    finish(f, 'failed', 'Could not talk to Codex.');
    return view(f);
  }
  stdin.on('error', () => {});
  stdout.on('error', () => {});
  child.stderr?.on('error', () => {});
  const send = (msg: object) => {
    if (!stdin.destroyed && stdin.writable && !stdin.writableEnded) stdin.write(`${JSON.stringify(msg)}\n`);
  };

  let stderr = '';
  child.stderr?.setEncoding('utf8');
  // The last 1,000 units, never starting on the second half of an emoji.
  child.stderr?.on('data', (d: string) => (stderr = clipEnd(stderr + d, 1000)));
  const onEnded = (code: number | null) => {
    if (f.killTimer) {
      clearTimeout(f.killTimer);
      f.killTimer = null;
    }
    f.markExited();
    if (f.state === 'starting' || f.state === 'url') {
      const hint = stderr.trim().split('\n').pop() || `Codex exited (${code ?? 'signal'})`;
      // clip, not slice: the sign-in dialog never shows half an emoji.
      finish(f, 'failed', clip(hint, 240));
    }
  };
  child.once('error', (e: Error) => {
    f.markExited();
    finish(f, 'failed', `Could not start Codex: ${e.message}`);
  });
  // `close` waits for stdout/stderr pipes to flush so the last stderr line is captured; `exit` is a fallback for fakes.
  child.once('close', onEnded);
  child.once('exit', () => {
    if (f.killTimer) {
      clearTimeout(f.killTimer);
      f.killTimer = null;
    }
    f.markExited();
  });

  const rl = readline.createInterface({ input: stdout, crlfDelay: Infinity });
  f.rl = rl;
  rl.on('error', () => {});
  rl.on('line', (line) => {
    let m: { id?: number; method?: string; result?: Record<string, unknown>; error?: { message?: string }; params?: Record<string, unknown> };
    try {
      const raw = JSON.parse(line);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      m = raw as typeof m;
    } catch {
      return;
    }
    if (m.id === 1 && m.result) {
      send({ method: 'initialized' });
      send({ id: 2, method: 'account/login/start', params: { type: 'chatgpt' } });
    } else if (m.id === 1 && m.error) {
      finish(f, 'failed', m.error.message || 'Codex failed to initialize.');
    } else if (m.id === 2 && m.result) {
      const parsed = parseCodexAuthUrl(m.result.authUrl);
      const loginId = typeof m.result.loginId === 'string' && m.result.loginId ? m.result.loginId : null;
      if (!parsed || !loginId) {
        finish(f, 'failed', 'Codex returned an unexpected sign-in link.');
        return;
      }
      f.loginId = loginId;
      f.oauthState = parsed.state;
      f.loopbackPort = parsed.port;
      f.callbackPath = parsed.path;
      f.url = parsed.url;
      f.state = 'url';
      f.message = 'Open ChatGPT in your browser to sign in.';
      const v = view(f);
      f.readyResolve?.(v);
      f.readyResolve = undefined;
    } else if (m.id === 2 && m.error) {
      finish(f, 'failed', m.error.message || 'Codex could not start ChatGPT sign-in.');
    } else if (m.method === 'account/login/completed') {
      const p = m.params ?? {};
      if (f.loginId && typeof p.loginId === 'string' && p.loginId !== f.loginId) return;
      if (p.success === true) finish(f, 'done', 'Signed in to ChatGPT.');
      else finish(f, 'failed', typeof p.error === 'string' && p.error ? p.error : 'ChatGPT sign-in did not finish.');
    }
  });

  if (f.state !== 'starting') return view(f);

  return new Promise<CodexLoginView>((resolve) => {
    const startTimer = setTimeout(() => {
      if (f.state === 'starting') finish(f, 'failed', 'Codex took too long to prepare the sign-in link.');
    }, startMs);
    startTimer.unref?.();
    f.readyResolve = (v) => {
      clearTimeout(startTimer);
      resolve(v);
    };
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'taskdesk', version: '1' } } });
  });
}

function ownedFlow(id: string, providerId: string, person: string | null): Flow {
  const f = flows.get(id);
  if (!f || f.providerId !== providerId || f.startedBy !== person) throw new Error('No such sign-in.');
  return f;
}

export function getCodexLogin(id: string, providerId: string, person: string | null): CodexLoginView {
  return view(ownedFlow(id, providerId, person));
}

export function cancelCodexLogin(id: string, providerId: string, person: string | null): CodexLoginView {
  const f = ownedFlow(id, providerId, person);
  finish(f, 'cancelled', 'Cancelled.');
  return view(f);
}

/** Forwards a pasted or Electron-caught callback URL to Codex's local loopback listener, then waits briefly for
 *  `account/login/completed`. Never connects to any user-supplied host or port. */
export async function submitCodexCallback(id: string, providerId: string, person: string | null, pastedUrl: string, waitMs = COMPLETE_WAIT_MS): Promise<CodexLoginView> {
  const f = ownedFlow(id, providerId, person);
  if (f.state === 'done') return view(f);
  if (f.submitting) return await f.submitting;
  if (f.state !== 'url' || !f.loopbackPort || !f.callbackPath || !f.oauthState) throw new Error('This sign-in is no longer waiting for a callback.');
  const parsed = parseCodexCallback(pastedUrl);
  if (!parsed) throw new Error('Paste the full callback link from your browser address bar (starting with http://127.0.0.1: or http://localhost:).');
  if (parsed.state !== f.oauthState) throw new Error('That link is from another sign-in. Open the link from this sign-in and try again.');

  const run = (async (): Promise<CodexLoginView> => {
    let waiter: ((v: CodexLoginView) => void) | null = null;
    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (waiter) {
        const idx = f.doneWaiters.indexOf(waiter);
        if (idx >= 0) f.doneWaiters.splice(idx, 1);
        waiter = null;
      }
    };
    const donePromise = new Promise<CodexLoginView | null>((resolve) => {
      timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, waitMs);
      waiter = (v) => {
        cleanup();
        resolve(v);
      };
      f.doneWaiters.push(waiter);
    });

    let forwarded: { status: number; ok: boolean };
    try {
      forwarded = await f.forward(f.loopbackPort!, f.callbackPath!, parsed.query);
    } catch (e) {
      cleanup();
      throw new Error(`Could not deliver the sign-in callback to Codex: ${(e as Error).message}`);
    }
    if (!forwarded.ok && f.state === 'url') {
      cleanup();
      throw new Error(`Codex refused the sign-in callback (HTTP ${forwarded.status || 'error'}).`);
    }
    if (f.state !== 'url') {
      cleanup();
      return view(f);
    }
    const result = await donePromise;
    if (!result) throw new Error('ChatGPT sign-in did not finish in time. Try again.');
    return result;
  })();

  f.submitting = run;
  try {
    return await run;
  } finally {
    if (f.submitting === run) f.submitting = null;
  }
}

/** Test hook. */
export function _resetCodexLogins() {
  for (const f of flows.values()) finish(f, 'cancelled', 'reset');
  flows.clear();
}
