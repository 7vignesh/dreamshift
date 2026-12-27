#!/usr/bin/env node
// taskdesk squash-on-base: a PreToolUse hook that stops a squash from undoing other people's work. Claude Code runs it
// before Bash calls (matcher in lib/hooks.mjs) with the call as JSON on stdin.
//
// `git reset --soft <ref>` (and --mixed, the default) moves HEAD but keeps the files. When <ref> is not below HEAD
// (origin/master moved on since the branch began: another worktree fetched, or the same command fetches first), the
// commit made next holds the old files on top of the new <ref>, so it quietly undoes every change that landed on <ref>
// in between, and its diff shows that as part of the change. A squash goes onto the branch's own base instead:
// `git reset --soft $(git merge-base HEAD origin/master)`, then `git rebase origin/master`.
//
// Blocks (exit 2, stderr says why): a soft or mixed reset to a commit that is not an ancestor of HEAD, and one to a
// remote-tracking ref after a fetch or pull in the same command (the fetch can move it). Lets through: --hard, --keep,
// --merge, resets of paths, HEAD~N and other ancestors, refs it cannot work out (a variable, an unknown name: git
// itself answers those). Turned on by a profile that lists "squash-on-base" under "hooks" (profiles/team).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The command split at && || ; | and newlines outside quotes, each part as words (quotes removed). */
export function segments(cmd) {
  const out = []
  let words = []
  let word = ''
  let has = false
  let quote = ''
  const endWord = () => {
    if (has) words.push(word)
    word = ''
    has = false
  }
  const endSeg = () => {
    endWord()
    if (words.length) out.push(words)
    words = []
  }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (quote) {
      if (c === quote) quote = ''
      else if (c === '\\' && quote === '"' && i + 1 < cmd.length) word += cmd[++i]
      else word += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      has = true
    } else if (c === '\\' && i + 1 < cmd.length) {
      word += cmd[++i]
      has = true
    } else if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if ((c === '&' || c === '|') && cmd[i + 1] === c) i++
      endSeg()
    } else if (c === '(' || c === ')') {
      endSeg()
    } else if (/\s/.test(c)) endWord()
    else {
      word += c
      has = true
    }
  }
  endSeg()
  return out
}

const git = (dir, args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 5000 })

/** Why this call must not run, or '' when it may. */
export function check(call) {
  if (call?.tool_name !== 'Bash') return ''
  const cmd = String(call.tool_input?.command ?? '')
  if (!/\breset\b/.test(cmd) || !/\bgit\b/.test(cmd)) return ''
  let dir = call.cwd || process.cwd()
  let fetched = false
  for (const seg of segments(cmd)) {
    let w = seg
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1) // FOO=1 git …
    if (w[0] === 'cd' && w[1] && !w[1].includes('$')) {
      dir = path.resolve(dir, w[1].replace(/^~(?=\/|$)/, process.env.HOME || '~'))
      continue
    }
    if (w[0] !== 'git') continue
    let i = 1
    let gdir = dir
    while (i < w.length && w[i].startsWith('-')) {
      if (w[i] === '-C' && w[i + 1]) gdir = path.resolve(dir, w[++i])
      else if (w[i] === '-c') i++
      i++
    }
    const sub = w[i]
    if (sub === 'fetch' || sub === 'pull') fetched = true
    if (sub !== 'reset') continue
    const args = w.slice(i + 1)
    if (args.some(a => ['--hard', '--keep', '--merge', '-p', '--patch', '--'].includes(a))) continue
    const refs = args.filter(a => !a.startsWith('-'))
    if (refs.length !== 1) continue // no ref (HEAD) or paths
    const ref = refs[0]
    if (/[$`]/.test(ref)) continue // $(git merge-base …), a variable: cannot work it out here
    const target = git(gdir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    if (target.status !== 0) continue // not a repository, not a commit, a path: git answers itself
    const below = git(gdir, ['merge-base', '--is-ancestor', target.stdout.trim(), 'HEAD']).status === 0
    const full = git(gdir, ['rev-parse', '--symbolic-full-name', ref]).stdout.trim()
    const remote = full.startsWith('refs/remotes/')
    const how = `git reset ${args.join(' ')}`
    if (!below) {
      return `\`${how}\` moves HEAD to ${ref}, which is not below HEAD (it moved on since this branch began). The next commit would keep this branch's old files on top of it and quietly undo everything that landed on ${ref} since.`
    }
    if (remote && fetched) {
      return `\`${how}\` comes after a fetch or pull in the same command, which can move ${ref} past this branch's base; the next commit would then undo what the fetch brought.`
    }
  }
  return ''
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  let call = {}
  try {
    call = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
  } catch {
    process.exit(0)
  }
  const why = check(call)
  if (why) {
    process.stderr.write(
      `Blocked by taskdesk (squash-on-base): ${why} ` +
        'Squash onto the branch\'s own base instead: git reset --soft "$(git merge-base HEAD origin/master)" (or HEAD~N), commit, then git rebase origin/master.\n',
    )
    process.exit(2)
  }
  process.exit(0)
}
