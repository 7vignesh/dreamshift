// The files of a task's folder for the side pane (Files, Changes, the file view): list a folder, read a text file,
// save an edited one, and the folder's git changes. Everything runs as the task's owner: on a shared server through
// the run-as wrapper (the service may not read a person's home as itself), else with the service's own rights (one
// person: the service is that person). A path never leaves the task's folder: the check is on the real path (after
// symlinks), on the side that reads, so a link inside the folder that points out of it is refused too.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cleanEnv } from './env.ts';
import { runAs, type RunAsPerson } from './runas.ts';

export const MAX_READ = 1024 * 1024;
export const MAX_DIFF = 512 * 1024;
const MAX_ENTRIES = 2000;
export const MAX_ALL = 20000;
export const MAX_HITS = 300;

export type FileEntry = { name: string; dir: boolean; size: number };
export type FileList = { kind: 'dir'; path: string; entries: FileEntry[]; more: boolean };
export type FileText = { kind: 'file'; path: string; size: number; text: string | null; binary: boolean; tooBig: boolean; mtime: number };
export type FileChange = { path: string; status: string };
export type AllFiles = { paths: string[]; more: boolean };
export type Hit = { path: string; line: number; text: string };
export type Hits = { hits: Hit[]; more: boolean };
export type Changes = { repo: boolean; files: FileChange[]; diff: string; cut: boolean };

export class FileError extends Error {
  code: number;
  constructor(code: number, msg: string) {
    super(msg);
    this.code = code;
  }
}

/** A relative path inside the folder: no absolute path, no `..` step, no NUL. "" is the folder itself. */
export function cleanRel(rel: unknown): string {
  const s = typeof rel === 'string' ? rel : '';
  if (s.includes('\0')) throw new FileError(400, 'Bad path.');
  const parts = s.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..') || s.startsWith('/')) throw new FileError(400, 'The path must stay inside the chat\'s folder.');
  return parts.join('/');
}

/** True when `real` is `root` or below it (both real paths). */
export function inside(root: string, real: string): boolean {
  return real === root || real.startsWith(root.endsWith('/') ? root : root + '/');
}

/** Binary when the first 8 KB hold a NUL byte (git's own rule). */
export function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

/** `find -printf '%Y\t%s\t%f\0'` output to entries: folders first, then A-Z (case-insensitive). */
export function parseListing(out: string): FileEntry[] {
  const entries: FileEntry[] = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const [y, size, ...rest] = rec.split('\t');
    const name = rest.join('\t');
    if (!name) continue;
    entries.push({ name, dir: y === 'd', size: Number(size) || 0 });
  }
  return sortEntries(entries);
}

export function sortEntries(entries: FileEntry[]): FileEntry[] {
  return entries.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })));
}

/** `git status --porcelain=v1 -z` to changes (a rename names the new path). */
export function parseStatus(out: string): FileChange[] {
  const recs = out.split('\0');
  const files: FileChange[] = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.length < 4) continue;
    const xy = r.slice(0, 2);
    files.push({ path: r.slice(3), status: xy === '??' ? '??' : xy.trim() || xy });
    if (/[RC]/.test(xy)) i++; // the old path follows as its own record; a rename git sees only in the work tree (mv, then git add -N) has its R second
  }
  return files;
}

// ---- the person's side (shared server): one small bash script per call, run as them ----

// A login shell may print something of its own first (a profile's echo): the output starts after this line.
export const MARK = '\x1etaskdesk-files\x1e';

// $1 = root, $2 = relative path. Prints nothing and exits 3 when the real path leaves the root, 4 when it is missing.
// all and grep also run on a Mac: no GNU-only options (realpath -e, head -z, find -printf, grep -Z).
const RESOLVE = `root=$(realpath -- "$1") || exit 4
p=$(realpath -- "$1/$2") || exit 4
[ -e "$p" ] || exit 4
case "$p" in "$root"|"$root"/*) ;; *) exit 3 ;; esac
printf '%s\n' '${MARK}'`;

// Swaps NUL and newline, so head -n can count NUL-ended names (BSD head has no -z).
const SWAP = `LC_ALL=C tr '\\0\\n' '\\n\\0'`;

// The folder's whole file list (the Files tab's filter and list view): git's own list when it is a repository (no
// ignored files), else find without .git and node_modules. At most MAX_ALL paths. git's index keeps a file deleted or
// renamed with rm or mv until the next commit: only the paths that are there stay (a link that points nowhere is there,
// as in the tree), else the list offers files that open as "Not found.".
const ALL = `cd -- "$p" || exit 4
if git -c core.fsmonitor=false rev-parse --is-inside-work-tree >/dev/null 2>&1; then git -c core.fsmonitor=false ls-files -z -co --exclude-standard 2>/dev/null |
  while IFS= read -r -d '' f; do { [ -e "$f" ] || [ -L "$f" ]; } && printf '%s\\0' "$f"; done
else find . -mindepth 1 \\( -name .git -o -name node_modules \\) -prune -o -type f -print0 2>/dev/null; fi | ${SWAP} | head -n ${MAX_ALL + 1} | ${SWAP}`;
// Text search in the folder's files ($3, fixed text, any case): git grep in a repository (tracked and untracked, not
// ignored), else grep. Each hit: path NUL line NUL text (grep: path NUL line:text), one more than MAX_HITS to tell
// there are more, lines cut at 4096 bytes (the longest Linux path) so a long path keeps its line number. LC_ALL=C: a Mac's
// cut stops at the first line that is not UTF-8.
const GREP = `cd -- "$p" || exit 4
if git -c core.fsmonitor=false rev-parse --is-inside-work-tree >/dev/null 2>&1; then git -c core.fsmonitor=false -c grep.fallbackToNoIndex=false grep -z -I -n -i -F --untracked --no-color -e "$3" -- . 2>/dev/null
else grep -rIniF --null --exclude-dir=.git --exclude-dir=node_modules -e "$3" . 2>/dev/null; fi | head -n ${MAX_HITS + 1} | LC_ALL=C cut -c1-4096`;

export const SCRIPTS = {
  all: `${RESOLVE}
[ -d "$p" ] || exit 5
${ALL}`,
  grep: `${RESOLVE}
[ -d "$p" ] || exit 5
${GREP}`,
  // %Y: the type after following a link, so a linked folder is a folder, as on the service's own side (N, a broken
  // link, and L, a loop, stay files there too).
  list: `${RESOLVE}
[ -d "$p" ] || exit 5
find "$p" -mindepth 1 -maxdepth 1 -printf '%Y\\t%s\\t%f\\0' 2>/dev/null | head -z -n ${MAX_ENTRIES + 1}`,
  read: `${RESOLVE}
[ -f "$p" ] || exit 5
stat -c '%s %Y' -- "$p" || exit 6
head -c ${MAX_READ + 1} -- "$p"`,
  // Only an existing regular file: the pane edits, it does not create files.
  // Refused (7) when the file changed since the editor read it ($3, seconds; empty = no check). The text goes to a
  // temporary file next to it first, then replaces it in one step (a cut-off save never leaves half a file).
  write: `${RESOLVE}
[ -f "$p" ] && [ -w "$p" ] || exit 5
[ -z "$3" ] || [ "$(stat -c %Y -- "$p")" = "$3" ] || exit 7
t=$(mktemp -- "$(dirname -- "$p")/.taskdesk-save.XXXXXX") || exit 6
if cat > "$t" && chmod --reference="$p" -- "$t" && mv -f -- "$t" "$p"; then stat -c '%s %Y' -- "$p"; else rm -f -- "$t"; exit 6; fi`,
};

type Out = { code: number | null; out: Buffer };

function runPerson(person: RunAsPerson, mode: 'pty' | 'git', argv: string[], cwd: string, input?: string | Buffer, timeoutMs = 10_000): Promise<Out> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof runAs>;
    try {
      child = runAs(person, mode, argv, { cwd });
    } catch {
      return resolve({ code: null, out: Buffer.alloc(0) });
    }
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= MAX_READ + MAX_DIFF + 65536) chunks.push(d);
    });
    child.stderr?.resume();
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      resolve({ code: null, out: Buffer.alloc(0) });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: afterMark(Buffer.concat(chunks), mode === 'pty') });
    });
    child.stdin?.on('error', () => {}); // EPIPE when it exited first: never crash the service
    child.stdin?.end(input ?? '');
  });
}

/** The script's own output: what follows the MARK line (git mode prints no mark). */
export function afterMark(out: Buffer, marked: boolean): Buffer {
  if (!marked) return out;
  const m = out.indexOf(MARK + '\n');
  return m < 0 ? Buffer.alloc(0) : out.subarray(m + MARK.length + 1);
}

function scriptError(code: number | null): FileError {
  if (code === 3) return new FileError(403, 'The path must stay inside the chat\'s folder.');
  if (code === 4) return new FileError(404, 'Not found.');
  if (code === 5) return new FileError(400, 'Not a file you can open here.');
  if (code === 7) return new FileError(409, 'The file changed on disk since you opened it. Reload it first.');
  return new FileError(500, 'Could not read the folder.');
}

function fileOf(rel: string, head: string, body: Buffer): FileText {
  const [size, mtime] = head.split(' ').map(Number);
  const tooBig = size > MAX_READ || body.length > MAX_READ;
  let binary = looksBinary(body);
  // Not UTF-8 (a Windows-1252 or Latin-1 text): no lossy text, the editor would save the replacement characters over
  // the original bytes. It reads as a binary the pane only shows. A BOM stays in the text, as before.
  let text: string | null = null;
  if (!binary && !tooBig) {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    } catch {
      binary = true;
    }
  }
  return { kind: 'file', path: rel, size: size || body.length, text, binary, tooBig, mtime: (mtime || 0) * 1000 };
}

// ---- the service's own side (one person) ----

function realIn(root: string, rel: string): string {
  let rootReal: string;
  let real: string;
  try {
    rootReal = fs.realpathSync(root);
    real = fs.realpathSync(path.join(root, rel));
  } catch {
    throw new FileError(404, 'Not found.');
  }
  if (!inside(rootReal, real)) throw new FileError(403, 'The path must stay inside the chat\'s folder.');
  return real;
}

/** The folder `rel` of `root`, or the text of the file `rel`. */
export async function readPath(person: RunAsPerson | undefined, root: string, relIn: unknown): Promise<FileList | FileText> {
  const rel = cleanRel(relIn);
  if (person) {
    const l = await runPerson(person, 'pty', ['-c', SCRIPTS.list, 'td-list', root, rel], root);
    if (l.code === 0) {
      const entries = parseListing(l.out.toString('utf8'));
      return { kind: 'dir', path: rel, entries: entries.slice(0, MAX_ENTRIES), more: entries.length > MAX_ENTRIES };
    }
    if (l.code !== 5) throw scriptError(l.code);
    const r = await runPerson(person, 'pty', ['-c', SCRIPTS.read, 'td-read', root, rel], root);
    if (r.code !== 0) throw scriptError(r.code);
    const nl = r.out.indexOf(10);
    return fileOf(rel, r.out.subarray(0, nl).toString('utf8'), r.out.subarray(nl + 1));
  }
  const real = realIn(root, rel);
  const st = fs.statSync(real);
  if (st.isDirectory()) {
    const all: FileEntry[] = [];
    const dir = fs.opendirSync(real);
    try {
      for (let d = dir.readSync(); d && all.length <= MAX_ENTRIES; d = dir.readSync()) {
        let size = 0;
        let isDir = d.isDirectory();
        try {
          const s = fs.statSync(path.join(real, d.name));
          size = s.size;
          isDir = s.isDirectory();
        } catch {}
        all.push({ name: d.name, dir: isDir, size });
      }
    } finally {
      dir.closeSync();
    }
    const entries = sortEntries(all);
    return { kind: 'dir', path: rel, entries: entries.slice(0, MAX_ENTRIES), more: entries.length > MAX_ENTRIES };
  }
  if (!st.isFile()) throw new FileError(400, 'Not a file you can open here.');
  // Non-blocking and checked on the open handle: a file swapped for a FIFO in between never blocks the service.
  const fd = openRegular(real, fs.constants.O_RDONLY);
  try {
    const fst = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(fst.size, MAX_READ + 1));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return fileOf(rel, `${fst.size} ${Math.floor(fst.mtimeMs / 1000)}`, buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
}

function openRegular(real: string, flags: number): number {
  let fd: number;
  try {
    fd = fs.openSync(real, flags | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  } catch {
    throw new FileError(400, 'Not a file you can open here.');
  }
  if (!fs.fstatSync(fd).isFile()) {
    fs.closeSync(fd);
    throw new FileError(400, 'Not a file you can open here.');
  }
  return fd;
}

/** Save the text of an existing file (the file view's autosave). `since` is the time (ms) the editor read it: a file
 *  changed on disk after that (the agent edited it) is not overwritten (409). Returns its new size and time. */
export async function writePath(person: RunAsPerson | undefined, root: string, relIn: unknown, text: unknown, since?: unknown): Promise<{ size: number; mtime: number }> {
  const sinceSec = typeof since === 'number' && since > 0 ? Math.floor(since / 1000) : null;
  const rel = cleanRel(relIn);
  if (!rel) throw new FileError(400, 'Name a file.');
  if (typeof text !== 'string') throw new FileError(400, 'No text to save.');
  if (Buffer.byteLength(text) > MAX_READ) throw new FileError(413, 'The file is too big to save here.');
  if (person) {
    const r = await runPerson(person, 'pty', ['-c', SCRIPTS.write, 'td-write', root, rel, sinceSec === null ? '' : String(sinceSec)], root, text);
    if (r.code !== 0) throw scriptError(r.code);
    const [size, mtime] = r.out.toString('utf8').trim().split(' ').map(Number);
    return { size, mtime: mtime * 1000 };
  }
  const real = realIn(root, rel);
  const fd = openRegular(real, fs.constants.O_RDONLY);
  let mode: number;
  try {
    const st = fs.fstatSync(fd);
    if (sinceSec !== null && Math.floor(st.mtimeMs / 1000) !== sinceSec) throw new FileError(409, 'The file changed on disk since you opened it. Reload it first.');
    mode = st.mode & 0o7777;
  } finally {
    fs.closeSync(fd);
  }
  const tmp = path.join(path.dirname(real), `.taskdesk-save.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmp, text, { mode, flag: 'wx' });
    fs.renameSync(tmp, real);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  const after = fs.statSync(real);
  return { size: after.size, mtime: Math.floor(after.mtimeMs / 1000) * 1000 };
}

/** git as the service (one person): without the service's keys in its environment, the output capped like runPerson. */
function gitHere(cwd: string, args: string[]): Promise<Out> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', cwd, ...args], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= MAX_DIFF + 65536) chunks.push(d);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve({ code: null, out: Buffer.alloc(0) });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(chunks) });
    });
  });
}

// No hooks, fsmonitor or text conversion of the repository's config run for the pane: reading changes runs nothing.
const SAFE_GIT = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--no-pager'];

/** The folder's uncommitted changes: the changed files and the diff against HEAD (cut at MAX_DIFF). */
export async function changesOf(person: RunAsPerson | undefined, cwd: string): Promise<Changes> {
  const git = (args: string[]) => (person ? runPerson(person, 'git', [...SAFE_GIT, ...args], cwd) : gitHere(cwd, [...SAFE_GIT, ...args]));
  // A task folder below the repository's top: only its changes, with paths from the folder (as Files opens them);
  // `git status --porcelain` always names paths from the top, so its prefix is cut off.
  const pre = await git(['rev-parse', '--show-prefix']);
  if (pre.code !== 0) return { repo: false, files: [], diff: '', cut: false };
  const prefix = pre.out.toString('utf8').replace(/\r?\n$/, '');
  const st = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']);
  if (st.code !== 0) return { repo: false, files: [], diff: '', cut: false };
  const files = parseStatus(st.out.toString('utf8')).map((f) => (f.path.startsWith(prefix) ? { ...f, path: f.path.slice(prefix.length) } : f));
  // Against HEAD (staged and unstaged together); a repository without a commit yet has no HEAD: the staged diff then.
  // The a/ and b/ prefixes are set here, because the pane's diff reader needs them and a person's diff.noprefix or
  // diff.mnemonicPrefix would otherwise change them.
  const plain = ['--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--relative'];
  let d = await git(['diff', 'HEAD', ...plain, '-M']);
  if (d.code !== 0) d = await git(['diff', '--cached', ...plain]);
  const cut = d.out.length > MAX_DIFF;
  return { repo: true, files, diff: d.out.subarray(0, MAX_DIFF).toString('utf8'), cut };
}

/** NUL-separated paths (git ls-files -z, find -print0) to a sorted list, at most MAX_ALL. */
export function parseAll(out: string): AllFiles {
  const paths = out.split('\0').map((p) => p.replace(/^\.\//, '')).filter(Boolean);
  const more = paths.length > MAX_ALL;
  return { paths: [...new Set(paths.slice(0, MAX_ALL))].sort((a, b) => a.localeCompare(b)), more };
}

/** git grep -z (path NUL line NUL text) or grep --null (path NUL line:text) output to hits. */
export function parseHits(out: string): Hits {
  const hits: Hit[] = [];
  const lines = out.split('\n').filter(Boolean);
  for (const l of lines.slice(0, MAX_HITS)) {
    const a = l.indexOf('\0');
    if (a < 0) continue;
    const file = l.slice(0, a).replace(/^\.\//, '');
    const rest = l.slice(a + 1);
    const b = rest.indexOf('\0');
    const [num, text] = b >= 0 ? [rest.slice(0, b), rest.slice(b + 1)] : [rest.slice(0, rest.indexOf(':')), rest.slice(rest.indexOf(':') + 1)];
    const line = Number(num);
    if (!file || !Number.isInteger(line) || line < 1) continue;
    hits.push({ path: file, line, text: text.slice(0, 300) });
  }
  return { hits, more: lines.length > MAX_HITS };
}

/** Run one of the scripts on the folder: as the person on a shared server, else as the service (bash, no keys). */
async function runScript(person: RunAsPerson | undefined, root: string, name: 'all' | 'grep', arg = ''): Promise<Out> {
  if (person) return runPerson(person, 'pty', ['-c', SCRIPTS[name], `td-${name}`, root, '', arg], root, undefined, 15_000);
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', SCRIPTS[name], `td-${name}`, root, '', arg], { cwd: root, env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= MAX_READ * 4) chunks.push(d);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve({ code: null, out: Buffer.alloc(0) });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: afterMark(Buffer.concat(chunks), true) });
    });
  });
}

/** Every file of the folder (relative paths), for the Files tab's filter and list view. */
export async function allFiles(person: RunAsPerson | undefined, root: string): Promise<AllFiles> {
  const r = await runScript(person, root, 'all');
  if (r.code !== 0 && r.code !== 141) throw scriptError(r.code);
  return parseAll(r.out.toString('utf8'));
}

/** The lines of the folder's text files that hold `q` (any case), for the Files tab's "?" search. */
export async function grepFiles(person: RunAsPerson | undefined, root: string, q: unknown): Promise<Hits> {
  const text = typeof q === 'string' ? q.trim() : '';
  if (!text || text.length > 200 || text.includes('\0') || text.includes('\n')) throw new FileError(400, 'Type what to search for.');
  const r = await runScript(person, root, 'grep', text);
  if (r.code !== 0 && r.code !== 141) throw scriptError(r.code);
  return parseHits(r.out.toString('utf8'));
}
