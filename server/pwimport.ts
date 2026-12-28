// Import into Dreamshift's own password manager: the export files of other password managers in, plain items out.
// Pure and without outside dependencies: the CSV, ZIP and XML readers are here too. Tests in pwimport.test.ts.
// Nothing here logs, and no warning or error message ever carries a value of the file (secrets stay out).
import zlib from 'node:zlib';
import { csvText } from '../web/csvtext.ts';
import { csvSeparator } from './csvsep.ts';
import { decodeEntities } from '../kit/lib/mailtext.mjs';
import { findEocd } from './officezip.ts';

export type ImportFormat =
  | 'onepassword-1pux' | 'onepassword-csv' | 'bitwarden-json' | 'bitwarden-csv' | 'chrome-csv' | 'firefox-csv'
  | 'apple-csv' | 'lastpass-csv' | 'dashlane-csv' | 'keepass-xml' | 'keepassxc-csv' | 'protonpass-csv'
  | 'protonpass-json' | 'nordpass-csv' | 'keeper-csv' | 'enpass-json' | 'roboform-csv' | 'generic-csv';

export const FORMATS: { id: ImportFormat; label: string; how: string }[] = [
  { id: 'onepassword-1pux', label: '1Password (.1pux)', how: '1Password › File › Export › choose the account, 1PUX format.' },
  { id: 'onepassword-csv', label: '1Password (.csv)', how: '1Password › File › Export › choose the account, CSV format.' },
  { id: 'bitwarden-json', label: 'Bitwarden (.json)', how: 'Bitwarden web vault › Tools › Export vault, file format .json (not the encrypted one).' },
  { id: 'bitwarden-csv', label: 'Bitwarden (.csv)', how: 'Bitwarden web vault › Tools › Export vault, file format .csv.' },
  { id: 'chrome-csv', label: 'Chrome, Edge or Brave (.csv)', how: 'Browser settings › Passwords (Google Password Manager in Chrome) › Export passwords.' },
  { id: 'firefox-csv', label: 'Firefox (.csv)', how: 'Firefox › Passwords (about:logins) › the ⋯ menu › Export passwords.' },
  { id: 'apple-csv', label: 'Apple Passwords or Safari (.csv)', how: 'Passwords app (or Safari › Settings › Passwords) › File › Export All Passwords.' },
  { id: 'lastpass-csv', label: 'LastPass (.csv)', how: 'LastPass vault › Advanced options › Export, then save the CSV.' },
  { id: 'dashlane-csv', label: 'Dashlane (.csv)', how: 'Dashlane › Settings › Export data › CSV. Pick the zip as it is (or credentials.csv from it).' },
  { id: 'keepass-xml', label: 'KeePass (.xml)', how: 'KeePass › File › Export › KeePass XML (2.x), or KeePassXC › Database › Export › XML.' },
  { id: 'keepassxc-csv', label: 'KeePassXC (.csv)', how: 'KeePassXC › Database › Export › CSV File.' },
  { id: 'protonpass-csv', label: 'Proton Pass (.csv)', how: 'Proton Pass › Settings › Export, format CSV.' },
  { id: 'protonpass-json', label: 'Proton Pass (.json or .zip)', how: 'Proton Pass › Settings › Export, format JSON, without PGP encryption.' },
  { id: 'nordpass-csv', label: 'NordPass (.csv)', how: 'NordPass › Settings › Export items, as CSV.' },
  { id: 'keeper-csv', label: 'Keeper (.csv)', how: 'Keeper web vault › Settings › Export, format CSV.' },
  { id: 'enpass-json', label: 'Enpass (.json)', how: 'Enpass › File › Export, format .json.' },
  { id: 'roboform-csv', label: 'RoboForm (.csv)', how: 'RoboForm › Options › Account & Data › Export, as CSV.' },
  { id: 'generic-csv', label: 'Other password manager (.csv)', how: 'Any CSV export whose first row names the url, username and password columns.' },
];

export type ImportedItem = {
  kind: 'login' | 'card' | 'note';
  title: string;
  urls: string[];
  username?: string;
  password?: string;
  totp?: string;
  notes?: string;
  card?: { name?: string; number: string; expMonth?: string; expYear?: string; cvc?: string; zip?: string };
  folder?: string;
  sourceId?: string;
};

export type ImportResult = { format: ImportFormat; items: ImportedItem[]; skipped: number; warnings: string[] };

const MAX_ITEMS = 20_000;
const MAX_URLS = 10;
const MAX_NOTES = 10_000;
/** Only the phones make and keep passkeys: an import brings the login, never its passkey. */
const NO_PASSKEY = 'its passkey (passkeys are not imported: keep them in the old password manager or make new ones on your phone)';
const NO_FILES = 'its attached files (files are not imported)';
const MAX_ZIP_BYTES = 50 * 1024 * 1024;

// ---------- CSV (RFC 4180) ----------

/** Rows of a CSV text: quoted fields, "" inside quotes, CR/LF or LF line ends, newlines inside quotes, BOM stripped;
 * the separator as the to-do import finds it (`csvSeparator`), comma when the header has none. */
export function parseCsv(text: string): string[][] {
  const found = csvSeparator(text);
  text = found.body;
  const sep = found.sep ?? ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === '') { quoted = true; i++; continue; }
    if (c === sep) { row.push(field); field = ''; i++; continue; }
    if (c === '\r' || c === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += c; i++;
  }
  // The last line without a line end.
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// ---------- ZIP ----------

/** The files of a ZIP (stored or deflated entries, read from the central directory). Folders are left out. */
export function readZip(data: Buffer): Map<string, Buffer> {
  const eocd = findEocd(data);
  if (eocd < 0) throw new Error('This file is not a ZIP archive.');
  const count = data.readUInt16LE(eocd + 10);
  let p = data.readUInt32LE(eocd + 16);
  if (p === 0xffffffff || count === 0xffff) throw new Error('This ZIP archive is too big (ZIP64) to import.');
  const out = new Map<string, Buffer>();
  let total = 0;
  for (let k = 0; k < count; k++) {
    if (p + 46 > data.length || data.readUInt32LE(p) !== 0x02014b50) throw new Error('This ZIP archive is damaged.');
    const method = data.readUInt16LE(p + 10);
    const compSize = data.readUInt32LE(p + 20);
    const size = data.readUInt32LE(p + 24);
    const nameLen = data.readUInt16LE(p + 28);
    const extraLen = data.readUInt16LE(p + 30);
    const commentLen = data.readUInt16LE(p + 32);
    const local = data.readUInt32LE(p + 42);
    const name = data.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    total += size;
    if (total > MAX_ZIP_BYTES) throw new Error('This ZIP archive holds more than 50 MB: too big to import.');
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new Error('This ZIP archive is damaged.');
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const raw = data.subarray(start, start + compSize);
    if (raw.length !== compSize) throw new Error('This ZIP archive is damaged.');
    let body: Buffer;
    if (method === 0) body = Buffer.from(raw);
    else if (method === 8) {
      try { body = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) }); } catch { throw new Error('This ZIP archive is damaged.'); }
    } else throw new Error('This ZIP archive uses a compression Dreamshift cannot read.');
    out.set(name, body);
  }
  return out;
}

function isZip(data: Buffer): boolean {
  return data.length >= 4 && data.readUInt32LE(0) === 0x04034b50;
}

// ---------- XML (just enough for KeePass) ----------

export type XNode = { name: string; attrs: Record<string, string>; kids: XNode[]; text: string };

/** A tolerant XML reader: elements, attributes, text and CDATA; comments, declarations and DOCTYPE are skipped. */
export function parseXml(s: string): XNode {
  const root: XNode = { name: '#root', attrs: {}, kids: [], text: '' };
  const stack: XNode[] = [root];
  // How many elements of each name are open: a close tag with none open skips the walk down the stack, else
  // `<a>` × n then `</b>` × n walked all n open elements for each close tag (quadratic).
  const open = new Map<string, number>();
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    const top = stack[stack.length - 1];
    if (lt < 0) { top.text += decodeEntities(s.slice(i)); break; }
    if (lt > i) top.text += decodeEntities(s.slice(i, lt));
    if (s.startsWith('<!--', lt)) { const e = s.indexOf('-->', lt + 4); i = e < 0 ? s.length : e + 3; continue; }
    if (s.startsWith('<![CDATA[', lt)) {
      const e = s.indexOf(']]>', lt + 9);
      top.text += s.slice(lt + 9, e < 0 ? s.length : e);
      i = e < 0 ? s.length : e + 3;
      continue;
    }
    if (s.startsWith('<?', lt)) { const e = s.indexOf('?>', lt + 2); i = e < 0 ? s.length : e + 2; continue; }
    if (s.startsWith('<!', lt)) { const e = s.indexOf('>', lt + 2); i = e < 0 ? s.length : e + 1; continue; }
    // Find the tag's end, skipping '>' inside quoted attribute values.
    let j = lt + 1;
    let q = '';
    while (j < s.length) {
      const c = s[j];
      if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c; else if (c === '>') break;
      j++;
    }
    const tag = s.slice(lt + 1, j);
    i = j + 1;
    if (tag.startsWith('/')) {
      // Close up to the matching open element; a stray close tag is ignored.
      const name = tag.slice(1).trim();
      if (open.get(name)) {
        for (let n = stack.pop()!; ; n = stack.pop()!) {
          open.set(n.name, open.get(n.name)! - 1);
          if (n.name === name) break;
        }
      }
      continue;
    }
    const selfClosing = tag.endsWith('/');
    const body = selfClosing ? tag.slice(0, -1) : tag;
    const m = /^\s*([^\s/>]+)/.exec(body);
    if (!m) continue;
    const node: XNode = { name: m[1], attrs: {}, kids: [], text: '' };
    for (const a of body.slice(m[0].length).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[a[1]] = decodeEntities(a[2] ?? a[3] ?? '');
    top.kids.push(node);
    if (!selfClosing) {
      stack.push(node);
      open.set(node.name, (open.get(node.name) ?? 0) + 1);
    }
  }
  return root;
}

const kid = (n: XNode | undefined, name: string) => n?.kids.find((k) => k.name === name);
const kids = (n: XNode | undefined, name: string) => (n ? n.kids.filter((k) => k.name === name) : []);

// ---------- Shared helpers ----------

/** An item as a parser finds it, before the common clean-up in `finish`. */
type Raw = {
  kind?: 'login' | 'card' | 'note';
  title?: string;
  urls?: (string | undefined | null)[];
  username?: string;
  password?: string;
  totp?: string;
  notes?: string;
  card?: { name?: string; number?: string; expMonth?: string | number; expYear?: string | number; cvc?: string; zip?: string; expiry?: string | number };
  folder?: string;
  sourceId?: string;
  /** The item's other fields that have no place of their own, hidden or plain (a PIN, a security answer, a custom text
   *  field): kept in the notes as `name: value`, each once, never a copy of the username or password. The one way every
   *  format brings them along. */
  extra?: { name: string; value: string }[];
};

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const clean = (v: unknown): string | undefined => { const s = str(v).trim(); return s || undefined; };

/** A URL as given when it is http(s) or a bare host (maybe with a path), or an Android app (`androidapp://<package>`,
 *  the phone app fills that app with it); other schemes are dropped. */
function okUrl(u: string): string | undefined {
  const s = u.trim();
  if (!s || /\s/.test(s)) return undefined;
  // Google Password Manager (Chrome, Edge, Brave) names an app `android://<certificate hash>@<package>/`: the app is the
  // package, as Bitwarden reads it; the hash is not kept.
  const google = /^android:\/\/\S*@([^/@]+)\/?$/i.exec(s);
  if (google) return okUrl(`androidapp://${google[1]}`);
  if (/^androidapp:\/\//i.test(s)) return /^androidapp:\/\/[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+\/?$/.test(s) ? s.replace(/^androidapp/i, 'androidapp').replace(/\/$/, '') : undefined;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/:]+:\d+(\/|$)/.test(s)) return undefined; // another scheme (host:port stays)
  return /^(localhost|[^/.:]+(\.[^/.:]+)+|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/.*)?$/i.test(s) ? s : undefined;
}

function hostOf(u: string): string | undefined {
  try { return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname || undefined; } catch { return undefined; }
}

const twoDigits = (m: number) => (m >= 1 && m <= 12 ? String(m).padStart(2, '0') : undefined);
function fullYear(y: string): string | undefined {
  if (/^\d{4}$/.test(y)) return y;
  if (/^\d{2}$/.test(y)) return `20${y}`;
  return undefined;
}

/** Month and year from "MM/YY", "MM/YYYY", "MM-YYYY", "YYYY-MM", "YYYYMM" (also a number) or "MMYY". */
function parseExpiry(v: string | number | undefined): { expMonth?: string; expYear?: string } {
  const s = str(v).trim();
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4})[-/.](\d{1,2})$/.exec(s))) return { expYear: m[1], expMonth: twoDigits(+m[2]) };
  if ((m = /^(\d{1,2})\s*[-/.]\s*(\d{2}|\d{4})$/.exec(s))) return { expMonth: twoDigits(+m[1]), expYear: fullYear(m[2]) };
  if ((m = /^(\d{4})(\d{2})$/.exec(s))) return { expYear: m[1], expMonth: twoDigits(+m[2]) };
  if ((m = /^(\d{2})(\d{2})$/.exec(s))) return { expMonth: twoDigits(+m[1]), expYear: fullYear(m[2]) };
  return {};
}

function finishCard(c: NonNullable<Raw['card']>): ImportedItem['card'] | undefined {
  const number = str(c.number).replace(/\D/g, '');
  if (!number) return undefined;
  const fromExpiry = parseExpiry(c.expiry);
  const monthNum = parseInt(str(c.expMonth), 10);
  const expMonth = (Number.isFinite(monthNum) ? twoDigits(monthNum) : undefined) ?? fromExpiry.expMonth;
  const expYear = fullYear(str(c.expYear).trim()) ?? fromExpiry.expYear;
  const out: NonNullable<ImportedItem['card']> = { number };
  const name = clean(c.name); if (name) out.name = name;
  if (expMonth) out.expMonth = expMonth;
  if (expYear) out.expYear = expYear;
  const cvc = clean(c.cvc); if (cvc) out.cvc = cvc;
  const zip = clean(c.zip); if (zip) out.zip = zip;
  return out;
}

/** The common clean-up: trims, dedupes and caps URLs, caps notes, picks the kind and a title. Null = nothing useful.
 *  What the caps leave out goes to `lack`, so the import tells it. */
function finish(r: Raw, lack: (what: string) => void): ImportedItem | null {
  const urls: string[] = [];
  let tooMany = false;
  const odd: string[] = []; // a website Dreamshift does not open (ftp://, cmd://): kept in the notes
  for (const u of r.urls ?? []) {
    const ok = okUrl(str(u));
    if (!ok) { if (/\w/.test(str(u))) odd.push(str(u).trim()); continue; }
    if (urls.includes(ok)) continue;
    if (urls.length < MAX_URLS) urls.push(ok);
    else tooMany = true;
  }
  if (tooMany) lack(`its websites after the first ${MAX_URLS}`);
  const username = clean(r.username);
  const password = str(r.password) || undefined; // a password is kept exactly, spaces too
  const totp = clean(r.totp);
  const card = r.kind === 'card' && r.card ? finishCard(r.card) : undefined;
  // A card without a number is no card: what it has stays in the notes.
  const cardless = r.kind === 'card' && r.card && !card ? [{ name: 'Cardholder', value: str(r.card.name) }, { name: 'Expires', value: [str(r.card.expMonth), str(r.card.expYear)].filter(Boolean).join('/') || str(r.card.expiry) }, { name: 'CVC', value: str(r.card.cvc) }, { name: 'ZIP', value: str(r.card.zip) }] : [];
  const more: string[] = [];
  for (const f of [...(r.extra ?? []), ...cardless, ...odd.map((value) => ({ name: 'Website', value }))]) {
    const value = str(f.value);
    if (!value.trim() || value.trim() === username || value === password) continue;
    const line = `${str(f.name).trim() || 'Field'}: ${value}`;
    if (!more.includes(line)) more.push(line);
  }
  let notes = [str(r.notes).trim(), ...more].filter(Boolean).join('\n') || undefined;
  if (notes && notes.length > MAX_NOTES) {
    notes = notes.slice(0, MAX_NOTES);
    lack(`the end of its notes after ${MAX_NOTES} characters`);
  }
  if (!password && !username && !totp && !notes && !card) return null;
  const kind: ImportedItem['kind'] = card ? 'card' : !password && !username && !totp ? 'note' : 'login';
  const web = urls.find((u) => !/^androidapp:/i.test(u));
  const title = clean(r.title) ?? (web && hostOf(web)) ?? username ?? 'Untitled';
  const item: ImportedItem = { kind, title, urls };
  if (username) item.username = username;
  if (password) item.password = password;
  if (totp) item.totp = totp;
  if (notes) item.notes = notes;
  if (card) item.card = card;
  const folder = clean(r.folder); if (folder) item.folder = folder;
  const sourceId = clean(r.sourceId); if (sourceId) item.sourceId = sourceId;
  return item;
}

/** Collects the items of one file: counts what is skipped and stops at MAX_ITEMS. */
class Out {
  items: ImportedItem[] = [];
  skipped = 0;
  cut = 0;
  warnings: string[] = [];
  notes = new Map<string, number>(); // warning text → how many items it is about
  add(r: Raw | null) {
    const it = r ? finish(r, (what) => this.lack(what)) : null;
    if (!it) { if (r) this.skip('nothing to keep in it (no username, password, code, notes or card)'); else this.skipped++; return; }
    if (this.items.length >= MAX_ITEMS) { this.cut++; return; }
    this.items.push(it);
  }
  /** Skip an item on purpose, with a reason told once at the end (e.g. "archived"). */
  skip(reason: string) {
    this.skipped++;
    this.note(`left out: ${reason}`);
  }
  /** An item comes in without a part of it (its passkey, its attached files), told the same way. */
  lack(what: string) {
    this.note(`came in without ${what}`);
  }
  private note(text: string) {
    this.notes.set(text, (this.notes.get(text) ?? 0) + 1);
  }
  result(format: ImportFormat): ImportResult {
    const warnings = [...this.warnings];
    for (const [text, n] of this.notes) warnings.push(`${n} ${n === 1 ? 'item' : 'items'} ${text}.`);
    if (this.cut) warnings.push(`The file has more than ${MAX_ITEMS} items: only the first ${MAX_ITEMS} were imported, ${this.cut} were not.`);
    return { format, items: this.items, skipped: this.skipped, warnings };
  }
}

/** The file's text, read like the to-do import's CSV: a byte order mark decides, else UTF-8, else Windows-1252 (a CSV
 *  Excel saved again on Windows). Read as UTF-8 only, a password with an ü would come in damaged without a warning. */
const text = (data: Buffer): string => csvText(data);

function readJson(data: Buffer): unknown {
  // JSON.parse's own message can quote a piece of the file: never pass it on.
  try { return JSON.parse(text(data)); } catch { throw new Error('This file is not valid JSON.'); }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
// A comma also occurs inside an address, so it separates two only when a new address follows.
const URL_BREAK = /\n|,(?=\s*(?:[a-z][a-z0-9+.-]*:\/\/|[\w-]+(?:\.[\w-]+)+(?:[/:]|\s*(?:[,\n]|$))))/i;
const splitUrls = (s: string | undefined) => (s ? s.split(URL_BREAK) : []);
const isBlankRow = (row: string[]) => row.every((c) => !c.trim());

// ---------- CSV formats ----------

const norm = (h: string) => h.trim().toLowerCase();

/** Which app a CSV comes from, by its header row (case-insensitive). */
function csvFormatOf(rows: string[][]): ImportFormat | null {
  if (!rows.length) return null;
  const head = new Set(rows[0].map(norm));
  const has = (...names: string[]) => names.every((n) => head.has(n));
  if (has('type', 'name', 'login_uri', 'login_username', 'login_password')) return 'bitwarden-csv';
  if (has('type', 'name', 'url', 'email', 'username', 'password', 'note', 'totp', 'vault')) return 'protonpass-csv';
  if (has('name', 'url', 'username', 'password', 'note') && (has('cardnumber') || has('additional_urls'))) return 'nordpass-csv';
  if (has('url', 'username', 'password', 'extra', 'name', 'grouping')) return 'lastpass-csv';
  if (has('username', 'title', 'password', 'note', 'url') && (has('username2') || has('category') || has('otpsecret') || has('otpurl'))) return 'dashlane-csv';
  if (has('group', 'title', 'username', 'password', 'url', 'notes')) return 'keepassxc-csv';
  if (has('title', 'url', 'username', 'password') && (has('archived') || has('favorite') || has('tags'))) return 'onepassword-csv';
  if (has('title', 'url', 'username', 'password') && (has('otpauth') || has('notes'))) return 'apple-csv';
  if (has('url', 'username', 'password', 'httprealm', 'formactionorigin')) return 'firefox-csv';
  if (has('name', 'url', 'login', 'pwd')) return 'roboform-csv';
  if (has('title', 'login', 'password', 'website address')) return 'keeper-csv';
  if (has('name', 'url', 'username', 'password')) return 'chrome-csv';
  if (genericColumns(rows[0])) return 'generic-csv';
  if (looksLikeKeeperWithoutHeader(rows)) return 'keeper-csv';
  return null;
}

const KEEPER_COLUMNS = ['folder', 'title', 'login', 'password', 'website address', 'notes'];

/** Keeper can export without a header: Folder, Title, Login, Password, Website Address, Notes, then custom fields. */
function looksLikeKeeperWithoutHeader(rows: string[][]): boolean {
  const data = rows.filter((r) => !isBlankRow(r));
  if (!data.length || data.some((r) => r.length < 6)) return false;
  const sample = data.slice(0, 50);
  const urlish = sample.filter((r) => !r[4].trim() || okUrl(r[4])).length;
  return urlish >= Math.ceil(sample.length * 0.8);
}

/** Column positions for an unknown CSV: needs a password column and a url or username column. */
function genericColumns(header: string[]) {
  const h = header.map(norm);
  const find = (...names: string[]) => { for (const n of names) { const i = h.indexOf(n); if (i >= 0) return i; } return -1; };
  const cols = {
    url: find('url', 'website', 'web site', 'website address', 'login_uri', 'uri', 'urls', 'address', 'link', 'hostname', 'site'),
    username: find('username', 'user name', 'login', 'login name', 'user', 'email', 'e-mail', 'login_username', 'account'),
    password: find('password', 'pass', 'passwd', 'pwd', 'login_password'),
    title: find('title', 'name', 'item name', 'description', 'service'),
    notes: find('notes', 'note', 'comments', 'comment', 'extra', 'memo'),
    totp: find('totp', 'otp', 'otpauth', 'otp url', 'otpsecret', '2fa', 'login_totp'),
    folder: find('folder', 'group', 'category', 'vault', 'collection'),
  };
  return cols.password >= 0 && (cols.url >= 0 || cols.username >= 0) ? cols : null;
}

/** Rows as records keyed by the lower-case header name. */
function records(rows: string[][], header?: string[]): Record<string, string>[] {
  const head = (header ?? rows[0] ?? []).map(norm);
  const body = header ? rows : rows.slice(1);
  return body.map((row) => {
    const r: Record<string, string> = {};
    head.forEach((h, i) => { if (!(h in r)) r[h] = row[i] ?? ''; });
    // Cells past the header (custom fields in some exports) stay reachable by index.
    row.forEach((c, i) => { r[`#${i}`] = c; });
    return r;
  });
}

function parseCsvFormat(format: ImportFormat, data: Buffer, out: Out) {
  const rows = parseCsv(text(data));
  const keeperHeadless = format === 'keeper-csv' && !rows[0]?.map(norm).includes('website address');
  const recs = records(rows.filter((r, i) => (i === 0 && !keeperHeadless) || !isBlankRow(r)), keeperHeadless ? KEEPER_COLUMNS : undefined);
  const yes = (v: string | undefined) => /^(true|1|yes)$/i.test((v ?? '').trim());
  for (const r of recs) {
    switch (format) {
      case 'chrome-csv':
        out.add({ title: r.name, urls: [r.url], username: r.username, password: r.password, notes: r.note });
        break;
      case 'firefox-csv':
        out.add({ urls: [r.url], username: r.username, password: r.password, sourceId: r.guid });
        break;
      case 'apple-csv':
        out.add({ title: r.title, urls: [r.url], username: r.username, password: r.password, notes: r.notes, totp: r.otpauth });
        break;
      case 'onepassword-csv':
        if (yes(r.archived)) { out.skip('archived in 1Password'); break; }
        out.add({ title: r.title, urls: splitUrls(r.url), username: r.username, password: r.password, totp: r.otpauth, notes: r.notes, folder: r.vault });
        break;
      case 'lastpass-csv': {
        // LastPass marks secure notes with the url "http://sn"; their text is in "extra".
        const note = (r.url ?? '').trim() === 'http://sn';
        out.add({ kind: note ? 'note' : 'login', title: r.name, urls: note ? [] : [r.url], username: r.username, password: r.password, totp: r.totp, notes: r.extra, folder: r.grouping });
        break;
      }
      case 'bitwarden-csv': {
        const type = (r.type ?? '').trim().toLowerCase();
        if (type && type !== 'login' && type !== 'note') {
          const known = type === 'card' || type === 'identity' || type === 'sshkey';
          out.skip(known ? `the Bitwarden type "${type}" is not imported` : 'other Bitwarden types are not imported');
          break;
        }
        out.add({ title: r.name, urls: splitUrls(r.login_uri), username: r.login_username, password: r.login_password, totp: r.login_totp, notes: r.notes, folder: r.folder || r.collections, extra: nameValueLines(r.fields) });
        break;
      }
      case 'dashlane-csv':
        out.add({ title: r.title, urls: [r.url], username: r.username || r.username2 || r.username3, password: r.password, totp: r.otpsecret || r.otpurl, notes: r.note, folder: r.category });
        break;
      case 'keepassxc-csv': {
        const path = (r.group ?? '').split('/').map((s) => s.trim()).filter(Boolean);
        if (path.includes('Recycle Bin')) { out.skip('in the KeePassXC recycle bin'); break; }
        out.add({ title: r.title, urls: [r.url], username: r.username, password: r.password, totp: r.totp, notes: r.notes, folder: path.slice(1).join('/') });
        break;
      }
      case 'protonpass-csv': {
        const type = (r.type ?? '').trim().toLowerCase();
        if (type === 'alias' || type === 'identity') { out.skip(`Proton Pass ${type} items are not imported`); break; }
        if (type === 'creditcard') { out.skip('Proton Pass CSV exports leave card details out, use the JSON export for cards'); break; }
        out.add({ kind: type === 'note' ? 'note' : 'login', title: r.name, urls: splitUrls(r.url), username: r.username || r.email, password: r.password, totp: r.totp, notes: r.note, folder: r.vault });
        break;
      }
      case 'nordpass-csv': {
        const type = (r.type ?? '').trim().toLowerCase();
        if (type === 'folder') break; // a folder's own row, no item
        if (type === 'identity') { out.skip('NordPass identities are not imported'); break; }
        if (type === 'credit_card') {
          out.add({ kind: 'card', title: r.name, urls: [], notes: r.note, folder: r.folder, card: { name: r.cardholdername, number: r.cardnumber, cvc: r.cvc, expiry: r.expirydate, zip: r.zipcode }, extra: nordpassFields(r.custom_fields) });
          break;
        }
        out.add({ kind: type === 'note' ? 'note' : 'login', title: r.name, urls: [r.url, ...nordpassUrls(r.additional_urls)], username: r.username || r.email, password: r.password, notes: r.note, folder: r.folder, extra: nordpassFields(r.custom_fields) });
        break;
      }
      case 'keeper-csv': {
        // Custom fields come in name, value pairs after the known columns; Keeper keeps TOTP there as an otpauth URI.
        let totp: string | undefined;
        const extra: NonNullable<Raw['extra']> = [];
        for (let i = 7; r[`#${i}`] !== undefined; i += 2) {
          const value = r[`#${i + 1}`] ?? '';
          if (!totp && /^otpauth:\/\//i.test(value.trim())) totp = value;
          else extra.push({ name: r[`#${i}`], value });
        }
        out.add({ title: r.title, urls: [r['website address']], username: r.login, password: r.password, notes: r.notes, folder: r.folder || r['shared folder'], totp, extra });
        break;
      }
      case 'roboform-csv':
        out.add({ title: r.name, urls: [r.url, r.matchurl], username: r.login, password: r.pwd, notes: r.note, folder: (r.folder ?? '').replace(/^\/+/, ''), extra: [{ name: 'RoboForm fields', value: r.rffieldsv2 ?? '' }] });
        break;
      case 'generic-csv': {
        const cols = genericColumns(rows[0] ?? []);
        if (!cols) throw new Error('This CSV needs a password column and a URL or username column in its first row.');
        const at = (i: number) => (i >= 0 ? r[`#${i}`] : undefined);
        const used = new Set(Object.values(cols));
        const extra = (rows[0] ?? []).flatMap((name, i) => (used.has(i) ? [] : [{ name, value: at(i) ?? '' }]));
        out.add({ title: at(cols.title), urls: splitUrls(at(cols.url)), username: at(cols.username), password: at(cols.password), notes: at(cols.notes), totp: at(cols.totp), folder: at(cols.folder), extra });
        break;
      }
      default:
        throw new Error('This format is not a CSV format.');
    }
  }
}

/** NordPass writes additional URLs as a JSON list, older exports as plain text. */
function nordpassUrls(v: string | undefined): string[] {
  const s = (v ?? '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try { return arr(JSON.parse(s)).map((u) => (typeof u === 'string' ? u : str(obj(u).url))); } catch { /* fall through */ }
  }
  return splitUrls(s);
}

/** NordPass's custom fields (a JSON list), hidden or plain. */
function nordpassFields(v: string | undefined): Raw['extra'] {
  try { return arr(JSON.parse(v ?? '')).map(obj).map((f) => ({ name: str(f.label), value: str(f.value) })); } catch { return []; }
}

/** `name: value` lines (Bitwarden's CSV `fields` column). */
function nameValueLines(v: string | undefined): Raw['extra'] {
  return (v ?? '').split('\n').map((l) => /^([^:]*):\s?(.*)$/.exec(l)).filter((m) => m !== null).map((m) => ({ name: m[1], value: m[2] }));
}

// ---------- JSON formats ----------

function parseBitwarden(json: unknown, out: Out) {
  const j = obj(json);
  if (j.encrypted === true) throw new Error('This Bitwarden export is encrypted: export it again as unencrypted JSON.');
  const folders = new Map<string, string>();
  for (const f of [...arr(j.folders), ...arr(j.collections)]) folders.set(str(obj(f).id), str(obj(f).name));
  for (const x of arr(j.items)) {
    const it = obj(x);
    const folder = folders.get(str(it.folderId)) ?? folders.get(str(arr(it.collectionIds)[0]));
    // Custom fields: text, hidden and boolean (0, 1, 2 of Bitwarden's FieldType); a linked one (3) only points at another.
    const extra = arr(it.fields).map(obj).filter((f) => f.type !== 3).map((f) => ({ name: str(f.name), value: str(f.value) }));
    const base = { title: str(it.name), notes: str(it.notes), folder, sourceId: str(it.id), extra };
    if (it.deletedDate) { out.skip('in the Bitwarden trash'); continue; }
    if (it.type === 1) {
      const login = obj(it.login);
      if (arr(login.fido2Credentials).length) out.lack(NO_PASSKEY);
      out.add({ ...base, urls: arr(login.uris).map((u) => str(obj(u).uri)), username: str(login.username), password: str(login.password), totp: str(login.totp) });
    } else if (it.type === 2) out.add({ ...base, kind: 'note', urls: [] });
    else if (it.type === 3) {
      const c = obj(it.card);
      out.add({ ...base, kind: 'card', urls: [], card: { name: str(c.cardholderName), number: str(c.number), expMonth: str(c.expMonth), expYear: str(c.expYear), cvc: str(c.code) } });
    } else out.skip('Bitwarden identities and SSH keys are not imported');
  }
}

function parseEnpass(json: unknown, out: Out) {
  const j = obj(json);
  const folders = new Map<string, string>();
  for (const f of arr(j.folders)) folders.set(str(obj(f).uuid), str(obj(f).title));
  for (const x of arr(j.items)) {
    const it = obj(x);
    if (it.trashed === 1 || it.trashed === true) { out.skip('in the Enpass trash'); continue; }
    if (it.archived === 1 || it.archived === true) { out.skip('archived in Enpass'); continue; }
    const fields = arr(it.fields).map(obj).filter((f) => !(f.deleted === 1 || f.deleted === true) && str(f.value).trim());
    const ofType = (...types: string[]) => fields.find((f) => types.includes(str(f.type)))?.value as string | undefined;
    const byLabel = (re: RegExp) => fields.find((f) => re.test(str(f.label)))?.value as string | undefined;
    const extra = (...used: (string | undefined)[]) => fields.filter((f) => !used.includes(str(f.value))).map((f) => ({ name: str(f.label), value: str(f.value) }));
    if (arr(it.attachments).length) out.lack(NO_FILES);
    const base = { title: str(it.title), notes: str(it.note), folder: folders.get(str(arr(it.folders)[0])), sourceId: str(it.uuid) };
    const number = ofType('ccNumber');
    if (str(it.category) === 'creditcard' || number) {
      out.add({ ...base, kind: 'card', urls: [], card: { name: ofType('ccName'), number, cvc: ofType('ccCvc'), expiry: ofType('ccExpiry'), zip: byLabel(/zip|postal/i) }, extra: extra(number, ofType('ccCvc'), ofType('ccName'), ofType('ccExpiry'), byLabel(/zip|postal/i)) });
      continue;
    }
    const urls = fields.filter((f) => f.type === 'url').map((f) => str(f.value));
    out.add({
      ...base,
      urls,
      username: ofType('username') ?? ofType('email'),
      password: ofType('password'),
      totp: ofType('totp'),
      extra: extra(ofType('password'), ofType('totp'), ...urls),
    });
  }
}

function parseProtonJson(json: unknown, out: Out) {
  const j = obj(json);
  if (j.encrypted === true) throw new Error('This Proton Pass export is encrypted: export it again without PGP encryption.');
  for (const v of Object.values(obj(j.vaults))) {
    const vault = obj(v);
    for (const x of arr(vault.items)) {
      const it = obj(x);
      const data = obj(it.data);
      const meta = obj(data.metadata);
      const content = obj(data.content);
      const type = str(data.type);
      if (it.state === 2) { out.skip('in the Proton Pass trash'); continue; }
      // Extra fields of every type (text, hidden, totp, timestamp, …): the value is the one in its data.
      const fields = arr(data.extraFields).map(obj).map((f) => ({ type: str(f.type), name: str(f.fieldName), value: Object.values(obj(f.data)).map((v) => (v && typeof v === 'object' ? Object.values(v).map(str).filter(Boolean).join(' ') : str(v))).find((v) => v.trim()) ?? '' }));
      const codes = fields.filter((f) => f.type === 'totp' && f.value.trim());
      // A login without a 2FA code of its own takes the first extra one; the others go to the notes.
      const totp = type === 'login' ? str(content.totpUri) || codes.shift()?.value : undefined;
      const more = [...fields.filter((f) => f.type !== 'totp'), ...codes].map(({ name, value }) => ({ name, value }));
      const base = { title: str(meta.name), notes: str(meta.note), folder: str(vault.name), sourceId: str(it.itemId), extra: more };
      if (type === 'login') {
        if (arr(content.passkeys).length) out.lack(NO_PASSKEY);
        out.add({ ...base, urls: arr(content.urls).map(str), username: str(content.itemUsername) || str(content.username) || str(content.itemEmail), password: str(content.password), totp });
      } else if (type === 'note') out.add({ ...base, kind: 'note', urls: [] });
      else if (type === 'creditCard') {
        out.add({ ...base, kind: 'card', urls: [], card: { name: str(content.cardholderName), number: str(content.number), cvc: str(content.verificationNumber), expiry: str(content.expirationDate) }, extra: [...more, { name: 'PIN', value: str(content.pin) }] });
      } else out.skip('Proton Pass aliases, identities and other kinds are not imported');
    }
  }
}

// ---------- 1Password 1PUX ----------

/** One field value of a 1PUX section: `{ string: … }`, `{ concealed: … }`, `{ totp: … }`, `{ monthYear: 202712 }`, … */
const valueOf = (v: unknown): { key: string; value: unknown } => {
  const o = obj(v);
  const key = Object.keys(o)[0] ?? '';
  return { key, value: o[key] };
};

/** A 1PUX field's value as text: plain values as they are, an SSH key by its private key, others by their parts. */
const fieldText = (key: string, v: unknown): string => {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  const o = obj(v);
  if (key === 'sshKey') return str(o.privateKey);
  if (key === 'email') return str(o.email_address);
  return Object.values(o).map(str).filter(Boolean).join(', ');
};

function parse1pux(files: Map<string, Buffer>, out: Out) {
  const raw = files.get('export.data');
  if (!raw) throw new Error('This .1pux file has no export.data inside.');
  const j = obj(readJson(raw));
  for (const a of arr(j.accounts)) {
    for (const v of arr(obj(a).vaults)) {
      const vault = obj(v);
      const folder = str(obj(vault.attrs).name);
      for (const x of arr(vault.items)) {
        const it = obj(x);
        if (it.state === 'archived') { out.skip('archived in 1Password'); continue; }
        const overview = obj(it.overview);
        const details = obj(it.details);
        if (it.categoryUuid === '006') { out.skip('1Password documents are files, which are not imported'); continue; }
        const urls = [...arr(overview.urls).map((u) => str(obj(u).url)), str(overview.url)];
        // Login fields: by designation, else the first password field and the first text/email field.
        const loginFields = arr(details.loginFields).map(obj);
        const byDesignation = (d: string) => loginFields.find((f) => f.designation === d)?.value;
        let username = str(byDesignation('username'));
        let password = str(byDesignation('password')) || str(details.password);
        if (!password) password = str(loginFields.find((f) => f.fieldType === 'P')?.value);
        if (!username) username = str(loginFields.find((f) => (f.fieldType === 'T' || f.fieldType === 'E') && /user|mail|login/i.test(str(f.name)))?.value);
        let totp = '';
        const card: NonNullable<Raw['card']> = {};
        const extra: NonNullable<Raw['extra']> = [];
        let files = false;
        const sections = arr(details.sections).map((s) => arr(obj(s).fields).map(obj));
        // Card fields only on a card: an identity's address stays its own field.
        const isCard = it.categoryUuid === '002' || sections.some((fs) => fs.some((f) => { const v = valueOf(f.value); return v.key === 'creditCardNumber' && !!str(v.value).trim(); }));
        for (const fields of sections) {
          for (const f of fields) {
            const { key, value } = valueOf(f.value);
            const id = str(f.id);
            if (key === 'file') { files = true; continue; }
            if (key === 'totp' && !totp) totp = str(value);
            else if (isCard && key === 'creditCardNumber') card.number = str(value);
            else if (isCard && key === 'monthYear' && /expir/i.test(id + str(f.title))) card.expiry = str(value);
            else if (isCard && id === 'cvv') card.cvc = str(value);
            else if (isCard && id === 'cardholder') card.name = str(value);
            else if (isCard && key === 'address' && !card.zip) card.zip = str(obj(value).zip);
            else if (isCard && /zip|postal/i.test(id) && !card.zip) card.zip = str(value);
            else if (!username && key === 'string' && /^username$/i.test(id + '')) username = str(value);
            else if (!password && key === 'concealed' && /^(password|credential)$/i.test(id)) password = str(value);
            else extra.push({ name: str(f.title) || id, value: fieldText(key, value) });
          }
        }
        if (files) out.lack(NO_FILES);
        out.add({
          kind: isCard ? 'card' : it.categoryUuid === '003' ? 'note' : 'login',
          title: str(overview.title),
          urls,
          username,
          password,
          totp,
          notes: str(details.notesPlain),
          extra,
          card: isCard ? card : undefined,
          folder,
          sourceId: str(it.uuid),
        });
      }
    }
  }
}

// ---------- KeePass XML ----------

/** The strings where KeePassXC and KeePass2Android keep an entry's additional websites (as in keepassxc.ts). */
const KEEPASS_MORE_URLS = /^(KP2A_URL(_\d+)?|URL_\d+)$/i;

/** The strings of a KeePass entry the import has a place for; every other string goes into the notes. */
const KEEPASS_KEYS = new Set(['Title', 'URL', 'UserName', 'Password', 'Notes', 'otp', 'TimeOtp-Secret-Base32', 'TOTP Seed']);
/** KeePassXC keeps an entry's passkey in strings of this prefix. */
const KEEPASS_PASSKEY = /^KPEX_PASSKEY_/;

function parseKeepassXml(data: Buffer, out: Out) {
  const doc = parseXml(text(data));
  const file = kid(doc, 'KeePassFile');
  const top = kid(kid(file, 'Root'), 'Group');
  if (!top) throw new Error('This XML file is not a KeePass export.');
  const recycleId = kid(kid(file, 'Meta'), 'RecycleBinUUID')?.text.trim();
  // The top group is the database itself: folders start below it.
  const walk = (g: XNode, path: string[]) => {
    for (const e of kids(g, 'Entry')) {
      const s: Record<string, string> = {};
      const extra: NonNullable<Raw['extra']> = [];
      let passkey = false;
      for (const st of kids(e, 'String')) {
        const key = kid(st, 'Key')?.text ?? '';
        const val = kid(st, 'Value');
        s[key] = val?.text ?? '';
        if (KEEPASS_PASSKEY.test(key)) passkey = true;
        else if (!KEEPASS_KEYS.has(key) && !KEEPASS_MORE_URLS.test(key)) extra.push({ name: key, value: val?.text ?? '' });
      }
      if (passkey) out.lack(NO_PASSKEY);
      if (kids(e, 'Binary').length) out.lack(NO_FILES);
      out.add({
        title: s.Title,
        urls: [s.URL, ...Object.keys(s).filter((k) => KEEPASS_MORE_URLS.test(k)).map((k) => s[k])],
        username: s.UserName,
        password: s.Password,
        notes: s.Notes,
        totp: s.otp || s['TimeOtp-Secret-Base32'] || s['TOTP Seed'],
        folder: path.join('/'),
        sourceId: kid(e, 'UUID')?.text.trim(),
        extra,
      });
    }
    for (const sub of kids(g, 'Group')) {
      const name = kid(sub, 'Name')?.text.trim() ?? '';
      const id = kid(sub, 'UUID')?.text.trim();
      if ((recycleId && id === recycleId) || name === 'Recycle Bin') {
        const n = countEntries(sub);
        for (let k = 0; k < n; k++) out.skip('in the KeePass recycle bin');
        continue;
      }
      walk(sub, [...path, name]);
    }
  };
  walk(top, []);
}

function countEntries(g: XNode): number {
  return kids(g, 'Entry').length + kids(g, 'Group').reduce((n, sub) => n + countEntries(sub), 0);
}

// ---------- Detection and the entry point ----------

const extOf = (fileName: string) => (/\.([a-z0-9]+)$/i.exec(fileName)?.[1] ?? '').toLowerCase();

/** The logins inside a Dashlane CSV export zip ("credentials.csv"; its other files are told as left out). */
function dashlaneCsvIn(files: Map<string, Buffer>): Buffer | undefined {
  for (const [name, body] of files) if (/(^|\/)credentials\.csv$/i.test(name)) return body;
  return undefined;
}

/** The JSON inside a Proton Pass zip ("Proton Pass/data.json"). */
function protonJsonIn(files: Map<string, Buffer>): Buffer | undefined {
  for (const [name, body] of files) if (/(^|\/)data\.json$/i.test(name)) return body;
  return undefined;
}

function jsonFormatOf(j: unknown): ImportFormat | null {
  const o = obj(j);
  if (o.vaults && typeof o.vaults === 'object' && !Array.isArray(o.vaults)) return 'protonpass-json';
  const items = arr(o.items).map(obj);
  if (Array.isArray(o.items) && items.some((i) => Array.isArray(i.fields) && 'category' in i)) return 'enpass-json';
  if ('encrypted' in o || (Array.isArray(o.items) && (Array.isArray(o.folders) || items.some((i) => typeof i.type === 'number')))) return 'bitwarden-json';
  return null;
}

/** Which export a file is, from its name and its content. Null when Dreamshift does not know it. */
export function detectFormat(fileName: string, data: Buffer): ImportFormat | null {
  const ext = extOf(fileName);
  if (isZip(data) || ext === '1pux' || ext === 'zip') {
    if (!isZip(data)) return null;
    let files: Map<string, Buffer>;
    try { files = readZip(data); } catch { return null; }
    if (files.has('export.data')) return 'onepassword-1pux';
    if (dashlaneCsvIn(files)) return 'dashlane-csv';
    const proton = protonJsonIn(files);
    if (proton) { try { return jsonFormatOf(JSON.parse(text(proton))) === 'protonpass-json' ? 'protonpass-json' : null; } catch { return null; } }
    return null;
  }
  const s = text(data).trimStart();
  if (ext === 'xml' || s.startsWith('<')) return /<KeePassFile[\s>]/.test(s) ? 'keepass-xml' : null;
  if (ext === 'json' || s.startsWith('{') || s.startsWith('[')) {
    try { return jsonFormatOf(JSON.parse(s)); } catch { return null; }
  }
  // CSV: the first lines are enough to read the header.
  return csvFormatOf(parseCsv(s.slice(0, 64 * 1024)).filter((r, i) => i === 0 || !isBlankRow(r)).slice(0, 51));
}

const labelOf = (f: ImportFormat) => FORMATS.find((x) => x.id === f)?.label ?? f;

/** Read an export file. `format` overrides the detection. Throws an Error with a readable message (never a value of the file). */
export function parseImport(fileName: string, data: Buffer, format?: ImportFormat): ImportResult {
  const f = format ?? detectFormat(fileName, data);
  if (!f) throw new Error(`Dreamshift does not know this file's format. It reads: ${FORMATS.map((x) => x.label).join(', ')}.`);
  const out = new Out();
  switch (f) {
    case 'onepassword-1pux':
      parse1pux(readZip(data), out);
      break;
    case 'bitwarden-json':
      parseBitwarden(readJson(data), out);
      break;
    case 'enpass-json':
      parseEnpass(readJson(data), out);
      break;
    case 'protonpass-json': {
      let body = data;
      if (isZip(data)) {
        const inner = protonJsonIn(readZip(data));
        if (!inner) throw new Error('This Proton Pass zip has no data.json inside.');
        body = inner;
      }
      parseProtonJson(readJson(body), out);
      break;
    }
    case 'keepass-xml':
      parseKeepassXml(data, out);
      break;
    case 'dashlane-csv':
      if (isZip(data)) {
        const files = readZip(data);
        const inner = dashlaneCsvIn(files);
        if (!inner) throw new Error('This Dashlane zip has no credentials.csv inside.');
        parseCsvFormat(f, inner, out);
        // Its other files (secure notes, cards, IDs, …): each row is an item the import does not read.
        for (const [name, body] of files) {
          if (body === inner || !/\.csv$/i.test(name) || /(^|\/)(__MACOSX\/|\._)/.test(name)) continue;
          const rows = parseCsv(text(body)).slice(1).filter((r) => !isBlankRow(r)).length;
          for (let k = 0; k < rows; k++) out.skip(`Dashlane's ${name.split('/').pop()} is not imported, only credentials.csv`);
        }
        break;
      }
      parseCsvFormat(f, data, out);
      break;
    default:
      if (isZip(data)) throw new Error(`This is a ZIP archive, not a ${labelOf(f)} file.`);
      parseCsvFormat(f, data, out);
  }
  return out.result(f);
}
