// Which shell commands are heavy (type checks, linters, test runners, builds, and git commits/pushes whose hook runs
// one): the one rule for the service's Bash hook (server/heavy.ts) and the shell check of Codex and the ACP agents
// (kit/bin/heavy-env through heavycheck.mjs). Plain Node, no dependencies. `readerFor(dir)` gives the reader for files
// of a repo in `dir` (`(file, roots) => text | null`), or null to read nothing.
import fs from 'node:fs';
import path from 'node:path';

// A heavy command: a word of its own (start, after a separator, `npx`/`pnpm exec`, a path) and not only asking for
// help or a version. Package scripts by their usual names count too (`pnpm typecheck`, `npm run lint`, `yarn test`).
const TOOLS = String.raw`(?:tsc|vue-tsc|eslint|vitest|jest|playwright\s+test|next\s+build|vite\s+build|webpack|nx\s+(?:run|build|test|lint)|turbo\s+(?:run\s+)?(?:build|test|lint|typecheck))`;
const SCRIPTS = String.raw`(?:pnpm|npm|yarn|bun)(?:\s+-[-\w=]+)*\s+(?:run\s+|-w\s+|--filter\s+\S+\s+)*(?:typecheck|type-check|tsc|lint|test|tests|build|e2e|check)(?::\S+)?(?=\s|$|[;&|)])`;
const HEAVY = new RegExp(String.raw`(?:^|[\s;&|(\`/]|\bnpx\s+|\bexec\s+)(?:${TOOLS}|${SCRIPTS})(?=\s|$|[;&|)\`])`, 'm');
const LIGHT = /(?:^|\s)(?:--version|-v|--help|-h|--init|--showConfig|--watch|watch|\S+:watch)(?=\s|$)/;

/** Is this Bash command one of the heavy ones? Each command of a line counts on its own: a `-v` of the grep after a
 *  pipe or a `cat` before `;` does not make `pnpm typecheck 2>&1 | grep -v x` or `cat a; pnpm build` light. */
export function isHeavy(command) {
  if (/(?:^|[\s/])heavy-slot\b/.test(command)) return false;
  const cmd = command.replace(/(['"]).*?\1/gs, ' ');
  return cmd
    .split(/[;&|\n]+/)
    .some((part) => HEAVY.test(part) && !/^\s*(?:echo|printf|cat|grep|rg|git\s+(?:log|show|diff|grep|commit))\b/.test(part) && !LIGHT.test(part));
}

// `git commit` and `git push` run the repo's pre-commit / pre-push hook, and those often run the type check and the
// tests (husky). The commit message or branch name says nothing about that, so the hook file decides: a commit or push
// counts as heavy when its hook runs a heavy command. `--no-verify` (and `commit -n`) skip the hooks.
const GIT_HOOKED = /(?:^|[\s;&|(])git((?:\s+-C\s+\S+|\s+-c\s+\S+)*)\s+(commit|push)\b([^;&|\n]*)/g;

// The service never runs git in a person's repo for this (on a shared server the repo is theirs, and its config can
// make git run commands: core.fsmonitor and the like). It reads the repo itself: the `.git` folder or gitfile above
// the folder, `commondir` of a linked worktree, `core.hooksPath` from the config file as text. Every file goes through
// the caller's reader (the service: readTextSafe): no link at its end, never blocking, owned by whoever owns the folder the command runs in, inside the
// work tree or the git folder, small. Anything unusual reads as "no hook", so the command runs as before.
export const HOOK_MAX = 64 * 1024;

/** The `.git` folder (or the folder a gitfile names), the common git folder and the work tree of `dir`. */
function findRepo(dir, read) {
  for (let d = path.resolve(dir), i = 0; i < 64; i++) {
    const dot = path.join(d, '.git');
    let st = null;
    try {
      st = fs.lstatSync(dot);
    } catch {}
    if (st?.isDirectory()) return { gitDir: dot, common: dot, top: d };
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(read(dot) ?? '');
      if (!m) return null;
      const gitDir = path.resolve(d, m[1]);
      const rel = read(path.join(gitDir, 'commondir'))?.trim();
      return { gitDir, common: rel ? path.resolve(gitDir, rel) : gitDir, top: d };
    }
    if (st) return null;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/** `core.hooksPath` of a git config file's text (the last one wins, like git); includes are not followed. */
export function hooksPathOf(config) {
  let section = '';
  let value;
  for (const raw of config.split('\n')) {
    const line = raw.replace(/^\s+/, '');
    const head = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"[^"]*")?\s*\]/.exec(line);
    if (head) {
      section = head[1].toLowerCase();
      const rest = line.slice(head[0].length);
      if (!/^\s*[A-Za-z]/.test(rest)) continue;
      // `[core] hooksPath = x` on one line.
      const kv = /^\s*hookspath\s*=\s*(.*)$/i.exec(rest);
      if (section === 'core' && kv) value = unquote(kv[1]);
      continue;
    }
    if (section !== 'core') continue;
    const kv = /^hookspath\s*=\s*(.*)$/i.exec(line);
    if (kv) value = unquote(kv[1]);
  }
  return value || undefined;
}

const unquote = (v) => {
  const s = v.trim();
  if (s.startsWith('"')) return s.replace(/^"((?:[^"\\]|\\.)*)".*$/, '$1').replace(/\\(.)/g, '$1');
  return s.replace(/\s+[#;].*$/, '').trim();
};

/** The hook script a git command in `dir` runs, with the husky script it hands over to (empty when there is none). */
function hookText(dir, hook, readerFor) {
  const read = readerFor(dir);
  if (!read) return '';
  const repo = findRepo(dir, read);
  if (!repo) return '';
  let roots;
  try {
    roots = [...new Set([repo.top, repo.gitDir, repo.common].map((r) => fs.realpathSync(r)))];
  } catch {
    return '';
  }
  // The worktree's own config (extensions.worktreeConfig) wins over the shared one.
  const set = [path.join(repo.gitDir, 'config.worktree'), path.join(repo.common, 'config')]
    .map((f) => hooksPathOf(read(f, roots) ?? ''))
    .find((v) => v !== undefined);
  // A relative hooksPath is relative to the work tree; `~` (whose home?) and anything outside the repo are not read.
  const hooks = set === undefined ? path.join(repo.common, 'hooks') : set.startsWith('~') ? '' : path.resolve(repo.top, set);
  if (!hooks) return '';
  const files = [path.join(hooks, hook)];
  // husky: .husky/_/<hook> only sources .husky/_/h, which runs .husky/<hook>.
  if (path.basename(path.dirname(hooks)) === '.husky') files.push(path.join(path.dirname(hooks), hook));
  return files.map((f) => read(f, roots) ?? '').join('\n');
}

/** Does this command run a git commit or push whose hook runs a heavy command (in `cwd`, or after its own `cd`)? */
export function heavyGitHook(command, cwd, readerFor) {
  if (!cwd) return false;
  const cmd = command.replace(/(['"]).*?\1/gs, ' ');
  for (const m of cmd.matchAll(GIT_HOOKED)) {
    const [, opts, verb, rest] = m;
    if (/(?:^|\s)--no-verify\b/.test(rest) || (verb === 'commit' && /(?:^|\s)-[a-zA-Z]*n[a-zA-Z]*(?=\s|$)/.test(rest))) continue;
    // The folder: the last `cd` before it, then `git -C`.
    // `~` and `$VAR` are skipped: whose home it is, the service does not know (heavy slots run on a shared server).
    let dir = cwd;
    for (const c of cmd.slice(0, m.index).matchAll(/(?:^|[\s;&|(])cd\s+([^\s;&|)]+)/g)) dir = dir && /^[~$]/.test(c[1]) ? null : dir && path.resolve(dir, c[1]);
    for (const c of opts.matchAll(/-C\s+(\S+)/g)) dir = dir && /^[~$]/.test(c[1]) ? null : dir && path.resolve(dir, c[1]);
    if (!dir) continue;
    const text = hookText(dir, verb === 'commit' ? 'pre-commit' : 'pre-push', readerFor)
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');
    if (text && HEAVY.test(text.replace(/(['"]).*?\1/gs, ' '))) return true;
  }
  return false;
}
