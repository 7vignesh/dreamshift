// A phone code to type by hand (docs/phone-setup.md "Type the code"): when the phone cannot scan the QR code, the page
// that shows it also shows the server's address and a short one-time code (Settings › Environments › Add ›
// Add phone, ⇧I). The phone app asks the server's own public sign-in address (server/signinreturn.ts, GET /pair/<code>)
// for the invite link behind the code (server/paircodes.ts) and pairs with it as if it had scanned it.
// The rules here are shared: the server and the web make and show the code, the Android app (PairCode in Pairing.kt)
// reads what the person typed; both run web/paircode.cases.json (web/paircode.test.ts, PairCodeTest).
import { plainInput } from "./textin.ts";

/** Crockford's base32: no I, L, O or U, so nothing reads as another sign. 12 signs are 60 random bits. */
export const PAIR_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PAIR_CODE_LENGTH = 12;
/** The sign-in address's port (server/signinreturn.ts DEFAULT_SIGNIN_PORT): left out of the address shown. */
export const PAIR_DEFAULT_PORT = 8444;

/** A new code from 12 random bytes (one sign from each: 256 is a multiple of 32, so every sign is as likely). */
export function makeCode(random: (n: number) => Uint8Array): string {
  return Array.from(random(PAIR_CODE_LENGTH), (b) => PAIR_ALPHABET[b % 32]).join('');
}

/** What the person typed as the code: with or without dashes and spaces, any case, O for 0 and I or L for 1. The
 *  12 signs, or null. */
export function normalizeCode(text: string): string | null {
  // Full-width signs and the Japanese long vowel mark as a dash, as a Japanese or Chinese keyboard types them (textin.ts).
  const s = plainInput(text)
    .toUpperCase()
    .replace(/[\s\-_.·–—]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  return s.length === PAIR_CODE_LENGTH && [...s].every((c) => PAIR_ALPHABET.includes(c)) ? s : null;
}

/** The code as shown: three groups of four (ABCD-EFGH-JKMN). */
export function formatCode(code: string): string {
  return code.match(/.{1,4}/g)?.join('-') ?? code;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const isIPv4 = (s: string) => {
  const m = IPV4.exec(s);
  return !!m && m.slice(1).every((n) => Number(n) <= 255 && String(Number(n)) === n);
};
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** The server's address as shown next to the code: its public name, the bare IP for the default `<ip>.sslip.io`
 *  (the phone adds it back), and the port only when it is not 8444. */
export function displayAddress(host: string, port: number): string {
  const h = host.toLowerCase();
  const m = /^(.+)\.sslip\.io$/.exec(h);
  const shown = m && isIPv4(m[1]) ? m[1] : h;
  return port === PAIR_DEFAULT_PORT ? shown : `${shown}:${port}`;
}

/** What the person typed as the server's address: a name or an IPv4 address (that becomes `<ip>.sslip.io`, the name
 *  with the certificate), maybe with https:// before it, a port, or a slash after it. Null: not an address. */
export function parseAddress(text: string): { host: string; port: number } | null {
  let s = text.trim().toLowerCase().replace(/^https?:\/\//, '');
  s = s.replace(/\/.*$/, '').replace(/\.$/, '');
  let port = PAIR_DEFAULT_PORT;
  const pm = /^(.*):(\d{1,5})$/.exec(s);
  if (pm) {
    port = Number(pm[2]);
    if (port < 1 || port > 65535) return null;
    s = pm[1];
  }
  if (!s || !HOST.test(s) || s.includes('..')) return null;
  if (/^[\d.]+$/.test(s)) return isIPv4(s) ? { host: `${s}.sslip.io`, port } : null;
  if (!s.includes('.')) return null;
  return { host: s, port };
}

/** Where the phone asks for the invite link behind a code. */
export function pairUrl(address: { host: string; port: number }, code: string): string {
  return `https://${address.host}${address.port === 443 ? '' : `:${address.port}`}/pair/${code}`;
}
