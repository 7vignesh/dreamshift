// 1Password through its CLI (`op`, ≥ 2.18) with a service-account token (website logins, sitelogins.ts). Each call
// runs `op` with the token in its environment only (never argv, never a file, never a log) and a throwaway config
// directory, which is wiped afterwards. A service account reads exactly the one vault it was made for (read_items).
//
// Also pure helpers (tested): the items of a list without secrets, the secrets of one item, and TOTP (RFC 6238)
// from the item's one-time-password field, so a code can be made later without asking 1Password again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { killWithEnv } from './strays.ts';
import { clip } from '../web/imagerefs.ts';

/** One login item, no secrets: what the agent and the approval card see. */
export type ItemMeta = { id: string; title: string; hosts: string[]; user?: string; /** false: the item holds nothing to type (no username, password or one-time code: a passkey or "Sign in with …" entry) */ fill?: false };
/** The secrets of one item: memory only. `otp` is the otpauth URI or base32 secret of its one-time-password field. */
export type ItemSecrets = { username?: string; password?: string; otp?: string };

/** Dreamshift's id for a vault (file names, the sealed token's AAD): "Server Prod (Freigabe)" → server-prod-freigabe, "Privat · geschützt" → privat-geschutzt. */
export const slugOf = (name: string) => name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'vault';
/** Whether a vault set up as `had` is the one named `name` again, not another whose name only gives the same id
 *  (every name in Cyrillic, Japanese, … gives "vault"). Pure. */
export const sameVaultName = (had: string, name: string) => had.trim().toLowerCase() === name.trim().toLowerCase();

const OP_BINS = ['/usr/local/bin/op', '/usr/bin/op', '/opt/homebrew/bin/op'];
export const opBin = (): string | null => process.env.TASKDESK_OP_BIN || OP_BINS.find((b) => fs.existsSync(b)) || null;

/** The host of a 1Password URL field ("github.com", "https://github.com/login" → github.com), or null. */
export function hostOf(href: unknown): string | null {
  if (typeof href !== 'string' || !href.trim()) return null;
  let s = href.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const h = u.hostname.toLowerCase().replace(/\.$/, '');
    return h && /^[a-z0-9.-]+$/.test(h) && h.includes('.') ? h : h === 'localhost' ? h : null;
  } catch {
    return null;
  }
}

/** `op item list --format json` → login items without secrets (other categories are left out). */
export function parseList(json: string): ItemMeta[] {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: ItemMeta[] = [];
  for (const it of v as Record<string, unknown>[]) {
    if (!it || typeof it.id !== 'string' || (it.category && it.category !== 'LOGIN')) continue;
    const urls = Array.isArray(it.urls) ? (it.urls as { href?: unknown }[]) : [];
    const hosts = [...new Set(urls.map((u) => hostOf(u?.href)).filter((h): h is string => !!h))];
    if (!hosts.length) continue;
    const user = typeof it.additional_information === 'string' && it.additional_information.length < 200 ? it.additional_information : undefined;
    out.push({ id: it.id, title: clip(String(it.title ?? ''), 120) || it.id, hosts, ...(user ? { user } : {}) });
  }
  return out;
}

/** `op item get --format json --reveal` → its username, password and one-time-password secret. */
export function parseItem(json: string): { meta: ItemMeta | null; secrets: ItemSecrets } {
  let it: Record<string, unknown>;
  try {
    it = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { meta: null, secrets: {} };
  }
  const fields = Array.isArray(it.fields) ? (it.fields as Record<string, unknown>[]) : [];
  const val = (f?: Record<string, unknown>) => (f && typeof f.value === 'string' && f.value ? f.value : undefined);
  const username = val(fields.find((f) => f.purpose === 'USERNAME')) ?? val(fields.find((f) => /^(username|user|email|e-mail|login)$/i.test(String(f.label ?? ''))));
  const password = val(fields.find((f) => f.purpose === 'PASSWORD')) ?? val(fields.find((f) => f.type === 'CONCEALED' && /password/i.test(String(f.label ?? ''))));
  const otp = val(fields.find((f) => f.type === 'OTP'));
  const urls = Array.isArray(it.urls) ? (it.urls as { href?: unknown }[]) : [];
  const hosts = [...new Set(urls.map((u) => hostOf(u?.href)).filter((h): h is string => !!h))];
  const meta: ItemMeta | null = typeof it.id === 'string' ? { id: it.id, title: clip(String(it.title ?? ''), 120) || it.id, hosts, ...(!username && !password && !otp ? { fill: false as const } : {}) } : null;
  return { meta, secrets: { ...(username ? { username } : {}), ...(password ? { password } : {}), ...(otp ? { otp } : {}) } };
}

// ---------- TOTP (RFC 6238) ----------

function base32(s: string): Buffer {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = alpha.indexOf(ch);
    if (i < 0) throw new Error('Not a base32 secret.');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export type Totp = { secret: Buffer; digits: number; period: number; algorithm: 'sha1' | 'sha256' | 'sha512' };

/** An otpauth://totp/… URI or a bare base32 secret. */
export function parseTotp(v: string): Totp {
  let secret = v.trim();
  let digits = 6;
  let period = 30;
  let algorithm: Totp['algorithm'] = 'sha1';
  if (/^otpauth:\/\//i.test(secret)) {
    const u = new URL(secret);
    if (u.host.toLowerCase() !== 'totp') throw new Error('Only TOTP codes are supported.');
    secret = u.searchParams.get('secret') ?? '';
    digits = Number(u.searchParams.get('digits') ?? 6) || 6;
    period = Number(u.searchParams.get('period') ?? 30) || 30;
    const a = (u.searchParams.get('algorithm') ?? 'SHA1').toLowerCase();
    algorithm = a === 'sha256' ? 'sha256' : a === 'sha512' ? 'sha512' : 'sha1';
  }
  if (digits < 6 || digits > 10 || period < 10 || period > 300) throw new Error('Unusual TOTP settings.');
  const key = base32(secret);
  if (key.length < 10) throw new Error('TOTP secret too short.');
  return { secret: key, digits, period, algorithm };
}

/** The code at `now` (ms). */
export function totpCode(t: Totp, now = Date.now()): string {
  const counter = Math.floor(now / 1000 / t.period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(t.algorithm, t.secret).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** t.digits).padStart(t.digits, '0');
}

/** Seconds the code at `now` is still valid. */
export const totpLeft = (t: Totp, now = Date.now()) => t.period - (Math.floor(now / 1000) % t.period);

// ---------- running op ----------

export type OpRunner = (token: string, args: string[]) => Promise<string>;

/** A short error text for the logs and the agent: op's own first line, never its environment. */
function opError(stderr: string, code: number | null): Error {
  // op's own warnings ("Using configuration at non-standard location …") come first; the error line is the one to show.
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^\[ERROR\]/.test(l)) ?? lines.find((l) => !/non-standard location/i.test(l)) ?? lines[0] ?? '';
  return new Error(`1Password: ${line.replace(/^\[ERROR\]\s*[\d/: ]*/, '').slice(0, 200) || `op exited with ${code}`}`);
}

/** Where each run's own config folder goes: memory (/dev/shm) when there is one. */
const opDirBase = () => path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'td-op-');
/** The config folders of the op runs going on now. */
const opDirs = new Set<string>();

/** A run's folder no run uses any more: removed after the run, or older than any run (they end after 30 s). */
function staleOpDir(dir: string, now = Date.now()): boolean {
  try {
    return fs.statSync(dir).mtimeMs < now - 10 * 60_000;
  } catch {
    return true;
  }
}

/** Config folders of runs that never cleaned up (a crash, a kill): older than any run, removed. Runs here are skipped. */
export function sweepOpDirs(now = Date.now(), base = opDirBase()): number {
  let n = 0;
  try {
    const parent = path.dirname(base);
    const prefix = path.basename(base);
    for (const name of fs.readdirSync(parent)) {
      const dir = path.join(parent, name);
      if (!name.startsWith(prefix) || opDirs.has(dir) || !staleOpDir(dir, now)) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      n++;
    }
  } catch {
    // no folder to read: nothing to sweep
  }
  return n;
}

/**
 * End what op left behind: `op daemon`, which op forks into a session of its own (often only as it exits) and which
 * outlives op with the token in its environment (issue #249). Every such process carries its run's OP_CONFIG_DIR.
 * Only those of runs that are over (their folder is gone or old; at startup also an earlier instance's), and only
 * while no run goes on here (one may still use the daemon). `all` (shutdown): this process's running ones too.
 */
export function endOpStrays(o: { all?: boolean } = {}): number {
  if (opDirs.size && !o.all) return 0;
  const base = opDirBase();
  if (!o.all) sweepOpDirs();
  return killWithEnv((e) => {
    if (!e.startsWith('OP_CONFIG_DIR=')) return false;
    const dir = e.slice('OP_CONFIG_DIR='.length);
    return dir.startsWith(base) && (opDirs.has(dir) || staleOpDir(dir));
  });
}

/** Runs op with the token in its environment only. */
export const runOp: OpRunner = (token, args) =>
  new Promise((resolve, reject) => {
    const bin = opBin();
    if (!bin) return reject(new Error('The 1Password CLI (op) is not installed on this server (scripts/install-op.sh).'));
    const cfg = fs.mkdtempSync(opDirBase());
    fs.chmodSync(cfg, 0o700);
    opDirs.add(cfg);
    // DBUS_SESSION_BUS_ADDRESS: no session bus, so op does not autolaunch a dbus-daemon (which outlived every run);
    // a service account token needs no keyring.
    const env: NodeJS.ProcessEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: cfg, OP_CONFIG_DIR: cfg, OP_SERVICE_ACCOUNT_TOKEN: token, OP_CACHE: 'false', OP_FORMAT: 'json', DBUS_SESSION_BUS_ADDRESS: 'disabled:' };
    const p = spawn(bin, [...args, '--config', cfg], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), 30_000);
    p.stdout.setEncoding('utf8').on('data', (d: string) => (out.length < 4_000_000 ? (out += d) : undefined));
    p.stderr.setEncoding('utf8').on('data', (d: string) => (err.length < 20_000 ? (err += d) : undefined));
    const clean = () => {
      clearTimeout(t);
      opDirs.delete(cfg);
      fs.rmSync(cfg, { recursive: true, force: true });
      endOpStrays();
      // op often forks its daemon only as it exits; a second look a moment later ends that one too.
      setTimeout(() => endOpStrays(), 3_000).unref();
    };
    p.on('error', (e) => {
      clean();
      reject(new Error(`1Password: ${e.message}`));
    });
    p.on('close', (code) => {
      clean();
      if (code === 0) resolve(out);
      else reject(opError(err, code));
    });
  });

/** The vault's login items (ids, titles, URLs, the username hint; no secrets). */
export async function listItems(run: OpRunner, token: string, vault: string): Promise<ItemMeta[]> {
  return parseList(await run(token, ['item', 'list', '--vault', vault, '--categories', 'Login', '--format', 'json']));
}

/** One item with its secrets. */
export async function getItem(run: OpRunner, token: string, vault: string, id: string): Promise<{ meta: ItemMeta | null; secrets: ItemSecrets }> {
  if (!/^[a-z0-9]{10,40}$/i.test(id)) throw new Error('Bad item id.');
  return parseItem(await run(token, ['item', 'get', id, '--vault', vault, '--format', 'json', '--reveal']));
}

// ---------- credit cards (cardfill.ts) ----------

/** A card item without its secrets: what the agent, the index and the approval card see. */
export type CardMeta = { id: string; title: string; last4: string; exp?: string; /** no expiry found: the candidate fields' labels, types and value shapes (no secrets) */ expHint?: string };
/** A card's secrets: memory only, for one fill. */
export type CardSecrets = { name?: string; number: string; expMonth?: string; expYear?: string; cvc?: string; zip?: string; address?: string; city?: string; country?: string; changedAt?: string };

const last4Of = (s: unknown) => (typeof s === 'string' ? (/(\d{4})\D*$/.exec(s)?.[1] ?? '') : '');

/** `op item list --categories "Credit Card" --format json` → cards (title, the last 4 digits 1Password shows). */
export function parseCardList(json: string): CardMeta[] {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: CardMeta[] = [];
  for (const it of v as Record<string, unknown>[]) {
    if (!it || typeof it.id !== 'string' || it.category !== 'CREDIT_CARD') continue;
    out.push({ id: it.id, title: clip(String(it.title ?? ''), 120) || it.id, last4: last4Of(it.additional_information) });
  }
  return out;
}

// The card readers of the SDK path (server/vaultops.cjs, also on the iPhone): one way to find a card's expiry.
const vaultops = createRequire(import.meta.url)('./vaultops.cjs') as {
  expiryOfFields(fields: { id: string; title: string; fieldType: string; value: string }[]): { month: string; year: string } | null;
};

/** An expiry as 1Password gives it ("202712", "12/2027", "12/27", "2027/12") → month "12", year "2027". */
export function parseExpiry(v: unknown): { month: string; year: string } | null {
  return vaultops.expiryOfFields([{ id: 'expiry', title: '', fieldType: 'MonthYear', value: String(v ?? '') }]);
}

/** `op item get --format json --reveal` of a credit card → its meta (no secrets) and its secrets. */
export function parseCard(json: string): { meta: CardMeta | null; secrets: CardSecrets | null } {
  let it: Record<string, unknown>;
  try {
    it = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { meta: null, secrets: null };
  }
  if (typeof it.id !== 'string' || it.category !== 'CREDIT_CARD') return { meta: null, secrets: null };
  const fields = Array.isArray(it.fields) ? (it.fields as Record<string, unknown>[]) : [];
  const str = (f?: Record<string, unknown>) => (f && typeof f.value === 'string' && f.value.trim() ? f.value.trim() : undefined);
  const by = (type: string, label: RegExp) => fields.find((f) => f.type === type) ?? fields.find((f) => label.test(`${f.id ?? ''} ${f.label ?? ''}`));
  const number = str(by('CREDIT_CARD_NUMBER', /\b(ccnum|card ?number|number)\b/i))?.replace(/[\s-]/g, '');
  if (!number || !/^\d{12,19}$/.test(number)) return { meta: null, secrets: null };
  // The op CLI's field shape in the SDK's, for the one expiry reader (vaultops.cjs expiryOfFields).
  const kind: Record<string, string> = { MONTH_YEAR: 'MonthYear', DATE: 'Date', STRING: 'Text', CONCEALED: 'Concealed' };
  const exp = vaultops.expiryOfFields(fields.map((f) => ({ id: String(f.id ?? ''), title: String(f.label ?? ''), fieldType: kind[String(f.type)] ?? String(f.type ?? ''), value: typeof f.value === 'string' ? f.value : '' })));
  const cvc = str(fields.find((f) => /\b(cvv|cvc|ccv|csc|verification|security code)\b/i.test(`${f.id ?? ''} ${f.label ?? ''}`)))?.replace(/\s/g, '');
  const name = str(fields.find((f) => /\b(cardholder|name on card|holder)\b/i.test(`${f.id ?? ''} ${f.label ?? ''}`)));
  // A billing address: an ADDRESS field (an object), or plain fields named like one.
  const addr = fields.find((f) => f.type === 'ADDRESS' && f.value && typeof f.value === 'object')?.value as Record<string, unknown> | undefined;
  const labelled = (re: RegExp) => str(fields.find((f) => f.type !== 'ADDRESS' && re.test(String(f.label ?? ''))));
  const pick = (v: unknown) => (typeof v === 'string' && v.trim() ? clip(v.trim(), 200) : undefined);
  const zip = pick(addr?.zip) ?? labelled(/\b(zip|postal|post ?code|plz)\b/i);
  const address = pick(addr?.street) ?? labelled(/\b(street|address|billing address|stra(ss|ß)e)\b/i);
  const city = pick(addr?.city) ?? labelled(/\b(city|town|ort|stadt)\b/i);
  const country = pick(addr?.country) ?? labelled(/\b(country|land)\b/i);
  const meta: CardMeta = { id: it.id, title: clip(String(it.title ?? ''), 120) || it.id, last4: number.slice(-4), ...(exp ? { exp: `${exp.month}/${exp.year}` } : {}) };
  const secrets: CardSecrets = {
    number,
    ...(name ? { name: clip(name, 120) } : {}),
    ...(exp ? { expMonth: exp.month, expYear: exp.year } : {}),
    ...(cvc && /^\d{3,4}$/.test(cvc) ? { cvc } : {}),
    ...(zip ? { zip } : {}),
    ...(address ? { address } : {}),
    ...(city ? { city } : {}),
    ...(country ? { country } : {}),
    ...(typeof it.updated_at === 'string' && !isNaN(Date.parse(it.updated_at)) ? { changedAt: new Date(it.updated_at).toISOString() } : {}),
  };
  return { meta, secrets };
}

/** The vault's cards (no secrets; only what the list shows). */
export async function listCards(run: OpRunner, token: string, vault: string): Promise<CardMeta[]> {
  return parseCardList(await run(token, ['item', 'list', '--vault', vault, '--categories', 'Credit Card', '--format', 'json']));
}

/** One card with its secrets (for one fill). */
export async function getCard(run: OpRunner, token: string, vault: string, id: string): Promise<{ meta: CardMeta | null; secrets: CardSecrets | null }> {
  if (!/^[a-z0-9]{10,40}$/i.test(id)) throw new Error('Bad item id.');
  return parseCard(await run(token, ['item', 'get', id, '--vault', vault, '--format', 'json', '--reveal']));
}
