// The Dreamshift service inside the desktop app (macOS and Linux): scripts/build-desktop.mjs puts it into the app's
// resources as `service/`, so the app runs Dreamshift with nothing else installed (electron/localservice.cjs starts it).
//
//   service/
//     server/ web/*.ts dist/ kit/ scripts/ deploy/ docs/ chrome-extension/ skills/   the repository's files the
//                                       service reads (git ls-files, `includeFile` below), dist/ freshly built
//     node_modules/                     the production dependencies, installed flat (pnpm's hoisted linker) from the
//                                       lockfile, without the big native CLIs Dreamshift does not run from here (`PRUNE`)
//     runtime/                          Node.js itself (pinned in scripts/desktop-node.json, SHA-256 checked): bin/node,
//                                       npm and npx (connectors start with npx), on the service's PATH
//     bin/dreamshift, bin/taskdesk      the kit's command with that Node (for the service's PATH), under its name and
//                                       its old one (kit/lib/cliname.mjs)
//     BUILD.json                        version and commit of the build
//
// Why a Node of its own and not Electron's (ELECTRON_RUN_AS_NODE): agents, the kit and connectors start `node` and
// `npx` themselves, so a real Node must be on the PATH; native modules (node-pty) load in plain Node; and the signed Mac
// app may turn Electron's RunAsNode fuse off.
//
// Nothing is written into service/ at runtime: the data stays in ~/.taskdesk (TASKDESK_DATA), like every Dreamshift.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The packages a source file imports by name (`ws`, `@scope/pkg`; not `node:` or relative paths). Pure. */
export function bareImports(text) {
  const out = new Set();
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"\s]+)['"]/gm;
  for (const m of String(text).matchAll(re)) {
    const spec = m[1];
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.includes('${')) continue;
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) out.add(name);
  }
  return [...out];
}

/** The packages the service needs by itself: every dependency, and the dev dependencies its files import. Pure. */
export function runtimeRoots(pkg, imported) {
  const want = new Set(imported);
  return [...new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {}).filter((n) => want.has(n))])].sort();
}

/**
 * Every package folder `roots` need, following dependencies, optional and peer dependencies the way Node finds them
 * (`resolve(fromDir, name)`: the nearest node_modules up to `top`; null when it is not installed, e.g. the optional
 * package of another platform). Pure apart from the two callbacks.
 */
export function runtimeClosure(roots, { resolve, depsOf, top }) {
  const seen = new Set();
  const queue = roots.map((n) => resolve(top, n)).filter(Boolean);
  while (queue.length) {
    const dir = queue.shift();
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const d of depsOf(dir)) {
      const r = resolve(dir, d);
      if (r && !seen.has(r)) queue.push(r);
    }
  }
  return seen;
}

/** Where Node finds package `name` from the package folder `from`: its own node_modules, then upwards to `top`. */
function resolvePackage(top, from, name) {
  let dir = from;
  for (;;) {
    const here = dir === top ? path.join(top, name) : path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(here, 'package.json'))) return here;
    if (dir === top) return null;
    // node_modules/a/node_modules/b → node_modules/a → the top.
    let up = path.dirname(dir);
    if (path.basename(up).startsWith('@')) up = path.dirname(up);
    dir = up === top ? top : path.basename(up) === 'node_modules' ? path.dirname(up) : top;
  }
}

/** Every package folder below a node_modules, scoped and nested ones too. */
function packageDirs(nm) {
  const out = [];
  const add = (p) => {
    if (!fs.existsSync(path.join(p, 'package.json'))) return;
    out.push(p);
    visit(path.join(p, 'node_modules'));
  };
  const visit = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir)) {
      if (e.startsWith('.')) continue;
      if (e.startsWith('@')) for (const s of fs.readdirSync(path.join(dir, e))) add(path.join(dir, e, s));
      else add(path.join(dir, e));
    }
  };
  visit(nm);
  return out;
}

/** The pinned Node.js: version and the SHA-256 of each tarball (nodejs.org's SHASUMS256.txt). */
export const NODE_PIN = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'desktop-node.json'), 'utf8'));

/**
 * The few files of the desktop shell (electron/) that the service loads itself, so they go into the service too
 * (server/agentready.ts requires electron/agentsready.cjs; without it the app's own service ends at its start).
 * desktop-service.test.mjs fails when server/ or kit/ requires another one that is not listed here.
 */
export const SHARED_SHELL = ['electron/agentsready.cjs', 'electron/approval.cjs', 'electron/connmint.cjs', 'electron/cuadriver.cjs', 'electron/tokenretry.cjs'];

/**
 * Whether a tracked file of the repository goes into the app's service (path relative to the repository, `/`).
 * The service needs server/, the web modules it imports (web/*.ts and their .json, the dictionaries in web/i18n/), shared/, the kit, its scripts (restart,
 * helpers), deploy/ and docs/ (agents read them), the Chrome extension, the skills and the icon WhatsApp shows. Never
 * tests, the phone apps, the desktop shell (electron/ is the app itself, except SHARED_SHELL) or the relays.
 */
export function includeFile(rel) {
  if (/(^|\/)node_modules\//.test(rel) || /(^|\/)\.DS_Store$/.test(rel)) return false;
  if (/\.test\.(ts|mjs|cjs)$/.test(rel)) return false;
  if (SHARED_SHELL.includes(rel)) return true;
  if (['package.json', 'pnpm-lock.yaml', 'LICENSE'].includes(rel)) return true;
  if (rel === 'ios/Dreamshift/Assets.xcassets/AppIcon.appiconset/icon.png') return true;
  if (rel === 'ios/Dreamshift/Assets.xcassets/DreamshiftIcon.appiconset/icon.png') return true;
  if (/^web\/[^/]+\.(ts|json)$/.test(rel)) return true;
  if (/^web\/i18n\/.+\.ts$/.test(rel)) return true; // server/push.ts imports web/i18n/server.ts
  if (/^shared\/.+\.(ts|json)$/.test(rel)) return true; // the chat's item model and feed rules (shared/items, shared/feed)
  if (/^kit\/test\//.test(rel)) return false;
  return /^(server|kit|scripts|deploy|docs|chrome-extension|skills)\//.test(rel);
}

/**
 * Packages left out of node_modules (paths below node_modules). Dreamshift runs the Claude Code that is installed in the
 * person's home (~/.local/bin/claude, runner.ts `findClaude`; the welcome tour installs it), never the one the Agent
 * SDK carries (about 430 MB per platform), and Codex's CLI (about 390 MB) stays out of the app for its size: Codex is
 * then not offered there.
 */
export const PRUNE = [/^@anthropic-ai\/claude-agent-sdk-/, /^@napi-rs\/canvas/, /^@openai\/codex$/, /^@openai\/codex-(darwin|linux|win32)-/];

/** Which top-level package folders of node_modules (`@scope/name` or `name`) go. Pure. */
export function prunable(names) {
  return names.filter((n) => PRUNE.some((re) => re.test(n)));
}

/**
 * What of node-pty (paths below its folder) the app does not need: its sources, and the prebuilt binaries of other
 * platforms (about 60 MB, mostly Windows). On the Mac the prebuilds carry both arches; a build/ of one arch would be
 * loaded first (node-pty's lib/utils.js), so it goes there. Pure.
 */
export function nodePtyDrop(entries, platform) {
  const drop = [];
  for (const e of entries) {
    if (['deps', 'src', 'third_party', 'scripts', 'binding.gyp', 'typings'].includes(e) || /^node-addon-api/.test(e)) drop.push(e);
    else if (e === 'build' && platform === 'darwin') drop.push(e);
  }
  return drop;
}
/**
 * Files of node_modules the app never reads (path below node_modules, `/` separators): source maps, TypeScript sources
 * and type files (Node does not strip types below node_modules, so it never runs them), and the readme-style docs.
 * License and notice files stay. A `typescript` package (also a nested one) keeps its files (its compiler reads lib.*.d.ts at runtime).
 * About 50 MB on disk. Pure.
 */
export function junkFile(rel) {
  const parts = String(rel).split('/');
  if (parts[0] === 'typescript' || parts.some((p, i) => p === 'typescript' && parts[i - 1] === 'node_modules')) return false;
  const base = parts[parts.length - 1];
  if (/\.(map|ts|mts|cts)$/i.test(base)) return true;
  return /^(readme|changelog|changes|history|contributing|code_of_conduct|security|migration|upgrading)(\.[\w-]+)*\.(md|markdown)$/i.test(base);
}

/** A prebuilt folder (`darwin-arm64`) is kept for this platform and, when `cpus` is given, only for those CPUs (a Mac app of one architecture has no code of the other). */
export const keepPrebuild = (dir, platform, cpus) => dir.startsWith(`${platform}-`) && (!cpus || cpus.some((c) => dir === `${platform}-${c}`));

/**
 * The pnpm-workspace.yaml of the staging install: the repository's (supply-chain rules and overrides) plus the
 * platforms whose optional native packages go in (a universal Mac app needs darwin arm64 and x64, e.g. sharp's).
 */
export function stagedWorkspace(base, { os: osName, cpus }) {
  const text = String(base || '').replace(/\n*$/, '\n');
  if (/^supportedArchitectures:/m.test(text)) throw new Error('pnpm-workspace.yaml already sets supportedArchitectures');
  return `${text}\n# Added by scripts/desktop-service.mjs for the desktop app's own install.\nsupportedArchitectures:\n  os: [${osName}]\n  cpu: [${cpus.join(', ')}]\n  libc: [glibc]\n`;
}

/** The package.json of the staging install: the repository's without its scripts (no git hooks). The devDependencies
 *  stay: the frozen lockfile check needs them, and runtimeClosure drops what the service does not import. */
export function stagedPackage(pkg) {
  const { scripts, ...rest } = pkg;
  return { ...rest, private: true };
}

/** Node's download for a platform and arch: `{ name, url, sha256 }`; throws when it is not pinned. Pure. */
export function nodeTarball(pin, platform, arch) {
  const name = `node-v${pin.version}-${platform}-${arch}.tar.gz`;
  const sha256 = pin.sha256?.[name];
  if (!/^[0-9a-f]{64}$/.test(sha256 || '')) throw new Error(`Node ${pin.version} for ${platform}-${arch} is not pinned in scripts/desktop-node.json`);
  return { name, url: `https://nodejs.org/dist/v${pin.version}/${name}`, sha256 };
}

/** The `bin/<name>` wrapper: the kit's command (kit/bin/<name>) with the app's own Node, also through a link to it. */
export const kitWrapper = (name) => `#!/bin/sh
# ${name} (the kit's command) with the desktop app's own Node. Written by scripts/desktop-service.mjs.
f="$0"
while [ -L "$f" ]; do l="$(readlink "$f")"; case "$l" in /*) f="$l" ;; *) f="$(dirname "$f")/$l" ;; esac; done
d="$(cd "$(dirname "$f")/.." && pwd)"
exec "$d/runtime/bin/node" "$d/kit/bin/${name}" "$@"
`;
/** The command, dreamshift; its old name taskdesk (a shim in the kit) gets a wrapper of its own until it goes. */
export const KIT_WRAPPER = kitWrapper('dreamshift');
export const KIT_COMMANDS = ['dreamshift', 'taskdesk'];

const sha256File = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const cacheDir = () => path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'taskdesk-build');

/** A download, kept in ~/.cache/taskdesk-build and checked against its SHA-256 every time. */
export async function fetchVerified(url, sha256, name = path.basename(new URL(url).pathname)) {
  const dir = cacheDir();
  const file = path.join(dir, name);
  if (fs.existsSync(file) && sha256File(file) === sha256) return file;
  fs.mkdirSync(dir, { recursive: true });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const tmp = `${file}.part-${process.pid}`;
  fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
  const got = sha256File(tmp);
  if (got !== sha256) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`${name}: SHA-256 ${got}, expected ${sha256}`);
  }
  fs.renameSync(tmp, file);
  return file;
}

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.error?.message || `exit ${r.status}`})`);
  return r;
};

/**
 * Node for one platform and arch, unpacked into `dest` (bin/node, npm, npx and npm's own files; no headers or docs).
 */
export async function fetchNode(dest, platform, arch, pin = NODE_PIN) {
  const t = nodeTarball(pin, platform, arch);
  const file = await fetchVerified(t.url, t.sha256, t.name);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-node-'));
  try {
    run('tar', ['-xzf', file, '-C', tmp]);
    const top = path.join(tmp, t.name.replace(/\.tar\.gz$/, ''));
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.join(dest, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dest, 'lib', 'node_modules'), { recursive: true });
    fs.copyFileSync(path.join(top, 'bin', 'node'), path.join(dest, 'bin', 'node'));
    fs.chmodSync(path.join(dest, 'bin', 'node'), 0o755);
    fs.cpSync(path.join(top, 'lib', 'node_modules', 'npm'), path.join(dest, 'lib', 'node_modules', 'npm'), { recursive: true, verbatimSymlinks: true });
    // Relative links inside the app, as Node's own tarball has them.
    fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(dest, 'bin', 'npm'));
    fs.symlinkSync('../lib/node_modules/npm/bin/npx-cli.js', path.join(dest, 'bin', 'npx'));
    fs.copyFileSync(path.join(top, 'LICENSE'), path.join(dest, 'LICENSE'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return dest;
}

/** The tracked files of the repository (git ls-files). */
function tracked(root) {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 2 ** 20 });
  if (r.status !== 0) throw new Error('git ls-files failed: the service is copied from a git checkout.');
  return r.stdout.split('\0').filter(Boolean);
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p));
  }
  return out;
}

/**
 * Builds service/ into `dest`: the files, the web UI (vite build), the production dependencies for `platform` and
 * `cpus` (one install; a universal Mac app gets both arches' optional native packages), Node (`node(runtimeDir)`
 * puts the right one in, e.g. a universal binary on the Mac) and the kit wrapper.
 */
export async function stageService({ dest, platform, cpus, version, node, root = ROOT, buildWeb = true, log = console.log }) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  if (buildWeb) {
    log('Building the web UI (vite build)…');
    run(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['exec', 'vite', 'build', '--logLevel', 'warn'], { cwd: root });
  }
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) throw new Error('dist/ is missing: run pnpm build first.');

  // 1. The files.
  let n = 0;
  for (const rel of tracked(root).filter(includeFile)) {
    const from = path.join(root, rel);
    const st = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!st) continue; // deleted in the working tree
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else {
      fs.copyFileSync(from, to);
      fs.chmodSync(to, st.mode & 0o777);
    }
    n++;
  }
  for (const rel of walk(path.join(root, 'dist'))) {
    const to = path.join(dest, 'dist', rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, 'dist', rel), to);
    n++;
  }
  log(`Service: ${n} files`);

  // 2. The dependencies, flat (no links into a store) and from the lockfile only. The service imports a few packages
  // the repository lists as dev dependencies (qrcode, marked, …), so everything is installed (Electron without its
  // download), then only what the service's files import, and what those need, stays (`runtimeClosure`).
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(dest, 'package.json'), `${JSON.stringify(stagedPackage(pkg), null, 2)}\n`);
  fs.writeFileSync(path.join(dest, 'pnpm-workspace.yaml'), stagedWorkspace(fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'), { os: platform, cpus }));
  log(`Installing the service's dependencies for ${platform} ${cpus.join('+')}…`);
  run(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['install', '--frozen-lockfile', '--config.node-linker=hoisted', '--config.confirmModulesPurge=false', '--reporter=append-only'], {
    cwd: dest,
    env: { ...process.env, CI: '1', ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
  });
  const nm = path.join(dest, 'node_modules');
  const imported = new Set();
  for (const rel of walk(dest)) {
    if (!/^(server|web|kit)\//.test(rel) || !/\.(ts|mjs|cjs|js)$/.test(rel)) continue;
    for (const name of bareImports(fs.readFileSync(path.join(dest, rel), 'utf8'))) imported.add(name);
  }
  const skip = (name) => prunable([name]).length > 0;
  const roots = runtimeRoots(pkg, imported).filter((n) => !skip(n));
  const keep = runtimeClosure(roots, {
    top: nm,
    resolve: (from, name) => resolvePackage(nm, from, name),
    depsOf: (dir) => {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        return [...Object.keys(p.dependencies || {}), ...Object.keys(p.optionalDependencies || {}), ...Object.keys(p.peerDependencies || {})].filter((n) => !skip(n));
      } catch {
        return [];
      }
    },
  });
  let dropped = 0;
  for (const dir of packageDirs(nm)) {
    if (keep.has(dir) || !fs.existsSync(dir)) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    dropped++;
  }
  fs.rmSync(path.join(nm, '.bin'), { recursive: true, force: true });
  log(`Service dependencies: ${keep.size} packages; ${dropped} left out (dev tools, and the native CLIs in PRUNE).`);
  let junk = 0;
  for (const rel of walk(nm)) {
    if (!junkFile(rel.split(path.sep).join('/'))) continue;
    junk += fs.statSync(path.join(nm, rel)).size;
    fs.rmSync(path.join(nm, rel), { force: true });
  }
  log(`Service dependencies: ${Math.round(junk / 1048576)} MB of source maps, TypeScript files and readmes left out.`);
  const pty = path.join(nm, 'node-pty');
  for (const e of nodePtyDrop(fs.readdirSync(pty), platform)) fs.rmSync(path.join(pty, e), { recursive: true, force: true });
  for (const d of fs.existsSync(path.join(pty, 'prebuilds')) ? fs.readdirSync(path.join(pty, 'prebuilds')) : []) {
    if (!keepPrebuild(d, platform, platform === 'darwin' ? cpus : undefined)) fs.rmSync(path.join(pty, 'prebuilds', d), { recursive: true, force: true });
  }
  if (!fs.existsSync(path.join(pty, 'build', 'Release', 'pty.node')) && !(fs.existsSync(path.join(pty, 'prebuilds')) && fs.readdirSync(path.join(pty, 'prebuilds')).length)) {
    throw new Error(`node-pty has no native module for ${platform} (no build/Release/pty.node, no prebuild).`);
  }
  // node-pty's helper must be executable (the repository's postinstall does this for the dev install).
  for (const d of ['prebuilds', 'build/Release']) {
    const dir = path.join(nm, 'node-pty', d);
    if (!fs.existsSync(dir)) continue;
    for (const f of walk(dir)) if (path.basename(f) === 'spawn-helper') fs.chmodSync(path.join(dir, f), 0o755);
  }
  for (const f of ['pnpm-workspace.yaml', 'pnpm-lock.yaml']) fs.rmSync(path.join(dest, f), { force: true });
  fs.rmSync(path.join(nm, '.pnpm-workspace-state-v1.json'), { force: true });

  // 3. Node, and the kit's command with it.
  await node(path.join(dest, 'runtime'));
  fs.mkdirSync(path.join(dest, 'bin'), { recursive: true });
  for (const name of KIT_COMMANDS) fs.writeFileSync(path.join(dest, 'bin', name), kitWrapper(name), { mode: 0o755 });

  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout?.trim() || null;
  fs.writeFileSync(path.join(dest, 'BUILD.json'), `${JSON.stringify({ version, commit, node: NODE_PIN.version }, null, 2)}\n`);
  return dest;
}

/** Every file of the service, for the release fingerprint (scripts/build-desktop.mjs --fingerprint). */
export function fingerprintFiles(root = ROOT) {
  return [
    ...tracked(root).filter(includeFile).filter((f) => fs.existsSync(path.join(root, f))),
    // The web UI is built from these.
    ...tracked(root).filter((f) => /^web\//.test(f) && !/\.test\.ts$/.test(f) && !includeFile(f) && fs.existsSync(path.join(root, f))),
    'vite.config.ts',
    'pnpm-workspace.yaml',
    'scripts/desktop-node.json',
  ].sort();
}
