// A full Claude login for one person's own account, so their tasks get the connectors of their claude.ai account
// (Microsoft 365, Google Drive, … as connected and approved on claude.ai). Claude Code loads those connectors only when
// its token carries the scope `user:mcp_servers`; a `claude setup-token` token has only `user:inference`.
//
// The sign-in is Claude Code's own: the same OAuth client, the claude.ai authorize page and the manual redirect page,
// which shows a code to paste (PKCE, S256). Dreamshift keeps the refresh token in the token store (tokenstore.ts
// `writeFullLogin`) and renews the access token itself, one renewal at a time per account, so parallel sessions never
// race on a rotating refresh token. A session gets only the access token (CLAUDE_CODE_OAUTH_TOKEN, a secret) and the
// scopes (CLAUDE_CODE_OAUTH_SCOPES, plain env); the connector calls go through Anthropic's MCP proxy, and the
// connectors' own sign-ins never leave Anthropic.
//
// The flow's view is the same SetupView as setup-token's (tokenstore.ts), so the app's sign-in steps work unchanged.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import nodeHttp from 'node:http';
import type { SetupView } from './tokenstore.ts';
import { type Login, type RenewAdapter, RenewError, refreshService } from './auth/refresh.ts';
import { type FullLogin, readFullLogin, readToken, writeFullLogin } from './tokenstore.ts';
import { clip } from '../web/imagerefs.ts';

export const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const AUTHORIZE_URL = 'https://claude.com/cai/oauth/authorize';
const REDIRECT_URL = 'https://platform.claude.com/oauth/code/callback';
/** Preferred loopback callback port (Claude Code's OAuth callback) for one-click browser sign-in. */
export const CLAUDE_LOOPBACK_PORT = 54545;
export const CLAUDE_CALLBACK_PATH = '/callback';
const tokenUrl = () => process.env.TASKDESK_CLAUDE_TOKEN_URL || 'https://platform.claude.com/v1/oauth/token';
/** What Dreamshift asks for, and no more: inference, the profile (email, usage) and the claude.ai connectors. */
export const FULL_SCOPES = ['user:profile', 'user:inference', 'user:mcp_servers'];
export const CONNECTOR_SCOPE = 'user:mcp_servers';
/** Renew when the access token ends within this time: a turn started now still has hours left. */
export const RENEW_BEFORE = 3 * 3600_000;
const FLOW_MS = 15 * 60_000;

let http: typeof fetch = (...a) => fetch(...a);
/** For tests: no request to Anthropic. */
export const _setLoginFetch = (f: typeof fetch | null) => void (http = f ?? ((...a) => fetch(...a)));

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Only an RFC 8252 loopback callback (`http://localhost:<port>/callback`) is accepted as a custom redirect URI. */
export function validRedirectUri(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || u.hostname !== 'localhost' || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== CLAUDE_CALLBACK_PATH) return null;
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return `http://localhost:${port}${CLAUDE_CALLBACK_PATH}`;
}

/** The authorize link of a new sign-in (pure apart from the random values passed in). */
export function authorizeUrl(challenge: string, state: string, loginHint?: string, redirectUri = REDIRECT_URL): string {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.append('code', 'true');
  u.searchParams.append('client_id', CLIENT_ID);
  u.searchParams.append('response_type', 'code');
  u.searchParams.append('redirect_uri', redirectUri);
  u.searchParams.append('scope', FULL_SCOPES.join(' '));
  u.searchParams.append('code_challenge', challenge);
  u.searchParams.append('code_challenge_method', 'S256');
  u.searchParams.append('state', state);
  if (loginHint) u.searchParams.append('login_hint', loginHint);
  return u.toString();
}

/** Parses what the person pasted or what the loopback callback received: a full callback URL
 *  (`http://localhost:54545/callback?code=...&state=...` or `?error=...&state=...`), `code#state`, or a bare code. */
export function splitCode(pasted: string): { code: string; state: string | null; error?: string } {
  const v = pasted.trim();
  if (/^https?:\/\//i.test(v)) {
    try {
      const u = new URL(v);
      const state = u.searchParams.get('state')?.trim() || null;
      const err = u.searchParams.get('error')?.trim();
      if (err) {
        const desc = u.searchParams.get('error_description')?.trim();
        // clip, not slice: the dialog never shows half an emoji.
        return { code: '', state, error: clip(desc || err, 200) };
      }
      const code = u.searchParams.get('code')?.trim() ?? '';
      if (code) return { code, state };
    } catch {
      // fall through to code#state parsing
    }
  }
  const i = v.indexOf('#');
  return i < 0 ? { code: v, state: null } : { code: v.slice(0, i), state: v.slice(i + 1) };
}

type TokenAnswer = { access_token?: string; refresh_token?: string; expires_in?: number; refresh_token_expires_in?: number; scope?: string; account?: { email_address?: string } };

async function postToken(body: Record<string, string>): Promise<TokenAnswer> {
  const r = await http(tokenUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  if (r.status !== 200) {
    let why = '';
    let code = '';
    try {
      const j = (await r.json()) as { error_description?: string; error?: string | { message?: string; type?: string } };
      code = typeof j.error === 'string' ? j.error : (j.error?.type ?? '');
      why = j.error_description || (typeof j.error === 'string' ? j.error : (j.error?.message ?? ''));
    } catch {
      // no JSON
    }
    const e = new Error(`Claude refused (${r.status}${why ? `: ${why}` : ''}).`);
    (e as Error & { status?: number; grant?: boolean }).status = r.status;
    (e as Error & { grant?: boolean }).grant = code.toLowerCase() === 'invalid_grant' || /invalid_grant/i.test(why);
    throw e;
  }
  return (await r.json()) as TokenAnswer;
}

/** A token answer as what the store keeps; throws when it is not a usable full login. */
export function loginOf(d: TokenAnswer, now: number, before?: FullLogin): { access: string; login: FullLogin; email: string | null } {
  if (!d.access_token || !Number.isFinite(d.expires_in)) throw new Error('Claude sent no usable login.');
  const refresh = d.refresh_token || before?.refreshToken;
  if (!refresh) throw new Error('Claude sent no refresh token.');
  const scopes = typeof d.scope === 'string' && d.scope.trim() ? d.scope.split(/\s+/).filter(Boolean) : (before?.scopes ?? []);
  return {
    access: d.access_token,
    login: { refreshToken: refresh, expiresAt: now + d.expires_in! * 1000, scopes, refreshTokenExpiresAt: typeof d.refresh_token_expires_in === 'number' ? now + d.refresh_token_expires_in * 1000 : (before?.refreshTokenExpiresAt ?? null) },
    email: typeof d.account?.email_address === 'string' ? d.account.email_address.trim().toLowerCase() : null,
  };
}

// ---- Renewal ----

/** Is the account's access token due for a renewal? */
export const renewDue = (l: FullLogin, now = Date.now()) => l.expiresAt - now < RENEW_BEFORE;

const loginOfAccount = (account: string): Login => ({ provider: 'claude', account, person: null });

const claudeLeftMs = new Map<string, number>();

/** Claude's adapter of the refresh service (server/auth/refresh.ts): renewed only when a session needs the token
 *  (`freshToken`), so it lists no logins for the schedule. A refresh token Claude refused for good (`invalid_grant`) is
 *  not sent again until the person signs in again (a new refresh token). */
export const claudeRenewal: RenewAdapter<string> = {
  provider: 'claude',
  list: () => [],
  dueAt: async (l) => {
    const login = readFullLogin(l.account);
    return login ? login.expiresAt - RENEW_BEFORE : null;
  },
  fingerprint: (l) => {
    const login = readFullLogin(l.account);
    return login ? createHash('sha256').update(login.refreshToken).digest('hex').slice(0, 16) : null;
  },
  detail: (l) => {
    const left = claudeLeftMs.get(l.account);
    if (left !== undefined) return { leftMs: left };
    const login = readFullLogin(l.account);
    return { leftMs: login ? login.expiresAt - Date.now() : null };
  },
  async renew(l) {
    const login = readFullLogin(l.account);
    if (!login) throw new RenewError('The account has no full login.');
    claudeLeftMs.set(l.account, login.expiresAt - Date.now());
    let d: TokenAnswer;
    try {
      d = await postToken({ grant_type: 'refresh_token', refresh_token: login.refreshToken, client_id: CLIENT_ID, scope: login.scopes.join(' ') });
    } catch (e) {
      const err = e as Error & { status?: number; grant?: boolean };
      // `grant` stays on the error: accounts.ts tells "sign in again" from a passing failure by it.
      throw Object.assign(new RenewError(err.message, { terminal: !!err.grant, status: err.status }), { grant: !!err.grant });
    }
    const next = loginOf(d, Date.now(), login);
    // Removed during the renewal: its secrets do not come back.
    const now = readFullLogin(l.account);
    if (!now) throw new RenewError('The account was removed.');
    // Signed in again meanwhile: the new sign-in's refresh token is the one to keep, not this answer's (made from the
    // old one, which Claude has rotated away).
    if (now.refreshToken !== login.refreshToken) throw new RenewError('The sign-in changed during the renewal.');
    writeFullLogin(l.account, next.access, next.login);
    return next.access;
  },
};
refreshService.register(claudeRenewal);

/**
 * The account's access token, renewed first when it ends soon (`force`: now). One renewal per account at a time
 * (the refresh service); the others wait for it. Returns null when the account has no full login. Throws when Claude
 * refuses the renewal (`grant`: the login has ended for good; the person must sign in again).
 */
export function freshToken(accountId: string, force = false, now = Date.now()): Promise<string | null> {
  const login = readFullLogin(accountId);
  if (!login) return Promise.resolve(null);
  const current = readToken(accountId);
  // A renewal running now replaces the current token: wait for it, never hand out the one it replaces.
  const running = refreshService.running<string>(loginOfAccount(accountId));
  if (running) return running;
  if (!force && current && !renewDue(login, now)) return Promise.resolve(current);
  return refreshService.renew<string>(loginOfAccount(accountId), { force, reason: force ? 'forced' : 'due' });
}

/** A short hash of an access token (never the token): which token a turn ran with. */
export const tokenId = (token: string | null | undefined): string | null => (token ? createHash('sha256').update(token).digest('hex').slice(0, 16) : null);

/** Claude refused the account's access token (`failed`: the tokenId the turn ran with, when known): renews it (one
 *  renewal, the others wait). A token older than the current one was already replaced: the current one is used, nothing
 *  is renewed. Refused again right after such a renewal, without a working turn between (`loginWorked`), the refresh
 *  service ends the login for good (a terminal RenewError): the person signs in again. */
export function renewRefused(accountId: string, failed?: string | null): Promise<string | null> {
  if (!readFullLogin(accountId)) return Promise.resolve(null);
  const l = loginOfAccount(accountId);
  const running = refreshService.running<string>(l);
  if (running) return running;
  const current = readToken(accountId);
  if (failed && current && tokenId(current) !== failed) return Promise.resolve(current);
  return refreshService.renew<string>(l, { force: true, reason: 'token refused', refused: true });
}

/** A turn with the account's token worked. */
export function loginWorked(accountId: string) {
  refreshService.worked(loginOfAccount(accountId));
}

/** The scopes a session of this account gets as CLAUDE_CODE_OAUTH_SCOPES, or null (not a full login). */
export function scopesOf(accountId: string): string | null {
  const l = readFullLogin(accountId);
  return l && l.scopes.length ? l.scopes.join(' ') : null;
}
export const hasConnectorScope = (accountId: string) => !!readFullLogin(accountId)?.scopes.includes(CONNECTOR_SCOPE);

// ---- The sign-in flow ----

type Flow = SetupView & { verifier: string; oauthState: string; redirectUri: string; email: string | null; timer: NodeJS.Timeout; closeListener?: () => void; onLogin: (access: string, login: FullLogin, email: string | null) => string };
const flows = new Map<string, Flow>();
const view = (f: Flow): SetupView => ({ id: f.id, state: f.state, url: f.url, message: f.message, startedBy: f.startedBy, accountId: f.accountId, startedAt: f.startedAt, ...(f.loopback ? { loopback: true } : {}) });

function end(f: Flow, state: SetupView['state'], message: string) {
  if (f.state === 'done' || f.state === 'failed' || f.state === 'cancelled') return;
  f.state = state;
  f.message = message;
  f.verifier = '';
  clearTimeout(f.timer);
  f.closeListener?.();
  f.closeListener = undefined;
  setTimeout(() => flows.delete(f.id), 10 * 60_000).unref?.();
}

/**
 * Starts a full sign-in. `email`: the account the person means (the page is told, and the login must be that one).
 * `redirect`: optional validated `http://localhost:<port>/callback` URI for one-click sign-in; falls back to the
 * manual paste page when omitted or invalid. `onLogin` stores it and returns the account id; it may throw.
 */
export function startFullLogin(opts: { startedBy: string; email?: string | null; redirect?: string | null; onLogin: Flow['onLogin'] }): SetupView {
  for (const f of flows.values()) if (f.startedBy === opts.startedBy && (f.state === 'url' || f.state === 'code-sent')) end(f, 'cancelled', 'A new sign-in started.');
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const oauthState = b64url(randomBytes(32));
  const redirectUri = validRedirectUri(opts.redirect) ?? REDIRECT_URL;
  const loopback = redirectUri !== REDIRECT_URL;
  const f: Flow = {
    id: `full-${randomUUID()}`,
    state: 'url',
    url: authorizeUrl(challenge, oauthState, opts.email ?? undefined, redirectUri),
    message: loopback
      ? 'Sign in in your browser; Dreamshift finishes by itself when you allow access.'
      : 'Open the link, sign in with your Claude account, then paste the code the page shows.',
    startedBy: opts.startedBy,
    accountId: null,
    startedAt: Date.now(),
    ...(loopback ? { loopback: true } : {}),
    verifier,
    oauthState,
    redirectUri,
    email: opts.email?.toLowerCase() ?? null,
    onLogin: opts.onLogin,
    timer: setTimeout(() => end(f, 'failed', 'The sign-in took too long. Start it again.'), FLOW_MS),
  };
  f.timer.unref?.();
  flows.set(f.id, f);
  return view(f);
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function callbackHtml(ok: boolean, error: string): string {
  const title = ok ? 'Signed in to Claude' : 'Claude sign-in failed';
  const detail = ok
    ? 'Your Claude account is connected. You can close this tab and go back to Dreamshift.'
    : `${escapeHtml(error.slice(0, 200))} Start the sign-in again in Dreamshift.`;
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:14px -apple-system,system-ui,sans-serif;margin:2rem"><h1 style="font-size:18px">${title}</h1><p>${detail}</p></body>`;
}

/** Starts a one-shot loopback listener on this machine (`127.0.0.1:54545` or a free port) for same-machine browser
 *  sign-in without Electron. Returns `{ redirect, bind }`; call `bind(flowId)` once `startFullLogin` created the flow,
 *  or `close()` if `startFullLogin` threw. */
export function openLocalClaudeCallback(preferredPort = CLAUDE_LOOPBACK_PORT): Promise<{ redirect: string; bind: (flowId: string) => void; close: () => void }> {
  return new Promise((resolve, reject) => {
    let port = 0;
    let flowId: string | null = null;
    let used = false;
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    const text = (res: nodeHttp.ServerResponse, status: number, body: string) => res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(body);
    const srv = nodeHttp.createServer(async (req, res) => {
      try {
        const host = req.headers.host;
        if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return text(res, 421, 'Wrong host.');
        let u: URL;
        try {
          u = new URL(req.url || '/', `http://localhost:${port}`);
        } catch {
          return text(res, 400, 'Bad request.');
        }
        if (req.method !== 'GET' || u.pathname !== CLAUDE_CALLBACK_PATH) return text(res, 404, 'Not found.');
        if (used) return text(res, 410, 'This sign-in is finished already. You can close this tab.');
        const q = u.searchParams;
        const f = flowId ? flows.get(flowId) : undefined;
        if (!f || f.state !== 'url') return text(res, 410, 'This sign-in has ended. Start it again in Dreamshift.');
        if (u.search.length > 8192 || !q.get('state') || (!q.get('code') && !q.get('error'))) return text(res, 400, 'This answer of the sign-in is incomplete. Start it again in Dreamshift.');
        if (q.get('state') !== f.oauthState) return text(res, 400, 'This is not the sign-in Dreamshift waits for. Start it again in Dreamshift.');
        used = true;
        let ok = false;
        let errMsg = '';
        try {
          const out = await submitFullCode(f.id, `http://localhost:${port}${CLAUDE_CALLBACK_PATH}${u.search}`);
          ok = out.state === 'done';
          errMsg = ok ? '' : out.message;
        } catch (e) {
          errMsg = (e as Error).message;
          end(f, 'failed', errMsg);
        }
        res.once('finish', close);
        res.once('close', close);
        if (!res.destroyed) {
          res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' });
          res.end(callbackHtml(ok, errMsg || 'The sign-in did not finish.'));
        } else {
          close();
        }
      } catch {
        if (!res.headersSent && !res.destroyed) text(res, 500, 'Sign-in error.');
        close();
      }
    });
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      srv.close();
      srv.closeIdleConnections?.();
    }
    srv.once('listening', () => {
      srv.removeAllListeners('error');
      const addr = srv.address();
      port = typeof addr === 'object' && addr ? addr.port : 0;
      timer = setTimeout(() => close(), FLOW_MS);
      timer.unref?.();
      resolve({
        redirect: `http://localhost:${port}${CLAUDE_CALLBACK_PATH}`,
        bind: (id: string) => {
          flowId = id;
          const f = flows.get(id);
          if (f) f.closeListener = close;
          else close();
        },
        close,
      });
    });
    const tryPort = (p: number) => {
      srv.once('error', (err) => (p ? tryPort(0) : reject(err)));
      srv.listen(p, '127.0.0.1');
    };
    tryPort(Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535 ? preferredPort : 0);
  });
}

export const isFullFlow = (id: string) => flows.has(id);
export const getFullFlow = (id: string): SetupView | undefined => {
  const f = flows.get(id);
  return f ? view(f) : undefined;
};
export function cancelFullFlow(id: string): SetupView | undefined {
  const f = flows.get(id);
  if (f) end(f, 'cancelled', 'Cancelled.');
  return f ? view(f) : undefined;
}

/** The code from the sign-in page: exchanged for the login, which `onLogin` stores. Answers once it is done. */
export async function submitFullCode(id: string, pasted: string): Promise<SetupView> {
  const f = flows.get(id);
  if (!f) throw new Error('No such sign-in.');
  if (f.state !== 'url') throw new Error(f.state === 'code-sent' ? 'The code is being checked.' : 'This sign-in has ended.');
  const { code, state, error } = splitCode(pasted);
  if (state !== null && state !== f.oauthState) throw new Error('That code is from another sign-in. Use the link of this one.');
  if (error) {
    end(f, 'failed', error);
    return view(f);
  }
  if (!/^[A-Za-z0-9_.~-]{8,1024}$/.test(code)) throw new Error('That does not look like the code from the sign-in page.');
  f.state = 'code-sent';
  f.message = 'Checking the code…';
  try {
    const d = await postToken({ grant_type: 'authorization_code', code, redirect_uri: f.redirectUri, client_id: CLIENT_ID, code_verifier: f.verifier, state: f.oauthState });
    const got = loginOf(d, Date.now());
    if (!got.login.scopes.includes(CONNECTOR_SCOPE)) throw new Error('Claude gave this login no access to your claude.ai connectors. Sign in with a claude.ai account (Pro, Max, Team or Enterprise).');
    if (f.email && !got.email) throw new Error('Claude did not say which account signed in. Start again.');
    if (f.email && got.email && got.email !== f.email) throw new Error(`You signed in as ${got.email}, not ${f.email}. Start again and pick ${f.email} on Claude's page.`);
    f.accountId = f.onLogin(got.access, got.login, got.email);
    end(f, 'done', 'Saved. Your chats now get your claude.ai connectors.');
  } catch (e) {
    end(f, 'failed', (e as Error).message);
  }
  return view(f);
}
