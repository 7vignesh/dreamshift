// `taskdesk setup`: puts everything account-independent in place. Safe to run again any time.
import fs from 'node:fs'
import path from 'node:path'
import { addConnector, applyAll, loadConnectors, refreshFromRecipes } from './connectors.mjs'
import { applyPluginServersQuietly, pluginInstalled } from './plugins.mjs'
import { appInstalled } from './sync.mjs'
import { applyStrict, strictState } from './strict.mjs'
import { applyFocus } from './focus.mjs'
import { applyAwake, sudoersHint } from './awake.mjs'
import { applyUsage } from './usage.mjs'
import { setupHooks } from './hooks.mjs'
import { applyMcpAllowlist } from './mcp.mjs'
import { applyAutoCompact } from './compact.mjs'
import { rotationOn } from './context.mjs'
import { cronFor, doctorLine as partnerLine, partnerConfig, validMinutes } from './partner.mjs'
import { applyCoordinator, coordinatorSkills, restoreSkill, takeOverSkills } from './coordinator.mjs'
import { agentStatus as launchdStatus, installAgent } from './launchd.mjs'
import { BIN, CONFIG_DIR, HOME, KIT, OLD_BIN, UPDATING, has, readJson, tryRun, writeJson } from './util.mjs'
import { CLI_COMPAT_UNTIL, today } from './cliname.mjs'
import { availableProfiles, missingNote, profileDir, profileJson, profileRoots } from './profiles.mjs'

const CONFIG = path.join(CONFIG_DIR, 'config.json')
const SKILLS = path.join(HOME, '.claude', 'skills')
const SETTINGS = path.join(HOME, '.claude', 'settings.json')
const CLAUDE_MD = path.join(HOME, '.claude', 'CLAUDE.md')
const AGENT = 'com.taskdesk.kit.sync'
const WATCH = 'com.taskdesk.kit.watch'
const LOG = path.join(HOME, 'Library', 'Logs', 'taskdesk-sync.log')
const WATCH_LOG = path.join(HOME, 'Library', 'Logs', 'taskdesk-watch.log')

export const loadConfig = () => {
  const c = readJson(CONFIG, {}) ?? {}
  return { ...c, profiles: Array.isArray(c.profiles) ? c.profiles : [], strict: c.strict ?? false }
}
export { availableProfiles }
const profile = name => profileJson(name, undefined, null)

export async function setup({ profiles, profileDirs, strict, focus, awake, usage, usageThreshold, coordinator, coordinatorDir, coordinatorPort, ste, contextWindow, contextThreshold, rotate, partnerCheck, partnerName, partnerSlack, partnerDm, partnerInterval } = {}) {
  const config = loadConfig()
  // More folders with profiles (private ones that are not part of the kit), searched after the kit's own.
  if (profileDirs) config.profileDirs = [...new Set([...(config.profileDirs ?? []), ...profileDirs.map(d => path.resolve(d.replace(/^~(?=\/|$)/, HOME)))])]
  if (profiles) {
    const unknown = profiles.filter(p => !profileDir(p, { config }))
    if (unknown.length) throw new Error(`Unknown profile(s): ${unknown.join(', ')}. Available: ${availableProfiles({ config }).join(', ')} (folders: ${profileRoots({ config }).join(', ')})`)
    config.profiles = profiles
  }
  if (strict !== undefined) config.strict = strict
  if (focus !== undefined) config.focus = focus
  if (awake !== undefined) config.awake = awake
  if (usage !== undefined) config.usage = usage
  if (usageThreshold !== undefined) {
    if (!(Number.isFinite(usageThreshold) && usageThreshold >= 50 && usageThreshold <= 100)) throw new Error('--usage-threshold needs a percentage from 50 to 100')
    config.usageThreshold = usageThreshold
  }
  if (coordinator !== undefined) config.coordinator = coordinator
  if (coordinatorDir !== undefined) config.coordinatorDir = path.resolve(coordinatorDir.replace(/^~(?=\/|$)/, HOME))
  if (coordinatorPort !== undefined) {
    if (!(Number.isInteger(coordinatorPort) && coordinatorPort > 1023 && coordinatorPort < 65536)) throw new Error('--coordinator-port needs a number from 1024 to 65535')
    config.coordinatorPort = coordinatorPort
  }
  if (ste !== undefined) config.coordinatorStyle = ste ? 'ste' : 'plain'
  if (contextWindow !== undefined) {
    if (!(Number.isInteger(contextWindow) && contextWindow >= 10000)) throw new Error('--context-window needs a number of tokens, e.g. 400000')
    config.contextWindow = contextWindow
  }
  if (contextThreshold !== undefined) {
    if (!(Number.isFinite(contextThreshold) && contextThreshold >= 10 && contextThreshold <= 95)) throw new Error('--context-threshold needs a percentage from 10 to 95')
    config.contextThreshold = contextThreshold
  }
  if (rotate !== undefined) config.rotate = rotate
  if (partnerCheck !== undefined) config.partnerCheck = partnerCheck
  // Partner of this Mac's owner (docs/coordinator.md#partner-check); these win over the profiles.
  const own = { name: partnerName, slackUser: partnerSlack, slackDm: partnerDm, everyMinutes: partnerInterval }
  if (own.slackUser !== undefined && !/^[UW][A-Z0-9]{6,}$/.test(own.slackUser)) throw new Error('--partner-slack needs a Slack user id (U…), see docs/coordinator.md#partner-check')
  if (own.slackDm !== undefined && !/^[DCG][A-Z0-9]{6,}$/.test(own.slackDm)) throw new Error('--partner-dm needs a Slack channel id (D…), see docs/coordinator.md#partner-check')
  if (own.everyMinutes !== undefined && !validMinutes(own.everyMinutes)) cronFor(own.everyMinutes)
  for (const [k, v] of Object.entries(own)) if (v !== undefined) config.partner = { ...config.partner, [k]: v }
  writeJson(CONFIG, config)

  console.log(`== Profiles: ${config.profiles.join(', ') || '(none)'}`)
  // A configured profile whose folder is gone (a private profile repo not cloned here) is skipped, not fatal.
  const note = missingNote(config.profiles)
  if (note) console.log(`  ! ${note}`)
  const active = config.profiles.filter(p => profileDir(p))
  // The coordinator skill is linked like a profile skill; a hand-made copy of it is moved aside first.
  const extra = config.coordinator ? coordinatorSkills() : new Map()
  if (config.coordinator) takeOverSkills(extra)
  linkSkills(active, extra)
  if (config.coordinator === false) restoreSkill()
  sharedRules(active)

  console.log('== Connectors')
  const saved = loadConnectors()
  for (const p of active) {
    const prof = profile(p) ?? {}
    for (const id of prof.connectors ?? []) {
      // Already there, also as one or more account instances (google-work …) after the plain one was removed.
      if (saved[id] || Object.keys(saved).some(n => n.startsWith(`${id}-`)) || Object.values(saved).some(c => c.recipe === id)) continue
      // profile.account names them "<service>-<account>" (slack-acme); noAccount lists the ones that stay plain.
      const account = prof.account && !(prof.noAccount ?? []).includes(id) ? prof.account : undefined
      try {
        await addConnector(id, { noPrompt: true, quiet: true, account })
      } catch (err) {
        if (/needs --email/.test(err.message)) console.log(`  ! ${id}: add it with your address: taskdesk add ${id} --account ${account} --email you@…`)
        else console.log(`  ! ${id}: ${err.message}`)
      }
    }
  }
  for (const n of refreshFromRecipes()) console.log(`  ~ ${n} (updated from its recipe)`)
  const [done, skipped, plugins] = applyAll()
  for (const n of done) console.log(`  + ${n}`)
  for (const l of plugins) console.log(`  ${l}`)
  for (const [n, missing] of skipped) {
    const key = missing.find(m => /^[A-Z0-9_]+$/.test(m))
    console.log(`  - ${n} waits for: ${missing.join(', ')}${key ? `  (taskdesk secret set ${key})` : ''}`)
  }

  console.log('== Claude Code settings')
  settings(config.strict, config.focus, config.awake, config.usage, active, strict !== undefined)

  // Rotation is opt-in per person (docs/token-budget.md): config `rotate`, else a profile's "rotate": true.
  console.log(
    rotationOn(config)
      ? `  + coordinator starts a fresh session by itself at a natural boundary (${typeof config.rotate === 'boolean' ? 'setup --rotate' : 'profile'}; off: --no-rotate)`
      : '  - automatic rotation off: the coordinator only suggests a fresh session (taskdesk setup --rotate: it starts one itself)',
  )

  console.log('== Background jobs')
  launchAgent()

  // Only touched once chosen (setup --coordinator / --no-coordinator).
  if (config.coordinator !== undefined) {
    console.log('== Coordinator')
    for (const line of await applyCoordinator(config.coordinator, config)) console.log(`  ${line}`)
  } else console.log('  - coordinator off (taskdesk setup --coordinator: orchestrator skill, status page, handoff file)')
  // Partner check: a cron job of the coordinator session itself, so setup only reports the config.
  if (config.coordinator) console.log(`  ${partnerConfig(config).on ? '+' : '-'} partner check: ${partnerLine(config)}`)


  console.log('== PATH')
  pathLine()

  console.log('\nDone. New Claude Code sessions have the connectors. Check with: taskdesk doctor')
}

function linkSkills(profiles, extra = new Map()) {
  fs.mkdirSync(SKILLS, { recursive: true })
  const wanted = new Map(extra)
  for (const p of profiles) {
    const dir = path.join(profileDir(p) ?? '', 'skills')
    if (!profileDir(p) || !fs.existsSync(dir)) continue
    for (const s of fs.readdirSync(dir)) if (!s.startsWith('.')) wanted.set(s, path.join(dir, s))
  }
  // Drop links into this kit or a profile folder that no longer belong (moved skill, profile left).
  const ours = [KIT, ...profileRoots()].map(r => `${r}/`)
  for (const s of fs.readdirSync(SKILLS)) {
    const link = path.join(SKILLS, s)
    const st = fs.lstatSync(link)
    if (!st.isSymbolicLink()) continue
    const target = fs.readlinkSync(link)
    if (ours.some(r => target.startsWith(r)) && wanted.get(s) !== target) {
      fs.unlinkSync(link)
      if (!wanted.has(s)) console.log(`  - ${s} (unlinked)`)
    }
  }
  for (const [s, target] of wanted) {
    const link = path.join(SKILLS, s)
    const st = fs.lstatSync(link, { throwIfNoEntry: false })
    if (st && !st.isSymbolicLink()) {
      console.log(`  ! ${s}: ~/.claude/skills/${s} exists and is not a link, left alone`)
      continue
    }
    if (st) fs.unlinkSync(link)
    fs.symlinkSync(target, link)
    console.log(`  + skill ${s}`)
  }
}

// Shared global rules: <profile folder>/CLAUDE.md, imported into ~/.claude/CLAUDE.md with one @ line per
// profile inside a marked block, so the rest of the file stays the user's own and Dreamshift's update
// brings new rules without another setup. Without such a file nothing is touched.
const BLOCK = /\n*<!-- taskdesk:start[^]*?<!-- taskdesk:end -->\n?/
function sharedRules(profiles) {
  const files = profiles.map(p => path.join(profileDir(p) ?? '', 'CLAUDE.md')).filter(f => path.isAbsolute(f) && fs.existsSync(f))
  const have = fs.existsSync(CLAUDE_MD) ? fs.readFileSync(CLAUDE_MD, 'utf8') : ''
  if (!files.length && !BLOCK.test(have)) return
  const rest = have.replace(BLOCK, '\n').trimEnd()
  const block = `<!-- taskdesk:start (shared rules of the kit's profiles; taskdesk setup keeps this block) -->\n${files.map(f => `@${f}`).join('\n')}\n<!-- taskdesk:end -->\n`
  const want = files.length ? (rest ? `${rest}\n\n${block}` : block) : rest ? `${rest}\n` : ''
  const names = files.map(f => (f.startsWith(`${KIT}/`) ? path.relative(KIT, f) : f.replace(HOME, '~'))).join(', ')
  if (want !== have) {
    fs.mkdirSync(path.dirname(CLAUDE_MD), { recursive: true })
    fs.writeFileSync(CLAUDE_MD, want)
  }
  console.log(files.length ? `  + shared rules (~/.claude/CLAUDE.md imports ${names})` : '  - shared rules block removed from ~/.claude/CLAUDE.md')
}

function settings(strict, focus, awake, usage, profiles, strictChosen) {
  const s = readJson(SETTINGS, {})
  // Transcripts are the sessions; Claude Code deletes them after 30 days by default.
  if ((s.cleanupPeriodDays ?? 0) < 3650) s.cleanupPeriodDays = 3650
  writeJson(SETTINGS, s, { mode: 0o644 })
  console.log('  + transcripts kept 10 years')
  const mode = strictMode(strict)
  if (mode) console.log('  … strict: listing the claude.ai connectors (1–2 minutes)')
  console.log(`  ${mode ? '+' : '-'} ${applyStrict(mode, { chosen: strictChosen })}${mode ? '' : ' (taskdesk setup --strict once your own connectors work)'}`)
  // Only touched once chosen (setup --focus / --no-focus), so hand-made hooks of others stay alone.
  if (focus !== undefined) console.log(`  ${focus ? '+' : '-'} ${applyFocus(focus)}`)
  else console.log('  - focus off (taskdesk setup --focus: the desktop app comes to the front when a session needs you)')
  // Same for awake (setup --awake / --no-awake).
  if (awake !== undefined) {
    console.log(`  ${awake ? '+' : '-'} ${applyAwake(awake)}`)
    const hint = awake && process.platform === 'darwin' && sudoersHint()
    if (hint) console.log(`  ! awake needs one sudoers rule to switch sleep, run once:\n      ${hint}`)
  } else console.log('  - awake off (taskdesk setup --awake: the Mac stays awake, lid closed too, while a session works)')
  // Same for the usage warning (setup --usage / --no-usage); applyUsage reads config.json itself.
  if (usage !== undefined) console.log(`  ${usage ? '+' : '-'} ${applyUsage(usage)}`)
  else console.log('  - usage warning off (taskdesk setup --usage: switch dialog at 98% of the 5-hour or weekly limit, terminal only)')
  // Hooks the active profiles ask for (profile.json "hooks"); the kit's others are taken out again.
  // No active profile: the hooks stay as they are (setupHooks).
  for (const line of setupHooks(profiles)) console.log(`  ${line}`)
  // MCP allowlist of the active profiles (profile.json "mcp": {"only": […]}), after strict mode.
  const mcp = applyMcpAllowlist(profiles)
  if (mcp) console.log(`  + ${mcp}`)
  // Earlier auto-compaction of the active profiles (profile.json "autoCompact").
  const ac = applyAutoCompact(profiles)
  if (ac) console.log(`  + ${ac}`)
  if (mode) console.log('  ! Desktop app: it ignores this list. Switch the account\'s connectors off once per account (+ → Connectors), see docs/connectors.md#strict-mode')

  // Anthropic's document skills (docx, pdf, pptx, xlsx) from the public marketplace instead of the account.
  // Installed already (also turned off by the person): nothing to do, no network call on every update.
  if (pluginInstalled('document-skills@anthropic-agent-skills')) console.log('  + document-skills (docx, pdf, pptx, xlsx): installed')
  else {
    if (!tryRun('claude', ['plugin', 'marketplace', 'list']).out.includes('anthropic-agent-skills')) tryRun('claude', ['plugin', 'marketplace', 'add', 'anthropics/skills'])
    const r = tryRun('claude', ['plugin', 'install', 'document-skills@anthropic-agent-skills'])
    console.log(r.ok ? '  + document-skills (docx, pdf, pptx, xlsx)' : '  - document-skills not installed: claude plugin install document-skills@anthropic-agent-skills')
  }
  for (const l of applyPluginServersQuietly()) console.log(`  ${l}`)
}

function launchAgent() {
  // The sync job also syncs the memory with the server, so it is there without the desktop app too.
  if (process.platform !== 'darwin') {
    console.log('  - not a Mac, sync job skipped')
  } else {
    // During Dreamshift's update (TASKDESK_KIT_UPDATE=1) it is reloaded only if its plist changed, and only after the
    // job that runs this setup has finished (process.env.TASKDESK_KIT_JOB_PID).
    const err = installAgent(AGENT, ['sync', '--apply', '--quiet'], '<key>StartInterval</key><integer>600</integer>', LOG, {
      ifChanged: UPDATING,
      afterPid: UPDATING ? Number(process.env.TASKDESK_KIT_JOB_PID) || undefined : undefined,
    })
    console.log(err ? `  ! sync job: ${err}` : `  + ${appInstalled() ? 'sync and memory' : 'memory'} every 10 minutes, log: ~/Library/Logs/${path.basename(LOG)}`)
  }
  // The limit watcher is a launchd job too: off a Mac there is nothing to install (no launchctl, no ~/Library).
  if (process.platform !== 'darwin') return console.log('  - not a Mac, limit watcher skipped')
  const err = installAgent(WATCH, ['watch'], '<key>KeepAlive</key><true/>', WATCH_LOG, { ifChanged: UPDATING })
  console.log(err ? `  ! limit watcher: ${err}` : `  + limit watcher (asks before switching), log: ~/Library/Logs/${path.basename(WATCH_LOG)}`)
}

/**
 * The file that gets the PATH line: the one the person's login shell reads. bash reads only the first of its three, so
 * a new ~/.bash_profile would switch off a ~/.profile that is there (Debian and Ubuntu load ~/.bashrc from it).
 */
export function shellFile({ home = HOME, shell = process.env.SHELL } = {}) {
  if (!shell?.endsWith('bash')) return path.join(home, '.zshrc')
  const files = ['.bash_profile', '.bash_login', '.profile'].map(f => path.join(home, f))
  return files.find(f => fs.existsSync(f)) ?? files[0]
}

function pathLine() {
  // ~/.local/bin is where Claude Code's own installer puts `claude`, so it is on the PATH already.
  const local = path.join(HOME, '.local', 'bin')
  fs.mkdirSync(local, { recursive: true })
  // dreamshift, and its old name taskdesk until CLI_COMPAT_UNTIL (cliname.mjs). A file of the person's stays.
  const links = [['dreamshift', BIN], ...(today() <= CLI_COMPAT_UNTIL ? [['taskdesk', OLD_BIN]] : [])]
  for (const [name, target] of links) {
    const link = path.join(local, name)
    const st = fs.lstatSync(link, { throwIfNoEntry: false })
    // Only our own link is replaced (it leads to a kit's taskdesk or dreamshift); a file or another link stays.
    if (st && (!st.isSymbolicLink() || !['taskdesk', 'dreamshift'].includes(path.basename(fs.readlinkSync(link))))) continue
    if (st && fs.readlinkSync(link) === target) continue
    if (st) fs.unlinkSync(link)
    fs.symlinkSync(target, link)
    console.log(`  + ~/.local/bin/${name}`)
  }
  if ((process.env.PATH ?? '').split(':').includes(local)) return
  const rc = shellFile()
  const line = 'export PATH="$HOME/.local/bin:$PATH"'
  const text = fs.existsSync(rc) ? fs.readFileSync(rc, 'utf8') : ''
  if (text.includes(line)) return
  fs.appendFileSync(rc, `\n# taskdesk\n${line}\n`)
  console.log(`  + ${rc.replace(HOME, '~')} (open a new terminal)`)
}

export const agentStatus = (label = AGENT) => launchdStatus(label)
export const watchStatus = () => agentStatus(WATCH)

// config.strict: false, true / 'keep-anthropic' (all claude.ai connectors off except Claude Docs, Meetings,
// Claude Data), or 'all'.
export const strictMode = v => (v === 'all' ? 'all' : v ? 'keep-anthropic' : false)
export { strictState }
export const needs = () => ({ node: true, claude: has('claude'), uvx: has('uvx'), npx: has('npx'), rsync: has('rsync') })
export { LOG, WATCH_LOG }
