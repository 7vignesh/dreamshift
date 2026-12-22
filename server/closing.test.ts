// "I'm closing my computer" (closing.ts): the script that pushes what is left in a folder, run against real git
// repositories with a bare origin (in bash, and in zsh when the machine has it: a Mac's login shell); its result
// line; the closing mark the placement reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearClosing, closingNow, markClosing, parseWip, parseWips, touchedOf, wipAllScript, wipLine, wipLines, wipPrefix, wipScript, worktreeAdds } from './closing.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-closing-'));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8' }).trim();
const shells = ['bash', ...(spawnSync('sh', ['-c', 'command -v zsh']).status === 0 ? ['zsh'] : [])];
let n = 0;
/** A clone of a fresh bare origin with one commit on `trunk` (default main), pushed. */
function repo(trunk = 'main', setHead = true): { dir: string; origin: string } {
  const base = path.join(root, String(++n));
  const origin = path.join(base, 'origin.git');
  const dir = path.join(base, 'work');
  fs.mkdirSync(base);
  git(base, 'init', '-q', '--bare', '-b', trunk, origin);
  git(base, 'clone', '-q', origin, dir);
  git(dir, 'checkout', '-q', '-b', trunk);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'secret.env\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'push', '-q', '-u', 'origin', trunk);
  if (setHead) git(dir, 'remote', 'set-head', 'origin', trunk);
  else spawnSync('git', ['remote', 'set-head', 'origin', '-d'], { cwd: dir, env });
  return { dir, origin };
}
const run = (dir: string, id = 'task1', shell = 'bash') => {
  const r = spawnSync(shell, ['-c', wipScript(dir, id, "WIP: it's a test")], { env, encoding: 'utf8' });
  return parseWip(r.stdout, r.status);
};
const wipRe = (id: string) => new RegExp(`^taskdesk/wip-${id}-\\d{8}-\\d{6}$`);

for (const sh of shells) {
  test(`${sh}: clean folder: nothing to push`, () => {
    const { dir } = repo();
    assert.deepEqual(run(dir, 'task1', sh), { kind: 'clean' });
  });

  test(`${sh}: not a git folder, or gone`, () => {
    const d = path.join(root, `plain-${sh}`);
    fs.mkdirSync(d);
    assert.deepEqual(run(d, 'task1', sh), { kind: 'nogit' });
    assert.deepEqual(run(path.join(root, 'nothing-here'), 'task1', sh), { kind: 'nogit' });
  });

  test(`${sh}: changed tracked files: a commit on a wip branch; untracked files stay out; the checkout stays as it was`, () => {
    const { dir, origin } = repo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    fs.writeFileSync(path.join(dir, '.env.local'), 'KEY=1\n');
    fs.writeFileSync(path.join(dir, 'secret.env'), 'KEY=2\n');
    fs.writeFileSync(path.join(dir, 'staged.txt'), 'staged\n');
    git(dir, 'add', 'staged.txt');
    const before = { head: git(dir, 'rev-parse', 'HEAD'), status: git(dir, 'status', '--porcelain'), branch: git(dir, 'branch', '--show-current') };
    const r = run(dir, 'task1', sh);
    assert.equal(r.kind, 'pushed');
    assert.match(r.branch!, wipRe('task1'));
    assert.equal(r.untracked, 2, 'new.txt and .env.local (secret.env is ignored)');
    assert.deepEqual({ head: git(dir, 'rev-parse', 'HEAD'), status: git(dir, 'status', '--porcelain'), branch: git(dir, 'branch', '--show-current') }, before);
    const files = git(origin, 'ls-tree', '-r', '--name-only', r.branch!).split('\n').sort();
    assert.deepEqual(files, ['.gitignore', 'a.txt', 'staged.txt'], 'only tracked and staged files');
    assert.equal(git(origin, 'show', `${r.branch}:a.txt`), 'two');
    assert.equal(git(origin, 'rev-parse', `${r.branch}^`), before.head, 'on top of HEAD');
    assert.equal(git(origin, 'log', '-1', '--format=%s', r.branch!), "WIP: it's a test");
  });

  test(`${sh}: only untracked files: nothing pushed, the line says how many stay`, () => {
    const { dir } = repo();
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    assert.deepEqual(run(dir, 'task1', sh), { kind: 'clean', untracked: 1 });
  });

  test(`${sh}: a second close of the same task gets its own branch`, async () => {
    const { dir } = repo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    const first = run(dir, 'again', sh);
    await new Promise((r) => setTimeout(r, 1100));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'three\n');
    const second = run(dir, 'again', sh);
    assert.equal(first.kind, 'pushed');
    assert.equal(second.kind, 'pushed');
    assert.notEqual(first.branch, second.branch);
  });

  test(`${sh}: commits ahead on a feature branch with its own upstream: that branch is pushed`, () => {
    const { dir, origin } = repo();
    git(dir, 'checkout', '-q', '-b', 'feat');
    git(dir, 'push', '-q', '-u', 'origin', 'feat');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'b');
    assert.deepEqual(run(dir, 'task1', sh), { kind: 'pushed', branch: 'feat' });
    assert.equal(git(origin, 'rev-parse', 'feat'), git(dir, 'rev-parse', 'HEAD'));
    assert.deepEqual(run(dir, 'task1', sh), { kind: 'clean' });
  });

  test(`${sh}: commits on a branch without an upstream go to a wip branch`, () => {
    const { dir, origin } = repo();
    git(dir, 'checkout', '-q', '-b', 'local-only');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'b');
    const r = run(dir, 'lo', sh);
    assert.match(r.branch!, wipRe('lo'));
    assert.equal(git(origin, 'rev-parse', r.branch!), git(dir, 'rev-parse', 'HEAD'));
    assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/heads/local-only'], { cwd: origin }).status, 1, 'no branch of that name');
  });

  test(`${sh}: commits on the trunk never go to the trunk, also when it is not main and origin/HEAD is not set`, () => {
    const { dir, origin } = repo('develop', false);
    const trunk0 = git(origin, 'rev-parse', 'develop');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'c\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'c');
    const r = run(dir, 't2', sh);
    assert.match(r.branch!, wipRe('t2'));
    assert.equal(git(origin, 'rev-parse', 'develop'), trunk0);
    assert.equal(git(origin, 'rev-parse', r.branch!), git(dir, 'rev-parse', 'HEAD'));
  });
}

const runAll = (own: Map<string, string[]>, others: string[], id: string, shell: string) => {
  const r = spawnSync(shell, ['-c', wipAllScript({ dirs: own }, others, id, 'WIP: all')], { env, encoding: 'utf8' });
  return parseWips(r.stdout, r.status, [...own.keys()][0]);
};
const real = (p: string) => fs.realpathSync(p);

for (const sh of [...shells, 'sh']) {
  test(`${sh}: a worktree the task made next to its folder is pushed too, on a branch of its own`, () => {
    const { dir, origin } = repo();
    const wt = path.join(path.dirname(dir), 'work-slug');
    git(dir, 'worktree', 'add', '-q', '-b', 'slug', wt);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'in the folder\n');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'in the worktree\n');
    const before = git(wt, 'status', '--porcelain');
    const rs = runAll(new Map([[dir, []], [path.join(wt, 'sub'), [path.join(wt, 'sub', 'x.ts')]], [wt, []]]), [], 'wt', sh);
    assert.deepEqual(rs.map((r) => r.dir), [real(dir), real(wt)], 'each checkout once; a folder that is gone is skipped');
    assert.ok(rs.every((r) => r.result.kind === 'pushed'));
    const [b1, b2] = rs.map((r) => r.result.branch!);
    assert.match(b1, wipRe('wt'));
    assert.match(b2, new RegExp(`^taskdesk/wip-wt-\\d{8}-\\d{6}-2$`));
    assert.equal(git(origin, 'show', `${b1}:a.txt`), 'in the folder');
    assert.equal(git(origin, 'show', `${b2}:a.txt`), 'in the worktree');
    assert.equal(git(wt, 'status', '--porcelain'), before, 'the worktree stays as it was');
  });

  test(`${sh}: a folder another task shares: only this task's files go up, the other task's changes stay`, () => {
    const { dir, origin } = repo();
    for (const f of ['b.txt', 'c.txt']) fs.writeFileSync(path.join(dir, f), 'base\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'more');
    git(dir, 'push', '-q');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'mine\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'theirs\n');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'theirs, staged\n');
    git(dir, 'add', 'c.txt');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'mine, new\n');
    const status = git(dir, 'status', '--porcelain');
    const mine = [path.join(dir, 'a.txt'), path.join(dir, 'new.txt'), path.join(dir, 'gone.txt')];
    const [r] = runAll(new Map([[dir, mine]]), [path.join(dir, 'src')].concat(dir), 'sh1', sh);
    assert.equal(r.result.kind, 'pushed');
    assert.equal(r.result.others, 2, 'b.txt and c.txt stay');
    assert.equal(r.result.untracked, 1);
    assert.equal(git(origin, 'show', `${r.result.branch}:a.txt`), 'mine');
    assert.equal(git(origin, 'show', `${r.result.branch}:b.txt`), 'base');
    assert.equal(git(origin, 'show', `${r.result.branch}:c.txt`), 'base', "not the other task's staged change");
    assert.equal(git(dir, 'status', '--porcelain'), status, 'the checkout stays as it was');
    assert.match(wipLine(r.result, dir), /Another chat works in this folder too.*2 other changed files stay there.*1 new file/);
    // The other task's own run takes its file, not this one's.
    const [o] = runAll(new Map([[dir, [path.join(dir, 'b.txt')]]]), [dir], 'sh2', sh);
    assert.equal(git(origin, 'show', `${o.result.branch}:b.txt`), 'theirs');
    assert.equal(git(origin, 'show', `${o.result.branch}:a.txt`), 'one');
    // Nothing of its own: clean, and it says what stays.
    const [n] = runAll(new Map([[dir, []]]), [dir], 'sh3', sh);
    assert.deepEqual(n.result, { kind: 'clean', untracked: 1, others: 3 });
  });

  test(`${sh}: a folder another task shares: a new file this task staged goes up too, and one it staged and deleted does not stop the rest`, () => {
    const { dir, origin } = repo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'uses new.txt\n');
    for (const f of ['new.txt', 'deleted.txt', 'theirs.txt']) fs.writeFileSync(path.join(dir, f), 'staged\n');
    git(dir, 'add', 'new.txt', 'deleted.txt', 'theirs.txt');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'edited after git add\n');
    const mine = ['a.txt', 'new.txt', 'deleted.txt'].map((f) => path.join(dir, f));
    fs.rmSync(path.join(dir, 'deleted.txt'));
    const status = git(dir, 'status', '--porcelain');
    const [r] = runAll(new Map([[dir, mine]]), [dir], 'sh-new', sh);
    assert.equal(r.result.kind, 'pushed');
    assert.equal(r.result.others, 1, 'theirs.txt stays');
    assert.deepEqual(git(origin, 'ls-tree', '-r', '--name-only', r.result.branch!).split('\n'), ['.gitignore', 'a.txt', 'new.txt']);
    assert.equal(git(origin, 'show', `${r.result.branch}:a.txt`), 'uses new.txt');
    assert.equal(git(origin, 'show', `${r.result.branch}:new.txt`), 'edited after git add');
    assert.equal(git(dir, 'status', '--porcelain'), status, 'the checkout stays as it was');
  });

  test(`${sh}: another task's gone folder in the same checkout still marks the checkout as shared`, () => {
    const { dir, origin } = repo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'base\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'b'); git(dir, 'push', '-q');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'mine\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'theirs\n');
    const [r] = runAll(new Map([[dir, [path.join(dir, 'a.txt')]]]), [path.join(dir, 'gone', 'sub')], 'sh-gone', sh);
    assert.equal(r.result.kind, 'pushed');
    assert.equal(r.result.others, 1);
    assert.equal(git(origin, 'show', `${r.result.branch}:b.txt`), 'base');
  });

  test(`${sh}: a shared folder's commits ahead go to a wip branch, never to the branch itself`, () => {
    const { dir, origin } = repo();
    git(dir, 'checkout', '-q', '-b', 'feat');
    git(dir, 'push', '-q', '-u', 'origin', 'feat');
    const feat0 = git(origin, 'rev-parse', 'feat');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'b');
    const [r] = runAll(new Map([[dir, []]]), [dir], 'sh4', sh);
    assert.match(r.result.branch!, wipRe('sh4'));
    assert.equal(git(origin, 'rev-parse', 'feat'), feat0);
  });

  test(`${sh}: no git anywhere: no result`, () => {
    const d = fs.mkdtempSync(path.join(root, 'plainall-'));
    assert.deepEqual(runAll(new Map([[d, []], [path.join(root, 'nope'), []]]), [], 'x', sh), []);
  });
}

test('worktrees a command adds', () => {
  assert.deepEqual(worktreeAdds('git worktree add ../repo-slug -b slug origin/master', '/Users/a/Source/repo'), ['/Users/a/Source/repo-slug']);
  assert.deepEqual(worktreeAdds('cd ~/Source/repo && git fetch && git worktree add -q -b x "../repo two" main', '/Users/a/x'), ['/Users/a/Source/repo two']);
  assert.deepEqual(worktreeAdds('git -C /srv/r worktree add --detach wt; git worktree list', '/tmp'), ['/srv/r/wt']);
  assert.deepEqual(worktreeAdds('git -C /srv/r -C packages/app worktree add ../wt', '/tmp'), ['/srv/r/packages/wt']);
  assert.deepEqual(worktreeAdds('git worktree add "$WT"', '/tmp'), [], 'a variable is not followed');
  assert.deepEqual(worktreeAdds('git status', '/tmp'), []);
});

test('where a task worked: its folder, edited files, added worktrees; only since its last move', () => {
  const tool = (name: string, extra: Record<string, unknown>) => ({ kind: 'tool', name, ...extra });
  const t = touchedOf('/Users/a/Source/repo', [
    tool('Edit', { file: '/home/td-a/old/x.ts' }),
    { kind: 'activity', act: 'place', text: 'Moved to MacBook' },
    tool('Edit', { file: 'src/a.ts' }),
    tool('Write', { file: '/Users/a/Source/repo-slug/b.ts' }),
    tool('Read', { file: '/Users/a/elsewhere/c.ts' }),
    tool('Bash', { input: JSON.stringify({ command: 'git worktree add ../repo-wt -b wt' }) }),
    tool('Bash', { input: JSON.stringify({ command: 'cd /Users/a/other && make' }) }),
    tool('Edit', { file: 'src/a.ts' }),
  ]);
  assert.deepEqual(Object.fromEntries(t.dirs), {
    '/Users/a/Source/repo': [],
    '/Users/a/Source/repo/src': ['/Users/a/Source/repo/src/a.ts'],
    '/Users/a/Source/repo-slug': ['/Users/a/Source/repo-slug/b.ts'],
    '/Users/a/Source/repo-wt': [],
  });
});

test('result lines of several checkouts', () => {
  assert.deepEqual(parseWips('/r\tpushed taskdesk/wip-x-1 2 untracked 3 others\n/w\tclean\n', 0, '/r'), [
    { dir: '/r', result: { kind: 'pushed', branch: 'taskdesk/wip-x-1', untracked: 2, others: 3 } },
    { dir: '/w', result: { kind: 'clean' } },
  ]);
  assert.deepEqual(parseWips('nogit\n', 0, '/r'), []);
  assert.deepEqual(parseWips('', null, '/r'), [{ dir: '/r', result: { kind: 'failed', reason: 'the computer did not answer' } }]);
  assert.deepEqual(parseWips('failed mktemp\n', 0, '/r'), [{ dir: '/r', result: { kind: 'failed', reason: 'mktemp' } }]);
  assert.match(wipLines([{ dir: '/r', result: { kind: 'pushed', branch: 'a' } }, { dir: '/w', result: { kind: 'clean' } }, { dir: '/v', result: { kind: 'pushed', branch: 'b' } }]), /in \/r .*`a`\. .*in \/v .*`b`\.$/);
});

test('a push that fails says why', () => {
  const { dir, origin } = repo();
  fs.rmSync(origin, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  const r = run(dir);
  assert.equal(r.kind, 'failed');
  assert.ok(r.reason && r.reason.length > 0);
});

test('result lines', () => {
  assert.deepEqual(parseWip('noise\npushed feat\n', 0), { kind: 'pushed', branch: 'feat' });
  assert.deepEqual(parseWip('pushed taskdesk/wip-x-1 3 untracked\n', 0), { kind: 'pushed', branch: 'taskdesk/wip-x-1', untracked: 3 });
  assert.deepEqual(parseWip('', null), { kind: 'failed', reason: 'the computer did not answer' });
  assert.deepEqual(parseWip('', 2), { kind: 'failed', reason: 'exit 2' });
  assert.equal(wipPrefix('x'), 'taskdesk/wip-x');
  assert.match(wipLine({ kind: 'pushed', branch: 'taskdesk/wip-x' }, '/Users/a/repo'), /pushed .* to the branch `taskdesk\/wip-x`\.$/);
  assert.match(wipLine({ kind: 'pushed', branch: 'b', untracked: 2 }, '/r'), /2 new files that git does not track yet stay there/);
  assert.match(wipLine({ kind: 'clean', untracked: 1 }, '/r'), /^In \/r on the computer: 1 new file/);
  assert.match(wipLine({ kind: 'failed', reason: 'no origin' }, '/Users/a/repo'), /could not push .*no origin/);
  assert.equal(wipLine({ kind: 'clean' }, '/x'), '');
});

test('closing mark: on until cleared or expired', () => {
  assert.equal(closingNow('ann'), false);
  markClosing('ann');
  assert.equal(closingNow('ann'), true);
  assert.equal(closingNow('bob'), false);
  clearClosing('ann');
  assert.equal(closingNow('ann'), false);
  markClosing(null, -1);
  assert.equal(closingNow(null), false, 'expired');
});

test('the phone app may press it (phone listener allowlist); it may also answer a computer that waits', async () => {
  const { allowed } = await import('./mobile.ts');
  assert.equal(allowed('POST', ['api', 'mac', 'closing']), true);
  assert.equal(allowed('GET', ['api', 'mac', 'closing']), false);
  // Only a computer of the person's own login ever waits there (macchannel.ts identify): Allow on the phone is theirs.
  assert.equal(allowed('POST', ['api', 'mac', 'pairing']), true);
  assert.equal(allowed('POST', ['api', 'mac', 'refused', 'forget']), true);
  assert.equal(allowed('GET', ['api', 'mac', 'unpair']), false);
  assert.equal(allowed('POST', ['api', 'mac', 'rename']), false);
});
