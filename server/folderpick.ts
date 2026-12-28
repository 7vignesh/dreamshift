// Folder "auto": Dreamshift picks the folder of a new task from the prompt, or makes a new project folder.
// The pure parts (the facts for the model, reading its answer, the name of a new folder) are tested in folderpick.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { asciiFold } from '../kit/lib/letters.mjs';
import { readTextSafe } from './safefile.ts';
import { clip } from '../web/imagerefs.ts';
import { plainLines } from '../web/headline.ts';
import { firstJsonObject } from './modeljson.ts';
import { execFile } from 'node:child_process';

export const AUTO_FOLDER = 'auto';

export type Candidate = { path: string; recent: boolean; about?: string };
export type FolderChoice = { cwd: string; reason: string; create?: boolean };

/** The folders of a person's recent tasks, newest first, each once. A folder of a task that ran on this machine
 *  (no place) and no longer exists is left out; folders of tasks on other places cannot be checked here and stay. */
export function recentFolders(tasks: { cwd: string; place?: string; updatedAt: number }[], exists: (p: string) => boolean = fs.existsSync): string[] {
  const sorted = [...tasks].sort((a, b) => b.updatedAt - a.updatedAt);
  return [...new Set(sorted.filter((t) => t.place || exists(t.cwd)).map((t) => t.cwd))];
}

/** Where new project folders go: ~/Source when it exists, else the home folder. */
export function projectsRoot(home: string, exists: (p: string) => boolean = fs.existsSync): string {
  const src = path.join(home, 'Source');
  return exists(src) ? src : home;
}

/** README lines that say nothing about the project: template text, start commands, local URLs. */
const NOISE = /welcome to your|https?:\/\/|lovable project|getting started|localhost|\s-{1,2}[a-z]|^(npm|pnpm|yarn|bundle|rails|foreman|docker|cd|git) /i;

/** One line about a repo: the description in package.json, else the first plain line of its README. The service reads
 *  these files itself, so only a file that really is in `dir` and belongs to the folder's owner counts (`readTextSafe`):
 *  a README that links to another file (a secret of the server, another person's file) says nothing about the repo. */
export function aboutFolder(dir: string): string | undefined {
  let real: string;
  let uid: number;
  try {
    real = fs.realpathSync(dir);
    uid = fs.statSync(real).uid;
  } catch {
    return undefined;
  }
  const read = (f: string) => readTextSafe(path.join(real, f), { roots: [real], uid, maxBytes: ABOUT_MAX });
  try {
    const d = JSON.parse(read('package.json') ?? '').description;
    // clip, not slice: the project's one-line description never ends in half an emoji.
    if (typeof d === 'string' && d.trim()) return clip(d.trim(), 160);
  } catch {
    // no package.json
  }
  for (const f of ['README.md', 'readme.md', 'README', 'CLAUDE.md']) {
    const text = read(f);
    if (text === null) continue;
    const line = text
      .split('\n')
      .map((l) => l.replace(/^\s*(?:>\s*|#{1,6}(?:\s+|$))*/, ''))
      .filter((l) => !/^(!|<|http|\$)/.test(l))
      // The line as it reads (web/headline.ts): "*.tmp" and "my_tool" keep their signs, emphasis and code marks go.
      .map((l) => plainLines(l)[0] ?? '')
      .find((l) => l.length > 20 && !NOISE.test(l));
    if (line) return clip(line, 160);
  }
  return undefined;
}

/** Larger package.json or README files are not read for the folder's line. */
const ABOUT_MAX = 1_000_000;

/** A short folder name from what the model said: lowercase letters, digits and dashes. */
export function slug(name: string): string {
  return asciiFold(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

/** A path for a new folder in root that does not exist yet (name, name-2, name-3, …). */
export function freePath(root: string, name: string, exists: (p: string) => boolean = fs.existsSync): string {
  const base = slug(name) || 'new-project';
  for (let i = 1; ; i++) {
    const p = path.join(root, i === 1 ? base : `${base}-${i}`);
    if (!exists(p)) return p;
  }
}

/** The person's default folder (settings `defaultFolder`) as an absolute path, or null: `~/…` and paths inside `home`
 *  only (never a folder outside the person's home), and only when it exists. */
export function defaultFolderOf(saved: string | null | undefined, home: string, exists: (p: string) => boolean = fs.existsSync): string | null {
  const raw = (saved ?? '').trim();
  if (!raw) return null;
  const abs = path.resolve(raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw);
  const h = path.resolve(home);
  if (abs !== h && !abs.startsWith(`${h}${path.sep}`)) return null;
  return exists(abs) ? abs : null;
}

/** A path in `home` the way settings keep it (`~/…`), so it means the same on another computer of the person. */
export function homeRelative(p: string, home: string): string {
  const abs = path.resolve(p);
  const h = path.resolve(home);
  if (abs === h) return '~';
  return abs.startsWith(`${h}${path.sep}`) ? `~/${abs.slice(h.length + 1)}` : abs;
}

function isExistingDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Existing directories inside `home` explicitly named in `prompt` (absolute or `~/…`), in mention order without duplicates.
 *  Paths outside `home`, non-existent paths, files, and `home` itself are ignored. */
export function promptFolders(prompt: string, home: string, isDir: (p: string) => boolean = isExistingDir): string[] {
  const h = path.resolve(home);
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /(?:^|[\s"'`(=:])(~\/[^\s"'`<>|;,)(\][]+|\/[^\s"'`<>|;,)(\][]+)/g;
  for (const match of prompt.matchAll(re)) {
    const raw = match[1].replace(/[.,;:!?]+$/, '').replace(/\/+$/, '');
    if (!raw) continue;
    const abs = path.resolve(raw.startsWith('~/') ? path.join(h, raw.slice(2)) : raw);
    if (abs === h || !abs.startsWith(`${h}${path.sep}`)) continue;
    if (seen.has(abs) || !isDir(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

/** Combine explicitly mentioned folders (prioritized first) with discovered folders, deduplicated and capped at `limit`. */
export function mergeFolderCandidates(discovered: { path: string; recent: boolean }[], explicitPaths: string[], limit = 40): { path: string; recent: boolean }[] {
  const recentByPath = new Map(discovered.map((f) => [f.path, f.recent]));
  const seen = new Set<string>();
  const merged: { path: string; recent: boolean }[] = [];
  for (const p of explicitPaths) {
    if (seen.has(p)) continue;
    seen.add(p);
    merged.push({ path: p, recent: recentByPath.get(p) ?? false });
  }
  for (const f of discovered) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    merged.push({ path: f.path, recent: f.recent });
  }
  return merged.slice(0, limit);
}

/** `fallback`: where a task that names no project goes (the person's default folder, else the projects root). */
export function rules(name: string, root: string, fallback: string = root): string {
  const none = fallback === root ? `pick the root folder ${root}` : `pick ${name}'s default folder ${fallback}`;
  return `You pick the working folder for a new chat of a coding agent. ${name} wrote the request.
Rules:
- Pick one of the listed folders only when the request names its project, repo, product or company, a file in it, or explicitly specifies its folder path, in so many words. A topic alone (a platform, a store, a release, a bug) is no name: several projects may have it, and similar earlier chats in a folder do not count.
- When the request names no project, ${none}.
- When the request names several projects, or is about no project at all (an email, research, a document, the machine itself), pick the root folder ${root}.
- Only when the request clearly starts a new project that none of the folders holds, make a new folder: give a short name (1-3 words, English, kebab-case).
Reply with JSON only: {"folder": "<one of the listed paths>", "reason": "<max 10 words>"} or {"new": "<name>", "reason": "<max 10 words>"}.`;
}

export function facts(candidates: Candidate[], root: string, fallback: string = root): string {
  const lines = candidates.map((c) => `- ${c.path}${c.about ? ` (about: ${c.about})` : ''}`);
  return `Root folder: ${root}${fallback !== root ? `\nDefault folder: ${fallback}` : ''}\nFolders:\n${lines.join('\n')}`;
}

/** Reads the model's answer. Unknown paths and empty answers give null (the caller falls back). */
export function readChoice(out: string, candidates: Candidate[], root: string, exists: (p: string) => boolean = fs.existsSync, fallback: string = root): FolderChoice | null {
  const j = firstJsonObject(out, (o) => 'folder' in o || 'new' in o) as { folder?: unknown; new?: unknown; reason?: unknown } | null;
  if (!j) return null;
  const reason = clip((typeof j.reason === 'string' ? j.reason : '').trim().replace(/\.$/, ''), 120) || 'best fit';
  if (typeof j.folder === 'string') {
    const want = j.folder.trim().replace(/\/+$/, '');
    if (want === root.replace(/\/+$/, '')) return { cwd: root, reason };
    if (want === fallback.replace(/\/+$/, '')) return { cwd: fallback, reason };
    const hit = candidates.find((c) => c.path === want);
    return hit ? { cwd: hit.path, reason } : null;
  }
  if (typeof j.new === 'string' && slug(j.new)) return { cwd: freePath(root, j.new, exists), reason, create: true };
  return null;
}

/** Makes a new folder as a git repository. `asPerson`: runs git as the task's owner (multiplayer). */
export function makeRepo(dir: string, asPerson?: (argv: string[]) => Promise<boolean>): Promise<boolean> {
  if (asPerson) return asPerson(['init', '-q', dir]);
  return new Promise((resolve) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      return resolve(false);
    }
    execFile('git', ['init', '-q', dir], { timeout: 10_000 }, () => resolve(fs.existsSync(dir)));
  });
}

/** `p`, or `fallback` when it takes longer than `ms`. */
export function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Folders that are never worth referencing: tool output, caches, dependencies. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage', '__pycache__', 'venv', 'DerivedData', 'Pods', 'tmp']);

/** The subfolders of `dir` for the reply box's folder picker (Chat.tsx `FolderRefPicker`): paths relative to `dir`,
 *  breadth first (shallow folders first), at most `depth` levels and `max` folders; hidden folders and the ones in
 *  SKIP_DIRS are left out. */
export function subfolders(dir: string, depth = 4, max = 1500): string[] {
  const out: string[] = [];
  let level = [''];
  for (let d = 0; d < depth && level.length && out.length < max; d++) {
    const next: string[] = [];
    for (const rel of level) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        const p = rel ? `${rel}/${e.name}` : e.name;
        out.push(p);
        next.push(p);
        if (out.length >= max) return out;
      }
    }
    level = next;
  }
  return out;
}
