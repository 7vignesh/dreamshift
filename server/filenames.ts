import path from 'node:path';

/** The longest safe name in UTF-8 bytes. A folder entry may have 255; callers put a short prefix in front. */
const MAX_BYTES = 120;

/**
 * A file name that is safe to write, from a name a person, a messenger or a web page gave: its last part, keeping
 * letters and digits of every script (Übersicht, отчёт, 合同, சிவா), `_`, `.`, `-` and spaces (and `(` `)` with
 * `parens`); every other run of characters becomes one `_`. Cut from the front to MAX_BYTES bytes, so the extension
 * stays and a name in a script of 3 bytes per letter never runs over the file system's limit. `fallback` when
 * nothing is left or only dots (`.`, `..` would name a folder). Pure.
 */
export function safeFileName(name: string, fallback: string, opts: { parens?: boolean } = {}): string {
  const drop = opts.parens ? /[^\p{L}\p{M}\p{N}_.\- ()]+/gu : /[^\p{L}\p{M}\p{N}_.\- ]+/gu;
  // posix: the same name on every system. Windows' basename reads `a:` in `a:b.txt` as a drive and drops it.
  const chars = Array.from(path.posix.basename(name).normalize('NFC').replace(drop, '_'));
  let bytes = 0;
  let from = chars.length;
  while (from > 0 && bytes + Buffer.byteLength(chars[from - 1]) <= MAX_BYTES) bytes += Buffer.byteLength(chars[--from]);
  const out = chars.slice(from).join('');
  return out && !/^\.+$/.test(out) ? out : fallback;
}
