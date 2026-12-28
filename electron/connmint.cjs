// The device's half of a sealed connector's approval (docs/security-model.md "Connector sign-ins: the device mints the
// access token"). A connector at "Asks you" keeps its sign-in sealed in a vault the server never opens; when the person
// approves a task's request on this device, the device opens the sign-in, refreshes it at the provider itself and hands
// the server only the short-lived access token. Used by the desktop app (devicekey.cjs) and the Mac's own service
// (server/loginsmac.ts); the phone apps port it (ios/Dreamshift, android vault/) and run connmint.cases.json.
//
// Pure: the sealed boxes' open/seal (ECIES, server/sealed.ts) and fetch are given, so the tests run both ends.
//
// The sealed item's value is the kit's export (kit/lib/credseal.mjs): `{ v: 1, def, logins?, files?, mint }`, where
//   mint  { kind: 'oauth', tokenUrl, clientId, clientSecret?, refreshToken, scope?, resource?, account? }
//         or { kind: 'static', accessToken, expiresAt?, account? } (a provider that gives no refresh token: its access
//         token is the long-lived sign-in, handed over like an API key)
// The token endpoint is inside the sealed item, so the server cannot point a refresh token anywhere else.
'use strict';

const { createECDH } = require('node:crypto');
const { retryToken, failureText } = require('./tokenretry.cjs');

/** The AAD of a vault item's field (server/pwstore.ts fieldAad). */
function fieldAad(person, vault, item, field) {
  for (const f of [person, vault, item, field]) if (typeof f !== 'string' || /[\r\n]/.test(f)) throw new Error('A field name has a line break.');
  return Buffer.from(`taskdesk-pw/v1\n${person}\n${vault}\n${item}\n${field}`, 'utf8');
}

/** A Dreamshift vault token (`tdv_…`, server/pwstore.ts tokenOf): its person, vault, private key and public key. */
function vaultKey(token) {
  const s = String(token ?? '').trim();
  if (!s.startsWith('tdv_')) throw new Error('Not a Dreamshift vault token.');
  let c;
  try {
    c = JSON.parse(Buffer.from(s.slice(4), 'base64url').toString('utf8'));
  } catch {
    throw new Error('Not a Dreamshift vault token.');
  }
  if (!c || typeof c.p !== 'string' || typeof c.v !== 'string' || typeof c.k !== 'string') throw new Error('Not a Dreamshift vault token.');
  let priv = Buffer.from(c.k, 'base64url');
  if (priv.length >= 28 && priv.length < 32) priv = Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  if (priv.length !== 32) throw new Error('Not a Dreamshift vault token.');
  const e = createECDH('prime256v1');
  e.setPrivateKey(priv);
  return { person: c.p, vault: c.v, priv, publicKey: e.getPublicKey().toString('base64') };
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ITEM = /^[a-z0-9]{26}$/;
const boxOk = (s, max = 400_000) => !!s && s.v === 2 && typeof s.epk === 'string' && typeof s.box === 'string' && s.box.length <= max && s.epk.length <= 200;

/** A request's `mint` as the server sends it, checked, or null. `keep`: this device's own box of the vault's key. */
function readMint(m) {
  if (!m || typeof m !== 'object') return null;
  if (!SLUG.test(String(m.vault)) || !ITEM.test(String(m.item)) || !boxOk(m.box) || !boxOk(m.keep, 8000)) return null;
  // By characters, not UTF-16 units: the name shown in the approval never ends in half an emoji.
  const out = { vault: m.vault, item: m.item, box: m.box, keep: m.keep, name: [...String(m.name ?? '')].slice(0, 120).join('') };
  if (m.moveTo !== undefined) {
    const t = m.moveTo;
    if (!t || !SLUG.test(String(t.vault)) || !ITEM.test(String(t.item)) || !boxOk(t.keep, 8000)) return null;
    out.moveTo = { vault: t.vault, item: t.item, keep: t.keep };
  }
  if (m.reveal === true) out.reveal = true;
  return out;
}

const httpsUrl = (u) => {
  try {
    const x = new URL(String(u));
    return x.protocol === 'https:' && !x.username && !x.password ? x.toString() : null;
  } catch {
    return null;
  }
};

/** The sign-in's mint part, checked (a bundle without one cannot be approved on a device: sign in again). */
function mintPartOf(bundle) {
  const m = bundle?.mint;
  if (!m || typeof m !== 'object') throw new Error('This sign-in has nothing to refresh with: sign the connector in again (Settings › Connectors).');
  if (m.kind === 'static') {
    if (typeof m.accessToken !== 'string' || !m.accessToken) throw new Error('This sign-in has no token: sign the connector in again (Settings › Connectors).');
    return m;
  }
  if (m.kind !== 'oauth' || typeof m.refreshToken !== 'string' || !m.refreshToken || typeof m.clientId !== 'string' || !m.clientId) throw new Error('This sign-in has nothing to refresh with: sign the connector in again (Settings › Connectors).');
  if (!httpsUrl(m.tokenUrl)) throw new Error('The sign-in names a token endpoint that is not an https address.');
  return m;
}

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/**
 * The mint part of a sign-in sealed before it carried one (sealed before the device minted, kit/lib/credseal.mjs
 * `mintOf`, which this mirrors): from its OAuth entry, a Google token file or a Microsoft token cache. null when it has
 * nothing a device could refresh with. A person's own OAuth app secret is not in the bundle (the kit fills it from a key
 * at export); such a sign-in refreshes without it or fails at the provider, and needs a new sign-in either way.
 */
function mintOfBundle(bundle) {
  const l = bundle?.logins;
  if (l && typeof l === 'object') {
    if (typeof l.refreshToken === 'string' && l.refreshToken && typeof l.clientId === 'string' && l.clientId && typeof l.tokenEndpoint === 'string') {
      return { kind: 'oauth', tokenUrl: l.tokenEndpoint, clientId: l.clientId, ...(typeof l.clientSecret === 'string' && l.clientSecret ? { clientSecret: l.clientSecret } : {}), refreshToken: l.refreshToken, ...(typeof l.resource === 'string' && l.resource ? { resource: l.resource } : {}) };
    }
    if (typeof l.accessToken === 'string' && l.accessToken && !l.refreshToken) return { kind: 'static', accessToken: l.accessToken, ...(Number(l.expiresAt) > 0 ? { expiresAt: Number(l.expiresAt) } : {}) };
    return null;
  }
  for (const f of Array.isArray(bundle?.files) ? bundle.files : []) {
    let j;
    try {
      j = JSON.parse(f.content);
    } catch {
      continue;
    }
    if (f.env === 'WORKSPACE_MCP_CREDENTIALS_DIR' && typeof j?.refresh_token === 'string' && j.refresh_token && typeof j.client_id === 'string' && j.client_id) {
      const scope = Array.isArray(j.scopes) ? j.scopes.join(' ') : typeof j.scopes === 'string' ? j.scopes : undefined;
      return { kind: 'oauth', tokenUrl: typeof j.token_uri === 'string' && j.token_uri ? j.token_uri : GOOGLE_TOKEN_URL, clientId: j.client_id, ...(typeof j.client_secret === 'string' && j.client_secret ? { clientSecret: j.client_secret } : {}), refreshToken: j.refresh_token, ...(scope ? { scope } : {}), ...(typeof f.name === 'string' && f.name ? { account: f.name.replace(/\.json$/, '') } : {}) };
    }
    if (f.env === 'MS365_MCP_TOKEN_CACHE_PATH' && j?.RefreshToken && typeof j.RefreshToken === 'object') {
      const rt = Object.values(j.RefreshToken).find((e) => typeof e?.secret === 'string' && e.secret && typeof e.client_id === 'string' && e.client_id);
      if (!rt) continue;
      // The tenant the cache's tokens were issued in (the kit takes the connector's MS365_MCP_TENANT_ID, not in the bundle).
      const realm = Object.values(j.AccessToken ?? {}).find((e) => typeof e?.realm === 'string' && e.realm)?.realm;
      const tenant = String(realm || 'common').replace(/[^A-Za-z0-9.-]/g, '') || 'common';
      const targets = Object.values(j.AccessToken ?? {}).map((e) => e?.target).filter((t) => typeof t === 'string');
      const scopes = [...new Set(targets.join(' ').split(/\s+/).filter(Boolean).filter((x) => !/^(openid|profile|offline_access|email)$/i.test(x)))];
      const account = Object.values(j.Account ?? {}).find((a) => typeof a?.username === 'string')?.username;
      return { kind: 'oauth', tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, clientId: rt.client_id, refreshToken: rt.secret, scope: [...scopes, 'offline_access'].join(' '), ...(account ? { account } : {}) };
    }
  }
  return null;
}

/**
 * A sign-in sealed before it carried its mint part gets one from what it holds, and is sealed again with it (`moved`:
 * the next answer carries `resealed`), so the earlier seal migrates on its first approval instead of failing for good.
 */
function withMintPart(held) {
  if (held.bundle?.mint && typeof held.bundle.mint === 'object') return;
  const m = mintOfBundle(held.bundle);
  if (!m) return;
  held.bundle = { ...held.bundle, mint: m };
  held.moved = true;
}

/**
 * The sign-in to open after the claim (#3887): the claim's answer brings it as it is now (`fresh`), since an approval of
 * the same sign-in just before may have rotated its refresh token and the one shown would then be refused. It must be
 * the request shown: the same item (and move), or the item it moved to since, and the same reveal. `moved`: it is in
 * the vault of the shown `moveTo` now, opened with that vault's key. No `fresh` (an older server): the one shown.
 */
function claimedMint(shown, fresh) {
  if (fresh === undefined || fresh === null) return { mint: shown, moved: false, oldServer: true };
  const f = readMint(fresh);
  const at = (a, b) => !!a && !!b && a.vault === b.vault && a.item === b.item;
  const ok = f && !!f.reveal === !!shown.reveal && (at(f, shown) ? (!f.moveTo && !shown.moveTo) || at(f.moveTo, shown.moveTo) : at(f, shown.moveTo) && !f.moveTo);
  if (!ok) throw new Error('The sign-in changed since it was shown. Look at it again.');
  return { mint: f, moved: !at(f, shown), oldServer: false };
}

/**
 * Refreshes at the provider: { accessToken, expiresAt, scope?, refreshToken? } (refreshToken only when the provider
 * sent a new one). A static sign-in hands over its token as it is.
 */
async function refresh(mint, { fetch: f = fetch, now = Date.now(), sleep } = {}) {
  if (mint.kind === 'static') return { accessToken: mint.accessToken, expiresAt: Number(mint.expiresAt) > now ? Number(mint.expiresAt) : now + 24 * 3600_000 };
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: mint.refreshToken, client_id: mint.clientId });
  if (mint.clientSecret) body.set('client_secret', mint.clientSecret);
  if (mint.scope) body.set('scope', mint.scope);
  if (mint.resource) body.set('resource', mint.resource);
  const url = httpsUrl(mint.tokenUrl);
  // A provider's own blip (a 5xx, `internal_failure`, no answer) is tried again first (tokenretry.cjs).
  const got = await retryToken(async () => {
    const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: body.toString(), signal: AbortSignal.timeout(20_000) });
    const t = await r.json().catch(() => ({}));
    if (r.ok && typeof t.access_token === 'string' && t.access_token) return { ok: true, t };
    return { ok: false, status: r.status, error: typeof t.error === 'string' ? t.error : undefined, retryAfter: r.headers?.get?.('retry-after') ?? undefined };
  }, sleep ? { sleep } : {});
  if (!got.ok) {
    // The provider's own words, never the request (it holds the refresh token).
    const why = got.network ? 'no answer' : typeof got.error === 'string' ? got.error.slice(0, 60) : `${got.status}`;
    throw new Error(failureText(got.kind, why));
  }
  const t = got.t;
  const life = Number(t.expires_in) > 0 ? Math.min(Number(t.expires_in), 24 * 3600) : 3600;
  return { accessToken: t.access_token, expiresAt: now + life * 1000, ...(typeof t.scope === 'string' ? { scope: t.scope.slice(0, 4000) } : {}), ...(typeof t.refresh_token === 'string' && t.refresh_token && t.refresh_token !== mint.refreshToken ? { refreshToken: t.refresh_token } : {}) };
}

/** Until then a device whose claim brought no sign-in (a server from before it sent one, which writes the bundle back
 *  as it came) also writes a rotated refresh token into the sign-in's own files (`rotate` with `clear`); with a newer
 *  server only into the mint part, and the kit writes the files (kit/lib/credseal.mjs importCred). The same date on
 *  iOS and Android (ConnMint.swift, ConnMint.kt) and in web/connmint.cases.json. */
const CLAIM_MINT_COMPAT_UNTIL = Date.parse('2027-06-30T00:00:00Z');
const clearRotate = (oldServer, now = Date.now()) => !!oldServer && now < CLAIM_MINT_COMPAT_UNTIL;

/** The bundle with the new refresh token in its mint part. `clear` (an older server, `clearRotate`): also in place of
 *  the old one wherever the bundle holds it in the clear, the OAuth entry, a Google token file, the one entry of a
 *  plain Microsoft cache that had it (a second account's stays); an encrypted cache stays as it is. */
function rotate(bundle, got, clear = false) {
  const next = JSON.parse(JSON.stringify(bundle));
  const old = next.mint.refreshToken;
  const rt = got.refreshToken;
  next.mint.refreshToken = rt;
  if (!clear || !old) return next;
  if (next.logins && next.logins.refreshToken === old) next.logins.refreshToken = rt;
  for (const f of Array.isArray(next.files) ? next.files : []) {
    let j;
    try {
      j = JSON.parse(f.content);
    } catch {
      continue;
    }
    if (!j || typeof j !== 'object') continue;
    let hit = false;
    if (j.refresh_token === old) (j.refresh_token = rt), (hit = true);
    for (const e of Object.values(j.RefreshToken && typeof j.RefreshToken === 'object' ? j.RefreshToken : {})) if (e && e.secret === old) (e.secret = rt), (hit = true);
    if (hit) f.content = JSON.stringify(j);
  }
  return next;
}

/**
 * After the person's check on this device: opens the sign-in and mints. `vaultToken`: the vault's key from this
 * device's `keep` box (the caller opens it with its own key: the Secure Enclave, DPAPI, the keyring); `targetToken`:
 * the same for `moveTo`. Returns the answer for the server and what the device holds for a refresh later in the same
 * approval (`held`, memory only, gone at the approval's end).
 */
async function mintFromAsk({ person, mint, vaultToken, targetToken, clear = false }, { open, seal, fetch: f = fetch, now = Date.now() }) {
  const k = vaultKey(vaultToken);
  if (k.person !== person || k.vault !== mint.vault) throw new Error('The vault key does not fit this request.');
  const bundle = JSON.parse(open(k.priv, k.publicKey, mint.box, fieldAad(person, mint.vault, mint.item, 'value')));
  if (mint.reveal) return { answer: { revealed: JSON.stringify(bundle) }, held: null };
  // Where the sign-in lives from now on: its own vault, or the one it moves to (an earlier seal, once).
  let target = { vault: mint.vault, item: mint.item, publicKey: k.publicKey };
  if (mint.moveTo) {
    const t = vaultKey(targetToken);
    if (t.person !== person || t.vault !== mint.moveTo.vault) throw new Error('The target vault key does not fit this request.');
    target = { vault: mint.moveTo.vault, item: mint.moveTo.item, publicKey: t.publicKey };
  }
  const held = { person, bundle, target, moved: !!mint.moveTo, clear: !!clear };
  return { answer: await mintHeld(held, { seal, fetch: f, now }), held };
}

/** A refresh with what the device holds (the first one, and each later one in the same approval). */
async function mintHeld(held, { seal, fetch: f = fetch, now = Date.now() }) {
  withMintPart(held);
  const m = mintPartOf(held.bundle);
  const got = await refresh(m, { fetch: f, now });
  let resealed;
  if (got.refreshToken || held.moved) {
    // Sealed again before the answer goes out: every linked device opens it with its own copy of the vault's key.
    held.bundle = got.refreshToken ? rotate(held.bundle, got, held.clear) : held.bundle;
    resealed = seal(held.target.publicKey, JSON.stringify(held.bundle), fieldAad(held.person, held.target.vault, held.target.item, 'value'));
    held.moved = false;
  }
  return {
    minted: { accessToken: got.accessToken, expiresAt: got.expiresAt, ...(got.scope ? { scope: got.scope } : m.scope ? { scope: m.scope } : {}), ...(typeof m.account === 'string' ? { account: m.account.slice(0, 200) } : {}) },
    ...(typeof held.bundle.def === 'string' ? { def: held.bundle.def } : {}),
    ...(resealed ? { resealed } : {}),
  };
}

/**
 * A computer's mint requests over its channel to the server (the desktop app's devicekey.cjs and the Mac's
 * server/loginsmac.ts share it): after the person's yes and the opened vault keys, it claims the request (only one
 * device refreshes a sign-in: two refreshes of a rotating refresh token would end it), mints and answers; later in
 * the approval it refreshes again when the server asks (`logins-remint`) and drops what it holds at the end
 * (`logins-forget`, or the approval's own time). `send` sends one message at once, never into a log.
 */
function createMinter({ open, seal, fetch: f = fetch, now = () => Date.now(), log = () => {}, claimMs = 30_000 }) {
  const held = new Map();
  const claims = new Map();
  let send = () => {};
  const claim = (id, rev) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        claims.delete(id);
        resolve({ ok: false, error: 'The server did not answer.' });
      }, claimMs);
      t.unref?.();
      claims.set(id, (r) => {
        clearTimeout(t);
        claims.delete(id);
        resolve(r);
      });
      send({ t: 'logins-claim', id, rev });
    });
  const hold = (id, h, minutes) => {
    held.set(id, h);
    // Never longer than the approval can last, also when the server's "forget" does not come (a restart there).
    const t = setTimeout(() => held.get(id) === h && held.delete(id), (Math.min(1440, Math.max(1, Number(minutes) || 120)) + 5) * 60_000);
    t.unref?.();
  };
  return {
    /** The connection the answers go on (the latest one). */
    use(fn) {
      send = fn;
    },
    /** After the person's yes: `vaultToken`/`targetToken` from this device's keep boxes, `tokens` the opened key vaults
     *  of the same request. true when the server got an answer with a token. */
    async approve({ id, rev, person, mint, minutes, vaultToken, targetToken, tokens }) {
      const c = await claim(id, rev);
      if (!c.ok) {
        log(`${id}: ${c.error || 'approved on another device'}`);
        return false;
      }
      let r;
      try {
        const at = claimedMint(mint, c.mint);
        r = await mintFromAsk({ person, mint: at.mint, vaultToken: at.moved ? targetToken : vaultToken, targetToken: at.moved ? undefined : targetToken, clear: clearRotate(at.oldServer, now()) }, { open, seal, fetch: f, now: now() });
      } catch (e) {
        log(`${id}: ${e.message}`);
        send({ t: 'logins-mint-failed', id, error: String(e.message).slice(0, 300) });
        return false;
      }
      if (r.held) hold(id, r.held, minutes);
      send({ t: 'logins-local', id, rev, ok: true, tokens: tokens ?? {}, mint: r.answer });
      return true;
    },
    /** The server's mint messages; true when it was one. */
    onMessage(m) {
      if (!m || typeof m.id !== 'string') return false;
      if (m.t === 'logins-claimed') return (claims.get(m.id)?.({ ok: m.ok === true, error: typeof m.error === 'string' ? m.error : undefined, mint: m.mint }), true);
      if (m.t === 'logins-forget') return (held.delete(m.id), true);
      if (m.t !== 'logins-remint') return false;
      const h = held.get(m.id);
      // Nothing held (this app restarted): an empty answer ends the approval at once instead of after the wait.
      if (!h) return (send({ t: 'logins-minted', id: m.id }), true);
      void mintHeld(h, { seal, fetch: f, now: now() }).then(
        (a) => send({ t: 'logins-minted', id: m.id, ...a }),
        (e) => {
          log(`${m.id}: ${e.message}`);
          held.delete(m.id);
          send({ t: 'logins-minted', id: m.id });
        },
      );
      return true;
    },
    _held: () => [...held.keys()],
  };
}

module.exports = { fieldAad, vaultKey, readMint, claimedMint, CLAIM_MINT_COMPAT_UNTIL, clearRotate, refresh, rotate, mintFromAsk, mintHeld, mintPartOf, mintOfBundle, createMinter };
