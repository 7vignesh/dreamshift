// "Connect from my phone" (docs/mesh.md, "A computer from the phone"): a desktop app on no server yet shows a QR code
// with a claim token (the relay id and write secret, the format of a setup without SSH, setupclaim.cjs) and the public
// half of an X25519 key pair made here. The phone app, already on the person's server, scans it and sends both to that
// server (POST /api/mesh/join {kind: "desktop", claim, key}); the server puts a one-time desktop invite link on the
// setup relay, sealed to that public key (server/phonejoin.ts). This file reads it: poll the relay, open it with the
// private key (it never leaves this process's memory, so someone who saw the QR code can find the relay entry but not
// read it), check it is a pair report with an invite link, then the caller asks once (confirmJoin in main.cjs, which
// names the server) and joins. Closing the screen or the app drops the keys. No Electron here; tested in
// phonejoin.test.cjs and server/phonejoin.test.ts.
const crypto = require('node:crypto');
const claim = require('./setupclaim.cjs');
const { clip } = require('./clip.cjs');

/** The QR code's link; the phone apps take exactly this (ios Pairing.addComputer, android Pairing.parseAddComputer). */
const LINK = 'taskdesk://add-computer';
/** How long one QR code works (the phone must scan it, the server must answer). A new one after that. */
const TTL_MS = 5 * 60_000;
/** The sealing (server/phonejoin.ts `sealTo`): X25519 + HKDF-SHA256 + AES-256-GCM, this label as salt and AAD. */
const PAIR = 'taskdesk-pair/v1';

const b64u = (b) => Buffer.from(b).toString('base64url');

/** A fresh claim token and X25519 key pair for one QR code. `pub` is base64url (43 chars). */
async function makePair() {
  const token = await claim.makeToken();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = publicKey.export({ format: 'jwk' }).x;
  return { token, pub, privateKey };
}

/** The link in the QR code: the token, the public key and this computer's name (shown on the phone, trusted nowhere). */
function qrLink(token, pub, name = '') {
  const q = new URLSearchParams({ c: claim.parseToken(token).token, k: pub });
  const n = clip(String(name || '').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').trim(), 60);
  if (n) q.set('name', n);
  return `${LINK}?${q}`;
}

/** The key both sides derive (server/phonejoin.ts `pairKey`): bound to the relay id and both public keys. */
function pairKey(shared, id, pub, eph) {
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from(PAIR), Buffer.from(`${id}|${pub}|${eph}`), 32));
}

/** Opens a sealed pair report: base64url(server's ephemeral public key 32 ‖ nonce 12 ‖ ciphertext ‖ tag 16). Throws when it is not for this key. */
function openPair(sealed, privateKey, pub, id) {
  const raw = Buffer.from(String(sealed || ''), 'base64url');
  if (raw.length < 32 + 12 + 16 + 2) throw new Error('The answer on the relay cannot be opened.');
  const ephRaw = raw.subarray(0, 32);
  const eph = b64u(ephRaw);
  try {
    const shared = crypto.diffieHellman({ privateKey, publicKey: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: eph }, format: 'jwk' }) });
    const d = crypto.createDecipheriv('aes-256-gcm', pairKey(shared, id, pub, eph), raw.subarray(32, 44));
    d.setAAD(Buffer.from(`${PAIR}|${id}`));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(44, raw.length - 16)), d.final()]).toString('utf8'));
  } catch {
    throw new Error('The answer on the relay cannot be opened.');
  }
}

/**
 * What a phone's report must be to join with it: kind "pair", the token's own id, an invite link with an https
 * control server, not run out. Returns {code, host, until} or throws with a short reason.
 */
function readPair(state, id, now = Date.now()) {
  if (!state || state.kind !== 'pair' || state.id !== id) throw new Error('The answer on the relay is not an invite for this computer.');
  const code = String(state.join?.code || '');
  const host = claim.joinHost(code);
  if (!host) throw new Error('The invite your phone sent cannot be read.');
  const until = Number(state.join?.until) || 0;
  if (until && until < now) throw new Error('The invite your phone sent ran out. Scan the new code again.');
  return { code, host, until };
}

/**
 * Watch one pair: GET the relay every `intervalMs`; onInvite({code, host, until}) once a valid invite is there (the
 * watch then stops), onError(text) for a problem that stays (a bad answer, '' when all is well); a 404 is "not yet".
 * `deps` for tests.
 */
function createPairWatch({ token, pub, privateKey, relay = process.env.TASKDESK_SETUP_RELAY || claim.RELAY, onInvite, onError = () => {}, intervalMs = 2000, deps = {} }) {
  const fetchImpl = deps.fetch || fetch;
  const now = deps.now || Date.now;
  const t = claim.parseToken(token);
  let timer = null;
  let stopped = false;
  async function poll() {
    if (stopped) return;
    try {
      if (!claim.relayOk(relay)) throw new Error('TASKDESK_SETUP_RELAY must be an https address.');
      const r = await fetchImpl(claim.stateUrl(relay, t.id), { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
      if (stopped) return;
      if (r.ok) {
        const j = await r.json();
        const invite = readPair(openPair(j.sealed, privateKey, pub, t.id), t.id, now());
        stopped = true;
        return void onInvite(invite);
      }
      if (r.status !== 404) onError(`The setup relay answered ${r.status}. Trying again.`);
      else onError('');
    } catch (e) {
      if (stopped) return;
      onError(String(e?.message || '').match(/relay|invite|open|TASKDESK/) ? e.message : 'The setup relay cannot be reached from this computer right now. Trying again.');
    }
    if (!stopped) timer = setTimeout(poll, intervalMs);
  }
  return {
    id: t.id,
    start() {
      void poll();
      return this;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** Remove the invite from the relay once it was read (the token's key gives the write secret); best effort. */
async function clearRelay(token, { relay = process.env.TASKDESK_SETUP_RELAY || claim.RELAY, fetchImpl = fetch } = {}) {
  try {
    const t = claim.parseToken(token);
    const keys = await claim.deriveKeys(t.key, t.id);
    await fetchImpl(claim.stateUrl(relay, t.id), { method: 'DELETE', headers: { authorization: `Bearer ${keys.write}` }, signal: AbortSignal.timeout(10_000) });
  } catch {}
}

module.exports = { LINK, TTL_MS, PAIR, makePair, qrLink, pairKey, openPair, readPair, createPairWatch, clearRelay };
