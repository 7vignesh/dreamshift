// One HTML/XML entity decoder for the server and the app (Office files, KeePass XML, KeePassXC output, mail text).

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** `&amp;`, `&#38;`, `&#x26;` and the other XML entities as their characters (names in any case). `extra` adds named
 *  ones (lower case). An unknown name stays as written; so does a code point that is no character (0, a lone
 *  surrogate, past U+10FFFF) unless `invalid` replaces it. Only own keys count, so `&constructor;` is never read from
 *  Object.prototype. */
export function decodeEntities(s: string, opts: { extra?: Record<string, string>; invalid?: string } = {}): string {
  const { extra, invalid } = opts;
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : (invalid ?? m);
    }
    const key = e.toLowerCase();
    if (extra && Object.hasOwn(extra, key)) return extra[key]!;
    return Object.hasOwn(XML_ENTITIES, key) ? XML_ENTITIES[key]! : m;
  });
}
