// Small helpers shared by the taskdesk commands.
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { asciiFold } from './letters.mjs'
import dreamshiftPaths from './dreamshift-paths.cjs'

export const HOME = os.homedir()
/**
 * The service inside the running Linux AppImage, at a path that stays: an AppImage is mounted at a new random folder on
 * every start, so the app points this link at its mount each time (electron/localservice.cjs `linkService`). What the
 * kit writes into other programs' settings goes through it. No other install has the link.
 */
const SERVICE_LINK = path.join(dreamshiftPaths.shareDir(HOME), 'service')
export const KIT = (() => {
  const real = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const linked = path.join(SERVICE_LINK, 'kit')
  try {
    // Only when the link leads to this very kit: a checkout next to the app keeps its own path.
    if (fs.realpathSync(linked) === fs.realpathSync(real)) return linked
  } catch {}
  return real
})()
// ~/.config/dreamshift once the folder moved (kit/lib/dreamshift-paths.cjs), until then ~/.config/taskdesk. Same for the cache.
export const CONFIG_DIR = process.env.TASKDESK_KIT_HOME ?? dreamshiftPaths.configDir(HOME)
export const CACHE_DIR = dreamshiftPaths.cacheDir(HOME)
/** The command (old name kit/bin/taskdesk, still run by settings written before: cliname.mjs). */
export const BIN = path.join(KIT, 'bin', 'dreamshift')
/** The old command name, a shim to BIN until CLI_COMPAT_UNTIL. */
export const OLD_BIN = path.join(KIT, 'bin', 'taskdesk')
/** Set while Dreamshift's update runs setup (scripts/install.sh): setup then leaves running agents alone. */
export const UPDATING = process.env.TASKDESK_KIT_UPDATE === '1'

/** A node path that survives upgrades and restarts: a stable link (the AppImage's, Homebrew's, …) if it points to this node, else this node. */
export const NODE = (() => {
  const real = fs.realpathSync(process.execPath)
  for (const p of [path.join(SERVICE_LINK, 'runtime', 'bin', 'node'), '/opt/homebrew/bin/node', '/usr/local/bin/node', path.join(HOME, '.local', 'bin', 'node')]) {
    try {
      if (fs.realpathSync(p) === real) return p
    } catch {}
  }
  return process.execPath
})()

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return fallback
    throw err
  }
}

/** Writes atomically (temp file + rename), mode 600 unless told otherwise. */
/**
 * Writes a file whole or not at all: its own temp file next to it (parallel writers never share one), then a rename.
 * A link (a settings file or MEMORY.md kept in a dotfiles repo) stays a link: the new text goes to the file it points
 * at. `mtimeMs` gives the file a time of its own (an imported note keeps the time it had where it came from).
 */
export function writeFileAtomic(file, data, { mode = 0o600, mtimeMs = null } = {}) {
  try {
    file = fs.realpathSync(file)
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmp, data, { mode })
    if (mtimeMs) fs.utimesSync(tmp, new Date(mtimeMs), new Date(mtimeMs))
    fs.renameSync(tmp, file)
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw err
  }
}

export function writeJson(file, data, { indent = 2, mode = 0o600 } = {}) {
  writeFileAtomic(file, `${JSON.stringify(data, null, indent)}\n`, { mode })
}

export function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })
}

/** Runs a command and returns { ok, out, err } instead of throwing. */
export function tryRun(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts })
  return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' }
}

/** A program name a connector may require (`requires`): a plain name, nothing a shell reads as code. */
export const PROGRAM_NAME = /^[a-z0-9._-]+$/

/** Is this program on the PATH? The name goes to the shell as an argument, never as code. */
export function has(cmd) {
  if (typeof cmd !== 'string' || !PROGRAM_NAME.test(cmd)) return false
  return tryRun('/bin/sh', ['-c', 'command -v "$1"', 'sh', cmd]).ok
}

export const slug = s =>
  asciiFold(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

export function fail(msg, code = 1) {
  console.error(msg)
  process.exit(code)
}

/** Fills ${NAME} from the given lookup; ${HOME} and ${TASKDESK_KIT_HOME} (the kit's config folder) are paths, not keys. */
export function fill(value, lookup) {
  return value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, n) => (n === 'HOME' ? HOME : n === 'TASKDESK_KIT_HOME' ? CONFIG_DIR : lookup(n)))
}

/** A path from a connector's environment with ${HOME} and ${TASKDESK_KIT_HOME} (the config folder `dir`) filled in. */
export const expandKitPath = (v, dir = CONFIG_DIR) => String(v ?? '').replaceAll('${HOME}', HOME).replaceAll('${TASKDESK_KIT_HOME}', dir)

export const placeholders = value => [...String(value).matchAll(/\$\{([A-Za-z0-9_]+)\}/g)].map(m => m[1]).filter(n => n !== 'HOME' && n !== 'TASKDESK_KIT_HOME')
