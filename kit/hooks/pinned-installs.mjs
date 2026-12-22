#!/usr/bin/env node
// taskdesk pinned-installs: a PreToolUse hook for Bash against supply-chain attacks through installs an agent
// makes on the spot. Agents run with wide rights (on a server: the person's keys, sudo), so a hijacked package
// release that an agent pulls in runs with all of them. Most hijacked releases are found and pulled within hours to
// days; so a package from outside a lockfile must name an exact version, and that version must be out for
// MIN_DAYS (3) days.
//
// Checked, as commands (not as text inside grep or echo):
//   npx -y|--yes PKG, npx PKG@latest, npx PKG not installed → PKG@x.y.z (a tool already in node_modules runs as before;
//   without a terminal npx assumes --yes)
//   npx -p|--package PKG …                      → each PKG@x.y.z
//   npm i -g / npm install --global / pnpm add -g / yarn global add / bun add -g   → name@x.y.z
//   npm i PKG / yarn add PKG / bun add PKG (adds to a project without a release-age guard) → name@x.y.z
//   uvx PKG, uv tool install PKG, pipx install|run PKG, pip install PKG / uv pip install PKG → PKG@x.y.z or PKG==x.y.z
//   (uvx/uv tool: --from PKG and every --with PKG too)
//   curl|wget … | sh|bash|zsh|python                                                   → download, read, then run
// Not checked: installs from a lockfile (pnpm/npm ci, `pnpm install`, `pip install -r`), `pnpm add` (pnpm's own
// minimumReleaseAge guards it), local paths and git URLs, apt (the distribution's signed archive).
//
// A pinned version younger than MIN_DAYS is refused too (asked at the npm registry or PyPI, 5 s at most; when they
// cannot be reached the call runs). A hit exits 2 with what to do instead. Profile "team" turns it on.
//
// Emergency: a security fix does not wait. A command that names the vulnerability it fixes
// (SECURITY_FIX=CVE-2026-1234 npm i -g pkg@1.2.4, or a GHSA id) may install a pinned version younger than MIN_DAYS;
// the exact version is still required, and the id stays in the session's history.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BEFORE } from './merge-needs-green.mjs'

export const MIN_DAYS = Number(process.env.TASKDESK_KIT_MIN_RELEASE_DAYS ?? 3)

// Start of a command: line start, after ; & | ( or a shell keyword, with optional sudo/env/timeout prefixes.
const AT = String.raw`(?<=(?:^|[;&|(\n]|\b(?:then|do|else)\s)\s*${BEFORE})`

/** The words after a matched command up to the next shell separator (the & of a redirection, 2>&1 or &>, is none). */
function argsAfter(cmd, index) {
  const rest = cmd.slice(index)
  const end = rest.search(/[;|\n)]|(?<!>)&(?!>)/)
  return (end < 0 ? rest : rest.slice(0, end)).trim().split(/\s+/).filter(Boolean)
}
const PKG_OPTS_WITH_VALUE = new Set(['--registry', '--prefix', '-C', '--dir', '--cache', '--python', '-p', '--from', '--with', '--index-url', '-i', '--extra-index-url', '--package'])
// A redirection (2>&1, >/dev/null, > log, &>> log, < in): the operator and its target, attached or the next word.
const REDIRECT = /^(?:\d+|&)?(?:>>|>&|<&|<<<|<<|<>|>|<)(.*)$/
/** The package words (not options, not values of options, not redirections) of an install command. */
function packages(words) {
  const out = []
  for (let i = 0; i < words.length; i++) {
    const redirect = REDIRECT.exec(words[i])
    if (redirect) {
      if (!redirect[1]) i++
      continue
    }
    const w = words[i].replace(/^['"]|['"]$/g, '')
    if (PKG_OPTS_WITH_VALUE.has(w)) {
      i++
      continue
    }
    if (w.startsWith('-')) continue
    out.push(w)
  }
  return out
}
const local = p => /^(\.{0,2}\/|~|file:|git\+|https?:|github:|link:|workspace:)/.test(p) || /\.(tgz|tar\.gz|whl|zip)$/.test(p)
const npmName = p => p.replace(/@[^@/]+$/, '')
const npmVersion = p => (/^(@[^/]+\/)?[^@]+@(.+)$/.exec(p) ?? [])[2] ?? null
const exact = v => !!v && /^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(v)
const pySplit = p => {
  const m = /^([A-Za-z0-9._-]+)(?:\[[^\]]*\])?(?:==|@)(\d[\w.+!-]*)$/.exec(p)
  return m ? { name: m[1], version: m[2] } : { name: p.replace(/[<>=!~@\[].*$/, ''), version: null }
}

/** The folder npm treats as the project for `dir` (npm's local prefix): the nearest one with a package.json or a
 * node_modules folder, else `dir` itself. */
function npmPrefix(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'package.json')) || fs.existsSync(path.join(d, 'node_modules'))) return d
    if (path.dirname(d) === d) return dir
  }
}
/** Whether npx runs `name` from what is installed instead of fetching it: a bin or a package of that name in the
 * project's node_modules or in npm's global folder (next to node, or the configured prefix). */
export function npxInstalled(name, cwd = process.cwd(), env = process.env) {
  const prefixes = [path.dirname(path.dirname(process.execPath)), env.npm_config_prefix, env.NPM_CONFIG_PREFIX].filter(Boolean)
  const places = [path.join(npmPrefix(path.resolve(cwd)), 'node_modules')]
  for (const p of prefixes) places.push(path.join(p, 'lib', 'node_modules'), path.join(p, 'node_modules'))
  return places.some(nm => fs.existsSync(path.join(nm, '.bin', name)) || fs.existsSync(path.join(nm, name, 'package.json'))) ||
    prefixes.some(p => !name.includes('/') && fs.existsSync(path.join(p, 'bin', name)))
}

/** The values of an option, as `--opt value` or `--opt=value` (names: its spellings), each split at commas if `commas`. */
function optionValues(words, names, commas = false) {
  const out = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i].replace(/^['"]|['"]$/g, '')
    let v = null
    if (names.includes(w)) v = words[++i]
    else {
      const n = names.find(n => n.startsWith('--') && w.startsWith(`${n}=`))
      if (n) v = w.slice(n.length + 1)
    }
    if (v == null) continue
    v = v.replace(/^['"]|['"]$/g, '')
    out.push(...(commas ? v.split(',') : [v]).map(x => x.trim()).filter(Boolean))
  }
  return out
}

/** What one tool call would install without a pin, plus the pinned ones whose age to check. */
export function check(call) {
  if (call?.tool_name !== 'Bash') return { loose: [], pinned: [] }
  const cmd = String(call?.tool_input?.command ?? '')
  const loose = []
  const pinned = []
  const npmLike = (label, re, opts = {}) => {
    for (const m of cmd.matchAll(new RegExp(AT + re, 'g'))) {
      const words = argsAfter(cmd, m.index + m[0].length)
      if (opts.needs && !words.some(w => opts.needs.includes(w))) continue
      for (const p of packages(words)) {
        if (local(p)) continue
        const v = npmVersion(p)
        if (!exact(v)) loose.push(`${label} ${p}`)
        else pinned.push({ eco: 'npm', name: npmName(p), version: v })
      }
    }
  }
  // npx: when it may download. -y/--yes or a version asked for always; a bare `npx PKG` too unless PKG is already
  // installed: without a terminal (an agent's Bash) npx assumes --yes and fetches the newest release.
  for (const m of cmd.matchAll(new RegExp(AT + String.raw`npx\s+`, 'g'))) {
    const words = argsAfter(cmd, m.index + m[0].length)
    const yes = words.some(w => w === '-y' || w === '--yes')
    // -p/--package PKG: npx fetches each named package; the first word after them is then the command, not a package.
    const named = optionValues(words, ['-p', '--package'])
    if (named.length) {
      for (const p of named) {
        if (local(p)) continue
        const v = npmVersion(p)
        if (exact(v)) pinned.push({ eco: 'npm', name: npmName(p), version: v })
        else loose.push(`npx --package ${p}`)
      }
      continue
    }
    const first = packages(words)[0]
    // --no (before the package; after it the word is the tool's): npx refuses to fetch.
    const no = words.slice(0, Math.max(0, words.findIndex(w => w.replace(/^['"]|['"]$/g, '') === first))).some(w => w === '--no' || w === '--no-install')
    if (!first || local(first)) continue
    const v = npmVersion(first)
    if (exact(v)) pinned.push({ eco: 'npm', name: npmName(first), version: v })
    else if (yes || v || (!no && !npxInstalled(first, call?.cwd))) loose.push(`npx ${first}`)
  }
  npmLike('npm install -g', String.raw`npm\s+(?:i|install|add)\s+`, { needs: ['-g', '--global'] })
  npmLike('pnpm add -g', String.raw`pnpm\s+(?:add|install|i)\s+`, { needs: ['-g', '--global'] })
  npmLike('bun add -g', String.raw`bun\s+(?:add|install|i)\s+`, { needs: ['-g', '--global'] })
  npmLike('yarn global add', String.raw`yarn\s+global\s+add\s+`)
  // Into a project without pnpm's guard: npm/yarn/bun add with a package name.
  for (const [label, re] of [['npm install', String.raw`npm\s+(?:i|install|add)\s+`], ['yarn add', String.raw`yarn\s+add\s+`], ['bun add', String.raw`bun\s+add\s+`]]) {
    for (const m of cmd.matchAll(new RegExp(AT + re, 'g'))) {
      const words = argsAfter(cmd, m.index + m[0].length)
      if (words.some(w => w === '-g' || w === '--global')) continue
      for (const p of packages(words)) {
        if (local(p)) continue
        const v = npmVersion(p)
        if (!exact(v)) loose.push(`${label} ${p}`)
        else pinned.push({ eco: 'npm', name: npmName(p), version: v })
      }
    }
  }
  // Python: uvx, uv tool install, pipx install/run, pip install, uv pip install.
  const py = (label, re, firstOnly) => {
    for (const m of cmd.matchAll(new RegExp(AT + re, 'g'))) {
      const words = argsAfter(cmd, m.index + m[0].length)
      if (words.includes('-r') || words.includes('--requirement') || words.includes('-e') || words.includes('--editable')) continue
      // --from PKG names the package the command comes from; --with PKG (repeatable, comma lists) adds more.
      const from = optionValues(words, ['--from'])
      const list = [...(from.length ? from : firstOnly ? packages(words).slice(0, 1) : packages(words)), ...optionValues(words, ['--with'], true)]
      for (const p of list) {
        if (local(p) || p === '.') continue
        const s = pySplit(p.replace(/^['"]|['"]$/g, ''))
        if (!s.version) loose.push(`${label} ${p}`)
        else pinned.push({ eco: 'pypi', name: s.name, version: s.version })
      }
    }
  }
  py('uvx', String.raw`uvx\s+`, true)
  py('uv tool install', String.raw`uv\s+tool\s+(?:install|run)\s+`, true)
  py('pipx', String.raw`pipx\s+(?:install|run)\s+`, true)
  py('pip install', String.raw`(?:uv\s+)?pip3?\s+install\s+`, false)
  py('python -m pip install', String.raw`python3?\s+-m\s+pip\s+install\s+`, false)
  // Install scripts piped straight into a shell.
  if (new RegExp(AT + String.raw`(?:curl|wget)\b[^\n;&]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:ba|z|da)?sh\b`).test(cmd) || new RegExp(AT + String.raw`(?:curl|wget)\b[^\n;&]*\|\s*python3?\b`).test(cmd)) loose.push('curl … | sh')
  return { loose, pinned }
}

/** When this exact version came out (ms), or null when the registry cannot say. */
async function publishedAt({ eco, name, version }) {
  try {
    if (eco === 'npm') {
      const r = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) })
      if (!r.ok) return null
      const t = (await r.json())?.time?.[version]
      return t ? Date.parse(t) : null
    }
    const r = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`, { signal: AbortSignal.timeout(5000) })
    if (!r.ok) return null
    const files = (await r.json())?.urls ?? []
    const times = files.map(f => Date.parse(f.upload_time_iso_8601 ?? f.upload_time)).filter(Number.isFinite)
    return times.length ? Math.min(...times) : null
  } catch {
    return null
  }
}

/** The pinned packages younger than MIN_DAYS. */
export async function tooYoung(pinned, now = Date.now(), lookup = publishedAt) {
  const young = []
  for (const p of pinned.slice(0, 10)) {
    const at = await lookup(p)
    if (at && now - at < MIN_DAYS * 86_400_000) young.push(`${p.name}@${p.version} (out for ${Math.max(0, Math.floor((now - at) / 3_600_000))} h)`)
  }
  return young
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  let call = {}
  try {
    call = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
  } catch {
    process.exit(0)
  }
  const { loose, pinned } = check(call)
  if (loose.length) {
    process.stderr.write(
      `Blocked by taskdesk (pinned-installs): ${loose.join(', ')}. Supply chain: a package from outside a lockfile ` +
        `needs an exact version that is out for at least ${MIN_DAYS} days. Look up the versions ` +
        '(npm view PKG time --json / https://pypi.org/pypi/PKG/json), take the newest one older than that, and run it ' +
        'pinned: npx -y PKG@1.2.3, npm i -g PKG@1.2.3, uvx PKG@1.2.3, pip install PKG==1.2.3. For an install script ' +
        '(curl … | sh): download it to a file, read it, then run the file. In a project, add packages with pnpm ' +
        '(its minimumReleaseAge guards them).\n',
    )
    process.exit(2)
  }
  const fix = /\bSECURITY_FIX=(CVE-\d{4}-\d{4,}|GHSA(?:-[a-z0-9]{4}){3})\b/i.test(String(call?.tool_input?.command ?? ''))
  if (pinned.length && !fix) {
    const young = await tooYoung(pinned)
    if (young.length) {
      process.stderr.write(
        `Blocked by taskdesk (pinned-installs): ${young.join(', ')} is younger than ${MIN_DAYS} days. Take the newest ` +
          `version that is out for at least ${MIN_DAYS} days (npm view PKG time --json / https://pypi.org/pypi/PKG/json). ` +
          'A security fix that cannot wait: name it in the command, SECURITY_FIX=CVE-YYYY-NNNN <the same command>.\n',
      )
      process.exit(2)
    }
  }
  process.exit(0)
}
