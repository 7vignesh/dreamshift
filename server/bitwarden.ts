// Bitwarden (bitwarden.com, bitwarden.eu) and self-hosted Vaultwarden for website logins, through the official
// `bw` CLI (scripts/install-bw.sh; pwmanagers.ts has the overview, docs/logins.md "Other password managers").
//
// The token (`bw_…`, pwmanagers.ts) holds { server, clientId, clientSecret, password }: the account's personal API key
// (Bitwarden › Settings › Security › Keys › API key) and its master password, which `bw` needs to decrypt. Each read
// runs `bw` in a fresh private config folder in memory (/dev/shm): set the server, log in with the API key, unlock,
// read, and the folder is wiped; nothing stays logged in, nothing is cached on disk. The secrets go to `bw` only in
// its environment (never argv), stdin is closed and `--nointeraction` keeps it from ever asking.
//
// An API key reads the whole account, so the "vault" (the scope) is a filter Dreamshift applies, not a limit Bitwarden
// enforces: a folder, collection or organization of that name ("*" = every item). Give agents an account of their own
// (or an organization member that only sees one collection) when that matters; the setup says so.
//
// Pure parsers (tested): items and cards from `bw` JSON, the scope check.
import fs from 'node:fs';
import { type CardMeta, type CardSecrets, type ItemMeta, type ItemSecrets, hostOf } from './onepass.ts';
import { type Manager, decodeToken, findBin, firstErrorLine, runCli, scratchDir } from './pwmanagers.ts';
import { clip } from '../web/imagerefs.ts';

export const DEFAULT_SERVER = 'https://vault.bitwarden.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BwCred = { server: string; clientId: string; clientSecret: string; password: string };

/** The credential of a `bw_` token, checked. */
export function credOf(token: string): BwCred {
  const c = decodeToken(token.trim(), 'bitwarden');
  if (!c) throw new Error('Bitwarden: not a Bitwarden token.');
  const server = (c.server || DEFAULT_SERVER).replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/i.test(server)) throw new Error('Bitwarden: the server must be an https address.');
  if (!/^(user|organization)\.[0-9a-f-]{36}$/i.test(c.clientId ?? '')) throw new Error('Bitwarden: the API key client_id looks like user.<uuid>.');
  if (!c.clientSecret || c.clientSecret.length < 10) throw new Error('Bitwarden: the API key client_secret is missing.');
  if (!c.password) throw new Error('Bitwarden: the master password is missing (bw needs it to decrypt).');
  return { server, clientId: c.clientId, clientSecret: c.clientSecret, password: c.password };
}

/** The account's lists `bw` gives, all of them only what the scope check needs (names and ids). */
export type BwNames = { folders: { id: string; name: string }[]; collections: { id: string; name: string }[]; organizations: { id: string; name: string }[] };
type BwItem = Record<string, any>;

const names = (json: string): { id: string; name: string }[] => {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string').map((x) => ({ id: x.id as string, name: String(x.name ?? '') })) : [];
  } catch {
    return [];
  }
};
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether an item is in the scope: "*" (everything), or its folder, one of its collections or its organization has
 *  that name. A nested folder counts with its full name ("Work/Agents"). */
export function inScope(it: BwItem, scope: string, n: BwNames): boolean {
  const s = scope.trim();
  if (!s || s === '*') return true;
  if (it.folderId && n.folders.some((f) => f.id === it.folderId && same(f.name, s))) return true;
  const cols = Array.isArray(it.collectionIds) ? (it.collectionIds as string[]) : [];
  if (n.collections.some((c) => cols.includes(c.id) && same(c.name, s))) return true;
  if (it.organizationId && n.organizations.some((o) => o.id === it.organizationId && same(o.name, s))) return true;
  return false;
}

const hostsOf = (it: BwItem) => [...new Set(((it.login?.uris ?? []) as { uri?: unknown }[]).map((u) => hostOf(u?.uri)).filter((h): h is string => !!h))];
// clip, not slice: a limit inside an emoji drops one character, never half a surrogate pair.
const title = (it: BwItem) => clip(String(it.name ?? ''), 120) || String(it.id);
const isLive = (it: BwItem) => it && typeof it.id === 'string' && UUID.test(it.id) && !it.deletedDate;

/** `bw list items` → login items in the scope, without secrets (no website, no item). */
export function parseItems(json: string, scope: string, n: BwNames): ItemMeta[] {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: ItemMeta[] = [];
  for (const it of v as BwItem[]) {
    if (!isLive(it) || it.type !== 1 || !inScope(it, scope, n)) continue;
    const hosts = hostsOf(it);
    if (!hosts.length) continue;
    const user = typeof it.login?.username === 'string' && it.login.username && it.login.username.length < 200 ? (it.login.username as string) : undefined;
    out.push({ id: it.id, title: title(it), hosts, ...(user ? { user } : {}) });
  }
  return out;
}

/** A login item → its meta and secrets (nothing when it is not a login in the scope). */
function loginOf(it: BwItem, scope: string, n: BwNames): { meta: ItemMeta | null; secrets: ItemSecrets } {
  if (!isLive(it) || it.type !== 1 || !inScope(it, scope, n)) return { meta: null, secrets: {} };
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const username = str(it.login?.username);
  const password = str(it.login?.password);
  const otp = str(it.login?.totp);
  return { meta: { id: it.id, title: title(it), hosts: hostsOf(it) }, secrets: { ...(username ? { username } : {}), ...(password ? { password } : {}), ...(otp ? { otp } : {}) } };
}

/** `bw get item` → its meta and secrets (nothing when it is not a login in the scope). */
export function parseItem(json: string, scope: string, n: BwNames): { meta: ItemMeta | null; secrets: ItemSecrets } {
  try {
    return loginOf(JSON.parse(json) as BwItem, scope, n);
  } catch {
    return { meta: null, secrets: {} };
  }
}

/** `bw list items` → every login with a website in the scope, with its secrets. */
export function parseLogins(json: string, scope: string, n: BwNames): { meta: ItemMeta | null; secrets: ItemSecrets }[] {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  return (v as BwItem[]).map((it) => loginOf(it, scope, n)).filter((x) => x.meta?.hosts.length);
}

const year = (y: unknown) => {
  const s = String(y ?? '').trim();
  return /^\d{4}$/.test(s) ? s : /^\d{2}$/.test(s) ? `20${s}` : undefined;
};
const month = (m: unknown) => {
  const n = Number(String(m ?? '').trim());
  return Number.isInteger(n) && n >= 1 && n <= 12 ? String(n).padStart(2, '0') : undefined;
};

/** A card item → its meta (title, last 4, expiry) and secrets, or nulls when it is no card in the scope. */
export function parseCardItem(it: BwItem, scope: string, n: BwNames): { meta: CardMeta | null; secrets: CardSecrets | null } {
  if (!isLive(it) || it.type !== 3 || !inScope(it, scope, n)) return { meta: null, secrets: null };
  const c = (it.card ?? {}) as Record<string, unknown>;
  const number = typeof c.number === 'string' ? c.number.replace(/[\s-]/g, '') : '';
  if (!/^\d{12,19}$/.test(number)) return { meta: null, secrets: null };
  const m = month(c.expMonth);
  const y = year(c.expYear);
  const code = typeof c.code === 'string' ? c.code.replace(/\s/g, '') : '';
  const name = typeof c.cardholderName === 'string' && c.cardholderName.trim() ? clip(c.cardholderName.trim(), 120) : undefined;
  const meta: CardMeta = { id: it.id, title: title(it), last4: number.slice(-4), ...(m && y ? { exp: `${m}/${y}` } : {}) };
  const changed = typeof it.revisionDate === 'string' && !isNaN(Date.parse(it.revisionDate)) ? new Date(it.revisionDate).toISOString() : undefined;
  return { meta, secrets: { number, ...(name ? { name } : {}), ...(m && y ? { expMonth: m, expYear: y } : {}), ...(/^\d{3,4}$/.test(code) ? { cvc: code } : {}), ...(changed ? { changedAt: changed } : {}) } };
}

/** `bw list items` → the cards in the scope (no secrets). */
export function parseCards(json: string, scope: string, n: BwNames): CardMeta[] {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  return (v as BwItem[]).map((it) => parseCardItem(it, scope, n).meta).filter((m): m is CardMeta => !!m);
}

// ---------- running bw ----------

export const bwBin = () => findBin('TASKDESK_BW_BIN', ['/usr/local/bin/bw', '/usr/bin/bw', '/opt/homebrew/bin/bw']);

/** A signed-in, unlocked `bw` for one read: `fn` gets a runner for read commands; afterwards everything is wiped. */
export type BwSession = (args: string[]) => Promise<string>;
export async function withBw<T>(token: string, fn: (bw: BwSession) => Promise<T>): Promise<T> {
  const cred = credOf(token);
  const bin = bwBin();
  if (!bin) throw new Error('Bitwarden: the Bitwarden CLI (bw) is not installed on this server (scripts/install-bw.sh).');
  const dir = scratchDir('td-bw-');
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: dir,
    BITWARDENCLI_APPDATA_DIR: dir,
    BW_NOINTERACTION: 'true',
    // A self-hosted server with its own CA: the service's own setting (never from the token).
    ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}),
  };
  const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
    let r;
    try {
      r = await runCli(bin, [...args, '--nointeraction'], { ...base, ...env });
    } catch (e) {
      throw new Error(`Bitwarden: ${(e as Error).message}`);
    }
    if (r.code !== 0) throw new Error(`Bitwarden: ${firstErrorLine(r.err || r.out, `bw ${args[0]} failed (${r.code})`)}`);
    return r.out;
  };
  try {
    await run(['config', 'server', cred.server]);
    await run(['login', '--apikey'], { BW_CLIENTID: cred.clientId, BW_CLIENTSECRET: cred.clientSecret });
    const session = (await run(['unlock', '--passwordenv', 'TD_BW_PASSWORD', '--raw'], { TD_BW_PASSWORD: cred.password })).trim();
    if (!/^[A-Za-z0-9+/=]{20,}$/.test(session)) throw new Error('Bitwarden: the vault did not unlock.');
    return await fn((args) => run(args, { BW_SESSION: session }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const namesOf = async (bw: BwSession, scope: string): Promise<BwNames> => {
  if (!scope.trim() || scope.trim() === '*') return { folders: [], collections: [], organizations: [] };
  const [folders, collections, organizations] = [names(await bw(['list', 'folders'])), names(await bw(['list', 'collections'])), names(await bw(['list', 'organizations']))];
  if (![...folders, ...collections, ...organizations].some((x) => same(x.name, scope))) throw new Error(`Bitwarden: no folder, collection or organization named "${scope}" in this account.`);
  return { folders, collections, organizations };
};

const checkId = (id: string) => {
  if (!UUID.test(id)) throw new Error('Bad item id.');
};

export const bitwarden: Manager = {
  id: 'bitwarden',
  label: 'Bitwarden',
  listItems: (token, scope) => withBw(token, async (bw) => parseItems(await bw(['list', 'items']), scope, await namesOf(bw, scope))),
  getItem: async (token, scope, id) => {
    checkId(id);
    return withBw(token, async (bw) => parseItem(await bw(['get', 'item', id]), scope, await namesOf(bw, scope)));
  },
  getItems: (token, scope) => withBw(token, async (bw) => parseLogins(await bw(['list', 'items']), scope, await namesOf(bw, scope))),
  listCards: (token, scope) => withBw(token, async (bw) => parseCards(await bw(['list', 'items']), scope, await namesOf(bw, scope))),
  getCard: async (token, scope, id) => {
    checkId(id);
    return withBw(token, async (bw) => {
      let it: BwItem;
      try {
        it = JSON.parse(await bw(['get', 'item', id])) as BwItem;
      } catch {
        return { meta: null, secrets: null };
      }
      return parseCardItem(it, scope, await namesOf(bw, scope));
    });
  },
};
