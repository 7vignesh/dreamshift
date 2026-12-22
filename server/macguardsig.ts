// Mac guard, the signatures (pure, used on both ends): the person's iPhone holds a P-256 key in its Secure Enclave
// (Face ID); the Mac trusts its public key after a pairing that is confirmed on the Mac itself (macguardmac.ts), and
// from then on runs nothing for the server without a grant the phone signed (macguard.ts asks for one).
//
// A grant is a small JSON text: which Mac, which task ("*": every task), which scopes, until when, and whether it
// covers one job only ("once"). How long it lasts is the phone's own setting (every time, 15 min … 24 h), so the
// server cannot stretch it. The phone signs exactly that text (CryptoKit ECDSA P-256 with SHA-256, DER signature); the Mac checks it with the trusted key and its own clock. The
// server only carries text and signature: it can neither make nor change a grant.
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { type MacAction, actionLabel } from './macactions.ts';

export type GuardScope = 'shell' | 'session' | 'tools';
export const GUARD_SCOPES: GuardScope[] = ['shell', 'session', 'tools'];

export type GrantPayload = { v: 1; kind: 'grant'; id: string; mac: string; task: string; scopes: GuardScope[]; notAfter: number; reason: string; once?: boolean };
/** The longest a grant may last (the phone's longest setting), plus a little for clocks that differ. */
export const GRANT_MAX_MS = 24 * 3600_000 + 2 * 60_000;
/** A grant for every task. */
export const ALL_TASKS = '*';
export type RevokePayload = { v: 1; kind: 'revoke'; id: string; mac: string };

/** The longest text of one request (what the phone and the computer show and sign). */
export const REASON_MAX = 1200;
/** A one-job approval made with Touch ID on the computer itself for a request without a text of its own. */
export const HERE_REASON = 'approved on this computer';

/**
 * The text a person approves for one command or named action on the computer (run_on_mac), built the same on the
 * server (the request it asks for) and on the computer (what a one-job grant must cover, macguardmac.ts allowed()):
 * the command with its folder. Where the text does not show the whole job (a long command cut to fit, file.write
 * shows only its size) it says how much is hidden and ends with a fingerprint of the whole job, so two different jobs
 * never share a text: a one-job approval runs only the job the person saw.
 */
export function jobReason(job: { command?: unknown; cwd?: unknown; name?: unknown; args?: unknown }): string {
  const cwd = typeof job.cwd === 'string' && job.cwd ? job.cwd : '';
  const action = typeof job.name === 'string' ? ({ name: job.name, args: (job.args && typeof job.args === 'object' ? job.args : {}) as Record<string, string> } satisfies MacAction) : null;
  const shown = action ? actionLabel(action) : String(job.command ?? '');
  const full = `run_on_mac${cwd ? ` in ${cwd}` : ''}: ${shown}`;
  const hidden = action?.name === 'file.write';
  if (full.length <= REASON_MAX && !hidden) return full;
  const whole = JSON.stringify(action ? { action: action.name, args: action.args, cwd } : { command: shown, cwd });
  const print = createHash('sha256').update(whole, 'utf8').digest('hex').slice(0, 16);
  if (full.length <= REASON_MAX - 30) return `${full} [job ${print}]`;
  const tail = (n: number) => `… (${n} more characters) [job ${print}]`;
  const keep = REASON_MAX - tail(full.length).length;
  return full.slice(0, keep) + tail(full.length - keep);
}

/** The phone's public key (x9.63: 0x04 + X + Y, 65 bytes, base64) as a Node key. */
export function publicKeyOf(x963b64: string): KeyObject {
  const raw = Buffer.from(x963b64, 'base64');
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('Not a P-256 public key.');
  return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
}

/**
 * The one code of a pairing (v2): it binds the iPhone's Mac guard key, the Mac's website-logins key (null: the Mac has
 * no logins helper), a nonce of the phone and one of the Mac, so one comparison authenticates both keys. The order
 * (commit, then reveal) makes a short code safe: the phone first sends only `pairCommit(key, nonce)`; the Mac keeps it
 * and answers with its logins key and its own nonce; only then the phone reveals its key and nonce, which must fit the
 * commitment. So a server in between fixes everything it shows either side before it can know the other side's code:
 * one try in 2^64, no grinding. Format as keyCode (XXXX-XXXX-XXXX-XXXX); ios/Dreamshift/MacGuard.swift is the same.
 */
export function pairCode(phoneKey: string, loginsKey: string | null, nonce: string, macNonce: string): string {
  const h = createHash('sha256').update(`taskdesk-pair/v2\n${phoneKey}\n${loginsKey ?? ''}\n${nonce}\n${macNonce}`, 'utf8').digest('hex').toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}`;
}
/** The phone's commitment to its key and nonce (base64 SHA-256), sent before it sees the Mac's answer. */
export const pairCommit = (phoneKey: string, nonce: string) => createHash('sha256').update(`taskdesk-pair/v2/commit\n${phoneKey}\n${nonce}`, 'utf8').digest('base64');
/** A pairing nonce: 16 random bytes, base64. */
export const isPairNonce = (n: unknown): n is string => typeof n === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(n);
/** A commitment: 32 bytes, base64. */
export const isPairCommit = (c: unknown): c is string => typeof c === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(c);

/** Checks a signed text with the trusted key. */
export function checkSigned(keyB64: string, text: string | Buffer, signatureB64: string): boolean {
  try {
    return verify('sha256', typeof text === 'string' ? Buffer.from(text, 'utf8') : text, { key: publicKeyOf(keyB64), dsaEncoding: 'der' }, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

/** Reads a signed grant for this Mac: null when the signature, the Mac, the form or the time is wrong. */
export function readGrant(keyB64: string, mac: string, text: string, signatureB64: string, now = Date.now()): GrantPayload | null {
  if (typeof text !== 'string' || text.length > 4000 || !checkSigned(keyB64, text, signatureB64)) return null;
  let p: GrantPayload;
  try {
    p = JSON.parse(text) as GrantPayload;
  } catch {
    return null;
  }
  if (p?.v !== 1 || p.kind !== 'grant' || p.mac !== mac || typeof p.id !== 'string' || typeof p.task !== 'string') return null;
  if (!Array.isArray(p.scopes) || !p.scopes.length || !p.scopes.every((s) => GUARD_SCOPES.includes(s))) return null;
  if (p.once !== undefined && typeof p.once !== 'boolean') return null;
  // At most a day (the phone's longest setting), and not already over.
  if (typeof p.notAfter !== 'number' || p.notAfter <= now || p.notAfter > now + GRANT_MAX_MS) return null;
  return p;
}

/** Reads a signed revoke for this Mac. */
export function readRevoke(keyB64: string, mac: string, text: string, signatureB64: string): RevokePayload | null {
  if (typeof text !== 'string' || text.length > 1000 || !checkSigned(keyB64, text, signatureB64)) return null;
  try {
    const p = JSON.parse(text) as RevokePayload;
    return p?.v === 1 && p.kind === 'revoke' && p.mac === mac && typeof p.id === 'string' ? p : null;
  } catch {
    return null;
  }
}

/**
 * Reads a signed unpair for this Mac (only the paired iPhone can make one): it forgets that iPhone, and turns the
 * guard off unless `keep` (the phone's "Unpair this iPhone": the guard stays as set on the Mac, approvals then only
 * with Touch ID there). `at` (required): when the phone signed it (its clock), so an old unpair cannot end a newer
 * pairing.
 */
export function readUnpairOf(keyB64: string, mac: string, text: string, signatureB64: string): { keep: boolean; at: number } | null {
  if (typeof text !== 'string' || text.length > 1000 || !checkSigned(keyB64, text, signatureB64)) return null;
  try {
    const p = JSON.parse(text) as { v?: number; kind?: string; mac?: string; keep?: unknown; at?: unknown };
    if (p?.v !== 1 || p.kind !== 'unpair' || p.mac !== mac || typeof p.at !== 'number' || !Number.isFinite(p.at)) return null;
    return { keep: p.keep === true, at: p.at };
  } catch {
    return null;
  }
}
/** Whether a signed unpair for this Mac holds (see readUnpairOf). */
export const readUnpair = (keyB64: string, mac: string, text: string, signatureB64: string): boolean => readUnpairOf(keyB64, mac, text, signatureB64) !== null;

/** What a job from the server needs: a script or command → shell, a Claude session → session, another program
 *  (Cua Driver, an MCP server) → tools. A few kit actions that only read the kit's state need nothing. */
export const FREE_ACTIONS = new Set(['account.list', 'kit.doctor']);
export function scopeOf(m: { t?: string; name?: unknown; argv?: unknown; script?: unknown; op?: unknown; on?: unknown }): GuardScope | null {
  // The Dreamshift Chrome from the phone app (macagent.ts macBrowserOp): sending a site's login out of it and sharing it
  // with the server's agents are the person's data leaving this computer, so they need an approval like a command;
  // its state, its site list and opening it need none.
  if (m.t === 'macbrowser') return m.op === 'send' || (m.op === 'share' && m.on === true) ? 'shell' : null;
  if (m.t === 'action') return typeof m.name === 'string' && FREE_ACTIONS.has(m.name) ? null : 'shell';
  if (m.t === 'run') return 'shell';
  if (m.t === 'spawn') {
    if (typeof m.script === 'string' && m.script) return 'shell';
    const argv = Array.isArray(m.argv) ? m.argv : [];
    return argv[0] === 'claude' ? 'session' : 'tools';
  }
  return null;
}
