// Profile hooks: a profile lists kit hooks by name in profile.json ("hooks": ["no-ai-attribution"]).
// Setup registers the hooks of the active profiles in ~/.claude/settings.json and removes the kit's
// hooks that no active profile lists any more. Hand-made hooks (also other copies of the same idea)
// stay as they are. Without any active profile setup leaves the hooks alone (setupHooks): a server
// person's config often has no profile, and their hooks were set with applyHooks directly; a plain
// `taskdesk setup` used to take them all out again.
import path from 'node:path'
import { HOME, KIT, NODE, readJson, writeJson } from './util.mjs'
import { profileJson } from './profiles.mjs'

const SETTINGS = path.join(HOME, '.claude', 'settings.json')

/** cua-background's matcher. Bash and chrome-devtools only on a Mac: what it guards there (`open`, AppleScript
 *  `activate`, Chrome's bringToFront on the person's screen) exists only on macOS, so Linux servers and Windows or
 *  Linux computers do not start the hook on every Bash call. Cua Driver calls are checked everywhere. */
export function cuaBackgroundMatcher(platform = process.platform) {
  return platform === 'darwin' ? 'mcp__cua.*|mcp__chrome-devtools__.*|Bash' : 'mcp__cua.*'
}

export const HOOKS = {
  'no-ai-attribution': {
    events: [['PreToolUse', 'Bash|mcp__.*']],
    script: path.join(KIT, 'hooks', 'no-ai-attribution.mjs'),
    about: 'no AI mentions in commits, PRs, branch names, Slack',
    timeout: 10,
  },
  'private-scan': {
    events: [['PreToolUse', 'Bash']],
    script: path.join(KIT, 'hooks', 'private-scan.mjs'),
    about: 'no private data (our IPs, hosts, staff emails, names) in commit messages, PR texts, branch names of repos with a .private-scan.json',
    timeout: 15,
  },
  'no-docker-desktop': {
    events: [['PreToolUse', 'Bash']],
    script: path.join(KIT, 'hooks', 'no-docker-desktop.mjs'),
    about: 'Colima, not Docker Desktop: blocks open -a Docker, docker desktop start, brew services start colima',
    timeout: 10,
  },
  'cua-background': {
    events: [['PreToolUse', cuaBackgroundMatcher()]],
    script: path.join(KIT, 'hooks', 'cua-background.mjs'),
    about: 'Work on the Mac stays in the background: no Cua foreground delivery, desktop-scoped input, bring_to_front or set_window_frame; on a Mac in Dreamshift chats also no chrome-devtools select_page bringToFront and no shell open <url> / open -a <browser> / osascript activate',
    timeout: 10,
  },
  'pinned-installs': {
    events: [['PreToolUse', 'Bash']],
    script: path.join(KIT, 'hooks', 'pinned-installs.mjs'),
    about: 'supply chain: installs outside a lockfile need an exact version that is out for 3 days; no curl | sh',
    timeout: 20,
  },
  'squash-on-base': {
    events: [['PreToolUse', 'Bash']],
    script: path.join(KIT, 'hooks', 'squash-on-base.mjs'),
    about: 'no squash that undoes others\' work: a soft or mixed git reset only onto a commit below HEAD, never right after a fetch',
    timeout: 10,
  },
  'merge-needs-green': {
    // The GitHub tools of a server of its own, of the GitHub plugin (mcp__plugin_github_github__…) and of the claude.ai
    // connector (mcp__claude_ai_GitHub__…): githubTool in the hook decides. The label-setting tools for the Bot levels (a
    // `queue` label merges in a repository with a merge queue).
    events: [['PreToolUse', 'Bash|mcp__(plugin_[^_]+_|claude_ai_)?[Gg]it[Hh]ub.*__(merge_pull_request|cancel_workflow_run|actions_run_trigger|issue_write|update_issue|update_pull_request)']],
    script: path.join(KIT, 'hooks', 'merge-needs-green.mjs'),
    about: 'no PR merge while its checks fail or still run, none past a merge queue, no cancelled runs, no fast watch loops (free stand-in for branch protection)',
    timeout: 30,
  },
  'status-reminder': {
    events: [['Stop'], ['UserPromptSubmit']],
    script: path.join(KIT, 'hooks', 'status-reminder.mjs'),
    about: 'coordinator: reminder when the status page is stale or lists a merged PR',
    timeout: 15,
  },
  'leftovers-reminder': {
    events: [['Stop'], ['UserPromptSubmit']],
    script: path.join(KIT, 'hooks', 'leftovers-reminder.mjs'),
    about: 'coordinator: one line when finished work left dev servers, containers or worktrees running (at most every 30 min)',
    timeout: 20,
  },
  'pre-compact': {
    events: [['PreCompact']],
    script: path.join(KIT, 'hooks', 'pre-compact.mjs'),
    about: 'coordinator: status snapshot and compact instructions before each compaction',
    timeout: 10,
  },
}

const ours = (h, def) => typeof h?.command === 'string' && h.command.includes(path.basename(def.script))
const entry = def => ({ type: 'command', command: `'${NODE}' '${def.script}'`, timeout: def.timeout })

/** The hook names the given profiles ask for, in order, without unknown ones (returned separately). */
export function profileHooks(profiles) {
  const want = []
  const unknown = []
  for (const p of profiles) {
    for (const h of profileJson(p).hooks ?? []) {
      if (!HOOKS[h]) unknown.push(`${p}: ${h}`)
      else if (!want.includes(h)) want.push(h)
    }
  }
  return { want, unknown }
}

/** Brings ~/.claude/settings.json to exactly the wanted kit hooks; returns one line per change or state. */
export function applyHooks(want) {
  const s = readJson(SETTINGS, {})
  const had = JSON.stringify(s.hooks ?? null)
  s.hooks ??= {}
  const lines = []
  for (const [name, def] of Object.entries(HOOKS)) {
    for (const [event, matcher] of def.events) {
      const groups = (s.hooks[event] ?? [])
        .map(g => ({ ...g, hooks: (g.hooks ?? []).filter(h => !ours(h, def)) }))
        .filter(g => g.hooks.length)
      if (groups.length) s.hooks[event] = groups
      else delete s.hooks[event]
      if (want.includes(name)) (s.hooks[event] ??= []).push(matcher ? { matcher, hooks: [entry(def)] } : { hooks: [entry(def)] })
    }
    if (want.includes(name)) lines.push(`+ hook ${name} (${def.about})`)
  }
  if (!Object.keys(s.hooks).length) delete s.hooks
  if (JSON.stringify(s.hooks ?? null) !== had) writeJson(SETTINGS, s, { mode: 0o644 })
  return lines
}

/** Setup's hook step: the active profiles' hooks, or nothing touched when no profile is active. */
export function setupHooks(profiles) {
  if (!profiles?.length) {
    const kept = Object.keys(HOOKS).filter(name => installed(name))
    return [`- hooks unchanged, no profile active${kept.length ? ` (kept: ${kept.join(', ')})` : ''}; taskdesk setup --profiles <name> manages them`]
  }
  const { want, unknown } = profileHooks(profiles)
  return [...applyHooks(want), ...unknown.map(u => `! unknown hook in profile ${u}`)]
}

/** Whether ~/.claude/settings.json has the kit hook of this name. */
export function installed(name) {
  const def = HOOKS[name]
  const s = readJson(SETTINGS, {})
  return Object.values(s.hooks ?? {}).some(groups => (groups ?? []).some(g => (g.hooks ?? []).some(h => ours(h, def))))
}
