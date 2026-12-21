// KeePass databases (.kdbx) for website logins, through `keepassxc-cli` (apt install keepassxc; pwmanagers.ts has the
// overview, docs/logins.md "Other password managers").
//
// The token (`kpx_…`, pwmanagers.ts) holds { file, password, keyFile? }: the absolute path of a database the service
// can read on this server (kept in sync by the person's own tool: Syncthing, Nextcloud, a git pull, …) and its
// password. Each read decrypts the file once with `keepassxc-cli export -f xml` (the password on stdin, never argv)
// and parses the XML in memory. Entries in the recycle bin and old versions (History) are never used.
//
// A "vault" (the scope) is a group path below the root ("Agents", "Work/Agents"; its subgroups count too), "*" = the
// whole database. Item ids are the entries' UUIDs as 32 hex digits. KeePass has no credit-card type: no cards.
//
// Pure parts (tested): the small XML reader, entries and their TOTP from KeePassXC's `otp` field or the older
// `TOTP Seed` + `TOTP Settings` fields.
import fs from 'node:fs';
import path from 'node:path';
import type { ItemMeta, ItemSecrets } from './onepass.ts';
import { hostOf } from './onepass.ts';
import { type Manager, decodeToken, findBin, firstErrorLine, runCli } from './pwmanagers.ts';

export type KpxCred = { file: string; password: string; keyFile?: string };

/** The credential of a `kpx_` token, checked (absolute paths only). */
export function credOf(token: string): KpxCred {
  const c = decodeToken(token.trim(), 'keepassxc');
  if (!c) throw new Error('KeePassXC: not a KeePassXC token.');
  const abs = (p: string | undefined) => !!p && path.isAbsolute(p) && !p.includes('\0') && path.normalize(p) === p;
  if (!abs(c.file)) throw new Error('KeePassXC: the database needs an absolute path on the server.');
  if (c.keyFile && !abs(c.keyFile)) throw new Error('KeePassXC: the key file needs an absolute path on the server.');
  if (!c.password && !c.keyFile) throw new Error('KeePassXC: a password or a key file is needed.');
  return { file: c.file, password: c.password ?? '', ...(c.keyFile ? { keyFile: c.keyFile } : {}) };
}

// ---------- a small XML reader (KeePass XML only: elements, attributes, text, the five entities, CDATA) ----------

export type XNode = { name: string; attrs: Record<string, string>; kids: XNode[]; text: string };

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
    }
    const key = e.toLowerCase();
    return Object.hasOwn(ENT, key) ? ENT[key] : m;
  });

export function parseXml(xml: string): XNode {
  const root: XNode = { name: '#root', attrs: {}, kids: [], text: '' };
  const stack: XNode[] = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) {
      if (stack.length > 1 && top.name === m[2]) stack.pop();
      else throw new Error('KeePassXC: the export is not well-formed XML.');
    } else if (m[3] !== undefined) {
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? '').matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = unescape(a[2] ?? a[3] ?? '');
      const n: XNode = { name: m[3], attrs, kids: [], text: '' };
      top.kids.push(n);
      if (!m[5]) stack.push(n);
    } else if (m[6] !== undefined) top.text += unescape(m[6]);
  }
  if (stack.length !== 1) throw new Error('KeePassXC: the export is not well-formed XML.');
  return root;
}

const kid = (n: XNode | undefined, name: string) => n?.kids.find((k) => k.name === name);
const kids = (n: XNode | undefined, name: string) => n?.kids.filter((k) => k.name === name) ?? [];

/** A KeePass UUID (base64 of 16 bytes) as 32 hex digits. */
export const idOf = (b64: string) => {
  const b = Buffer.from(b64.trim(), 'base64');
  return b.length === 16 ? b.toString('hex') : null;
};

export type KpxEntry = { id: string; group: string[]; fields: Record<string, string> };

/** Every live entry of the database (not in the recycle bin, not an old version), with its group path below the root. */
export function entriesOf(xml: string): KpxEntry[] {
  const doc = kid(parseXml(xml), 'KeePassFile');
  if (!doc) throw new Error('KeePassXC: not a KeePass export.');
  const meta = kid(doc, 'Meta');
  const bin = kid(meta, 'RecycleBinEnabled')?.text.trim() === 'False' ? null : kid(meta, 'RecycleBinUUID')?.text.trim() || null;
  const out: KpxEntry[] = [];
  const walk = (g: XNode, at: string[]) => {
    if (bin && kid(g, 'UUID')?.text.trim() === bin) return;
    for (const e of kids(g, 'Entry')) {
      const id = idOf(kid(e, 'UUID')?.text ?? '');
      if (!id) continue;
      const fields: Record<string, string> = {};
      for (const s of kids(e, 'String')) {
        const k = kid(s, 'Key')?.text ?? '';
        if (k) fields[k] = kid(s, 'Value')?.text ?? '';
      }
      out.push({ id, group: at, fields });
    }
    for (const sub of kids(g, 'Group')) walk(sub, [...at, kid(sub, 'Name')?.text ?? '']);
  };
  const top = kid(kid(doc, 'Root'), 'Group');
  if (top) walk(top, []);
  return out;
}

/** The entry is in the scope: "*" (everything), or the group path ("Work/Agents") or one below it. */
export function inScope(e: KpxEntry, scope: string): boolean {
  const s = scope.trim().replace(/^\/+|\/+$/g, '');
  if (!s || s === '*') return true;
  const want = s.split('/').map((x) => x.trim().toLowerCase());
  return want.length <= e.group.length && want.every((w, i) => e.group[i].trim().toLowerCase() === w);
}

const URL_KEY = /^(URL|KP2A_URL(_\d+)?|URL_\d+)$/i;
const hostsOf = (e: KpxEntry) => [...new Set(Object.entries(e.fields).filter(([k]) => URL_KEY.test(k)).map(([, v]) => hostOf(v)).filter((h): h is string => !!h))];
const titleOf = (e: KpxEntry) => (e.fields.Title ?? '').slice(0, 120) || e.id;

/** The entry's TOTP as an otpauth URI or base32 secret: KeePassXC's `otp` field, else `TOTP Seed` + `TOTP Settings`. */
export function totpOf(f: Record<string, string>): string | undefined {
  const otp = f.otp?.trim();
  if (otp) return otp;
  const seed = f['TOTP Seed']?.trim().replace(/\s/g, '');
  if (!seed) return undefined;
  const [period, digits] = (f['TOTP Settings'] ?? '').split(';');
  if (!digits || !/^\d+$/.test(digits) || !/^\d+$/.test(period ?? '')) return seed;
  return `otpauth://totp/KeePass?secret=${encodeURIComponent(seed)}&period=${period}&digits=${digits}`;
}

/** The scope's login entries (with a website), no secrets. */
export function listOf(entries: KpxEntry[], scope: string): ItemMeta[] {
  return entries
    .filter((e) => inScope(e, scope))
    .map((e) => ({ e, hosts: hostsOf(e) }))
    .filter((x) => x.hosts.length)
    .map(({ e, hosts }) => ({ id: e.id, title: titleOf(e), hosts, ...(e.fields.UserName && e.fields.UserName.length < 200 ? { user: e.fields.UserName } : {}) }));
}

/** One entry of the scope with its secrets. */
export function itemOf(entries: KpxEntry[], scope: string, id: string): { meta: ItemMeta | null; secrets: ItemSecrets } {
  const e = entries.find((x) => x.id === id.toLowerCase());
  if (!e || !inScope(e, scope)) return { meta: null, secrets: {} };
  const otp = totpOf(e.fields);
  const f = e.fields;
  return { meta: { id: e.id, title: titleOf(e), hosts: hostsOf(e) }, secrets: { ...(f.UserName ? { username: f.UserName } : {}), ...(f.Password ? { password: f.Password } : {}), ...(otp ? { otp } : {}) } };
}

// ---------- running keepassxc-cli ----------

export const kpxBin = () => findBin('TASKDESK_KEEPASSXC_BIN', ['/usr/bin/keepassxc-cli', '/usr/local/bin/keepassxc-cli', '/opt/homebrew/bin/keepassxc-cli', '/Applications/KeePassXC.app/Contents/MacOS/keepassxc-cli']);

/** The database's entries (decrypted once, in memory). */
export async function readDb(token: string): Promise<KpxEntry[]> {
  const c = credOf(token);
  const bin = kpxBin();
  if (!bin) throw new Error('KeePassXC: keepassxc-cli is not installed on this server (apt install keepassxc).');
  if (!fs.existsSync(c.file)) throw new Error(`KeePassXC: the service cannot read ${c.file} on this server.`);
  const args = ['export', '-q', '-f', 'xml', ...(c.keyFile ? ['-k', c.keyFile] : []), ...(c.password ? [] : ['--no-password']), c.file];
  let r;
  try {
    r = await runCli(bin, args, { PATH: '/usr/bin:/bin', HOME: '/nonexistent', QT_QPA_PLATFORM: 'offscreen' }, c.password ? `${c.password}\n` : '');
  } catch (e) {
    throw new Error(`KeePassXC: ${(e as Error).message}`);
  }
  if (r.code !== 0 || !r.out.includes('<KeePassFile')) throw new Error(`KeePassXC: ${firstErrorLine(r.err, 'the database did not open (wrong password or key file?)')}`);
  return entriesOf(r.out);
}

const checkScope = (entries: KpxEntry[], scope: string) => {
  const s = scope.trim();
  if (s && s !== '*' && !entries.some((e) => inScope(e, s))) throw new Error(`KeePassXC: no entries in a group "${s}".`);
};

export const keepassxc: Manager = {
  id: 'keepassxc',
  label: 'KeePassXC',
  listItems: async (token, scope) => {
    const all = await readDb(token);
    checkScope(all, scope);
    return listOf(all, scope);
  },
  getItem: async (token, scope, id) => {
    if (!/^[0-9a-f]{32}$/i.test(id)) throw new Error('Bad item id.');
    return itemOf(await readDb(token), scope, id);
  },
  listCards: async () => [],
  getCard: async () => ({ meta: null, secrets: null }),
};
