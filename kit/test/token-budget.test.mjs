// Token budget (docs/token-budget.md): context size from transcripts, rotation at a natural boundary,
// the handoff brief, the pre-compact hook, the MCP allowlist and the doctor checks.
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compactWindow, openTasks, parseTokens, rotationOn, runningAgents, scanTranscript } from '../lib/context.mjs'
import { wantedAutoCompact } from '../lib/compact.mjs'
import { claudeCommand, handoffBrief, shellQuote } from '../lib/status.mjs'
import { toDeny } from '../lib/mcp.mjs'
import { claudeMdFiles, memoryFile, missedCompactions, recentTranscripts } from '../lib/budget.mjs'
import { contextReminder, contextStep, suggestMessage } from '../hooks/status-reminder.mjs'
import { insideGitTree, instructions, snapshot, snapshotDir } from '../hooks/pre-compact.mjs'

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cktok-')))
const assistant = (tokens, { model = 'claude-opus-5-5', sidechain = false } = {}) =>
  JSON.stringify({ type: 'assistant', isSidechain: sidechain, message: { model, usage: { input_tokens: 2, cache_read_input_tokens: tokens - 1002, cache_creation_input_tokens: 1000, output_tokens: 50 } } })
const boundary = pre => JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: pre } })
const marker = JSON.stringify({ type: 'user', message: { content: 'ran taskdesk status' } })
const started = id => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: `Command running in background with ID: ${id}. Output is being written to: /tmp/x` }] } })
const notified = (id, status) => JSON.stringify({ type: 'user', message: { content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>x</summary>\n</task-notification>` } })

test('parseTokens and the auto-compact window, in Claude Code\'s order', () => {
  assert.equal(parseTokens('400k'), 400000)
  assert.equal(parseTokens('1M'), 1000000)
  assert.equal(parseTokens('200000'), 200000)
  assert.equal(parseTokens('lots'), undefined)
  assert.equal(compactWindow({ model: 'claude-opus-5-5', env: {} }), 1000000, 'native 1M model')
  assert.equal(compactWindow({ model: 'claude-opus-4-6', env: {} }), 200000)
  assert.equal(compactWindow({ model: 'claude-opus-4-6[1m]', env: {} }), 1000000)
  for (const model of ['claude-3-5-haiku-20241022', 'claude-3-haiku-20240307', 'claude-3-7-sonnet-20250219', 'claude-3-opus-20240229'])
    assert.equal(compactWindow({ model, env: {} }), 200000, `${model}: its date is no version`)
  for (const model of ['claude-opus-4-7', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'])
    assert.equal(compactWindow({ model, env: {} }), 1000000, `${model}: still 1M`)
  const settings = { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 400000 } }, autoCompactWindow: 300000 }
  assert.equal(compactWindow({ model: 'claude-opus-5-5', settings, env: {} }), 400000, 'per-model window first')
  assert.equal(compactWindow({ model: 'claude-sonnet-5-5', settings, env: {} }), 300000, 'then the top-level key')
  assert.equal(compactWindow({ model: 'claude-opus-5-5', settings, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250k' } }), 250000, 'the variable wins')
  assert.equal(compactWindow({ model: 'claude-opus-4-6', settings: { autoCompactWindow: 500000 }, env: {} }), 200000, 'capped at the model window')
  assert.equal(compactWindow({ model: 'claude-opus-5-5', env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' } }), 200000)
  assert.equal(compactWindow({ model: 'claude-opus-5-5', env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '', CLAUDE_CODE_DISABLE_1M_CONTEXT: '' }, settings: { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400k', CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' } } }), 200000, 'empty env does not shadow settings.env')
  assert.equal(compactWindow({ model: 'claude-opus-5-5', env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: 'invalid' }, settings: { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400k' } } }), 400000, 'invalid env falls through to settings.env')
  assert.equal(compactWindow({ model: 'x', env: {}, config: { contextWindow: 123456 } }), 123456, 'the kit override')
})

test('scanTranscript: latest main-session context, compactions and peaks', () => {
  const text = [assistant(100000), assistant(300000), boundary(300000), assistant(20000), assistant(90000, { sidechain: true }), assistant(60000), ''].join('\n')
  const r = scanTranscript(text)
  assert.equal(r.tokens, 60000)
  assert.equal(r.model, 'claude-opus-5-5')
  assert.equal(r.compactions.length, 1)
  assert.deepEqual(r.peaks, [300000])
  assert.equal(r.peak, 60000)
  const mentioned = JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 49990, cache_creation_input_tokens: 0 }, content: [{ type: 'tool_use', input: { subtype: 'compact_boundary' } }] } })
  const r2 = scanTranscript(mentioned)
  assert.equal(r2.tokens, 50000, 'assistant entry mentioning compact_boundary is still counted')
  assert.equal(r2.compactions.length, 0)
  assert.equal(scanTranscript('').tokens, null)
})

test('openTasks: started background tasks minus the ended ones', () => {
  const text = [
    started('b1'),
    started('b2'),
    started('b3'),
    JSON.stringify({ type: 'user', message: { content: 'Monitor started (task m1, expires in 30m)' } }),
    notified('b1', 'completed'),
    JSON.stringify({ type: 'user', toolUseResult: { message: 'Successfully stopped task: b2 (sleep 100)' } }),
    JSON.stringify({ attachment: { type: 'task_status', taskId: 'b3', taskType: 'local_bash', status: 'running' } }),
    notified('m1', 'failed'),
  ].join('\n')
  assert.deepEqual(openTasks(text), ['b3'])
  assert.deepEqual(openTasks(`${text}\n${JSON.stringify({ attachment: { type: 'task_status', taskId: 'b3', status: 'completed' } })}`), [])
})

test('runningAgents: subagents of the session that still run', () => {
  const dir = tmp()
  const transcript = path.join(dir, 'sess.jsonl')
  fs.writeFileSync(transcript, '')
  const sub = path.join(dir, 'sess', 'subagents')
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), `${JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } })}\n`)
  fs.writeFileSync(path.join(sub, 'agent-a2.jsonl'), `${JSON.stringify({ type: 'assistant', message: { stop_reason: 'tool_use', content: [] } })}\n`)
  assert.deepEqual(runningAgents(transcript).map(a => a.id), ['a2'])
  assert.deepEqual(runningAgents(path.join(dir, 'none.jsonl')), [])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('contextReminder: rotate at a natural boundary, wait while work runs, once per step', () => {
  const dir = tmp()
  const transcriptPath = path.join(dir, 's.jsonl')
  fs.writeFileSync(transcriptPath, '')
  const seenFile = path.join(dir, 'seen.json')
  const config = { contextWindow: 400000 }
  const base = { sessionId: 's1', transcriptPath, settings: {}, config, env: {}, seenFile, rotate: true }
  assert.equal(contextStep(150000, 400000), null)
  assert.equal(contextStep(210000, 400000), 50)
  assert.equal(contextStep(290000, 400000), 70)
  assert.equal(contextReminder({ ...base, text: [marker, assistant(150000)].join('\n') }), '', 'below 50%')
  // Work still runs: wait, no rotation.
  const busy = [marker, started('b9'), assistant(232000)].join('\n')
  let msg = contextReminder({ ...base, text: busy })
  assert.match(msg, /context at 58% \(232k of 400k tokens\), but 1 background task started in this session still runs/)
  assert.match(msg, /Do not rotate now/)
  assert.equal(contextReminder({ ...base, text: busy }), '', 'once per step')
  // The task ended: now it is a natural boundary.
  const free = `${busy}\n${notified('b9', 'completed')}`
  msg = contextReminder({ ...base, text: free })
  assert.match(msg, /natural boundary: rotate to a fresh coordinator session now, on the same account/)
  assert.match(msg, /taskdesk handoff --brief/)
  assert.match(msg, /start_session/)
  assert.match(msg, /Then stop working in this session\. Never switch the account/)
  assert.equal(contextReminder({ ...base, text: free }), '')
  // After a compaction the same step can come again.
  assert.match(contextReminder({ ...base, text: `${free}\n${boundary(300000)}\n${assistant(220000)}` }), /natural boundary/)
  // Another session has its own state.
  assert.match(contextReminder({ ...base, sessionId: 's2', text: free }), /natural boundary/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('rotation is opt-in per person: off by default, a profile opts in, config wins', () => {
  const kit = tmp()
  for (const [name, p] of Object.entries({ team: {}, bob: { rotate: true }, alice: { rotate: false } })) {
    fs.mkdirSync(path.join(kit, 'profiles', name), { recursive: true })
    fs.writeFileSync(path.join(kit, 'profiles', name, 'profile.json'), JSON.stringify(p))
  }
  assert.equal(rotationOn({}, kit), false, 'default off')
  assert.equal(rotationOn({ profiles: ['team'] }, kit), false)
  assert.equal(rotationOn({ profiles: ['team', 'alice'] }, kit), false)
  assert.equal(rotationOn({ profiles: ['team', 'bob'] }, kit), true, 'personal profile opts in')
  assert.equal(rotationOn({ profiles: ['team', 'bob'], rotate: false }, kit), false, 'setup --no-rotate wins')
  assert.equal(rotationOn({ profiles: ['team'], rotate: true }, kit), true, 'setup --rotate wins')
  // The shipped team profile leaves it off; a missing profile counts as no opt-in.
  assert.equal(rotationOn({ profiles: ['team', 'not-here'] }), false)
  fs.rmSync(kit, { recursive: true, force: true })
})

test('rotation off: no rotation, only a note on the next prompt at a natural boundary', () => {
  const dir = tmp()
  const transcriptPath = path.join(dir, 's.jsonl')
  fs.writeFileSync(transcriptPath, '')
  const base = { sessionId: 'off1', transcriptPath, settings: {}, config: { contextWindow: 400000 }, env: {}, seenFile: path.join(dir, 'seen.json'), rotate: false }
  const busy = [marker, started('b1'), assistant(232000)].join('\n')
  assert.equal(contextReminder({ ...base, text: busy, event: 'UserPromptSubmit' }), '', 'work runs: nothing to say')
  const free = `${busy}\n${notified('b1', 'completed')}`
  assert.equal(contextReminder({ ...base, text: free, event: 'Stop' }), '', 'never an extra turn on Stop')
  const msg = contextReminder({ ...base, text: free, event: 'UserPromptSubmit' })
  assert.equal(msg, suggestMessage(232000, 400000))
  assert.match(msg, /Automatic rotation is off for this Mac \(opt-in: `taskdesk setup --rotate`\), so do not start a new session yourself and do not stop/)
  assert.doesNotMatch(msg, /start_session|Then stop working/)
  assert.equal(contextReminder({ ...base, text: free, event: 'UserPromptSubmit' }), '', 'once per step')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('team profile: auto-compact at 55% of a 400k window (Opus would otherwise compact near 550k)', () => {
  assert.deepEqual(wantedAutoCompact(['team']), { pct: 55, window: 400000 })
  assert.deepEqual(wantedAutoCompact(['team', 'not-here']), { pct: 55, window: 400000 }, 'a missing profile adds nothing')
  const settings = { autoCompactWindow: 400000 }
  assert.equal(compactWindow({ model: 'claude-opus-5-5', settings, env: {} }), 400000, 'the kit reads the same window')
})

test('no shipped profile sets an MCP allowlist (a preset only applies when chosen)', () => {
  for (const p of fs.readdirSync(path.join(KIT, 'profiles'))) {
    const prof = JSON.parse(fs.readFileSync(path.join(KIT, 'profiles', p, 'profile.json'), 'utf8'))
    assert.equal(prof.mcp?.only, undefined, `${p} sets no MCP allowlist`)
  }
})

test('handoff brief: one standard text, and a shell line that survives quoting', () => {
  const brief = handoffBrief({ handoff: '/x/HANDOFF.md', repos: ['owner/app', 'owner/kit'] }, { cwd: '/w' })
  assert.match(brief, /^Coordinator mode: use the subagents skill \(\/subagents\)\./)
  assert.match(brief, /handoff file \/x\/HANDOFF\.md/)
  assert.match(brief, /run `taskdesk status`/)
  assert.match(brief, /`taskdesk agents`/)
  assert.match(brief, /Working folder: \/w\. Repos: owner\/app, owner\/kit\.$/)
  assert.doesNotMatch(handoffBrief({}, { cwd: '/w', file: '/y/HANDOFF.md' }), /Repos/)
  const tricky = "it's a \"test\" $HOME `x`"
  const r = spawnSync('/bin/sh', ['-c', `printf %s ${shellQuote(tricky)}`], { encoding: 'utf8' })
  assert.equal(r.stdout, tricky)
  assert.equal(claudeCommand('go', "/a b/c'd"), `cd '/a b/c'\\''d' && claude 'go'`)
})

test('taskdesk handoff --brief / --command / --open', t => {
  const root = tmp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const kitHome = path.join(root, 'kit')
  const coord = path.join(root, 'coord')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(kitHome, { recursive: true })
  fs.mkdirSync(coord)
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(kitHome, 'config.json'), JSON.stringify({ coordinator: true, coordinatorDir: coord }))
  fs.writeFileSync(path.join(coord, 'HANDOFF.md'), '# Handoff\n')
  fs.writeFileSync(path.join(coord, 'STATUS.json'), JSON.stringify({ handoff: path.join(coord, 'HANDOFF.md'), repos: ['owner/app'] }))
  fs.writeFileSync(path.join(bin, 'osascript'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${path.join(root, 'osa.log')}'\n`, { mode: 0o755 })
  const env = { ...process.env, HOME: root, USERPROFILE: root, TASKDESK_KIT_HOME: kitHome, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  const kit = (...a) => spawnSync(process.execPath, [path.join(KIT, 'bin', 'dreamshift'), ...a], { cwd: root, env, encoding: 'utf8' })
  let r = kit('handoff', '--brief')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, new RegExp(`handoff file ${path.join(coord, 'HANDOFF.md').replace(/[.\\/]/g, '\\$&')}`))
  assert.match(r.stdout, /Repos: owner\/app\./)
  r = kit('handoff', '--brief', '--command')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^cd '.*' && claude 'Coordinator mode: /)
  const command = r.stdout.trimEnd()
  r = kit('handoff', '--brief', '--open')
  if (process.platform === 'darwin') {
    assert.equal(r.status, 0, r.stderr)
    assert.match(fs.readFileSync(path.join(root, 'osa.log'), 'utf8'), /tell application "Terminal" to do script "cd .* && claude 'Coordinator mode: /)
  } else {
    assert.equal(r.status, 1)
    assert.match(r.stderr, /--open requires macOS Terminal\.app/)
    assert.equal(r.stderr.trimEnd().split(/\r?\n/).at(-1), command)
    assert.equal(fs.existsSync(path.join(root, 'osa.log')), false)
  }
  assert.notEqual(kit('handoff').status, 0, 'needs --brief')
  fs.rmSync(path.join(coord, 'HANDOFF.md'))
  r = kit('handoff', '--brief')
  assert.match(r.stderr, /does not exist yet/)
})

test('pre-compact: local snapshot (never in a git tree), compact instructions, only in coordinator sessions', () => {
  const root = tmp()
  const kitHome = path.join(root, 'kit')
  const coord = path.join(root, 'coord')
  fs.mkdirSync(kitHome, { recursive: true })
  fs.mkdirSync(coord)
  fs.writeFileSync(path.join(kitHome, 'config.json'), JSON.stringify({ coordinator: true, coordinatorDir: coord }))
  const status = { updatedAt: new Date().toISOString(), handoff: path.join(coord, 'HANDOFF.md'), inProgress: [{ title: '#5 x' }] }
  fs.writeFileSync(path.join(coord, 'STATUS.json'), JSON.stringify(status))
  const transcript = path.join(root, 't.jsonl')
  fs.writeFileSync(transcript, `${marker}\n`)
  const run = t =>
    spawnSync(process.execPath, [path.join(KIT, 'hooks', 'pre-compact.mjs')], {
      input: JSON.stringify({ hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null, transcript_path: t }),
      env: { ...process.env, HOME: root, TASKDESK_KIT_HOME: kitHome },
      encoding: 'utf8',
    })
  let r = run(transcript)
  assert.equal(r.status, 0)
  assert.match(r.stdout, /^Compact instructions \(taskdesk, coordinator session\)/)
  assert.match(r.stdout, /every agent and background task that still runs: its id/)
  assert.match(r.stdout, new RegExp(`the handoff file: ${status.handoff.replace(/[.\\/]/g, '\\$&')}`))
  const snapDir = path.join(coord, 'snapshots')
  const snaps = fs.readdirSync(snapDir).filter(f => f.startsWith('STATUS-snapshot-'))
  assert.equal(snaps.length, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(snapDir, snaps[0]), 'utf8')).inProgress, status.inProgress)
  assert.match(r.stdout, new RegExp(`status page snapshot: ${path.join(snapDir, snaps[0]).replace(/[.\\/]/g, '\\$&')}`))
  // A handoff file inside a repo: the snapshot (session and agent ids) still stays out of it.
  const repo = path.join(root, 'repo')
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.writeFileSync(path.join(coord, 'STATUS.json'), JSON.stringify({ ...status, handoff: path.join(repo, 'HANDOFF.md') }))
  r = run(transcript)
  assert.equal(r.status, 0)
  assert.equal(fs.readdirSync(repo).filter(f => f.startsWith('STATUS-snapshot-')).length, 0, 'nothing in the repo')
  assert.equal(fs.readdirSync(snapDir).filter(f => f.startsWith('STATUS-snapshot-')).length >= 1, true)
  // The state folder itself inside a git tree: the next local folder outside one.
  assert.equal(insideGitTree(path.join(repo, 'state', 'snapshots')), true)
  assert.equal(insideGitTree(snapDir), false)
  assert.equal(snapshotDir([path.join(repo, 'state', 'snapshots'), path.join(kitHome, 'snapshots')]), path.join(kitHome, 'snapshots'))
  assert.equal(snapshotDir([path.join(repo, 'x')]), null)
  fs.writeFileSync(path.join(coord, 'STATUS.json'), JSON.stringify(status))
  // Not a coordinator session: silent, no snapshot.
  fs.writeFileSync(path.join(root, 'plain.jsonl'), 'hello\n')
  r = run(path.join(root, 'plain.jsonl'))
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
  // Only the last 10 snapshots stay.
  for (let i = 0; i < 12; i++) snapshot(status, snapDir, new Date(Date.UTC(2026, 0, 1, 0, 0, i)))
  assert.equal(fs.readdirSync(snapDir).filter(f => f.startsWith('STATUS-snapshot-')).length, 10)
  assert.equal(fs.readdirSync(coord).filter(f => f.startsWith('STATUS-snapshot-')).length, 0, 'none next to the handoff file')
  assert.match(instructions({ handoff: '/h', snap: '/s' }), /status page snapshot: \/s/)
  // Bad input never blocks compaction.
  r = spawnSync(process.execPath, [path.join(KIT, 'hooks', 'pre-compact.mjs')], { input: 'nope', encoding: 'utf8' })
  assert.equal(r.status, 0)
  fs.rmSync(root, { recursive: true, force: true })
})

test('status-reminder hook: rotation message on Stop for a coordinator session over the threshold', () => {
  const root = tmp()
  const kitHome = path.join(root, 'kit')
  const coord = path.join(root, 'coord')
  fs.mkdirSync(kitHome, { recursive: true })
  fs.mkdirSync(coord)
  fs.writeFileSync(path.join(kitHome, 'config.json'), JSON.stringify({ coordinator: true, coordinatorDir: coord, contextWindow: 400000, rotate: true }))
  fs.writeFileSync(path.join(coord, 'STATUS.json'), JSON.stringify({ updatedAt: new Date().toISOString(), inProgress: [] }))
  const transcript = path.join(root, 'sess.jsonl')
  fs.writeFileSync(transcript, `${marker}\n${assistant(250000)}\n`)
  const run = extra =>
    spawnSync(process.execPath, [path.join(KIT, 'hooks', 'status-reminder.mjs')], {
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'sess', transcript_path: transcript, cwd: root, ...extra }),
      env: { ...process.env, HOME: root, TASKDESK_KIT_HOME: kitHome, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    })
  let r = run()
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /context at 63% \(250k of 400k tokens\), and nothing this session started still runs/)
  r = run()
  assert.equal(r.status, 0, 'given once per step')
  // Rotation off (the default): Stop stays quiet, the next prompt gets the note.
  fs.writeFileSync(path.join(kitHome, 'config.json'), JSON.stringify({ coordinator: true, coordinatorDir: coord, contextWindow: 400000, profiles: ['team'] }))
  r = run({ session_id: 's-off' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stderr, '')
  r = run({ session_id: 's-off', hook_event_name: 'UserPromptSubmit' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Automatic rotation is off for this Mac/)
  assert.doesNotMatch(r.stdout, /rotate to a fresh coordinator session now/)
  fs.rmSync(root, { recursive: true, force: true })
})

test('MCP allowlist: everything registered that no pattern allows is denied', () => {
  const reg = ['github-acme', 'linear', 'slack-acme', 'google-work', 'google-acme', 'canva-acme', 'hubspot-acme']
  const allow = ['github', 'github-*', 'linear', 'slack', 'slack-*', 'google-work', 'claude-in-chrome']
  assert.deepEqual(toDeny(reg, allow), ['canva-acme', 'google-acme', 'hubspot-acme'])
  assert.deepEqual(toDeny(reg, null), [], 'no allowlist: nothing')
  assert.deepEqual(toDeny(['a.b', 'axb'], ['a.b']), ['axb'], 'dots are literal')
})

test('doctor budget: CLAUDE.md with imports, MEMORY.md, sessions that did not compact in time', () => {
  const home = tmp()
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(home, 'shared.md'), `${'- rule\n'.repeat(250)}`)
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), `# Mine\n\n@~/shared.md\n@missing.md\n`)
  const md = claudeMdFiles(home)
  assert.deepEqual(md.map(f => path.basename(f.file)), ['CLAUDE.md', 'shared.md'])
  assert.ok(md[1].lines > 200)
  const mdir = path.join(home, '.claude', 'projects', '-w-proj', 'memory')
  fs.mkdirSync(mdir, { recursive: true })
  fs.writeFileSync(path.join(mdir, 'MEMORY.md'), '- a\n- b\n')
  assert.equal(memoryFile('/w/proj', home).lines, 2)
  assert.equal(memoryFile('/w/other', home), null)
  const ok = path.join(home, 'ok.jsonl')
  const bad = path.join(home, 'bad.jsonl')
  fs.writeFileSync(ok, [assistant(200000), boundary(220000), assistant(30000)].join('\n'))
  fs.writeFileSync(bad, [assistant(200000), assistant(330000)].join('\n'))
  const settings = { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 400000 } } }
  const missed = missedCompactions([ok, bad], { pct: '55', settings, env: {} })
  assert.deepEqual(missed.map(m => [path.basename(m.file), m.pct, m.limit]), [['bad.jsonl', 83, 65]])
  assert.deepEqual(missedCompactions([bad], { pct: undefined, settings, env: {} }), [])
  assert.deepEqual(missedCompactions([bad], { pct: '55', settings, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' } }).map(m => [m.pct, m.window]), [[66, 500000]], 'the variable wins here too')
  fs.rmSync(home, { recursive: true, force: true })
})

test('doctor budget: CLAUDE.md imports inside a sentence count, none from code', () => {
  const home = tmp()
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  for (const f of ['inline.md', 'list.md', 'end.md', 'span.md', 'fence.md', 'My Notes.md']) fs.writeFileSync(path.join(home, f), `${f}\n`)
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), [
    'See @~/inline.md for the rules.',
    '- lists @~/list.md',
    '- notes @~/My\\ Notes.md',
    'Read @~/end.md.',
    'Not `@~/span.md` in a code span, nor a mail a@~/span.md or a handle @someone.',
    '```',
    '@~/fence.md',
    '```',
  ].join('\n'))
  assert.deepEqual(claudeMdFiles(home).map(f => path.basename(f.file)), ['CLAUDE.md', 'inline.md', 'list.md', 'My Notes.md', 'end.md'])
  assert.deepEqual(claudeMdFiles(tmp()), [], 'no CLAUDE.md')
  fs.rmSync(home, { recursive: true, force: true })
})

test('recentTranscripts skips dangling links and directories', t => {
  const home = tmp()
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = path.join(home, '.claude', 'projects', '-w')
  fs.mkdirSync(dir, { recursive: true })
  const valid = path.join(dir, 'valid.jsonl')
  fs.writeFileSync(valid, '{}\n')
  fs.symlinkSync(path.join(dir, 'missing'), path.join(dir, 'stale.jsonl'))
  fs.mkdirSync(path.join(dir, 'directory.jsonl'))
  assert.deepEqual(recentTranscripts(home), [valid])
})

test('doctor budget lines in a fresh home: no crash, hooks off, MCP counted, missed compaction flagged', () => {
  const home = tmp()
  const kitHome = path.join(home, 'kit')
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.mkdirSync(kitHome)
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { a: {}, b: {} } }))
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ deniedMcpServers: [{ serverName: 'b' }], env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '55' }, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 400000 } } }))
  const proj = path.join(home, '.claude', 'projects', '-w')
  fs.mkdirSync(proj, { recursive: true })
  fs.writeFileSync(path.join(proj, 'abcdef12-session.jsonl'), [assistant(100000), assistant(340000)].join('\n'))
  const code = `import('${path.join(KIT, 'lib', 'budget.mjs')}').then(m => console.log(m.budgetLines({ cwd: '/w' }).join('\\n')))`
  // Not the compact window of the shell that runs the tests (a Claude Code or Dreamshift session sets it).
  const { CLAUDE_CODE_AUTO_COMPACT_WINDOW, CLAUDE_CODE_DISABLE_1M_CONTEXT, ...env } = process.env
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...env, HOME: home, TASKDESK_KIT_HOME: kitHome }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /CLAUDE\.md: none/)
  assert.match(r.stdout, /MCP: +1 of 2 registered server\(s\) on; off: b/)
  assert.match(r.stdout, /Hooks: +status-reminder off, pre-compact off/)
  assert.match(r.stdout, /CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=55/)
  assert.match(r.stdout, /abcdef12 reached 85% of 400k without compacting \(expected by 65%\)/)
  fs.rmSync(home, { recursive: true, force: true })
})

test('doctor budget skips directory imports without losing later files', (t) => {
  const home = tmp()
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const config = path.join(home, '.claude')
  fs.mkdirSync(path.join(config, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(config, 'CLAUDE.md'), '@notes\n@guide.md\n')
  fs.writeFileSync(path.join(config, 'guide.md'), '# Project guide\n')
  assert.deepEqual(claudeMdFiles(home).map(f => path.basename(f.file)), ['CLAUDE.md', 'guide.md'])
})

test('doctor budgetLines ignores a transcript that vanishes before stat', (t) => {
  const home = tmp()
  const kitHome = path.join(home, 'kit')
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.mkdirSync(kitHome)
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '55' } }))
  const missing = path.join(home, 'vanished.jsonl')
  const code = `import('${path.join(KIT, 'lib', 'budget.mjs')}').then(m => console.log(m.budgetLines({ cwd: '/w', transcripts: [${JSON.stringify(missing)}] }).join('\\n')))`
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, HOME: home, TASKDESK_KIT_HOME: kitHome }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /0 recent session\(s\) checked/)
})
