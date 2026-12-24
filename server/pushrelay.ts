// Push through the Dreamshift push relay (push-relay/, a Cloudflare Worker run by the Dreamshift team) for the public
// iPhone and Android apps: a self-hosted server has no Apple push key for the iPhone app's bundle and no Firebase key
// for the Android app's project, the relay has both (and says which bundle and which Firebase project it serves).
// End to end encrypted: the phone makes a random AES-256 key and gives it only to its own server (POST /api/push,
// `key`); the server seals the whole notification (title, text, buttons, task id) with it, and the relay passes on
// only that blob, the badge number and an opaque collapse id. The app's notification service extension
// (ios/DreamshiftNotify) opens it on the phone; Apple and the relay see "Dreamshift / A chat needs you". Android: the blob
// is the FCM data map (fcm.ts fcmData), sent as a data message with only `e`; the app (android push/PushSeal.kt)
// opens it and shows the notification itself, so Google sees no text at all.
// TASKDESK_PUSH_RELAY: the relay's address (default below), `off` = never use it. Spec: push-relay/README.md.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { clip } from '../web/imagerefs.ts';
import { fcmData } from './fcm.ts';

export const DEFAULT_RELAY = 'https://push-relay.taskdesk.dev/api/taskdesk-push/v1';
/** The apps the relay can reach: the iPhone app's bundle id (`topic`) and the Android app's Firebase project (`fcm`).
 *  TASKDESK_PUSH_RELAY_BUNDLE / TASKDESK_PUSH_RELAY_FCM_PROJECT, else what the relay says (GET, cached 12 h). */
type RelayInfo = { topic: string | null; fcm: string | null };
const infos = new Map<string, RelayInfo & { at: number }>();
async function relayInfo(base: string): Promise<RelayInfo> {
  const have = infos.get(base);
  // A relay that does not serve both apps (yet) is asked again after 10 minutes, so a new app reaches servers soon.
  if (have && Date.now() - have.at < (have.topic && have.fcm ? 12 * 3600_000 : 600_000)) return have;
  const info: RelayInfo = { topic: null, fcm: null };
  try {
    const r = await fetch(base, { headers: { 'user-agent': 'taskdesk-server' }, signal: AbortSignal.timeout(10_000) });
    const o = (await r.json()) as { topic?: unknown; fcm?: unknown };
    if (typeof o.topic === 'string' && /^[A-Za-z0-9.-]{1,120}$/.test(o.topic)) info.topic = o.topic;
    if (typeof o.fcm === 'string' && /^[a-z0-9-]{1,64}$/.test(o.fcm)) info.fcm = o.fcm;
  } catch {
    // unreachable now: asked again in 10 minutes
  }
  infos.set(base, { ...info, at: Date.now() });
  return info;
}
export async function relayBundle(base: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  return env.TASKDESK_PUSH_RELAY_BUNDLE?.trim() || (await relayInfo(base)).topic;
}
export async function relayFcmProject(base: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  return env.TASKDESK_PUSH_RELAY_FCM_PROJECT?.trim() || (await relayInfo(base)).fcm;
}

export const AAD = 'taskdesk-push/v1';
/** The relay refuses longer blobs (Apple's and Google's 4 KB payload limit, with room for their own fields). */
export const MAX_SEALED = 3000;

export function relayUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.TASKDESK_PUSH_RELAY?.trim();
  if (v === 'off' || v === '0') return null;
  return (v || DEFAULT_RELAY).replace(/\/+$/, '');
}

/** The phone's key: 32 bytes, base64. */
export function keyOf(raw: unknown): Buffer | null {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(raw)) return null;
  const k = Buffer.from(raw, 'base64');
  return k.length === 32 ? k : null;
}

/** The token is only kept as its hash on this server for relay phones: the relay holds the token itself. */
export const tokenHash = (token: string) => createHash('sha256').update(token.toLowerCase()).digest('hex');

/** AES-256-GCM, base64 of nonce (12) + ciphertext + tag (16): CryptoKit's `AES.GCM.SealedBox(combined:)`. */
export function seal(key: Buffer, payload: object, nonce = randomBytes(12)): string {
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(AAD));
  const ct = Buffer.concat([c.update(JSON.stringify(payload), 'utf8'), c.final()]);
  return Buffer.concat([nonce, ct, c.getAuthTag()]).toString('base64');
}

export function open(key: Buffer, sealed: string): unknown {
  const b = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAAD(Buffer.from(AAD));
  d.setAuthTag(b.subarray(b.length - 16));
  return JSON.parse(Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString('utf8'));
}

/** The collapse id the relay sees: stable per task and phone, but says nothing about the task. */
export const opaqueId = (key: Buffer, id: string) => createHmac('sha256', key).update(`collapse:${id}`).digest('base64url').slice(0, 32);

type Aps = { alert?: { title?: string; subtitle?: string; body?: string }; badge?: number; 'interruption-level'?: string; [k: string]: unknown };
export type RelayBody = { type: 'alert' | 'background' | 'badge'; sealed?: string; badge?: number; collapse?: string; urgent?: boolean };

/** What goes to the relay for one of push.ts's payloads (null: nothing to send). Too long a text is cut to fit.
 *  An Android phone (`fcm`) gets the sealed FCM data map, the same fields a direct FCM message has (fcm.ts). */
export function relayBody(key: Buffer, payload: { aps?: Aps; [k: string]: unknown }, collapseId: string, type: 'alert' | 'background', platform?: 'fcm'): RelayBody | null {
  const aps = payload.aps ?? {};
  const shape = platform === 'fcm' ? (p: { aps?: Aps; [k: string]: unknown }) => fcmData(p) : (p: object) => p;
  if (type === 'background') return { type: 'background', sealed: fit(key, payload, shape) };
  // A badge-only push is an APNs thing: the Android app sets its count from the notifications it shows.
  if (!aps.alert) return typeof aps.badge === 'number' && platform !== 'fcm' ? { type: 'badge', badge: aps.badge } : null;
  return {
    type: 'alert',
    sealed: fit(key, payload, shape),
    ...(typeof aps.badge === 'number' ? { badge: aps.badge } : {}),
    collapse: opaqueId(key, collapseId),
    ...(aps['interruption-level'] === 'time-sensitive' ? { urgent: true } : {}),
  };
}

function fit(key: Buffer, payload: { aps?: Aps; [k: string]: unknown }, shape: (p: { aps?: Aps; [k: string]: unknown }) => object): string {
  let sealed = seal(key, shape(payload));
  for (const max of [160, 60]) {
    if (sealed.length <= MAX_SEALED) return sealed;
    const cut = (s?: string) => (s && s.length > max ? `${clip(s, max - 1)}…` : s);
    const { answer, ...rest } = payload;
    const a = payload.aps?.alert;
    payload = { ...rest, ...(typeof answer === 'string' && answer.length <= max ? { answer } : {}), ...(a ? { aps: { ...payload.aps, alert: { ...a, title: cut(a.title), subtitle: cut(a.subtitle), body: cut(a.body) } } } : {}) };
    sealed = seal(key, shape(payload));
  }
  return sealed; // still too long: the relay refuses it (400), the task waits in the app
}

export type RelayResult = { ok: true } | { ok: false; gone?: boolean; unknown?: boolean; status: number; reason?: string };

async function post(url: string, body: object): Promise<{ status: number; data: Record<string, unknown> }> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'taskdesk-server' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  let data: Record<string, unknown> = {};
  try {
    data = (await r.json()) as Record<string, unknown>;
  } catch {
    // not JSON: the status says enough
  }
  return { status: r.status, data };
}

/** Signs a phone up at the relay: its handle and the secret only this server keeps. */
export async function relayRegister(base: string, token: string, env: 'production' | 'development', platform?: 'fcm'): Promise<{ handle: string; secret: string }> {
  const { status, data } = await post(`${base}/register`, { token, env, ...(platform ? { platform } : {}) });
  if (status !== 200 || typeof data.handle !== 'string' || typeof data.secret !== 'string') throw new Error(`push relay: ${status} ${String(data.error ?? '')}`.trim());
  return { handle: data.handle, secret: data.secret };
}

export async function relaySend(base: string, creds: { handle: string; secret: string }, body: RelayBody): Promise<RelayResult> {
  try {
    // Only the handle and the secret: a device's saved relay entry also holds the relay's address.
    const { status, data } = await post(`${base}/send`, { handle: creds.handle, secret: creds.secret, ...body });
    if (status === 200) return { ok: true };
    return { ok: false, status, reason: String(data.reason ?? data.error ?? ''), ...(status === 410 ? { gone: true } : {}), ...(status === 401 ? { unknown: true } : {}) };
  } catch (e) {
    return { ok: false, status: 0, reason: (e as Error).message };
  }
}

export async function relayUnregister(base: string, creds: { handle: string; secret: string }): Promise<void> {
  try {
    await post(`${base}/unregister`, { handle: creds.handle, secret: creds.secret });
  } catch {
    // the relay deletes unused phones after 90 days anyway
  }
}
