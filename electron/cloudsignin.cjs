// "Sign in to Dreamshift" for Dreamshift Cloud, the hosted version: the desktop app gets onto the server Dreamshift runs for
// the person without an invite link typed by hand. The flow:
//   1. state and a PKCE verifier (RFC 7636, S256), 32 random bytes each, kept in memory with the pending sign-in only;
//   2. the browser opens <cloud>/desktop/connect?state&code_challenge&code_challenge_method=S256 (sign-in and the second
//      factor happen there), which hands back taskdesk://cloud-signin?code&state;
//   3. the app checks the state (the pending one, at most 10 min old, one use) and swaps the code for a device token
//      (POST /api/desktop/token {code, state, code_verifier, name}); a caught link alone is worth nothing without the
//      verifier;
//   4. the device token is kept with Electron's safeStorage (Keychain, DPAPI, libsecret), never in plain text;
//   5. GET /api/desktop/server every 10 s while the server is prepared or installed, then the app joins with the invite
//      link it returns (`join`), through the same confirmJoin dialog and join as any invite link. No plan: the app says
//      so and opens the account page. A 401 drops the token and offers the sign-in again.
// Only on the edge channel for now, and only on the hosted path (the start page's and the wizard's "Dreamshift Cloud
// (hosted)"): a person who runs their own server never sees it (`available`).
// Pure apart from the injected deps (fetch, openExternal, timers, the token store, join): main.cjs wires the real ones,
// cloudsignin.test.cjs fake ones and a local fake cloud server. Nothing here logs or shows the code, the verifier or the
// device token: they go only into the one request that needs each.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { clip } = require('./clip.cjs');

/** Dreamshift Cloud's own address. TASKDESK_CLOUD_URL overrides it for tests and local runs (http only on localhost). */
const CLOUD_URL = 'https://app.dreamshift.dev';
/** How often the app asks for its server while it is prepared or installed. */
const POLL_MS = 10_000;
/** A sign-in link older than this is refused (the server's code lives 5 min; the browser part may take a while). */
const PENDING_MS = 10 * 60_000;
/** One request to the cloud may take this long. */
const FETCH_MS = 20_000;
/** The device token's form (src/desktop.ts in the cloud: tdk_ + 32 random bytes base64url). */
const TOKEN_RE = /^tdk_[A-Za-z0-9_-]{43}$/;
/** The link the sign-in page hands back. */
const LINK = 'taskdesk://cloud-signin';

/** Whether the hosted Cloud path shows: only on the edge channel for now (docs/RELEASING.md, "Update channels"). */
function available(channel) {
  return channel === 'edge';
}

/** The cloud's base address: TASKDESK_CLOUD_URL when it is https (or http on this computer's loopback), else CLOUD_URL. */
function cloudBase(env = process.env) {
  const raw = String(env.TASKDESK_CLOUD_URL || '').trim();
  if (!raw) return CLOUD_URL;
  try {
    const u = new URL(raw);
    const loop = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.protocol === 'https:' || (u.protocol === 'http:' && loop)) return u.origin;
  } catch {}
  return CLOUD_URL;
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The PKCE challenge of a verifier: base64url(SHA-256(verifier)). */
function challengeOf(verifier) {
  return b64url(crypto.createHash('sha256').update(String(verifier)).digest());
}

/** A new pending sign-in: {state, verifier, challenge, at}. Memory only. */
function newPending({ random = (n) => crypto.randomBytes(n), now = Date.now() } = {}) {
  const state = b64url(random(32));
  const verifier = b64url(random(32));
  return { state, verifier, challenge: challengeOf(verifier), at: now };
}

/** The browser's address for a pending sign-in. */
function connectUrl(base, pending) {
  const q = new URLSearchParams({ state: pending.state, code_challenge: pending.challenge, code_challenge_method: 'S256' });
  return `${base}/desktop/connect?${q}`;
}

/** A taskdesk://cloud-signin link (any other taskdesk:// link is not). */
function isSignInLink(url) {
  return typeof url === 'string' && (url === LINK || url.startsWith(`${LINK}?`) || url.startsWith(`${LINK}/?`));
}

/** An error the page shows in plain words; `kind` tells the flow what to do next. */
class CloudError extends Error {
  constructor(kind, message, status = 0) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/**
 * The code of a taskdesk://cloud-signin link for the pending sign-in, or a CloudError: no sign-in waits (a link from
 * anywhere else), it is older than PENDING_MS, the state is another one (a foreign or replayed link) or no code.
 */
function checkLink(url, pending, now = Date.now()) {
  if (!isSignInLink(url)) throw new CloudError('link', 'This is not a Dreamshift sign-in link.');
  if (!pending) throw new CloudError('link', 'No sign-in is waiting in this app. Start “Sign in to Dreamshift” here again.');
  if (now - pending.at > PENDING_MS) throw new CloudError('expired', 'The sign-in took too long. Sign in again.');
  let q;
  try {
    q = new URL(url.replace(/^taskdesk:\/\/cloud-signin\/?/, 'https://x/')).searchParams;
  } catch {
    throw new CloudError('link', 'This sign-in link is broken. Sign in again.');
  }
  const state = q.get('state') || '';
  const code = q.get('code') || '';
  const a = Buffer.from(state);
  const b = Buffer.from(pending.state);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new CloudError('link', 'This sign-in link is not from the sign-in this app started. Sign in again.');
  if (!code || code.length > 512) throw new CloudError('link', 'This sign-in link has no code. Sign in again.');
  return { code, state };
}

async function call(fetchImpl, url, opts) {
  let res;
  try {
    res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(FETCH_MS) });
  } catch {
    throw new CloudError('network', 'Dreamshift Cloud does not answer. Check your internet connection.');
  }
  let body = null;
  try {
    body = await res.json();
  } catch {}
  return { status: res.status, ok: res.ok, body };
}

/** POST /api/desktop/token: the one-time code and the verifier for a device token. */
async function exchange({ base, fetchImpl = fetch, code, state, verifier, name = '' }) {
  const r = await call(fetchImpl, `${base}/api/desktop/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, state, code_verifier: verifier, name: clip(String(name), 80) }),
  });
  if (!r.ok) throw new CloudError('exchange', r.status >= 500 ? 'Dreamshift Cloud has a problem right now. Try again in a minute.' : 'The sign-in did not work (the code ran out or was used). Sign in again.', r.status);
  const token = r.body && r.body.token;
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new CloudError('exchange', 'Dreamshift Cloud answered with something this app does not know. Update the app.', r.status);
  return token;
}

/** GET /api/desktop/server with the device token. A 401 is CloudError 'signedout'. */
async function readServer({ base, fetchImpl = fetch, token }) {
  const r = await call(fetchImpl, `${base}/api/desktop/server`, { headers: { authorization: `Bearer ${token}` } });
  if (r.status === 401) throw new CloudError('signedout', 'You were signed out of Dreamshift Cloud. Sign in again.', 401);
  if (!r.ok || !r.body || typeof r.body !== 'object') throw new CloudError('server', 'Dreamshift Cloud has a problem right now. Dreamshift tries again by itself.', r.status);
  return r.body;
}

/** POST /api/desktop/signout: ends this device token at the cloud. Never throws (the token goes here anyway). */
async function signOut({ base, fetchImpl = fetch, token }) {
  try {
    await call(fetchImpl, `${base}/api/desktop/signout`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    return true;
  } catch {
    return false;
  }
}

/**
 * What the app does with /api/desktop/server's answer:
 *   noplan     no subscription: say so, offer the account page
 *   join       an invite link is waiting: join with it (`code`)
 *   joined     the server was joined already (from another device): an invite link from there is needed
 *   problem    the server has a problem: the account page and support
 *   preparing  | installing | waiting: ask again in POLL_MS
 */
function decide(view) {
  const v = view && typeof view === 'object' ? view : {};
  if (!v.subscription) return { kind: 'noplan' };
  const join = v.join && typeof v.join.code === 'string' && v.join.code.startsWith('taskdesk://join') ? v.join : null;
  if (join) return { kind: 'join', code: join.code };
  const s = v.server && typeof v.server === 'object' ? v.server : null;
  if (s && s.joined) return { kind: 'joined' };
  if (s && s.state === 'problem') return { kind: 'problem' };
  if (s && s.state === 'installing') return { kind: 'installing' };
  if (!s || s.state === 'preparing' || s.state === 'none') return { kind: 'preparing', ordered: !!(s && s.ordered) };
  return { kind: 'waiting' };
}

/**
 * The device token on disk, sealed with Electron's safeStorage. Without real encryption (no keyring on a Linux
 * desktop: safeStorage's 'basic_text' backend) it is kept in memory only, never in plain text: the person signs in
 * again after a restart.
 */
function tokenStore({ file, safeStorage, fsx = fs }) {
  let mem = null;
  const sealed = () => {
    try {
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) return false;
      if (typeof safeStorage.getSelectedStorageBackend === 'function' && process.platform === 'linux') {
        const b = safeStorage.getSelectedStorageBackend();
        if (b === 'basic_text' || b === 'unknown') return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  return {
    read() {
      if (mem) return mem;
      // No token file: nothing to open, so safeStorage is not asked. On a Mac its first use opens the Keychain (a
      // prompt for a person, a hang on a headless build machine), and the File menu asks this at every start.
      if (!fsx.existsSync(file)) return null;
      if (!sealed()) return null;
      try {
        const t = safeStorage.decryptString(fsx.readFileSync(file));
        return TOKEN_RE.test(t) ? (mem = t) : null;
      } catch {
        return null;
      }
    },
    write(token) {
      if (!TOKEN_RE.test(token)) return false;
      mem = token;
      if (!sealed()) return false;
      try {
        fsx.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fsx.writeFileSync(tmp, safeStorage.encryptString(token), { mode: 0o600 });
        fsx.renameSync(tmp, file);
        return true;
      } catch {
        return false;
      }
    },
    clear() {
      mem = null;
      try {
        fsx.rmSync(file, { force: true });
      } catch {}
    },
    has() {
      return Boolean(this.read());
    },
  };
}

/** The account page on the cloud (pick a plan, see the server). */
const accountUrl = (base) => `${base}/`;

/**
 * The flow behind the cloud page (main.cjs). deps: {base, emit(view), openExternal(url), store (tokenStore),
 * join(code) → Promise<boolean> (confirmJoin + joinServer; false: the person said no), fetchImpl?, now?, random?,
 * setTimer?, clearTimer?, name? (this computer's name for the account page's device list)}.
 * view: {step, error, plan?, ordered?, signedIn}; steps: start (Sign in), browser (waiting for the browser),
 * checking, preparing, installing, waiting, noplan, problem, joined, join (the dialog is open), done.
 */
function cloudFlow(deps) {
  const now = deps.now || (() => Date.now());
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((t) => clearTimeout(t));
  const fetchImpl = deps.fetchImpl || fetch;
  let pending = null;
  let timer = null;
  let gen = 0;
  let openedAccount = false;
  // The confirmJoin dialog is open: no second check (and no second dialog) until it is answered.
  let joining = false;
  // Polling only while the page is shown (main.cjs: the window and the cloud page); a closed page asks nothing.
  const active = deps.active || (() => true);
  let m = { step: 'start', error: '' };

  const view = () => ({ ...m, signedIn: deps.store.has() });
  const set = (patch) => {
    m = { ...m, ...patch };
    deps.emit(view());
  };
  const stopPoll = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };
  const poll = () => {
    if (active()) timer = setTimer(() => check(), POLL_MS);
  };
  const signedOut = (message) => {
    stopPoll();
    deps.store.clear();
    set({ step: 'start', error: message || '' });
  };

  /** Ask the cloud for the server once, act on it, and ask again while it is being made. */
  async function check() {
    if (joining) return;
    const my = ++gen;
    stopPoll();
    const token = deps.store.read();
    if (!token) return set({ step: 'start' });
    if (m.step === 'start' || m.step === 'browser') set({ step: 'checking', error: '' });
    let d;
    try {
      d = decide(await readServer({ base: deps.base, fetchImpl, token }));
    } catch (err) {
      if (my !== gen) return;
      if (err && err.kind === 'signedout') return signedOut(err.message);
      // The network or the cloud: keep the step, say why, try again.
      set({ error: err?.message || String(err) });
      poll();
      return;
    }
    if (my !== gen) return;
    if (d.kind === 'join') {
      set({ step: 'join', error: '' });
      let ok = false;
      joining = true;
      try {
        ok = await deps.join(d.code);
      } catch {
      } finally {
        joining = false;
      }
      if (my !== gen) return;
      return set({ step: ok ? 'done' : 'ready', error: '' });
    }
    // No plan yet: the account page opens once by itself (the person picks a plan there).
    if (d.kind === 'noplan' && !openedAccount) {
      openedAccount = true;
      try {
        deps.openExternal(accountUrl(deps.base));
      } catch {}
    }
    set({ step: d.kind, ordered: !!d.ordered, error: '' });
    // Every state but "joined" changes by itself (a plan picked, the server made or fixed): ask again in a while.
    if (d.kind !== 'joined') poll();
  }

  return {
    view,
    /** The page opened: signed in already → straight to the server; else the Sign in button. */
    start() {
      // The join dialog is open: the page shows that, nothing else starts.
      if (joining) {
        m = { step: 'join', error: '' };
        return void deps.emit(view());
      }
      gen++;
      stopPoll();
      // A sign-in that still waits for the browser (the page was closed meanwhile) goes on.
      if (pending && now() - pending.at <= PENDING_MS) {
        m = { step: 'browser', error: '' };
        return void deps.emit(view());
      }
      pending = null;
      m = { step: 'start', error: '' };
      if (deps.store.has()) return void check();
      deps.emit(view());
    },
    /** Sign in: a new state and verifier (an older pending sign-in is dropped), then the browser. */
    signIn() {
      gen++;
      stopPoll();
      pending = newPending({ random: deps.random, now: now() });
      set({ step: 'browser', error: '' });
      try {
        deps.openExternal(connectUrl(deps.base, pending));
      } catch {}
    },
    /** The browser's page again, for the same pending sign-in. */
    reopen() {
      if (!pending || m.step !== 'browser') return;
      try {
        deps.openExternal(connectUrl(deps.base, pending));
      } catch {}
    },
    /** A taskdesk://cloud-signin link came in. Refused unless it belongs to the pending sign-in; used once. */
    async onLink(url) {
      let got;
      try {
        got = checkLink(url, pending, now());
      } catch (err) {
        // A stray link while nothing waits changes nothing. A wrong or broken one while a sign-in waits only says why:
        // the real link from the browser may still come. Only a sign-in that ran out ends here.
        if (!pending) return false;
        if (err.kind === 'expired') {
          pending = null;
          set({ step: 'start', error: err.message });
        } else set({ error: err.message });
        return false;
      }
      const p = pending;
      pending = null; // one use, also when the exchange fails
      const my = ++gen;
      set({ step: 'checking', error: '' });
      let token;
      try {
        token = await exchange({ base: deps.base, fetchImpl, code: got.code, state: p.state, verifier: p.verifier, name: deps.name || '' });
      } catch (err) {
        if (my !== gen) return false;
        set({ step: 'start', error: err?.message || String(err) });
        return false;
      }
      if (my !== gen) return false;
      deps.store.write(token);
      await check();
      return true;
    },
    /** Again now (the page's Retry, or after the plan was picked on the account page). */
    retry: () => check(),
    /** The account page in the browser (pick a plan, see the server's problem). */
    openAccount() {
      try {
        deps.openExternal(accountUrl(deps.base));
      } catch {}
    },
    /** Sign out: the device token ends at the cloud and here. */
    async signOut() {
      gen++;
      stopPoll();
      pending = null;
      const token = deps.store.read();
      deps.store.clear();
      if (token) await signOut({ base: deps.base, fetchImpl, token });
      set({ step: 'start', error: '' });
    },
    /** The window closed: no polling; a sign-in that waits for the browser stays (its link opens the page again). */
    pause() {
      gen++;
      stopPoll();
    },
    /** The person left the page: no polling, no pending sign-in (the token stays). */
    leave() {
      gen++;
      stopPoll();
      pending = null;
    },
    waiting: () => Boolean(pending),
  };
}

module.exports = { CLOUD_URL, POLL_MS, PENDING_MS, TOKEN_RE, LINK, available, cloudBase, b64url, challengeOf, newPending, connectUrl, isSignInLink, checkLink, CloudError, exchange, readServer, signOut, decide, tokenStore, accountUrl, cloudFlow };
