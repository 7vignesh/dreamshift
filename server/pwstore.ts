// Dreamshift's own password manager (docs/passwords.md): vaults of logins, cards and notes that live on this server.
// The default way to keep website logins; 1Password, Bitwarden and KeePassXC stay as connected managers
// (pwmanagers.ts), and their vaults can be copied in once or kept in sync.
//
// Every vault has a P-256 key pair. Each secret field of an item (username, password, one-time-code secret, notes, a
// card) is sealed on its own to the vault's PUBLIC key (sealed.ts, ECIES), with an AAD that names the person, the
// vault, the item and the field. So anyone with the public key can write (an import, a new item, a change of one
// field) without being able to read; reading needs the vault's PRIVATE key, which is the vault's "token"
// (`tdv_…`, pwmanagers.ts) and is kept by the vault's level:
//
//   free      the token is in the service-only store (tokenstore.ts), like a free 1Password vault: agents fill at once.
//   approval  the token is only sealed to the person's devices (the phone, the computer, or both) for "release", like
//             an on-request vault: every use needs Face ID / Touch ID, and the server holds it only for the seconds
//             of an approval.
//   never     the token is only sealed to the devices for "keep": agents can never use it; only the person's own
//             devices read it.
//
// Each device is a key holder of its own: a phone alone, a computer alone (Settings › Passwords and keys › Your devices › Computers), or
// both. Linking them (the pairing) gives each device the other's vaults: the phone seals its copies to the computer
// (setMacKey + `setKeepMac`), the computer seals its copies to the phone (`macShareNeeds` + `setKeepPhone`).
//
// Free and approval vaults are website-login vaults of sitelogins.ts (manager "taskdesk"), so login_fill,
// login_otp, login_list, card_fill and every approval work for them exactly as for the other managers; a never vault
// is not one. The phone also gets a "keep" copy of every vault's token, so its own app can read all of them.
//
// Moving down (approval → free, never → anything) needs the token, so only a device can do it; moving up and every
// write work here. Item titles, websites, folders and a card's last 4 digits are stored in the clear (the server
// needs them to match a site and to list them); everything else is sealed.
import fs from 'node:fs';
import path from 'node:path';
import { createECDH, createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { DATA_DIR } from './store.ts';
import { type Sealed, aadFor, isSealed, keyCode as keyCodeOf, open, seal } from './sealed.ts';
import { type Manager, decodeToken, encodeToken, managerFor } from './pwmanagers.ts';
import { type CardMeta, type CardSecrets, type ItemMeta, type ItemSecrets, hostOf, parseTotp, slugOf, totpCode, totpLeft } from './onepass.ts';
import { type MacKey, COMPUTERS_COMPAT_UNTIL, boxFor, byName, computersOf, forgetHeldItem, macKeyOf, onComputerRemoved, phoneKeyOf, withBox, withoutBox, putVault, setPhoneRelease, removeVault as removeLoginVault, renameVault as renameLoginVault, setIndex, tokenHashOf, vaultsOf as loginVaultsOf } from './sitelogins.ts';
import { readLoginToken as readVaultToken } from './tokenstore.ts';
import { setAside } from './setaside.ts';
import type { ImportedItem } from './pwimport.ts';
import { suggestProtected, type SplitSuggestion } from './pwsplit.ts';
import { OWN as KIT_OWN_SERVICES } from '../kit/lib/secrets.mjs';
import { clip } from '../web/imagerefs.ts';

export type Level = 'free' | 'approval' | 'never';
export const LEVELS: Level[] = ['free', 'approval', 'never'];
const RANK: Record<Level, number> = { free: 0, approval: 1, never: 2 };
/** `secret`: a key that programs and agents use (an API key, a token, an OAuth client secret), not typed into a
 *  website: Settings › Passwords and keys › Keys, `taskdesk secret`, server/secrets.ts. Its one sealed field is `value`. */
export type Kind = 'login' | 'card' | 'note' | 'passkey' | 'secret';
export type Field = 'username' | 'password' | 'otp' | 'notes' | 'card' | 'passkey' | 'value';
const FIELDS: Field[] = ['username', 'password', 'otp', 'notes', 'card', 'passkey', 'value'];
const KINDS: Kind[] = ['login', 'card', 'note', 'passkey', 'secret'];
/** The fields a change keeps in the history. */
const SECRET_FIELDS = ['username', 'password', 'otp', 'notes', 'card', 'passkey', 'value'] as const;
/** A secret's name for scripts (`taskdesk secret get NAME`, an env name) and its Keychain-style service. */
export const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,199}$/;
export const SECRET_SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** The service every key of the kit itself has. */
export const DEFAULT_SERVICE = 'taskdesk';
/** The kit's own entries: they stay in the kit's local store (the link to this service, the gateway key). */
export const KIT_OWN: ReadonlySet<string> = new Set(['TASKDESK_KIT_VAULT', 'TASKDESK_KIT_GATEWAY_TOKEN', 'GITHUB_APP_TOKEN']);
/** Services the kit and the app keep for themselves (kit/lib/secrets.mjs OWN: accounts, backups, Chrome cookies, the
 *  vaults' own keys, the Claude logins the app adds, server/accounts.ts LOCAL_TOKENS): never a secret in a vault. */
export const OWN_SERVICES: ReadonlySet<string> = KIT_OWN_SERVICES;
/** A sealed connector's sign-in (connseal.ts): an item in the person's vault that asks, but no key: only Dreamshift
 *  writes it, no program or agent reads, lists, sets or deletes it. */
export const CRED_SERVICE = 'taskdesk-connector';

/** Why a secret may not have this name and service, or null. `own`: Dreamshift itself writes a connector's sign-in.
 *  Every way a secret gets its name runs it (secrets.ts checkName, and putItem for an item from the API), so an item
 *  saved as a password can never pose as one of these. */
export function reservedSecret(name: string, service: string, own = false): string | null {
  if (service === DEFAULT_SERVICE && KIT_OWN.has(name)) return `${name} is the kit's own and stays on its computer.`;
  if (OWN_SERVICES.has(service)) return `${service} is Dreamshift's own and stays on its computer.`;
  if (service === CRED_SERVICE && !own) return `${service} holds connector sign-ins: Dreamshift keeps them (Settings › Connectors).`;
  return null;
}
/** What the server keeps in the clear about a secret (never its value). */
export type SecretMeta = {
  /** The name scripts and agents use: `taskdesk secret get LINEAR_API_KEY`. */
  name: string;
  /** Keychain-style service of the kit (`taskdesk` for every key of the kit itself). */
  service: string;
  /** The last check (one cheap request to the service, kit/lib/secretcheck.mjs). */
  check?: { ok: boolean | null; at: number; detail?: string };
  /** The last read by an agent or a program: when, by whom (kit, a task), never the value. */
  lastUse?: { at: number; by: string; task?: string; taskTitle?: string };
  /** Moved in from an older store (server/secretmigrate.ts): which one. */
  from?: string;
  /** When a new value replaced the one it had: an old copy on the kit's computer is stale (never read, deleted). */
  replaced?: number;
  /** The move found another value for this name in an older store (`from`) than the vaults keep: the person picks
   *  (Settings › Passwords and keys › Keys shows it as needing them); a new value settles it. */
  conflict?: { at: number; from: string };
};

export type StoredItem = {
  id: string;
  kind: Kind;
  title: string;
  /** The websites as given (https://…), and their hosts for the site match. */
  urls: string[];
  hosts: string[];
  folder?: string;
  /** Cards: the last 4 digits and MM/YYYY (not secret; the approval shows them). */
  last4?: string;
  exp?: string;
  /** Where it came from (an import or a connected vault): updating the same item again instead of adding a copy. */
  source?: string;
  /** Per field, keyed hash of what a connected vault last gave: a sync overwrites a field only when it changed there. */
  synced?: Record<string, string>;
  createdAt: number;
  updatedAt: number;
  fields: Partial<Record<Field, Sealed>>;
  /** The values before each change (newest first, at most 10): a change never loses a password, so agents may make one. */
  history?: { at: number; fields: Partial<Record<Field, Sealed>>; /** an agent set these values (login_change) */ agent?: true }[];
  /** An agent set the current values (login_change): when they go into the history, they are the first to drop out. */
  agentSet?: true;
  /** Deleted into the archive (restorable); left out of every list and of the website logins. */
  archivedAt?: number;
  /** A secret's name, service, check and last use (kind `secret`). */
  secret?: SecretMeta;
};
/** A connected vault (1Password, Bitwarden, KeePassXC) copied in; `sync`: copied again every few hours. */
export type SyncFrom = { vault: string; sync: boolean; at?: number; error?: string; count?: number };
export type StoredVault = {
  v: 1;
  slug: string;
  name: string;
  level: Level;
  /** x9.63, base64. */
  publicKey: string;
  createdAt: number;
  /** The token sealed to the phone for "keep" (the phone's own reading; never handed back to the server). */
  keep?: Sealed;
  /** The same, sealed to each computer's logins key (sitelogins.ts MacKey; one box per computer, its `kid` says whose):
   *  that computer's own reading, and what it seals to a newly linked phone. */
  keepComputers?: Sealed[];
  /** Before several computers (12.2026): the one computer's box, read into `keepComputers` until COMPUTERS_COMPAT_UNTIL. */
  keepMac?: Sealed;
  from?: SyncFrom;
  /** Source keys of items moved out to a protected vault: re-imports and syncs skip them without keeping any secrets here. */
  movedSources?: string[];
  items: StoredItem[];
};

const ID = /^[a-z0-9]{26}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_ITEMS = 20_000;

// ---------- devices ----------

const NO_DEVICE = 'A vault that needs your approval opens on your devices: set up the phone app (Settings › Passwords and keys › Your devices › Website logins) or this computer (Settings › Passwords and keys › Your devices › Computers) first.';
/** The computer the phone's linking is about (its last pairing), once it is set up (by itself or added by the phone). */
const computerKey = (person: string) => {
  const m = macKeyOf(person);
  return m?.at ? m : undefined;
};
/** Whether the person has a device that can hold a vault's key (the phone, any computer). */
export const hasDevice = (person: string) => !!phoneKeyOf(person) || computersOf(person).length > 0;
/** A computer's keep copy, only while it is sealed to that computer's key. */
const keepMacOf = (person: string, v: StoredVault, m: MacKey | undefined = computerKey(person)): Sealed | undefined => (m ? boxFor(v.keepComputers, m.publicKey) : undefined);
const keepPhoneOf = (person: string, v: StoredVault): Sealed | undefined => {
  const p = phoneKeyOf(person);
  return p && v.keep && isSealed(v.keep, p.publicKey) ? v.keep : undefined;
};
/** Whether a device the person has now opens the vault, with its keep or its release copy (a new phone does not open
 *  what only the old one held). A free vault opens on the server. */
export function vaultOpens(person: string, v: StoredVault): boolean {
  if (v.level === 'free') return true;
  const phone = phoneKeyOf(person);
  const release = v.level === 'approval' ? loginVaultsOf(person).find((x) => x.slug === v.slug && x.manager === 'taskdesk') : undefined;
  if (keepPhoneOf(person, v) || (phone && isSealed(release?.sealed, phone.publicKey))) return true;
  return computersOf(person).some((m) => keepMacOf(person, v, m) || boxFor(release?.sealedComputers, m.publicKey));
}
/** Before a value goes into a vault: nobody could read it there again, and a move deletes the original. */
function mustOpen(person: string, v: StoredVault) {
  if (!vaultOpens(person, v)) throw new Error(`None of your devices opens ${v.name} any more (the phone or computer it was made with was replaced). Pick another vault or make a new one.`);
}

/** For linking, on the phone's side: the phone's keep copies of the vaults the computer has none of (the phone opens
 *  them with Face ID and seals them to the computer key itself, then sends them with `setKeepMac`). */
export function macKeepNeeds(person: string): Record<string, Sealed> {
  const out: Record<string, Sealed> = {};
  if (!computerKey(person)) return out;
  for (const v of storedVaults(person)) {
    const k = keepPhoneOf(person, v);
    if (k && !keepMacOf(person, v)) out[v.slug] = k;
  }
  return out;
}

/** The phone sealed its copies to the computer key (linking): each must be sealed to that key for "keep". */
export function setKeepMac(person: string, given: unknown): number {
  const m = computerKey(person);
  if (!m || !given || typeof given !== 'object') return 0;
  let n = 0;
  for (const [slug, box] of Object.entries(given as Record<string, unknown>)) {
    const v = SLUG.test(slug) ? read(person, slug) : null;
    if (!v) continue;
    // Sealed to the computer of the phone's pairing, or to another computer of the person's (one box per computer).
    if (!isSealed(box, m.publicKey) && !computersOf(person).some((x) => isSealed(box, x.publicKey))) throw new Error(`The copy of ${v.name} is not sealed to the computer key.`);
    v.keepComputers = withBox(v.keepComputers, box as Sealed);
    write(person, v);
    n++;
  }
  return n;
}

/** For linking, on the computer's side: the vaults the phone has no copy of, with the computer's keep copy (the
 *  computer opens them with Touch ID and seals them to the phone key it trusts, then they come back to `setKeepPhone`).
 *  Only when a phone key is there. */
export function macShareNeeds(person: string, m: MacKey | undefined = computerKey(person)): { slug: string; name: string; level: Level; keepMac: Sealed }[] {
  if (!phoneKeyOf(person) || !m) return [];
  return storedVaults(person).flatMap((v) => {
    const k = keepMacOf(person, v, m);
    return k && !keepPhoneOf(person, v) ? [{ slug: v.slug, name: v.name, level: v.level, keepMac: k }] : [];
  });
}

/** The computer sealed its copies to the phone key (linking): the keep copy, and for an approval vault the release
 *  copy the phone approves with. */
export function setKeepPhone(person: string, given: unknown): number {
  const p = phoneKeyOf(person);
  if (!p || !given || typeof given !== 'object') return 0;
  let n = 0;
  for (const [slug, raw] of Object.entries(given as Record<string, unknown>)) {
    const v = SLUG.test(slug) ? read(person, slug) : null;
    const b = raw as { keep?: unknown; release?: unknown } | null;
    if (!v || !b) continue;
    if (!isSealed(b.keep, p.publicKey)) throw new Error(`The copy of ${v.name} is not sealed to the phone key.`);
    v.keep = b.keep as Sealed;
    write(person, v);
    if (v.level === 'approval' && b.release !== undefined && b.release !== null) {
      if (!isSealed(b.release, p.publicKey)) throw new Error(`The approval copy of ${v.name} is not sealed to the phone key.`);
      setPhoneRelease(person, v.slug, b.release as Sealed);
    }
    n++;
  }
  return n;
}

// ---------- files ----------

let rootOverride: string | null = null;
const root = () => rootOverride ?? path.join(DATA_DIR, 'passwords');
const dirOf = (person: string) => path.join(root(), person || '_single');
const fileOf = (person: string, slug: string) => {
  if (!SLUG.test(slug)) throw new Error('Bad vault id.');
  return path.join(dirOf(person), `${slug}.json`);
};

function read(person: string, slug: string): StoredVault | null {
  try {
    const v = JSON.parse(fs.readFileSync(fileOf(person, slug), 'utf8')) as StoredVault;
    if (!v || v.v !== 1 || !Array.isArray(v.items)) return null;
    migrateKeep(v);
    return v;
  } catch (e) {
    // A file that does not parse is kept aside, never saved over: a `never` vault's key lives only in it.
    if (e instanceof SyntaxError) setAside(fileOf(person, slug), e);
    return null;
  }
}
/** A vault file from before several computers: its one computer box goes into the list (once; not after the day). */
export function migrateKeep(v: StoredVault, now = Date.now()): boolean {
  if (!v.keepMac) return false;
  const box = v.keepMac;
  if (now < COMPUTERS_COMPAT_UNTIL && typeof box.kid === 'string' && !(v.keepComputers ?? []).some((b) => b.kid === box.kid)) (v.keepComputers ??= []).push(box);
  delete v.keepMac;
  return true;
}
// A removed computer's keep copies go with it; the other devices keep theirs.
onComputerRemoved((person, publicKey) => {
  for (const v of storedVaults(person)) {
    if (!v.keepComputers?.some((b) => b.kid === keyCodeOf(publicKey))) continue;
    const rest = withoutBox(v.keepComputers, publicKey);
    if (rest) v.keepComputers = rest;
    else delete v.keepComputers;
    write(person, v);
  }
});
function write(person: string, v: StoredVault) {
  fs.mkdirSync(dirOf(person), { recursive: true, mode: 0o700 });
  const f = fileOf(person, v.slug);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
  fs.renameSync(tmp, f);
}
function mustRead(person: string, slug: unknown): StoredVault {
  const v = typeof slug === 'string' && SLUG.test(slug) ? read(person, slug) : null;
  if (!v) throw new Error('No such vault.');
  return v;
}
export function storedVaults(person: string): StoredVault[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dirOf(person)).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names.map((n) => read(person, n.slice(0, -5))).filter((v): v is StoredVault => !!v).sort((a, b) => a.createdAt - b.createdAt);
}

// ---------- keys and fields ----------

const newId = () => {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 26; i++) s += abc[randomInt(abc.length)];
  return s;
};
const publicOf = (priv: Buffer) => {
  const e = createECDH('prime256v1');
  e.setPrivateKey(priv);
  return e.getPublicKey().toString('base64');
};
/** A P-256 private key as 32 bytes: node's getPrivateKey() drops leading zero bytes (about 1 key in 256 has 31). */
const key32 = (priv: Buffer) => (priv.length >= 28 && priv.length < 32 ? Buffer.concat([Buffer.alloc(32 - priv.length), priv]) : priv);
const tokenOf = (person: string, slug: string, priv: Buffer) => encodeToken('taskdesk', { p: person, v: slug, k: key32(priv).toString('base64url') });

/** The person, vault and private key in a vault token, checked against the vault's public key. */
function keyOfToken(token: string): { person: string; vault: StoredVault; priv: Buffer } {
  const c = decodeToken(token.trim(), 'taskdesk');
  if (!c || typeof c.p !== 'string' || typeof c.v !== 'string' || typeof c.k !== 'string') throw new Error('Not a Dreamshift vault token.');
  // Tokens made before the padding may hold 31 bytes.
  const priv = key32(Buffer.from(c.k, 'base64url'));
  const vault = c.p && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(c.p) ? null : SLUG.test(c.v) ? read(c.p, c.v) : null;
  if (!vault || priv.length !== 32) throw new Error('No such vault.');
  let pub = '';
  try {
    pub = publicOf(priv);
  } catch {
    /* not a key */
  }
  if (pub !== vault.publicKey) throw new Error('This key does not open the vault.');
  return { person: c.p, vault, priv };
}

/** The AAD of one sealed field: no field may hold a line break (two different tuples could give the same text). */
export function fieldAad(person: string, vault: string, item: string, field: Field): Buffer {
  for (const f of [person, vault, item]) if (/[\r\n]/.test(f)) throw new Error('A line break in a field name.');
  return Buffer.from(`taskdesk-pw/v1\n${person}\n${vault}\n${item}\n${field}`, 'utf8');
}
const sealField = (person: string, v: StoredVault, id: string, f: Field, plain: string) => seal(v.publicKey, plain, fieldAad(person, v.slug, id, f));
function openField(person: string, v: StoredVault, priv: Buffer, it: StoredItem, f: Field): string | undefined {
  const s = it.fields[f];
  if (!s) return undefined;
  return open(priv, v.publicKey, s, fieldAad(person, v.slug, it.id, f));
}

// ---------- items ----------

export type ItemInput = { /** the change is an agent's (login_change), set only by agentChange */ agent?: boolean; kind?: unknown; title?: unknown; urls?: unknown; folder?: unknown; username?: unknown; password?: unknown; otp?: unknown; notes?: unknown; card?: unknown; passkey?: unknown; value?: unknown; secret?: unknown };
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);
/** An Android app's login (`androidapp://<package>`, how Bitwarden, 1Password, Google and the phone app store them):
 *  kept in `urls` so the phone fills that app, never a host (agents and login_fill match hosts only). */
export const appUrl = (u: string): string | null => {
  const m = /^androidapp:\/\/([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/?$/i.exec(u.trim());
  return m ? `androidapp://${m[1]}` : null;
};
const cleanUrls = (v: unknown): string[] => [...new Set((Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,]+/) : []).filter((u): u is string => typeof u === 'string').map((u) => appUrl(u) ?? u.trim()).filter((u) => u && (hostOf(u) || appUrl(u))))].slice(0, 10).map((u) => u.slice(0, 500));
const digits = (s: unknown) => (typeof s === 'string' ? s.replace(/\D/g, '') : '');

type Card = { name?: string; number: string; expMonth?: string; expYear?: string; cvc?: string; zip?: string };
function cleanCard(v: unknown): Card | null {
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  const number = digits(c.number);
  if (number.length < 12 || number.length > 19) throw new Error('A card number has 12 to 19 digits.');
  const m = digits(c.expMonth).padStart(2, '0');
  let y = digits(c.expYear);
  if (y.length === 2) y = `20${y}`;
  return { number, ...(str(c.name, 100) ? { name: str(c.name, 100) } : {}), ...(m !== '00' && +m <= 12 ? { expMonth: m } : {}), ...(y.length === 4 ? { expYear: y } : {}), ...(digits(c.cvc) ? { cvc: digits(c.cvc).slice(0, 4) } : {}), ...(str(c.zip, 20) ? { zip: str(c.zip, 20) } : {}) };
}

/**
 * A passkey (WebAuthn, docs/passwords.md "Passkeys"): one sealed `passkey` field with this JSON, made on a phone
 * (ios Passkeys.swift, android vault/Passkeys.kt) and never opened by the server or an agent. ES256 only; the sign
 * count stays 0 (like iCloud Keychain and Google Password Manager: a synced passkey has no counter a site could use).
 * The item's website is the relying party (`https://<rpId>`), its `username` field the account's name.
 */
export type Passkey = { v: 1; rpId: string; credentialId: string; userHandle: string; userName: string; userDisplayName?: string; key: string; alg: -7; createdAt: number };
const B64URL = /^[A-Za-z0-9_-]+$/;
const RPID = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** A passkey's JSON checked (the plain one; what the phones seal looks the same). */
export function cleanPasskey(v: unknown): Passkey {
  const o = (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown> | null;
  if (!o || typeof o !== 'object') throw new Error('A passkey is a JSON object.');
  const b = (k: string, min: number, max: number) => {
    const x = o[k];
    if (typeof x !== 'string' || !B64URL.test(x) || x.length < min || x.length > max) throw new Error(`passkey.${k} must be base64url.`);
    return x;
  };
  const rpId = typeof o.rpId === 'string' ? o.rpId.toLowerCase() : '';
  if (!RPID.test(rpId)) throw new Error('passkey.rpId must be a domain.');
  if (o.alg !== -7) throw new Error('Only ES256 passkeys (alg -7).');
  const key = b('key', 43, 43);
  if (Buffer.from(key, 'base64url').length !== 32) throw new Error('passkey.key must be a 32-byte P-256 key.');
  const userName = typeof o.userName === 'string' ? clip(o.userName, 200) : '';
  const display = typeof o.userDisplayName === 'string' && o.userDisplayName ? clip(o.userDisplayName, 200) : undefined;
  return { v: 1, rpId, credentialId: b('credentialId', 16, 1366), userHandle: b('userHandle', 1, 86), userName, ...(display ? { userDisplayName: display } : {}), key, alg: -7, createdAt: typeof o.createdAt === 'number' ? o.createdAt : Date.now() };
}

/** A secret's metadata as given (name, service; a check or a use only from Dreamshift itself), merged into what it had. */
function cleanSecretMeta(v: unknown, had?: SecretMeta, own = false): SecretMeta {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name.trim() : had?.name;
  const service = typeof o.service === 'string' && o.service.trim() ? o.service.trim() : (had?.service ?? DEFAULT_SERVICE);
  if (!name || !SECRET_NAME.test(name)) throw new Error('A secret\'s name has letters, digits and . _ @ - only (like LINEAR_API_KEY).');
  if (!SECRET_SERVICE.test(service)) throw new Error('Not a service name.');
  const reserved = reservedSecret(name, service, own);
  if (reserved) throw new Error(reserved);
  const out: SecretMeta = { ...had, name, service };
  if (typeof o.from === 'string') out.from = o.from.slice(0, 60);
  return out;
}

/** Adds an item, or changes the given parts of one (`id`). A secret field set to "" is removed; one left out stays. */
export function putItem(person: string, slug: unknown, input: ItemInput & { id?: unknown }, source?: string, now = Date.now(), own = false): StoredItem {
  const v = mustRead(person, slug);
  const it = applyItem(person, v, input, source, now, undefined, own);
  write(person, v);
  publishIndex(person, v);
  return it;
}

/** At most 10 versions, newest first. Values an agent set drop out first (oldest first), so any number of agent
 *  changes never push out a value the person set, nor the original. Pure, for tests. */
export function trimHistory<T extends { agent?: true }>(all: T[], max = 10): T[] {
  if (max <= 0) return [];
  const out = [...all];
  // Agent-set values drop out first (oldest first), never the original (the oldest entry, at the end).
  for (let i = out.length - 1; out.length > max && i >= 0; i--) if (i < out.length - 1 && out[i].agent) out.splice(i, 1);
  if (out.length <= max) return out;
  // Only the person's own values remain: keep the newest max-1 and the original.
  return [...out.slice(0, max - 1), out[out.length - 1]];
}

function applyItem(person: string, v: StoredVault, input: ItemInput & { id?: unknown }, source: string | undefined, now: number, newIdGiven?: string, own = false): StoredItem {
  const had = typeof input.id === 'string' ? v.items.find((i) => i.id === input.id) : source ? v.items.find((i) => i.source === source) : undefined;
  if (typeof input.id === 'string' && !had) throw new Error('No such item.');
  if (!had || SECRET_FIELDS.some((f) => input[f] !== undefined && input[f] !== null)) mustOpen(person, v);
  if (!had && v.items.length >= MAX_ITEMS) throw new Error(`A vault holds at most ${MAX_ITEMS} items.`);
  const kind: Kind = KINDS.includes(input.kind as Kind) ? (input.kind as Kind) : had ? had.kind : 'login';
  const it: StoredItem = had ?? { id: newIdGiven ?? newId(), kind, title: '', urls: [], hosts: [], createdAt: now, updatedAt: now, fields: {} };
  it.kind = kind;
  if (input.urls !== undefined) {
    const before = [...it.hosts].sort().join(' ');
    it.urls = cleanUrls(input.urls);
    it.hosts = [...new Set(it.urls.map((u) => hostOf(u)).filter((h): h is string => !!h))];
    // Other websites: an approval's copy of the item was for the old ones, so it goes (the next fill asks again).
    if (had && [...it.hosts].sort().join(' ') !== before) forgetHeldItem(person, v.slug, it.id);
  }
  if (input.folder !== undefined) {
    const f = str(input.folder, 100)?.trim();
    if (f) it.folder = f;
    else delete it.folder;
  }
  const title = str(input.title, 120)?.trim();
  if (title) it.title = title;
  // The old values go into the history before a secret changes.
  if (had && Object.keys(had.fields).length && SECRET_FIELDS.some((f) => input[f] !== undefined && input[f] !== null)) {
    const all = [{ at: now, fields: { ...had.fields }, ...(had.agentSet ? { agent: true as const } : {}) }, ...(it.history ?? [])];
    it.history = trimHistory(all);
  }
  const secret = SECRET_FIELDS.some((f) => input[f] !== undefined && input[f] !== null);
  if (secret) {
    if (input.agent === true) it.agentSet = true;
    else delete it.agentSet;
    forgetHeldItem(person, v.slug, it.id);
  }
  for (const f of ['username', 'password', 'otp', 'notes'] as const) {
    const val = input[f];
    if (val === undefined || val === null) continue;
    if (typeof val !== 'string') throw new Error(`${f} must be text.`);
    const max = f === 'notes' ? 10_000 : 2_000;
    if (val === '') delete it.fields[f];
    else it.fields[f] = sealField(person, v, it.id, f, val.slice(0, max));
  }
  if (input.card !== undefined) {
    const c = input.card === null || input.card === '' ? null : cleanCard(input.card);
    if (c) {
      it.fields.card = sealField(person, v, it.id, 'card', JSON.stringify(c));
      it.last4 = c.number.slice(-4);
      if (c.expMonth && c.expYear) it.exp = `${c.expMonth}/${c.expYear}`;
      else delete it.exp;
    } else {
      delete it.fields.card;
      delete it.last4;
      delete it.exp;
    }
  }
  if (input.value !== undefined && input.value !== null) {
    if (typeof input.value !== 'string') throw new Error('value must be text.');
    // A connector's sign-in (secrets.ts CRED_SERVICE: a token cache) may be larger than a key.
    const max = ((input.secret as { service?: unknown } | null | undefined) ?? it.secret)?.service === CRED_SERVICE ? 256 : 64;
    if (input.value.length > max * 1024 || input.value.includes('\0')) throw new Error('That is not a key.');
    if (input.value === '') delete it.fields.value;
    else it.fields.value = sealField(person, v, it.id, 'value', input.value);
  }
  if (input.secret !== undefined && input.secret !== null) it.secret = cleanSecretMeta(input.secret, it.secret, own);
  if (it.kind === 'secret' && !it.secret) throw new Error('A secret needs a name (like LINEAR_API_KEY).');
  if (input.passkey !== undefined && input.passkey !== null) {
    if (input.passkey === '') delete it.fields.passkey;
    else {
      const pk = cleanPasskey(input.passkey);
      it.fields.passkey = sealField(person, v, it.id, 'passkey', JSON.stringify(pk));
      if (!it.urls.length) {
        it.urls = [`https://${pk.rpId}`];
        it.hosts = [pk.rpId];
      }
    }
  }
  if (!it.title && it.secret) it.title = it.secret.name;
  if (!it.title) it.title = it.hosts[0] ?? (typeof input.username === 'string' && input.username.trim() ? input.username.trim().slice(0, 120) : 'Untitled');
  if (source) it.source = source;
  it.updatedAt = now;
  if (!had) v.items.push(it);
  return it;
}

/** The phone's own change (ios PasswordVaults.swift): it sealed the secret fields itself to the vault's public key
 *  (`fieldAad`), so a vault's secrets never pass the server in the clear, also for "never" vaults. `fields`: a sealed
 *  box sets a field, null removes it, a field left out stays. The rest (title, websites, folder) as in `putItem`. */
export function putSealedItem(person: string, slug: unknown, input: { id?: unknown; kind?: unknown; title?: unknown; urls?: unknown; folder?: unknown; last4?: unknown; exp?: unknown; fields?: unknown }, now = Date.now()): StoredItem {
  const v = mustRead(person, slug);
  const fields = (input.fields && typeof input.fields === 'object' ? input.fields : {}) as Record<string, unknown>;
  for (const [f, s] of Object.entries(fields)) {
    if (!FIELDS.includes(f as Field)) throw new Error(`Unknown field ${f}.`);
    if (s !== null && !isSealed(s, v.publicKey)) throw new Error(`${f} is not sealed to this vault.`);
  }
  // The item's id is in every field's AAD: a new item's id comes from the phone, which sealed with it.
  if (typeof input.id === 'string' && !ID.test(input.id)) throw new Error('Bad item id.');
  const known = typeof input.id === 'string' && v.items.some((i) => i.id === input.id);
  // A new value for an item already there: its fields reach `applyItem` sealed, so it checks only a new item.
  if (known && Object.values(fields).some((s) => s !== null)) mustOpen(person, v);
  const it = applyItem(person, v, { kind: input.kind, title: input.title, urls: input.urls, folder: input.folder, ...(known ? { id: input.id } : {}) }, undefined, now, typeof input.id === 'string' && !known ? input.id : undefined);
  const changes = Object.keys(fields).length > 0;
  if (known && changes && Object.keys(it.fields).length) {
    it.history = trimHistory([{ at: now, fields: { ...it.fields }, ...(it.agentSet ? { agent: true as const } : {}) }, ...(it.history ?? [])]);
  }
  if (changes) {
    delete it.agentSet;
    forgetHeldItem(person, v.slug, it.id);
  }
  for (const [f, s] of Object.entries(fields)) {
    if (s === null) delete it.fields[f as Field];
    else it.fields[f as Field] = s as Sealed;
  }
  if (it.kind === 'card') {
    const l4 = digits(input.last4);
    if (l4.length === 4) it.last4 = l4;
    if (typeof input.exp === 'string' && /^\d{2}\/\d{4}$/.test(input.exp)) it.exp = input.exp;
    if (fields.card === null) {
      delete it.last4;
      delete it.exp;
    }
  }
  write(person, v);
  publishIndex(person, v);
  return it;
}

/** Everything the phone needs to read and change the vaults itself: the sealed fields and its own "keep" copy of each
 *  vault's key (never the key itself). The history stays on the server. */
/**
 * A connector's sign-in sealed on a device (connseal.ts, docs/security-model.md "Connector sign-ins: the device mints
 * the access token"): written as it came, in place of the item's value (or as a new item with the id the device sealed
 * it with), without history: a rotated refresh token's predecessor is never kept. Bigger than a typed secret (a
 * Microsoft token cache), so not through `putSealedItem`.
 */
export function putSealedSignin(person: string, slug: string, input: { id: string; title: string; name: string; service: string; box: Sealed }, now = Date.now()): StoredItem {
  const v = mustRead(person, slug);
  if (!ID.test(input.id)) throw new Error('Bad item id.');
  const s = input.box;
  if (!s || s.v !== 2 || typeof s.epk !== 'string' || typeof s.box !== 'string' || s.box.length > 400_000 || s.kid !== keyCodeOf(v.publicKey)) throw new Error('The sign-in is not sealed to this vault.');
  let it = v.items.find((i) => i.id === input.id);
  if (!it) {
    it = { id: input.id, kind: 'secret', title: input.title.slice(0, 200), urls: [], hosts: [], createdAt: now, updatedAt: now, fields: {}, secret: { name: input.name, service: input.service } };
    v.items.push(it);
  }
  it.fields = { value: { v: 2, epk: s.epk, box: s.box, kid: s.kid } };
  delete it.history;
  delete it.archivedAt;
  it.updatedAt = now;
  write(person, v);
  return it;
}

/** A new item id (the device seals a sign-in that moves to another vault with it, `moveTo`). */
export const newItemId = (): string => newId();

export function phoneVaultsOf(person: string) {
  return storedVaults(person).map((v) => ({
    slug: v.slug,
    name: v.name,
    level: v.level,
    publicKey: v.publicKey,
    keep: v.keep ?? null,
    from: v.from ?? null,
    // Secrets (kind `secret`) stay off the phones for now: their apps list and edit website items only, and a phone
    // that does not know the kind must never turn one into a login. Settings › Passwords and keys › Keys on the web has them.
    items: v.items.filter((i) => i.kind !== 'secret').map((i) => ({ id: i.id, kind: i.kind, title: i.title, urls: i.urls, hosts: i.hosts, folder: i.folder ?? null, last4: i.last4 ?? null, exp: i.exp ?? null, updatedAt: i.updatedAt, archived: !!i.archivedAt, versions: i.history?.length ?? 0, fields: i.fields })),
  }));
}

/** Deletes an item: into the archive (restorable), or for good with `archive: false`. */
export function deleteItem(person: string, slug: unknown, id: unknown, archive = true): boolean {
  const v = mustRead(person, slug);
  const it = v.items.find((i) => i.id === id);
  if (!it) return false;
  if (archive) it.archivedAt = Date.now();
  else v.items = v.items.filter((i) => i !== it);
  write(person, v);
  forgetHeldItem(person, v.slug, it.id);
  publishIndex(person, v);
  return true;
}

/** What the person sees of an item without opening it (no secrets). `user`: a free vault's username. */
export function restoreItem(person: string, slug: unknown, id: unknown): boolean {
  const v = mustRead(person, slug);
  const it = v.items.find((i) => i.id === id && i.archivedAt);
  if (!it) return false;
  delete it.archivedAt;
  write(person, v);
  publishIndex(person, v);
  return true;
}

export function itemView(it: StoredItem, user?: string) {
  return { id: it.id, archived: !!it.archivedAt, versions: it.history?.length ?? 0, kind: it.kind, title: it.title, urls: it.urls, hosts: it.hosts, folder: it.folder ?? null, last4: it.last4 ?? null, exp: it.exp ?? null, has: FIELDS.filter((f) => it.fields[f]), updatedAt: it.updatedAt, ...(user !== undefined ? { user } : {}) };
}

/** An item's secrets: only for the person themself, only with the vault's token (a free vault, or one handed over). */
export function revealItem(person: string, slug: unknown, id: unknown, token?: string): { username?: string; password?: string; otp?: string; notes?: string; card?: Card; passkey?: Passkey; value?: string } {
  const v = mustRead(person, slug);
  const priv = privOf(person, v, token);
  const it = v.items.find((i) => i.id === id);
  if (!it) throw new Error('No such item.');
  const out: Record<string, unknown> = {};
  for (const f of FIELDS) {
    const s = openField(person, v, priv, it, f);
    if (s !== undefined) out[f] = f === 'card' || f === 'passkey' ? JSON.parse(s) : s;
  }
  return out as ReturnType<typeof revealItem>;
}

/** The current one-time code of a login with a code secret (never the secret itself): the code, the seconds it is still
 *  valid and the period, so the app counts down and asks again when it runs out. Same rules as revealItem. */
export function itemCode(person: string, slug: unknown, id: unknown, now = Date.now(), token?: string): { code: string; left: number; period: number } {
  const otp = revealItem(person, slug, id, token).otp;
  if (!otp) throw new Error('This item has no one-time code.');
  const t = parseTotp(otp);
  return { code: totpCode(t, now), left: totpLeft(t, now), period: t.period };
}

/** The private key of a vault: from the token given, else (free vaults) the service-only store. */
function privOf(person: string, v: StoredVault, token?: string): Buffer {
  const t = token ?? (v.level === 'free' ? readVaultToken(person, v.slug) : null);
  if (!t) throw new Error(v.level === 'free' ? 'The key of this vault is missing on the server.' : `${v.name} only opens on your phone or computer (Face ID / Touch ID).`);
  const k = keyOfToken(t);
  if (k.person !== person || k.vault.slug !== v.slug) throw new Error('This key belongs to another vault.');
  return k.priv;
}

/** Moves (or copies) an item into another vault: it is read with the source's key, so only out of a free vault here.
 *  The same way as moveItems, so a moved item is remembered and a re-import or sync does not bring it back. */
export function moveItem(person: string, from: unknown, id: unknown, to: unknown, copy = false): StoredItem {
  const src = mustRead(person, from);
  const dst = mustRead(person, to);
  if (src.slug === dst.slug) throw new Error('That is the same vault.');
  const it = src.items.find((i) => i.id === id);
  if (!it) throw new Error('No such item.');
  return transferItems(person, src, dst, [it], copy)[0];
}

function parseMoveIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length === 0) throw new Error('Pick at least one item to move.');
  const unique = [...new Set(ids.filter((x): x is string => typeof x === 'string' && x.length > 0))].slice(0, 5000);
  if (unique.length === 0) throw new Error('Pick at least one item to move.');
  return unique;
}

/** Checks that a batch move out of `from` with `ids` is valid before any destination vault is created. */
export function checkMoveItems(person: string, from: unknown, ids: unknown): void {
  const src = mustRead(person, from);
  parseMoveIds(ids);
  privOf(person, src);
}

/** Moves many items out of a free vault into another vault in one write per vault (guided split after import, #927).
 *  Writes destination first, then removes the moved items from the source vault (leaving no server-readable copy) and
 *  records only their opaque source keys in `movedSources`, so re-importing the same export or syncing a connected
 *  vault skips them instead of adding them back to the free vault. */
export function moveItems(person: string, from: unknown, ids: unknown, to: unknown): { moved: number; missing: number } {
  const src = mustRead(person, from);
  const dst = mustRead(person, to);
  if (src.slug === dst.slug) throw new Error('That is the same vault.');
  const unique = parseMoveIds(ids);
  privOf(person, src);
  const picked: StoredItem[] = [];
  for (const id of unique) {
    const it = src.items.find((i) => i.id === id && !i.archivedAt);
    if (it) picked.push(it);
  }
  const made = transferItems(person, src, dst, picked);
  return { moved: made.length, missing: unique.length - made.length };
}

/** The one way items leave a vault (moveItem, moveItems): each is read with the source's key and written into `dst`
 *  with its history; unless `copy`, it then goes from the source and its source key goes into `movedSources`. */
function transferItems(person: string, src: StoredVault, dst: StoredVault, items: StoredItem[], copy = false): StoredItem[] {
  if (items.length === 0) return [];
  const priv = privOf(person, src);
  const movedIds = new Set<string>();
  const movedSrc = new Set(src.movedSources ?? []);
  const out: StoredItem[] = [];
  const now = Date.now();
  for (const it of items) {
    const s: Record<string, unknown> = {};
    for (const f of FIELDS) {
      const val = openField(person, src, priv, it, f);
      if (val !== undefined) s[f] = f === 'card' || f === 'passkey' ? JSON.parse(val) : val;
    }
    const made = applyItem(
      person,
      dst,
      {
        kind: it.kind,
        title: it.title,
        urls: it.urls.length ? it.urls : undefined,
        folder: it.folder,
        username: s.username,
        password: s.password,
        otp: s.otp,
        notes: s.notes,
        card: s.card,
        passkey: s.passkey,
        value: s.value,
        ...(it.secret ? { secret: it.secret } : {}),
      },
      it.source,
      now,
    );
    if (it.history?.length) {
      const history: NonNullable<StoredItem['history']> = [];
      for (const h of it.history) {
        const fields: Partial<Record<Field, Sealed>> = {};
        for (const f of FIELDS) {
          const box = h.fields[f];
          if (!box) continue;
          const plain = open(priv, src.publicKey, box, fieldAad(person, src.slug, it.id, f));
          fields[f] = sealField(person, dst, made.id, f, plain);
        }
        if (Object.keys(fields).length) history.push({ at: h.at, fields, ...(h.agent ? { agent: true as const } : {}) });
      }
      if (history.length) made.history = trimHistory([...(made.history ?? []), ...history]);
    }
    if (it.agentSet) made.agentSet = true;
    if (it.source) movedSrc.add(it.source);
    movedIds.add(it.id);
    out.push(made);
  }
  write(person, dst);
  publishIndex(person, dst);
  if (copy) return out;
  src.items = src.items.filter((it) => !movedIds.has(it.id));
  if (movedSrc.size > 0) src.movedSources = [...movedSrc].slice(-10_000);
  write(person, src);
  for (const id of movedIds) forgetHeldItem(person, src.slug, id);
  // Both vaults are already durably updated: a derived site-logins index write failure must not abort the move
  // or trigger caller rollback (which would delete a newly created destination vault after src lost the items).
  try {
    publishIndex(person, src);
  } catch (e) {
    console.error(`[passwords] ${person}: could not refresh source vault index after move: ${String(e)}`);
  }
  return out;
}

/** Banking, shopping, and card items currently in a free vault that could be moved to a protected vault (#927). */
export function splitSuggestionsOf(person: string, slug: unknown): SplitSuggestion[] {
  const v = mustRead(person, slug);
  if (v.level !== 'free') return [];
  return suggestProtected(v.items.filter((i) => !i.archivedAt));
}

// ---------- vaults ----------

export function createVault(person: string, input: { name: unknown; level: unknown }, now = Date.now()): StoredVault {
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 100) throw new Error('A vault name is needed.');
  if (!LEVELS.includes(input.level as Level)) throw new Error('level must be "free", "approval" or "never".');
  const level = input.level as Level;
  const base = slugOf(name);
  if (!SLUG.test(base)) throw new Error('Bad vault name.');
  const named = storedVaults(person).find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (named) throw new Error(`There is a vault called ${named.name} already.`);
  // One name space with the connected vaults: a website-login vault of another manager may not be overwritten.
  const other = loginVaultsOf(person).find((x) => x.slug === base || x.name.toLowerCase() === name.toLowerCase());
  if (other && other.manager !== 'taskdesk') throw new Error(`${other.name} is a connected vault already: pick another name.`);
  // A renamed vault keeps its slug (renameVault): a new vault with that old name gets the next free one.
  let slug = base;
  for (let i = 2; read(person, slug) || loginVaultsOf(person).some((x) => x.slug === slug); i++) slug = `${base.slice(0, 36)}-${i}`;
  if (level !== 'free' && !hasDevice(person)) throw new Error(NO_DEVICE);
  const e = createECDH('prime256v1');
  e.generateKeys();
  const priv = e.getPrivateKey();
  const v: StoredVault = { v: 1, slug, name, level, publicKey: e.getPublicKey().toString('base64'), createdAt: now, items: [] };
  write(person, v);
  try {
    publish(person, v, tokenOf(person, slug, priv));
  } catch (err) {
    fs.rmSync(fileOf(person, slug), { force: true });
    throw err;
  }
  return read(person, slug)!;
}

/** Puts a vault's token where its level says (see the top) and its list into the website logins. */
function publish(person: string, v: StoredVault, token: string) {
  const had = loginVaultsOf(person).find((x) => x.slug === v.slug);
  // Never remove a vault of another password manager that has the same slug (it would lose its setup and token).
  // Checked before anything is written.
  if (had && had.manager !== 'taskdesk') throw new Error(`A vault "${had.name}" from another password manager uses the same name; rename one of them.`);
  const phone = phoneKeyOf(person);
  const computers = computersOf(person);
  v.keep = phone ? seal(phone.publicKey, token, aadFor('keep', person, v.slug)) : undefined;
  // Every computer set up gets its own copy (each opens it alone).
  v.keepComputers = computers.length ? computers.map((m) => seal(m.publicKey, token, aadFor('keep', person, v.slug))) : undefined;
  delete v.keepMac;
  write(person, v);
  const tier = v.level === 'free' ? 'free' : v.level === 'approval' ? 'request' : null;
  if (had && had.tier !== tier) removeLoginVault(person, v.slug);
  if (!tier) return;
  const index = indexOf(person, v, v.level === 'free' ? keyOfToken(token).priv : null);
  const cards = cardsOf(v);
  // The slug stays the vault's id after a rename (renameVault): never the slug of its name now.
  if (tier === 'free') putVault(person, { slug: v.slug, name: v.name, account: 'Taskdesk', tier, manager: 'taskdesk', token, index, cards });
  else {
    putVault(person, {
      slug: v.slug,
      name: v.name,
      account: 'Taskdesk',
      tier,
      manager: 'taskdesk',
      ...(phone ? { sealed: seal(phone.publicKey, token, aadFor('release', person, v.slug)) } : {}),
      ...(computers.length ? { sealedMac: computers.map((m) => seal(m.publicKey, token, aadFor('release', person, v.slug))) } : {}),
      tokenHash: tokenHashOf(token),
      index,
      cards,
    });
  }
}

/** The website-login list of a vault (no secrets; a free vault's usernames as a hint). */
function indexOf(person: string, v: StoredVault, priv: Buffer | null): ItemMeta[] {
  return live(v)
    .filter((i) => i.kind === 'login' && i.hosts.length)
    .map((i) => {
      const user = priv ? openField(person, v, priv, i, 'username') : undefined;
      const fill = i.fields.username || i.fields.password || i.fields.otp;
      return { id: i.id, title: i.title, hosts: i.hosts, ...(user ? { user } : {}), ...(fill ? {} : { fill: false as const }) };
    });
}
const live = (v: StoredVault) => v.items.filter((i) => !i.archivedAt);
const cardsOf = (v: StoredVault): CardMeta[] => live(v).filter((i) => i.kind === 'card' && i.last4).map((i) => ({ id: i.id, title: i.title, last4: i.last4!, ...(i.exp ? { exp: i.exp } : {}) }));

/** The website logins learn the new list (after every write). */
function publishIndex(person: string, v: StoredVault) {
  if (v.level === 'never' || !loginVaultsOf(person).some((x) => x.slug === v.slug && x.manager === 'taskdesk')) return;
  const priv = v.level === 'free' ? (() => {
    const t = readVaultToken(person, v.slug);
    return t ? keyOfToken(t).priv : null;
  })() : null;
  setIndex(person, { slug: v.slug, name: v.name, index: indexOf(person, v, priv), cards: cardsOf(v) });
}

/** A new level. Up (free → approval → never) works here; down needs the vault's key, so only with a token the phone
 *  handed over (`token`). */
export function setLevel(person: string, slug: unknown, level: unknown, token?: string): StoredVault {
  const v = mustRead(person, slug);
  if (!LEVELS.includes(level as Level)) throw new Error('level must be "free", "approval" or "never".');
  const to = level as Level;
  if (to === v.level) return v;
  if (to !== 'free' && !hasDevice(person)) throw new Error(NO_DEVICE);
  const t = token ?? (v.level === 'free' ? readVaultToken(person, v.slug) : null);
  if (!t) {
    if (RANK[to] < RANK[v.level]) throw new Error(`Only your phone can make ${v.name} less protected (your devices hold the key).`);
    // approval → never: the key is not on the server; dropping the release boxes is all it takes.
    v.level = to;
    write(person, v);
    if (loginVaultsOf(person).some((x) => x.slug === v.slug && x.manager === 'taskdesk')) removeLoginVault(person, v.slug);
    return v;
  }
  const k = keyOfToken(t);
  if (k.person !== person || k.vault.slug !== v.slug) throw new Error('This key belongs to another vault.');
  v.level = to;
  publish(person, v, t);
  return read(person, v.slug)!;
}

/** A new name. The slug stays: it is the vault's id everywhere (the sealed fields' AAD, the tokens, the website
 *  logins, login_fill/login_change, the phones), so nothing has to be sealed again and agents keep using it. */
export function renameVault(person: string, slug: unknown, name: unknown): StoredVault {
  const v = mustRead(person, slug);
  const n = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!n || n.length > 100) throw new Error('A vault name is needed (at most 100 characters).');
  if (n === v.name) return v;
  const same = (x: { slug: string; name: string }) => x.slug !== v.slug && x.name.toLowerCase() === n.toLowerCase();
  const clash = storedVaults(person).find(same) ?? loginVaultsOf(person).find(same);
  if (clash) throw new Error(`There is a vault called ${clash.name} already.`);
  v.name = n;
  write(person, v);
  renameLoginVault(person, v.slug, n);
  return v;
}

export function deleteVault(person: string, slug: unknown): boolean {
  const v = mustRead(person, slug);
  if (loginVaultsOf(person).some((x) => x.slug === v.slug && x.manager === 'taskdesk')) removeLoginVault(person, v.slug);
  fs.rmSync(fileOf(person, v.slug), { force: true });
  return true;
}

/** The phone got a new key (a new phone, a reinstall): the keep copies of the free vaults follow (others need the old
 *  phone or stay unreadable there; the server cannot open them). */
export function resealForPhone(person: string): number {
  let n = 0;
  for (const v of storedVaults(person)) {
    if (v.level !== 'free') continue;
    const t = readVaultToken(person, v.slug);
    if (!t) continue;
    try {
      publish(person, v, t);
      n++;
    } catch (e) {
      console.error(`[passwords] ${person || 'single'}: ${v.slug} not resealed: ${(e as Error).message}`);
    }
  }
  return n;
}

// ---------- overview ----------

export function overviewOf(person: string) {
  return storedVaults(person).map((v) => ({
    slug: v.slug,
    name: v.name,
    level: v.level,
    logins: live(v).filter((i) => i.kind === 'login').length,
    cards: live(v).filter((i) => i.kind === 'card').length,
    notes: live(v).filter((i) => i.kind === 'note').length,
    passkeys: live(v).filter((i) => i.kind === 'passkey').length,
    secrets: live(v).filter((i) => i.kind === 'secret').length,
    archived: v.items.length - live(v).length,
    onPhone: !!keepPhoneOf(person, v),
    onComputer: computersOf(person).some((m) => !!keepMacOf(person, v, m)),
    // Which computers hold it (their key codes): Your devices counts what only one computer holds.
    onComputers: computersOf(person).filter((m) => !!keepMacOf(person, v, m)).map((m) => keyCodeOf(m.publicKey)),
    from: v.from ?? null,
    createdAt: v.createdAt,
  }));
}

export function itemsOf(person: string, slug: unknown) {
  const v = mustRead(person, slug);
  let priv: Buffer | null = null;
  if (v.level === 'free') {
    const t = readVaultToken(person, v.slug);
    priv = t ? keyOfToken(t).priv : null;
  }
  // Secrets have a page of their own (Settings › Passwords and keys › Keys, server/secrets.ts).
  return v.items.filter((i) => i.kind !== 'secret').map((i) => itemView(i, priv ? (openField(person, v, priv, i, 'username') ?? '') : undefined)).sort((a, b) => a.title.localeCompare(b.title));
}

// ---------- import ----------

const sourceKey = (kind: string, parts: string[]) => `${kind}:${createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24)}`;
const syncHash = (key: string, source: string, field: string, value: string) =>
  createHmac('sha256', key).update(`${source}\u0000${field}\u0000${value}`).digest('base64url');

/** A card import whose number cleanCard refuses (a library/loyalty card, or only the last 4 digits) is kept as a note
 *  with its fields instead of being dropped. */
function keepableCard(it: ImportedItem): ImportedItem {
  if (!it.card) return it;
  try {
    cleanCard(it.card);
    return it;
  } catch {
    const c = it.card;
    const lines = [
      it.notes,
      c.number ? `Card number: ${c.number}` : '',
      c.name ? `Name on card: ${c.name}` : '',
      c.expMonth && c.expYear ? `Expiry: ${c.expMonth}/${c.expYear}` : '',
      c.cvc ? `Security code: ${c.cvc}` : '',
      c.zip ? `Billing ZIP: ${c.zip}` : '',
    ].filter(Boolean);
    const { card: _, ...rest } = it;
    return { ...rest, kind: 'note', notes: lines.join('\n') || undefined };
  }
}

/** Imported items (pwimport.ts) into a vault. The same item imported again (same source id, or the same title,
 *  websites and username) is updated, not added twice. */
/** `addOnly` (an agent's import): items already in the vault stay as they are (counted as skipped), only new ones go in. */
export function importItems(person: string, slug: unknown, items: ImportedItem[], origin: string, addOnly = false, syncKey?: string): { added: number; updated: number; failed: number; kept?: number } {
  const v = mustRead(person, slug);
  mustOpen(person, v);
  let added = 0;
  let updated = 0;
  let failed = 0;
  let kept = 0;
  const moved = new Set(v.movedSources ?? []);
  const seen = new Map<string, number>();
  for (const raw of items) {
    const base = raw.sourceId ? sourceKey(origin, [raw.sourceId]) : sourceKey('file', [raw.kind, raw.title, ...raw.urls, raw.username ?? '', raw.card?.number.slice(-4) ?? '']);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const key = n === 1 ? base : `${base}#${n}`;
    if (moved.has(key)) {
      kept++;
      continue;
    }
    const existing = v.items.find((x) => x.source === key);
    if (existing && addOnly) {
      kept++;
      continue;
    }
    const it = keepableCard(raw);
    try {
      const input: ItemInput = { kind: it.kind, title: it.title, urls: it.urls.length ? it.urls : undefined, folder: it.folder };
      let synced: Record<string, string> | undefined;
      if (syncKey) {
        synced = {};
        const prev = existing?.synced;
        const vals: Record<'username' | 'password' | 'otp' | 'notes', string | undefined> = {
          username: it.username,
          password: it.password,
          otp: it.totp,
          notes: it.notes,
        };
        for (const f of ['username', 'password', 'otp', 'notes'] as const) {
          const h = syncHash(syncKey, key, f, vals[f] ?? '');
          synced[f] = h;
          if (prev?.[f] !== h) input[f] = vals[f];
        }
        const cardHash = syncHash(syncKey, key, 'card', it.card ? JSON.stringify(it.card) : '');
        synced.card = cardHash;
        if (prev?.card !== cardHash) input.card = it.card;
      } else {
        input.username = it.username;
        input.password = it.password;
        input.otp = it.totp;
        input.notes = it.notes;
        input.card = it.card;
      }
      const saved = applyItem(person, v, input, key, Date.now());
      if (synced) saved.synced = synced;
      if (existing) updated++;
      else added++;
    } catch {
      failed++;
    }
  }
  write(person, v);
  publishIndex(person, v);
  return { added, updated, failed, ...(addOnly ? { kept } : {}) };
}

// ---------- copying in a connected vault ----------

/** Copies every login of a connected free vault (1Password, Bitwarden, KeePassXC on this server) into a Dreamshift
 *  vault; `sync` copies it again every few hours. Only free connected vaults: an on-request or item vault has no
 *  token here, so it is imported from a file instead. */
export async function copyConnected(person: string, from: unknown, to: unknown, sync: boolean): Promise<{ added: number; updated: number; failed: number }> {
  const src = loginVaultsOf(person).find((x) => x.slug === from);
  if (!src || src.manager === 'taskdesk') throw new Error('No such connected vault.');
  if (src.tier !== 'free') throw new Error(`${src.name} asks you for each use, so the server cannot read it: export it from the app and import the file.`);
  const v = mustRead(person, to);
  const token = readVaultToken(person, src.slug);
  if (!token) throw new Error(`The token of ${src.name} is missing on the server.`);
  const m = await managerFor(src.manager);
  let failed = 0;
  // A vault renamed in its password manager: the read finds it by its new name (and keeps it).
  const getItems = m.getItems?.bind(m);
  const logins = getItems ? await byName(person, src, token, undefined, (name) => getItems(token, name)) : [];
  if (!getItems) {
    const list = await byName(person, src, token, undefined, (name) => m.listItems(token, name));
    for (const meta of list.slice(0, 5000)) {
      try {
        logins.push(await m.getItem(token, src.name, meta.id));
      } catch {
        failed++;
      }
    }
  }
  const items: ImportedItem[] = [];
  for (const { meta, secrets: s } of logins.slice(0, 5000)) {
    if (meta) items.push({ kind: 'login', title: meta.title, urls: meta.hosts.map((h) => `https://${h}`), username: s.username, password: s.password, totp: s.otp, sourceId: `${src.slug}/${meta.id}`, folder: src.name });
  }
  const r = importItems(person, v.slug, items, `connected:${src.manager}`, false, token);
  const after = mustRead(person, v.slug);
  after.from = { vault: src.slug, sync, at: Date.now(), count: items.length, ...(failed ? { error: failed === 1 ? '1 item could not be read' : `${failed} items could not be read` } : {}) };
  write(person, after);
  return { ...r, failed: r.failed + failed };
}

export function stopSync(person: string, slug: unknown) {
  const v = mustRead(person, slug);
  if (v.from) v.from.sync = false;
  write(person, v);
}

const SYNC_MS = 6 * 3600_000;
/** Every vault that keeps a connected one in sync, copied again when due (a timer of the service). */
export async function syncDue(now = Date.now()): Promise<number> {
  let n = 0;
  let people: string[] = [];
  try {
    people = fs.readdirSync(root());
  } catch {
    return 0;
  }
  for (const dir of people) {
    const person = dir === '_single' ? '' : dir;
    for (const v of storedVaults(person)) {
      if (!v.from?.sync || now - (v.from.at ?? 0) < SYNC_MS) continue;
      try {
        await copyConnected(person, v.from.vault, v.slug, true);
        n++;
      } catch (e) {
        const again = read(person, v.slug);
        if (again?.from) {
          again.from = { ...again.from, at: now, error: (e as Error).message.slice(0, 200) };
          write(person, again);
        }
      }
    }
  }
  return n;
}

// ---------- passwords ----------

/** A strong password: letters, digits and a few symbols, at least one of each kind. */
export function generatePassword(length = 24, symbols = true): string {
  const n = Math.min(Math.max(length, 12), 128);
  const sets = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', ...(symbols ? ['-_.!@#%+='] : [])];
  const all = sets.join('');
  for (;;) {
    let s = '';
    for (let i = 0; i < n; i++) s += all[randomInt(all.length)];
    if (sets.every((set) => [...s].some((c) => set.includes(c)))) return s;
  }
}

// ---------- the manager (pwmanagers.ts) ----------

function itemOf(token: string, id: string) {
  const { person, vault, priv } = keyOfToken(token);
  const it = ID.test(id) ? live(vault).find((i) => i.id === id) : undefined;
  return { person, vault, priv, it };
}

/** Dreamshift's own vaults as a password manager: the token is the vault's key, the scope its name. */
export const dreamshiftManager: Manager = {
  id: 'taskdesk',
  label: 'Dreamshift',
  async listItems(token) {
    const { person, vault, priv } = keyOfToken(token);
    return indexOf(person, vault, priv);
  },
  async getItem(token, _scope, id) {
    const { person, vault, priv, it } = itemOf(token, id);
    if (!it || it.kind !== 'login') return { meta: null, secrets: {} };
    const s: ItemSecrets = {};
    for (const f of ['username', 'password', 'otp'] as const) {
      const val = openField(person, vault, priv, it, f);
      if (val) s[f] = val;
    }
    return { meta: { id: it.id, title: it.title, hosts: it.hosts }, secrets: s };
  },
  async listCards(token) {
    return cardsOf(keyOfToken(token).vault);
  },
  async getSecrets(token, ids) {
    return secretValuesWithToken(token, ids);
  },
  async getCard(token, _scope, id) {
    const { person, vault, priv, it } = itemOf(token, id);
    if (!it || it.kind !== 'card' || !it.last4) return { meta: null, secrets: null };
    const raw = openField(person, vault, priv, it, 'card');
    if (!raw) return { meta: null, secrets: null };
    const c = JSON.parse(raw) as Card;
    const s: CardSecrets = { number: c.number, ...(c.name ? { name: c.name } : {}), ...(c.expMonth ? { expMonth: c.expMonth } : {}), ...(c.expYear ? { expYear: c.expYear } : {}), ...(c.cvc ? { cvc: c.cvc } : {}), ...(c.zip ? { zip: c.zip } : {}), changedAt: new Date(it.updatedAt).toISOString() };
    return { meta: { id: it.id, title: it.title, last4: it.last4, ...(it.exp ? { exp: it.exp } : {}) }, secrets: s };
  },
};

/** For tests: keep the vaults in another folder. */
export function _setRoot(dir: string | null) {
  rootOverride = dir;
}
export const _tokenOf = tokenOf;
export const _keyOfToken = keyOfToken;
export { isSealed };

// ---------- secrets (server/secrets.ts is the one place that uses these) ----------

/** Every live secret of the person, with its vault (no values). */
export function secretItemsOf(person: string): { vault: StoredVault; item: StoredItem }[] {
  return storedVaults(person).flatMap((vault) => live(vault).filter((i) => i.kind === 'secret' && i.secret).map((item) => ({ vault, item })));
}
/** An archived secret by name (a deleted one stays deleted: the kit's old copy must not come back through it). */
export function archivedSecretOf(person: string, service: string, name: string): boolean {
  return storedVaults(person).some((v) => v.items.some((i) => i.kind === 'secret' && i.archivedAt && i.secret?.name === name && i.secret.service === service));
}
/** `service/name` of every archived secret that has no live one of the same name. */
export function archivedSecretKeys(person: string): string[] {
  const live = new Set(secretItemsOf(person).map(({ item }) => `${item.secret!.service}/${item.secret!.name}`));
  const out = new Set<string>();
  for (const v of storedVaults(person)) for (const i of v.items) if (i.kind === 'secret' && i.archivedAt && i.secret && !live.has(`${i.secret.service}/${i.secret.name}`)) out.add(`${i.secret.service}/${i.secret.name}`);
  return [...out];
}
/** A secret's value: with the vault's token given (an approval), else a free vault's own. */
export function openSecretValue(person: string, slug: string, id: string, token?: string): string | null {
  const v = mustRead(person, slug);
  const it = v.items.find((i) => i.id === id && i.kind === 'secret');
  if (!it) throw new Error('No such secret.');
  return openField(person, v, privOf(person, v, token), it, 'value') ?? null;
}
/** The values of these secrets with a vault token an approval handed over (sitelogins.ts approveLogin). */
export function secretValuesWithToken(token: string, ids: string[]): Map<string, { name: string; value: string }> {
  const { person, vault, priv } = keyOfToken(token);
  const out = new Map<string, { name: string; value: string }>();
  for (const it of live(vault)) {
    if (it.kind !== 'secret' || !it.secret || !ids.includes(it.id)) continue;
    const value = openField(person, vault, priv, it, 'value');
    if (value) out.set(it.id, { name: it.secret.name, value });
  }
  return out;
}
/** Deletes for good (no archive) every secret of these services: items that must never be in a vault. Returns how many. */
export function purgeSecretsOf(person: string, services: Set<string>): number {
  let n = 0;
  for (const v of storedVaults(person)) {
    const keep = v.items.filter((i) => !(i.kind === 'secret' && i.secret && services.has(i.secret.service)));
    if (keep.length === v.items.length) continue;
    n += v.items.length - keep.length;
    const raw = read(person, v.slug);
    if (!raw) continue;
    raw.items = raw.items.filter((i) => !(i.kind === 'secret' && i.secret && services.has(i.secret.service)));
    write(person, raw);
    publishIndex(person, raw);
  }
  return n;
}

/** Notes a use or a check of a secret (metadata only). */
export function noteSecret(person: string, slug: string, id: string, patch: { lastUse?: SecretMeta['lastUse']; check?: SecretMeta['check']; replaced?: number; conflict?: SecretMeta['conflict'] | null }) {
  const v = read(person, slug);
  const it = v?.items.find((i) => i.id === id && i.kind === 'secret' && i.secret);
  if (!v || !it) return;
  const { conflict, ...rest } = patch;
  it.secret = { ...it.secret!, ...rest };
  if (conflict === null) delete it.secret.conflict;
  else if (conflict) it.secret.conflict = conflict;
  write(person, v);
}

// ---------- agents (login_change on a Dreamshift vault) ----------

export const isOwnVault = (person: string, slug: unknown) => typeof slug === 'string' && SLUG.test(slug) && !!read(person, slug);

/** An agent's change in a Dreamshift vault, made at once: nothing is lost (a change keeps the old values in the
 *  history, a delete goes to the archive) and nothing is shown (the agent gets the item id, never a secret). So it
 *  needs no approval; the task's activity row tells the person. A move goes only out of a free vault (the server can
 *  read only those) and never into a less protected one. */
export function agentChange(person: string, a: { op?: string; vault?: string; item_id?: string; to?: string; archive?: boolean; fields?: Record<string, unknown> }): { text: string; item?: string; line: string } {
  const v = mustRead(person, a.vault);
  const f = a.fields ?? {};
  const pick = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
  const generated = f.generate === true && !pick('password') ? generatePassword() : undefined;
  const input: ItemInput = { title: pick('title'), username: pick('username'), password: pick('password') ?? generated, otp: pick('otp'), notes: pick('notes'), ...(pick('url') !== undefined ? { urls: [pick('url')!] } : {}) };
  if (a.op === 'create') {
    if (!pick('url') && !pick('title')) throw new Error('create needs at least fields.url or fields.title.');
    const it = putItem(person, v.slug, { kind: 'login', ...input });
    const can = v.level === 'never' ? ` ${v.name} is never used by agents, so you cannot fill it.` : ' Fill it with login_fill.';
    return { item: it.id, text: `Created "${it.title}" in ${v.name} (item_id ${it.id})${generated ? ' with a new strong password' : ''}.${can}`, line: `Saved the login "${it.title}" in ${v.name}${generated ? ' (new password)' : ''}` };
  }
  const it = v.items.find((i) => i.id === a.item_id && !i.archivedAt);
  if (!it) throw new Error('No such item in that vault (item_id from login_list).');
  if (it.kind === 'secret') throw new Error(`"${it.title}" is a secret: use \`taskdesk secret set|rm ${it.secret?.name ?? ''}\`, or the person changes it in Settings › Passwords and keys › Keys.`);
  if (it.kind !== 'login' && a.op !== 'delete') throw new Error(`"${it.title}" is a ${it.kind}, not a login: only the person changes it (Settings › Passwords and keys).`);
  if (a.op === 'edit') {
    // Where a login is filled and what it is called stay the person's: an agent that moves "Bank" to another site
    // could then fill the password there. And an agent never empties a field (the history would be all that is left).
    if (input.urls !== undefined || input.title !== undefined) throw new Error(`Only the person changes the website or the title of a saved login (Settings › Passwords and keys). Create a new login for another site.`);
    const empty = (['username', 'password', 'otp', 'notes'] as const).filter((k) => input[k] === '');
    if (empty.length) throw new Error(`Only the person empties a field (${empty.join(', ')}) in Settings › Passwords and keys.`);
    putItem(person, v.slug, { id: it.id, ...input, agent: true });
    const what = Object.entries(input).filter(([, x]) => x !== undefined).map(([k]) => (k === 'urls' ? 'url' : k));
    return { item: it.id, text: `Changed ${what.join(', ') || 'nothing'} of "${it.title}" in ${v.name}${generated ? ' (a new strong password)' : ''}. The old values stay in its history.`, line: `Changed ${what.join(', ')} of the login "${it.title}" in ${v.name}` };
  }
  if (a.op === 'delete') {
    if (a.archive === false) throw new Error(`Only the person deletes an item for good (Settings › Passwords and keys). Without archive: false it goes to the archive.`);
    deleteItem(person, v.slug, it.id, true);
    return { item: it.id, text: `"${it.title}" is in the archive of ${v.name} now (restorable in Settings › Passwords and keys).`, line: `Moved the login "${it.title}" of ${v.name} to the archive` };
  }
  if (a.op === 'move') {
    const to = mustRead(person, a.to);
    if (v.level !== 'free') throw new Error(`Only the person moves an item out of ${v.name} (it is protected; the server cannot read it).`);
    if (RANK[to.level] < RANK[v.level]) throw new Error(`${to.name} is less protected than ${v.name}.`);
    const made = moveItem(person, v.slug, it.id, to.slug);
    return { item: made.id, text: `Moved "${it.title}" to ${to.name} (item_id ${made.id}).`, line: `Moved the login "${it.title}" from ${v.name} to ${to.name}` };
  }
  throw new Error('op must be create, edit, delete or move.');
}
