// Web Push (RFC 8030) for the web UI in a browser: a system notification when a task needs the person, also while
// no Dreamshift tab is open. For people who use Dreamshift only in the browser (a server over the Dreamshift network, an Android phone
// without the app, a desktop browser). The phone apps keep APNs and FCM (push.ts); this is a third kind of device next
// to them, with the same triggers.
//
// No library: the message is encrypted for the browser with its own keys (RFC 8291, aes128gcm), and the server signs
// each request with its VAPID key (RFC 8292). The push service (Google's for Chrome, Mozilla's, Apple's, Microsoft's)
// sees only the ciphertext. The VAPID key comes from the environment when set, never from the repo:
//   TASKDESK_SECRET_VAPID_PRIVATE_KEY  the P-256 private key, base64url (32 bytes; server: /etc/taskdesk/env)
//   TASKDESK_VAPID_SUBJECT             optional, the contact the push services see (mailto: or https:)
// Without it, one is made on first use and kept in <data>/webpush-vapid.json (0600). A new key ends every browser's
// subscription (they subscribe again on the next start of the web app).
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clip } from '../web/imagerefs.ts';
import { DATA_DIR } from './store.ts';
import { setAside } from './setaside.ts';
import { onServer } from './people.ts';

/** One browser's subscription (PushSubscription.toJSON()), the person it belongs to (single-user: null). off: the kinds
 *  of notifications this browser does not want (push.ts `NOTIFY_KINDS`, Settings › Notifications › What reaches this
 *  device), like a phone's `off`: each browser has its own. */
export type WebSub = { endpoint: string; p256dh: string; auth: string; person: string | null; name?: string; at: number; off?: string[] };

/** What a notification shows and does (web/sw.js reads the same fields). */
export type WebNote = { title: string; body?: string; tag?: string; taskId?: string; url?: string; urgent?: boolean;
  taskVersion?: string;
  actions?: { action: 'answer' | 'reply' | 'remind' | 'archive'; title: string }[];
  askId?: string;
  answer?: string;
};

const SUBS_FILE = path.join(DATA_DIR, 'webpush-subs.json');
const KEY_FILE = path.join(DATA_DIR, 'webpush-vapid.json');
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64url');

// ---------- where a push may go ----------

/** The push services of the browsers. Only these: the server POSTs to the endpoint a browser gave it, so an endpoint
 *  anywhere else (a host in the Dreamshift network, the cloud metadata address) is refused. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'push.services.mozilla.com', 'web.push.apple.com'];
// Chrome's newer endpoints are on jmt<n>.google.com.
const PUSH_SUFFIXES = ['.google.com', '.push.apple.com', '.notify.windows.com'];

export function endpointAllowed(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_SUFFIXES.some((s) => host.endsWith(s));
}

// ---------- subscriptions ----------

export function webSubscriptions(): WebSub[] {
  try {
    const list = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')) as WebSub[];
    if (!Array.isArray(list)) throw new Error('not a list');
    return list.filter((s) => s && typeof s.endpoint === 'string' && endpointAllowed(s.endpoint));
  } catch (e) {
    // Only a missing file is no browsers; a file that does not read is kept aside, not saved over.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') setAside(SUBS_FILE, e);
    return [];
  }
}

// Written whole or not at all: a stop halfway leaves the old list, not half of one.
function saveSubs(list: WebSub[]) {
  const tmp = `${SUBS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SUBS_FILE);
}

/** A browser subscribed (on every start of the web app: the endpoint can change). One entry per endpoint. */
export function addWebSub(input: { endpoint?: unknown; keys?: unknown; name?: unknown; off?: string[] }, person: string | null, now = Date.now()): WebSub {
  const endpoint = typeof input.endpoint === 'string' ? input.endpoint : '';
  if (endpoint.length > 2000 || !endpointAllowed(endpoint)) throw new Error('This push service is not supported');
  const keys = (input.keys ?? {}) as { p256dh?: unknown; auth?: unknown };
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh : '';
  const auth = typeof keys.auth === 'string' ? keys.auth : '';
  if (!B64URL_RE.test(p256dh) || unb64(p256dh).length !== 65 || unb64(p256dh)[0] !== 4) throw new Error('Bad p256dh key');
  if (!B64URL_RE.test(auth) || unb64(auth).length !== 16) throw new Error('Bad auth secret');
  const name = typeof input.name === 'string' ? input.name.slice(0, 80) : undefined;
  const list = webSubscriptions();
  // The kinds turned off stay with the endpoint across the start-up subscribes (the same person's); a new endpoint of
  // the same browser (a new VAPID key) brings them along in `off`.
  const was = list.find((s) => s.endpoint === endpoint && s.person === person);
  const off = input.off ?? was?.off ?? [];
  const sub: WebSub = { endpoint, p256dh, auth, person, ...(name ? { name } : {}), at: now, ...(off.length ? { off } : {}) };
  // An endpoint is one browser profile: whoever subscribes it last owns it.
  saveSubs([...list.filter((s) => s.endpoint !== endpoint), sub]);
  return sub;
}

/** The kinds this browser does not want (only the person's own subscription). False: no such subscription. */
export function setWebSubOff(endpoint: string, person: string | null, off: string[]): boolean {
  const list = webSubscriptions();
  const i = list.findIndex((s) => s.endpoint === endpoint && s.person === person);
  if (i < 0) return false;
  const { off: _old, ...rest } = list[i];
  list[i] = { ...rest, ...(off.length ? { off } : {}) };
  saveSubs(list);
  return true;
}

/** The browser unsubscribed (notifications off) or the push service says it is gone. Only the person's own. */
export function removeWebSub(endpoint: string, person?: string | null) {
  const list = webSubscriptions();
  const keep = list.filter((s) => !(s.endpoint === endpoint && (person === undefined || s.person === person)));
  if (keep.length !== list.length) saveSubs(keep);
}

/** A person was removed from the server (removeperson.ts): their browsers are forgotten. The number forgotten. */
export function forgetBrowsers(person: string): number {
  const list = webSubscriptions();
  const keep = list.filter((s) => s.person !== person);
  if (keep.length !== list.length) saveSubs(keep);
  return list.length - keep.length;
}

// ---------- VAPID ----------

type Vapid = { key: KeyObject; publicKey: string; subject: string };
let cachedVapid: Vapid | null | undefined;

/** The P-256 key from its 32-byte private part (base64url): the public point comes from it. */
export function vapidFrom(d: string, subject = 'https://github.com/dreamshiftdev/dreamshift'): Vapid {
  // Node's getPrivateKey() drops leading zero bytes (about 1 key in 256 is 31 bytes): put them back.
  const raw = unb64(d.trim());
  if (raw.length < 1 || raw.length > 32) throw new Error('the VAPID private key must be 32 bytes, base64url');
  const priv = Buffer.concat([Buffer.alloc(32 - raw.length), raw]);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(priv);
  const pub = ecdh.getPublicKey(); // 65 bytes, uncompressed
  const key = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: b64url(priv), x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33)) }, format: 'jwk' });
  return { key, publicKey: b64url(pub), subject };
}

export function vapid(env: NodeJS.ProcessEnv = process.env): Vapid | null {
  if (cachedVapid !== undefined) return cachedVapid;
  const subject = env.TASKDESK_VAPID_SUBJECT && /^(mailto:|https:\/\/)/.test(env.TASKDESK_VAPID_SUBJECT) ? env.TASKDESK_VAPID_SUBJECT : undefined;
  try {
    let d = env.TASKDESK_SECRET_VAPID_PRIVATE_KEY?.trim();
    if (!d) {
      try {
        d = (JSON.parse(fs.readFileSync(KEY_FILE, 'utf8')) as { d?: string }).d;
      } catch {
        d = undefined;
      }
    }
    if (!d) {
      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      const raw = ecdh.getPrivateKey();
      d = b64url(Buffer.concat([Buffer.alloc(32 - raw.length), raw])); // always 32 bytes (see vapidFrom)
      // Whole or not at all: a half-written key file reads as garbage later and would silently rotate the key.
      const tmp = `${KEY_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ d }), { mode: 0o600 });
      fs.renameSync(tmp, KEY_FILE);
    }
    cachedVapid = vapidFrom(d, subject);
  } catch (e) {
    console.error(`[webpush] no VAPID key: ${(e as Error).message}`);
    cachedVapid = null;
  }
  return cachedVapid;
}

/** The Authorization header for one push service (RFC 8292): a JWT for its origin, valid 12 hours. */
export function vapidAuth(v: Vapid, endpoint: string, now = Date.now()): string {
  const head = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64url(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: v.subject }));
  const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key: v.key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64url(sig)}, k=${v.publicKey}`;
}

// ---------- encryption (RFC 8291 + RFC 8188, one record) ----------

const RECORD = 4096;
const MAX_PLAIN = RECORD - 17 - 86;

/** The body of one push: salt, record size, the server's ephemeral public key, then the sealed message. `as` and
 *  `salt` only for tests. */
export function encrypt(plain: Buffer, sub: Pick<WebSub, 'p256dh' | 'auth'>, opts: { as?: Buffer; salt?: Buffer } = {}): Buffer {
  if (plain.length > MAX_PLAIN) throw new Error('Push message too large');
  const uaPublic = unb64(sub.p256dh);
  const ecdh = createECDH('prime256v1');
  if (opts.as) ecdh.setPrivateKey(opts.as);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const ikm = Buffer.from(hkdfSync('sha256', secret, unb64(sub.auth), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const salt = opts.salt ?? randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02: the last (and only) record, no padding.
  const sealed = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(RECORD);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, sealed]);
}

// ---------- send ----------

/** The text of a notification, cut to what fits one record. Title and body are cut to 120 and 400 characters and fit
 *  alone; a push still over the record loses the recommended answer and its button. */
export function noteBody(n: WebNote): Buffer {
  const cut = (s: string | undefined, max: number) => (s && s.length > max ? `${clip(s, max - 1)}…` : s);
  const note = { ...n, title: cut(n.title, 120), body: cut(n.body, 400) };
  const out = Buffer.from(JSON.stringify(note));
  if (out.length <= MAX_PLAIN) return out;
  return Buffer.from(JSON.stringify({ ...note, answer: undefined, askId: undefined, actions: note.actions?.filter((a) => a.action !== 'answer') }));
}

export type WebSent = { ok: boolean; gone?: boolean; status: number };

export async function sendWebPush(sub: WebSub, n: WebNote, f: typeof fetch = fetch): Promise<WebSent> {
  const v = vapid();
  if (!v) return { ok: false, status: 0 };
  let status = 0;
  try {
    const r = await f(sub.endpoint, {
      method: 'POST',
      headers: {
        authorization: vapidAuth(v, sub.endpoint),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(24 * 3600),
        urgency: n.urgent ? 'high' : 'normal',
        // A newer push about the same task replaces one the browser has not fetched yet.
        ...(n.tag ? { topic: b64url(n.tag).slice(0, 32) } : {}),
      },
      body: new Uint8Array(encrypt(noteBody(n), sub)),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    status = r.status;
  } catch (e) {
    console.error(`[webpush] ${sub.name ?? new URL(sub.endpoint).host}: ${(e as Error).message}`);
    return { ok: false, status: 0 };
  }
  if (status >= 200 && status < 300) return { ok: true, status };
  // 404 / 410: the browser unsubscribed or the subscription expired.
  if (status === 404 || status === 410) {
    removeWebSub(sub.endpoint);
    return { ok: false, gone: true, status };
  }
  console.error(`[webpush] ${sub.name ?? new URL(sub.endpoint).host}: ${status}`);
  return { ok: false, status };
}

/** To every browser that matches, one note or one built for each browser (its person's language); the number that took it. */
export async function notifyBrowsers(match: (s: WebSub) => boolean, n: WebNote | ((s: WebSub) => WebNote)): Promise<number> {
  // None of a person no longer on the server (removed: removeperson.ts forgets them, this holds in between too).
  const subs = webSubscriptions().filter((s) => onServer(s.person) && match(s));
  if (!subs.length) return 0;
  const done = await Promise.all(subs.map((s) => sendWebPush(s, typeof n === 'function' ? n(s) : n)));
  return done.filter((r) => r.ok).length;
}
