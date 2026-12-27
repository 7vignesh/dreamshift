#!/usr/bin/env node
// Stops a pull request that quietly undoes a change merged in the last days. A squash onto a ref that moved on
// (`git reset --soft origin/master` after another worktree fetched) gives a commit with the branch's old files on top
// of the new trunk: its diff then holds the exact reverse of whatever landed in between, and it reads like part of the
// change. That is how #8306 undid all of #8232 and took servers down (2026-12-27).
//
// The check: every line the pull request removes is traced (git blame on its merge base) to the commit that wrote it.
// When the pull request undoes one recent trunk commit (within DAYS days): it removes at least MIN_LINES lines and SHARE
// of what that commit added, and puts back at least SHARE of what that commit removed (a commit that only added counts
// on the first part alone), its text (title, description or a commit message) must name that commit: its PR number
// (#1234) or its short hash. Named means meant: nothing else to configure. Unnamed fails, with what it undoes.
// A rewrite of recent code (it removes the lines but does not bring back what was there before) is not an undo.
//
//   node scripts/silent-revert.mjs --base <ref> [--head <ref>] [--days 14] [--text-file <file>]
//
// The text comes from PR_TEXT (CI: the pull request's title and description) and/or --text-file, plus the commit
// messages of base..head. Exit 0 when nothing unnamed is undone, 1 when something is, 2 on a usage error.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DAYS = 14;
export const MIN_LINES = 10;
export const SHARE = 0.5;

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || '').trim()}`);
  return r.stdout;
}

/** The removed lines of base..head per old path, as [start, count] ranges of the old file (renames followed). */
export function removedRanges(diff) {
  const out = new Map();
  let path = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) path = null;
    else if (line.startsWith('--- ')) path = line === '--- /dev/null' ? null : line.slice(6);
    else if (path && line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) {
        if (!out.has(path)) out.set(path, []);
        out.get(path).push([Number(m[1]), count]);
      }
    }
  }
  return out;
}

/** How many of the given lines each commit wrote: Map<sha, lines> from `git blame --porcelain`. */
export function blameCounts(porcelain) {
  const counts = new Map();
  for (const line of porcelain.split('\n')) {
    // A header line: <sha> <orig line> <final line> [<lines in group>]; one per blamed line.
    const m = /^([0-9a-f]{40}) \d+ \d+(?: \d+)?$/.exec(line);
    if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  return counts;
}

/** The changed lines of a unified diff, trimmed and without blank ones: { added: Map<line, n>, removed: Map<line, n> }. */
export function changedLines(diff) {
  const added = new Map();
  const removed = new Map();
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
    const side = line[0] === '+' ? added : line[0] === '-' ? removed : null;
    const text = line.slice(1).trim();
    if (side && text) side.set(text, (side.get(text) || 0) + 1);
  }
  return { added, removed };
}

export const total = (m) => [...m.values()].reduce((a, b) => a + b, 0);
/** How many lines of `want` (a count per line) `have` holds too. */
const overlap = (want, have) => [...want].reduce((n, [line, k]) => n + Math.min(k, have.get(line) || 0), 0);

/** Whether the text names the commit: its PR number (#1234, from its subject) or its hash (7 characters or more). */
export function named(text, sha, subject) {
  const pr = /\(#(\d+)\)\s*$/.exec(subject)?.[1];
  if (pr && new RegExp(`#${pr}(?!\\d)`).test(text)) return true;
  for (const m of text.matchAll(/\b[0-9a-f]{7,40}\b/g)) if (sha.startsWith(m[0])) return true;
  return false;
}

/** The recent trunk commits base..head undoes without naming them: [{ sha, subject, pr, removed, added }]. */
export function findUndone({ cwd = process.cwd(), base, head = 'HEAD', text = '', days = DAYS, now = Date.now() / 1000 }) {
  const mb = git(cwd, ['merge-base', base, head]).trim();
  const diff = git(cwd, ['diff', '-U0', '-M', '--no-color', '--no-ext-diff', mb, head]);
  const ranges = removedRanges(diff);
  const mine = changedLines(diff);
  const removed = new Map();
  for (const [path, list] of ranges) {
    const args = ['blame', '--porcelain', ...list.flatMap(([s, c]) => ['-L', `${s},+${c}`]), mb, '--', path];
    for (const [sha, n] of blameCounts(git(cwd, args))) removed.set(sha, (removed.get(sha) || 0) + n);
  }
  const allText = `${text}\n${git(cwd, ['log', '--format=%B', `${mb}..${head}`])}`;
  const found = [];
  for (const [sha, n] of removed) {
    if (n < MIN_LINES || /^0+$/.test(sha)) continue;
    const [time, subject] = git(cwd, ['show', '-s', '--format=%ct%x00%s', sha]).trim().split('\0');
    if (now - Number(time) > days * 86400) continue;
    const theirs = changedLines(git(cwd, ['show', '-U0', '--format=', '--no-color', '--no-ext-diff', '-M', sha]));
    let added = 0; // every added line, blank ones too (as the blame counts above)
    for (const row of git(cwd, ['show', '--numstat', '--format=', '--no-renames', sha]).split('\n')) {
      const a = Number(row.split('\t')[0]);
      if (row && Number.isFinite(a)) added += a;
    }
    if (added === 0 || n < SHARE * added) continue;
    const before = total(theirs.removed);
    const back = overlap(theirs.removed, mine.added);
    if (before > 0 && back < SHARE * before) continue;
    if (named(allText, sha, subject)) continue;
    found.push({ sha, subject, pr: /\(#(\d+)\)\s*$/.exec(subject)?.[1] ?? null, removed: n, added, before, back });
  }
  return found.sort((a, b) => b.removed - a.removed);
}

function main(argv) {
  const opt = { days: DAYS };
  for (let i = 0; i < argv.length; i++) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (k === '--base') opt.base = v;
    else if (k === '--head') opt.head = v;
    else if (k === '--days') opt.days = Number(v);
    else if (k === '--text-file') opt.textFile = v;
    else {
      console.error(`unknown option: ${k}\nusage: node scripts/silent-revert.mjs --base <ref> [--head <ref>] [--days 14] [--text-file <file>]`);
      return 2;
    }
    i++;
  }
  if (!opt.base) {
    console.error('usage: node scripts/silent-revert.mjs --base <ref> [--head <ref>] [--days 14] [--text-file <file>]');
    return 2;
  }
  const text = `${process.env.PR_TEXT || ''}\n${opt.textFile ? readFileSync(opt.textFile, 'utf8') : ''}`;
  const found = findUndone({ base: opt.base, head: opt.head || 'HEAD', text, days: opt.days });
  if (!found.length) {
    console.log('No recent trunk change is undone without being named.');
    return 0;
  }
  for (const f of found) {
    const what = f.pr ? `#${f.pr}` : f.sha.slice(0, 9);
    const putBack = f.before ? ` and puts back ${f.back} of the ${f.before} it removed` : '';
    const msg = `This change undoes ${what} (${f.sha.slice(0, 9)}, "${f.subject}"): it removes ${f.removed} of the ${f.added} lines that commit added${putBack}, and does not name it.`;
    console.log(process.env.GITHUB_ACTIONS ? `::error title=Undoes ${what}::${msg}` : msg);
  }
  console.log(
    '\nIf that is meant, name each one in the PR description or a commit message (#1234 or the hash) and push again.' +
      '\nIf not, the branch was probably squashed onto a trunk that had moved on (git reset --soft origin/master after a fetch):' +
      '\nredo it with git reset --soft "$(git merge-base HEAD origin/master)", commit, then git rebase origin/master.',
  );
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
