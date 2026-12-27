// The small parts the document previews need to read Office files (docview.ts): a zip reader and an XML tree.
// No dependencies: an Office file (.xlsx, .pptx, .docx) is a zip of XML parts. Both are made for files a person or an
// agent opens in the local browser, so they refuse what is too big instead of trying (zip bombs, huge sheets).

import zlib from 'node:zlib';

const MAX_ENTRY = 100 * 1024 * 1024;
const MAX_TOTAL = 300 * 1024 * 1024;

/** The parts of a zip file by name (read lazily, inflated once). Throws on a file that is not a zip. */
export class Zip {
  private entries = new Map<string, { method: number; size: number; csize: number; offset: number }>();
  private cache = new Map<string, Buffer>();
  private total = 0;
  private buf: Buffer;
  constructor(buf: Buffer) {
    this.buf = buf;
    // End of central directory: 22 bytes plus a comment of up to 64 KB, at the end.
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('not a zip file');
    const count = buf.readUInt16LE(eocd + 10);
    let p = buf.readUInt32LE(eocd + 16);
    for (let n = 0; n < count; n++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('broken zip directory');
      const method = buf.readUInt16LE(p + 10);
      const csize = buf.readUInt32LE(p + 20);
      const size = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28);
      const extra = buf.readUInt16LE(p + 30);
      const comment = buf.readUInt16LE(p + 32);
      const offset = buf.readUInt32LE(p + 42);
      const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
      this.entries.set(name, { method, size, csize, offset });
      p += 46 + nameLen + extra + comment;
    }
  }
  has(name: string): boolean {
    return this.entries.has(name);
  }
  names(): string[] {
    return [...this.entries.keys()];
  }
  /** A part's bytes, or undefined when it is not there. */
  get(name: string): Buffer | undefined {
    const hit = this.cache.get(name);
    if (hit) return hit;
    const e = this.entries.get(name);
    if (!e) return undefined;
    if (e.size > MAX_ENTRY) throw new Error(`${name} is too big to preview`);
    const b = this.buf;
    if (e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== 0x04034b50) throw new Error('broken zip entry');
    const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
    const raw = b.subarray(start, start + e.csize);
    let out: Buffer;
    if (e.method === 0) out = Buffer.from(raw);
    else if (e.method === 8) out = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY });
    else throw new Error(`unsupported zip compression (${e.method})`);
    this.total += out.length;
    if (this.total > MAX_TOTAL) throw new Error('the file unpacks to too much to preview');
    this.cache.set(name, out);
    return out;
  }
  text(name: string): string | undefined {
    return this.get(name)?.toString('utf8');
  }
}

export type XmlNode = { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string };

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m;
    }
    return Object.hasOwn(ENT, e) ? ENT[e]! : m;
  });
}

/** A namespace-agnostic XML tree: element names without their prefix (`a:t` → `t`), text of an element in `text`
 *  (its own text only, children's text stays with them). Enough for the Office parts; no DTDs. */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  // How many elements of each name are open: a close tag with none open skips the walk down the stack, else
  // `<a>` × n then `</b>` × n walked all n open elements for each close tag (quadratic).
  const open = new Map<string, number>();
  // Time in step with the size, also for a crafted part: an unclosed CDATA, comment, declaration or DOCTYPE runs to
  // the end of the text, and a tag stops at the next `<` (no `<` in names or attribute values, as in XML). Before,
  // each unclosed `<!--`, `<?` or `<` searched the rest of the text again: a part of 150 KB took the service 45 s.
  const re = /<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<!DOCTYPE[^>]*(?:>|$)|<\/([^\s<>]+)\s*>|<([^\s/<>]+)((?:\s+[^\s=/<>]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1]!;
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) {
      const name = local(m[2]);
      // Close up to the matching element (tolerates a stray close tag).
      if (open.get(name)) {
        for (let n = stack.pop()!; ; n = stack.pop()!) {
          open.set(n.name, open.get(n.name)! - 1);
          if (n.name === name) break;
        }
      }
    } else if (m[3] !== undefined) {
      const attrs: Record<string, string> = {};
      const ar = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let a: RegExpExecArray | null;
      while ((a = ar.exec(m[4] ?? ''))) attrs[local(a[1]!)] = decodeEntities(a[2] ?? a[3] ?? '');
      const node: XmlNode = { name: local(m[3]), attrs, children: [], text: '' };
      top.children.push(node);
      if (!m[5]) {
        stack.push(node);
        open.set(node.name, (open.get(node.name) ?? 0) + 1);
      }
    } else if (m[6] !== undefined) top.text += decodeEntities(m[6]);
  }
  return root;
}

function local(n: string): string {
  const i = n.indexOf(':');
  return i < 0 ? n : n.slice(i + 1);
}

/** The first child (direct) of that name. */
/** An Office yes/no value (an attribute, or the `val` of an element such as `<b/>`): `1` and `true` are on, `0` and
 *  `false` off, anything else (missing, empty, unknown) is `fallback`. XML Schema allows all four, and apps write both:
 *  Excel `1`, other writers `true`. The one reader of these in the previews (docview.ts, pptxchart.ts). */
export function isOn(v: string | undefined, fallback = false): boolean {
  return v === '1' || v === 'true' ? true : v === '0' || v === 'false' ? false : fallback;
}

export function child(n: XmlNode | undefined, name: string): XmlNode | undefined {
  return n?.children.find((c) => c.name === name);
}
/** Every direct child of that name. */
export function kids(n: XmlNode | undefined, name: string): XmlNode[] {
  return n ? n.children.filter((c) => c.name === name) : [];
}
/** The first element of that name anywhere below (depth first). */
export function find(n: XmlNode | undefined, name: string): XmlNode | undefined {
  if (!n) return undefined;
  for (const c of n.children) {
    if (c.name === name) return c;
    const d = find(c, name);
    if (d) return d;
  }
  return undefined;
}
/** Every element of that name anywhere below, in document order (not below a hit). */
export function findAll(n: XmlNode | undefined, name: string, out: XmlNode[] = []): XmlNode[] {
  if (!n) return out;
  for (const c of n.children) {
    if (c.name === name) out.push(c);
    else findAll(c, name, out);
  }
  return out;
}

/** A part's relationships (`_rels/<name>.rels`): id → the target's full part name. */
export function rels(zip: Zip, part: string): Map<string, { target: string; type: string; external: boolean }> {
  const dir = part.includes('/') ? part.slice(0, part.lastIndexOf('/')) : '';
  const file = `${dir ? `${dir}/` : ''}_rels/${part.slice(part.lastIndexOf('/') + 1)}.rels`;
  const out = new Map<string, { target: string; type: string; external: boolean }>();
  const xml = zip.text(file);
  if (!xml) return out;
  for (const r of findAll(parseXml(xml), 'Relationship')) {
    const external = r.attrs.TargetMode === 'External';
    const t = r.attrs.Target ?? '';
    out.set(r.attrs.Id ?? '', { target: external ? t : resolvePart(dir, t), type: r.attrs.Type ?? '', external });
  }
  return out;
}

/** A relationship target relative to its part's folder, as a part name ("ppt/slides/../media/a.png" → "ppt/media/a.png"). */
export function resolvePart(dir: string, target: string): string {
  const parts = (target.startsWith('/') ? target.slice(1) : `${dir}/${target}`).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}
