// The side pane's files (taskfiles.ts): paths stay inside the task folder (also through symlinks), listings, text
// reads, saves, and git changes. The person's side is the same bash scripts the run-as wrapper runs, run here with bash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { SCRIPTS, afterMark, changesOf, cleanRel, inside, parseListing, parseStatus, readPath, writePath, FileError } from './taskfiles.ts';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-files-')));
const root = path.join(base, 'repo');
fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
fs.writeFileSync(path.join(root, 'README.md'), '# Hello\n');
fs.writeFileSync(path.join(root, 'docs', 'a.md'), 'A\n');
fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 0, 2]));
fs.writeFileSync(path.join(base, 'secret.txt'), 'outside\n');
fs.symlinkSync(path.join(base, 'secret.txt'), path.join(root, 'link-out'));
fs.symlinkSync(path.join(root, 'docs', 'a.md'), path.join(root, 'link-in'));

const rejects = async (p: Promise<unknown>, code: number) => {
  await assert.rejects(p, (e: unknown) => e instanceof FileError && e.code === code);
};

test('cleanRel refuses absolute paths, .. steps and NUL', () => {
  assert.equal(cleanRel(''), '');
  assert.equal(cleanRel('./docs//a.md'), 'docs/a.md');
  assert.throws(() => cleanRel('/etc/passwd'));
  assert.throws(() => cleanRel('docs/../../x'));
  assert.throws(() => cleanRel('a\0b'));
  assert.equal(cleanRel(undefined), '');
});

test('inside is a path prefix on whole names', () => {
  assert.ok(inside('/a/b', '/a/b'));
  assert.ok(inside('/a/b', '/a/b/c'));
  assert.ok(!inside('/a/b', '/a/bc'));
  assert.ok(!inside('/a/b', '/a'));
});

test('lists a folder: folders first, then names', async () => {
  const l = await readPath(undefined, root, '');
  assert.equal(l.kind, 'dir');
  if (l.kind !== 'dir') return;
  assert.deepEqual(l.entries.map((e) => e.name), ['docs', 'bin.dat', 'link-in', 'link-out', 'README.md']);
  assert.ok(l.entries[0].dir);
});

test('reads text, flags binary, and refuses a link out of the folder', async () => {
  const f = await readPath(undefined, root, 'README.md');
  assert.equal(f.kind === 'file' && f.text, '# Hello\n');
  const b = await readPath(undefined, root, 'bin.dat');
  assert.ok(b.kind === 'file' && b.binary && b.text === null);
  const inLink = await readPath(undefined, root, 'link-in');
  assert.equal(inLink.kind === 'file' && inLink.text, 'A\n');
  await rejects(readPath(undefined, root, 'link-out'), 403);
  await rejects(readPath(undefined, root, 'nope.md'), 404);
  await rejects(readPath(undefined, root, '../secret.txt'), 400);
});

test('a file that is not UTF-8 reads as binary, not as lossy text', async () => {
  const f = path.join(root, 'docs', 'latin1.txt');
  try {
    fs.writeFileSync(f, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // Latin-1 "café"
    const l = await readPath(undefined, root, 'docs/latin1.txt');
    assert.ok(l.kind === 'file' && l.binary && l.text === null);
    fs.writeFileSync(f, '\ufeffcafé\n');
    const u = await readPath(undefined, root, 'docs/latin1.txt');
    assert.equal(u.kind === 'file' && u.text, '\ufeffcafé\n');
  } finally {
    fs.rmSync(f, { force: true });
  }
});

test('saves an existing file only, inside the folder', async () => {
  const r = await writePath(undefined, root, 'docs/a.md', 'B\n');
  assert.equal(r.size, 2);
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'a.md'), 'utf8'), 'B\n');
  await rejects(writePath(undefined, root, 'new.md', 'x'), 404);
  await rejects(writePath(undefined, root, 'link-out', 'x'), 403);
  assert.equal(fs.readFileSync(path.join(base, 'secret.txt'), 'utf8'), 'outside\n');
  await rejects(writePath(undefined, root, 'docs', 'x'), 400);
});

// The person's side: the same scripts through bash, with a profile that prints something first.
const runScript = (script: string, rel: string, input = '') => {
  const r = spawnSync('/bin/bash', ['-c', `echo "profile noise"; ${script}`, 'td', root, rel], { input });
  return { code: r.status, out: afterMark(r.stdout, true) };
};

// The person scripts run on a Linux server only and use GNU find and stat.
const gnu = process.platform !== 'darwin';

test('person scripts: list, read and the path checks', { skip: !gnu && 'needs the GNU tools of the Linux server' }, () => {
  const l = runScript(SCRIPTS.list, '');
  assert.equal(l.code, 0);
  assert.deepEqual(parseListing(l.out.toString()).map((e) => e.name), ['docs', 'bin.dat', 'link-in', 'link-out', 'README.md']);
  assert.equal(runScript(SCRIPTS.list, 'README.md').code, 5);
  const r = runScript(SCRIPTS.read, 'README.md');
  assert.equal(r.code, 0);
  assert.match(r.out.toString(), /^\d+ \d+\n# Hello\n$/);
  assert.equal(runScript(SCRIPTS.read, 'link-out').code, 3);
  assert.equal(runScript(SCRIPTS.read, 'missing').code, 4);
  assert.equal(runScript(SCRIPTS.write, 'link-out', 'x').code, 3);
  assert.equal(fs.readFileSync(path.join(base, 'secret.txt'), 'utf8'), 'outside\n');
  const w = runScript(SCRIPTS.write, 'README.md', '# Saved\n');
  assert.equal(w.code, 0);
  assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), '# Saved\n');
});

test('person scripts: a linked folder is a folder, as on the service\'s own side', { skip: !gnu && 'needs the GNU tools of the Linux server' }, async () => {
  const dir = path.join(base, 'linked');
  fs.mkdirSync(path.join(dir, 'content'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.md'), 'A\n');
  fs.symlinkSync('content', path.join(dir, 'docs'));
  fs.symlinkSync('a.md', path.join(dir, 'a-link.md'));
  fs.symlinkSync('missing', path.join(dir, 'gone'));
  const rows = (entries: { name: string; dir: boolean }[]) => entries.map((e) => `${e.dir ? 'folder' : 'file'} ${e.name}`);
  const r = spawnSync('/bin/bash', ['-c', SCRIPTS.list, 'td', dir, '']);
  const listed = rows(parseListing(afterMark(r.stdout, true).toString()));
  assert.deepEqual(listed, ['folder content', 'folder docs', 'file a-link.md', 'file a.md', 'file gone']);
  const own = await readPath(undefined, dir, '');
  assert.deepEqual(listed, own.kind === 'dir' ? rows(own.entries) : []);
});

test('parseStatus reads renames and untracked files', () => {
  assert.deepEqual(parseStatus(' M a.ts\0R  new.ts\0old.ts\0?? x.md\0'), [
    { path: 'a.ts', status: 'M' },
    { path: 'new.ts', status: 'R' },
    { path: 'x.md', status: '??' },
  ]);
});

test('parseStatus: a rename git shows only in the work tree (mv, then git add -N) adds no row of its own', () => {
  // git status --porcelain=v1 -z after `mv a.txt b.txt && git add -N b.txt`: the R is in the second column.
  assert.deepEqual(parseStatus(' R b.txt\0a.txt\0?? x.md\0'), [
    { path: 'b.txt', status: 'R' },
    { path: 'x.md', status: '??' },
  ]);
  // An old path that starts with R or C read as a record took the next real one with it.
  assert.deepEqual(parseStatus(' R docs.md\0README.md\0 M src/x.ts\0'), [
    { path: 'docs.md', status: 'R' },
    { path: 'src/x.ts', status: 'M' },
  ]);
  assert.deepEqual(parseStatus('AA f.txt\0'), [{ path: 'f.txt', status: 'AA' }]);
  assert.deepEqual(parseStatus('M  a.txt\0C  c.txt\0a.txt\0'), [
    { path: 'a.txt', status: 'M' },
    { path: 'c.txt', status: 'C' },
  ]);
});

test('changes: files and the diff against HEAD; no repository says so', async () => {
  const none = await changesOf(undefined, path.join(root, 'docs'));
  assert.equal(none.repo, false);
  const g = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { stdio: 'ignore' });
  g('init', '-q');
  g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '.');
  g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(root, 'README.md'), '# Changed\n');
  fs.writeFileSync(path.join(root, 'new.txt'), 'n\n');
  const c = await changesOf(undefined, root);
  assert.equal(c.repo, true);
  assert.deepEqual(c.files.map((f) => f.path).sort(), ['README.md', 'new.txt']);
  assert.match(c.diff, /\+# Changed/);
  // A repository whose config drops or renames the a/ and b/ prefixes still gives them to the pane.
  execFileSync('git', ['-C', root, 'config', 'diff.noprefix', 'true']);
  assert.match((await changesOf(undefined, root)).diff, /^diff --git a\/README\.md b\/README\.md$/m);
  execFileSync('git', ['-C', root, 'config', '--unset', 'diff.noprefix']);
});

test('a save is refused when the file changed since it was read, both sides; the mode stays', async () => {
  const f = path.join(root, 'docs', 'c.md');
  fs.writeFileSync(f, 'one\n', { mode: 0o640 });
  fs.chmodSync(f, 0o640);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(f, old, old);
  const read = await readPath(undefined, root, 'docs/c.md');
  const since = read.kind === 'file' ? read.mtime : 0;
  fs.utimesSync(f, new Date(), new Date());
  await rejects(writePath(undefined, root, 'docs/c.md', 'two\n', since), 409);
  const now = fs.statSync(f).mtimeMs;
  await writePath(undefined, root, 'docs/c.md', 'two\n', Math.floor(now / 1000) * 1000);
  assert.equal(fs.readFileSync(f, 'utf8'), 'two\n');
  assert.equal(fs.statSync(f).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(path.join(root, 'docs')).filter((n) => n.startsWith('.taskdesk-save')), []);
  if (!gnu) return;
  // The person's script: the same check (exit 7) and the same mode.
  const r = spawnSync('/bin/bash', ['-c', SCRIPTS.write, 'td', root, 'docs/c.md', '1'], { input: 'three\n' });
  assert.equal(r.status, 7);
  const sec = String(Math.floor(fs.statSync(f).mtimeMs / 1000));
  const ok = spawnSync('/bin/bash', ['-c', SCRIPTS.write, 'td', root, 'docs/c.md', sec], { input: 'three\n' });
  assert.equal(ok.status, 0);
  assert.equal(fs.readFileSync(f, 'utf8'), 'three\n');
  assert.equal(fs.statSync(f).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(path.join(root, 'docs')).filter((n) => n.startsWith('.taskdesk-save')), []);
});

test('a FIFO is refused without blocking', async () => {
  const fifo = path.join(root, 'pipe');
  execFileSync('mkfifo', [fifo]);
  await rejects(readPath(undefined, root, 'pipe'), 400);
  await rejects(writePath(undefined, root, 'pipe', 'x'), 400);
  fs.rmSync(fifo);
});

test('changes of a task folder below the repository top: its paths open in Files', async () => {
  fs.writeFileSync(path.join(root, 'docs', 'a.md'), 'A changed\n');
  const docs = path.join(root, 'docs');
  const c = await changesOf(undefined, docs);
  const p = c.files.find((f) => f.path.endsWith('a.md'))!.path;
  assert.equal(p, 'a.md', 'relative to the task folder, as Files reads it');
  assert.equal((await readPath(undefined, docs, p)).kind, 'file');
  assert.match(c.diff, /^diff --git a\/a\.md b\/a\.md$/m);
  execFileSync('git', ['-C', root, 'checkout', '-q', '--', 'docs/a.md']);
});

test('parseAll: NUL paths to a sorted list without ./ and doubles', async () => {
  const { parseAll } = await import('./taskfiles.ts');
  assert.deepEqual(parseAll('b.ts\0./a/x.md\0b.ts\0\0'), { paths: ['a/x.md', 'b.ts'], more: false });
});

test('parseHits: git grep -z and grep -Z lines', async () => {
  const { parseHits } = await import('./taskfiles.ts');
  assert.deepEqual(parseHits('src/a.ts\x0012\x00const x = 1;\n./b.md\x003:has: colon\nbroken line\n'), {
    hits: [{ path: 'src/a.ts', line: 12, text: 'const x = 1;' }, { path: 'b.md', line: 3, text: 'has: colon' }],
    more: false,
  });
});

test('search keeps long paths and says more only past MAX_HITS', async () => {
  const { grepFiles, MAX_HITS } = await import('./taskfiles.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-grep-'));
  const rel = Array.from({ length: 4 }, (_, i) => `${i}`.repeat(200)).join('/');
  fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), 'hit\n'.repeat(MAX_HITS));
  const r = await grepFiles(undefined, dir, 'hit');
  assert.deepEqual([r.hits.length, r.hits[0], r.more], [MAX_HITS, { path: rel, line: 1, text: 'hit' }, false]);
  fs.appendFileSync(path.join(dir, rel), 'hit\n');
  assert.equal((await grepFiles(undefined, dir, 'hit')).more, true);
});

test('search in a repository goes on past a line that is not UTF-8 (a Mac\'s cut stops there)', async (t) => {
  const { grepFiles } = await import('./taskfiles.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-latin-'));
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, 'a.ini'), Buffer.from('caf\xe9 invoice\n', 'latin1'));
  fs.writeFileSync(path.join(dir, 'b.txt'), 'invoice\n');
  const was = process.env.LC_ALL;
  process.env.LC_ALL = 'en_US.UTF-8'; // the Mac app's language setting
  t.after(() => (was === undefined ? delete process.env.LC_ALL : (process.env.LC_ALL = was)));
  assert.deepEqual((await grepFiles(undefined, dir, 'invoice')).hits.map((h) => h.path), ['a.ini', 'b.txt']);
});

test('the file list script keeps its exit codes and NUL-ended paths without GNU-only options', () => {
  assert.equal(runScript(SCRIPTS.all, 'missing').code, 4);
  const all = runScript(SCRIPTS.all, 'docs');
  assert.equal(all.code, 0);
  assert.match(all.out.toString(), /a\.md\0/);
});

test('the file list holds only files that are there: one renamed with mv or deleted with rm is gone at once', async () => {
  const { allFiles } = await import('./taskfiles.ts');
  const r = path.join(base, 'gone');
  for (const f of ['src/app.ts', 'my notes.md', 'report-draft.md', 'notes/monday.md', 'notes/tuesday.md']) {
    fs.mkdirSync(path.dirname(path.join(r, f)), { recursive: true });
    fs.writeFileSync(path.join(r, f), 'x\n');
  }
  const g = (...a: string[]) => execFileSync('git', ['-C', r, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'ignore' });
  g('init', '-q');
  g('add', '.');
  g('commit', '-qm', 'init');
  // What an agent does in a turn: mv and rm -rf, not git mv or git rm. git's index keeps the old paths until a commit.
  fs.renameSync(path.join(r, 'report-draft.md'), path.join(r, 'report.md'));
  fs.rmSync(path.join(r, 'notes'), { recursive: true });
  const all = await allFiles(undefined, r);
  assert.deepEqual(all, { paths: ['my notes.md', 'report.md', 'src/app.ts'], more: false });
  for (const p of all.paths) assert.equal((await readPath(undefined, r, p)).kind, 'file', `${p} opens`);
});
