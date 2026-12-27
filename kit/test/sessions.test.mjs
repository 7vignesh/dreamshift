import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { listSessions, ownAgy, readClaude, readCodex, rolloutIds, selectMessages, showSession, splitSteps } from '../lib/sessions.mjs'

const j = (o) => JSON.stringify(o)

function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sessions-'))
  const proj = path.join(home, '.claude', 'projects', '-Users-a-app')
  fs.mkdirSync(proj, { recursive: true })
  const at = new Date().toISOString()
  fs.writeFileSync(path.join(proj, 'aaaaaaaa-1111.jsonl'), [
    j({ type: 'user', entrypoint: 'cli', cwd: '/Users/a/app', timestamp: at, message: { role: 'user', content: 'Build the login page' } }),
    j({ type: 'user', entrypoint: 'cli', cwd: '/Users/a/app', timestamp: at, message: { role: 'user', content: '<command-name>/clear</command-name>' } }),
    j({ type: 'assistant', cwd: '/Users/a/app', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'On it.' }, { type: 'tool_use', name: 'Bash' }] } }),
    j({ type: 'assistant', cwd: '/Users/a/app', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }),
    j({ type: 'custom-title', customTitle: 'Login page' }),
  ].join('\n'))
  // Dreamshift's own (Agent SDK): left out.
  fs.writeFileSync(path.join(proj, 'bbbbbbbb-2222.jsonl'), j({ type: 'user', entrypoint: 'sdk-ts', cwd: '/Users/a/app', timestamp: at, message: { role: 'user', content: 'x' } }))
  const cx = path.join(home, '.codex', 'sessions', '2026', '12', '12')
  fs.mkdirSync(cx, { recursive: true })
  fs.writeFileSync(path.join(cx, 'rollout-x-cccccccc-3333.jsonl'), [
    j({ type: 'session_meta', timestamp: at, payload: { id: 'cccccccc-3333', cwd: '/Users/a/api', originator: 'codex_cli_rs' } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }] } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add rate limits' }] } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Added.' }] } }),
  ].join('\n'))
  fs.writeFileSync(path.join(cx, 'rollout-y-dddddddd-4444.jsonl'), j({ type: 'session_meta', timestamp: at, payload: { id: 'dddddddd-4444', originator: 'codex_exec', source: 'exec' } }))
  return home
}

async function addAgy(home) {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = path.join(home, '.gemini', 'antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text, preview text, step_count integer, last_modified_time datetime, workspace_uris text, parent_conversation_id text DEFAULT '', killed numeric DEFAULT false);
    CREATE TABLE conversations_fts (conversation_id, chunk_index, user_body, agent_body, user_step_byte_offsets, agent_step_byte_offsets);`)
  const t = new Date().toISOString().replace('T', ' ').replace('Z', '+00:00')
  const ins = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?, ?, ?)')
  ins.run('eeeeeeee-5555', 'Trip plan', '', 4, t, j(['file:///Users/a/trips']))
  ins.run('ffffffff-6666', 'orchestrator', '', 2, t, '[]')
  const fts = db.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?, ?, ?, ?)')
  const u = 'Plan Lisbonöö' + 'And hotels'
  fts.run('eeeeeeee-5555', 0, u, 'Here is a plan', j([[0, 0], [2, Buffer.byteLength('Plan Lisbonöö')]]), j([[1, 0]]))
  fts.run('ffffffff-6666', 0, 'You are the Dreamshift orchestrator.', '{}', j([[0, 0]]), j([[1, 0]]))
  db.close()
}

test('Claude Code: the person\'s own sessions with title, folder and messages; SDK sessions left out', () => {
  const r = readClaude(fs.readFileSync(path.join(fakeHome(), '.claude/projects/-Users-a-app/aaaaaaaa-1111.jsonl'), 'utf8').split('\n'), 'aaaaaaaa-1111')
  assert.equal(r.meta.title, 'Login page')
  assert.equal(r.meta.cwd, '/Users/a/app')
  assert.deepEqual(r.messages.map((m) => [m.role, m.text]), [['user', 'Build the login page'], ['assistant', 'On it.\n\nDone.']])
  assert.equal(readClaude([j({ type: 'user', entrypoint: 'sdk-ts', message: { content: 'x' } })], 'x'), null)
})

test('Codex: CLI context lines and exec runs left out', () => {
  assert.equal(readCodex([j({ type: 'session_meta', payload: { id: 'x', originator: 'codex_sdk_ts' } }), j({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'hi' } })]), null)
})

const emptyPage = '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>'

test('Codex: only standalone empty page events are context', () => {
  const meta = j({ type: 'session_meta', payload: { id: 'x' } })
  const message = text => j({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
  const snapshot = '<external_codex_apps_selected_page_part_1_of_1>Companion Page snapshot part 1 of 1: {"page_id":null,"document_view":null}</external_codex_apps_selected_page_part_1_of_1>'
  const request = emptyPage + ' Fix the proof'
  const populated = snapshot.replace('"document_view":null', '"document_view":{}')
  const result = readCodex([meta, ...[emptyPage, snapshot, request, populated].map(message)])
  assert.deepEqual(result.messages.map(m => m.text), [request, populated])
})

test('agy steps split by byte offsets (UTF-8) and own calls recognised', () => {
  assert.deepEqual(splitSteps('aöb', j([[0, 0], [2, 3]])), [{ step: 0, text: 'aö' }, { step: 2, text: 'b' }])
  assert.equal(ownAgy('You are the Dreamshift orchestrator.'), true)
  assert.equal(ownAgy('You are the Taskdesk orchestrator.'), true, 'from before the rename')
  assert.equal(ownAgy('Plan a trip'), false)
})

test('agy offsets and bodies stored as bytes (BLOB) split the same; more own calls recognised', () => {
  const b = (t) => new Uint8Array(Buffer.from(t, 'utf8'))
  assert.deepEqual(splitSteps(b('aöb'), b(j([[0, 0], [2, 3]]))), [{ step: 0, text: 'aö' }, { step: 2, text: 'b' }])
  assert.equal(ownAgy('You summarize task requests in one plain sentence.'), true)
  assert.equal(ownAgy('Reply with exactly: Signed in to Antigravity.'), true)
  assert.equal(ownAgy('You pick the working folder for a new task of a coding agent.'), true)
  assert.equal(ownAgy('You pick the working folder for a new chat of a coding agent.'), true)
  assert.equal(ownAgy('You summarized my notes wrong'), false)
})

test('Codex: compressed rollouts (.jsonl.zst) are listed and shown; the list reads only their head', async () => {
  const home = fakeHome()
  const cx = path.join(home, '.codex', 'sessions', '2026', '11', '20')
  fs.mkdirSync(cx, { recursive: true })
  const at = '2026-11-20T09:00:00.000Z'
  const rollout = (id, text, pad = 0) => [
    // Codex puts its whole base instructions into the first line: the head must reach past them.
    j({ type: 'session_meta', timestamp: at, payload: { id, cwd: '/Users/a/web', originator: 'codex-tui', base_instructions: { text: 'x'.repeat(40_000) } } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } }),
    // Tool output that makes the decompressed rollout far larger than the head the list reads.
    ...Array.from({ length: pad }, (_, i) => j({ type: 'response_item', timestamp: at, payload: { type: 'function_call_output', output: `${i} ${'y'.repeat(4000)}` } })),
    j({ type: 'response_item', timestamp: '2026-11-21T18:30:00.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Last answer.' }] } }),
  ].join('\n')
  const last = new Date('2026-11-21T18:30:00.000Z')
  const big = path.join(cx, 'rollout-2026-11-20T10-00-00-gggggggg-7777.jsonl.zst')
  fs.writeFileSync(big, zlib.zstdCompressSync(Buffer.from(rollout('gggggggg-7777', 'Fix the footer', 400))))
  fs.utimesSync(big, last, last)
  // Caught while Codex compresses it: both files there, listed once.
  const plain = path.join(cx, 'rollout-2026-11-20T11-00-00-hhhhhhhh-8888.jsonl')
  fs.writeFileSync(plain, rollout('hhhhhhhh-8888', 'Tidy the CSS'))
  fs.writeFileSync(`${plain}.zst`, zlib.zstdCompressSync(Buffer.from(rollout('hhhhhhhh-8888', 'Tidy the CSS'))))
  for (const f of [plain, `${plain}.zst`]) fs.utimesSync(f, last, last)

  const list = await listSessions({ home, now: last.getTime() + 864e5 })
  const codex = list.filter((s) => s.engine === 'codex')
  assert.deepEqual(codex.map((s) => s.id).sort(), ['cccccccc-3333', 'gggggggg-7777', 'hhhhhhhh-8888'])
  const g = codex.find((s) => s.id === 'gggggggg-7777')
  assert.equal(g.title, 'Fix the footer')
  assert.equal(g.cwd, '/Users/a/web')
  assert.equal(g.at, last.getTime(), 'a compressed rollout is as new as its last entry (its mtime), not its head')

  const shown = await showSession('codex', 'gggggggg-7777', { home })
  assert.deepEqual(shown.messages.map((m) => m.text), ['Fix the footer', 'Done.\n\nLast answer.'])
  assert.equal((await showSession('codex', 'hhhhhhhh-8888', { home })).title, 'Tidy the CSS')
})

test('a session whose first words come late in the file is listed: a screenshot with them, hook output before them', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sessions-'))
  const [claude, codex] = [path.join(home, '.claude', 'projects', '-a'), path.join(home, '.codex', 'sessions', '2026', '12', '12')]
  for (const d of [claude, codex]) fs.mkdirSync(d, { recursive: true })
  const at = new Date().toISOString()
  const big = 'x'.repeat(300_000)
  const user = (content) => j({ type: 'user', entrypoint: 'cli', timestamp: at, message: { role: 'user', content } })
  const work = j({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: big.repeat(3) } })
  fs.writeFileSync(path.join(claude, 'aaaaaaaa-1111.jsonl'), `${user([{ type: 'image', source: { data: big } }, { type: 'text', text: 'Match this' }])}\n${work}\n`)
  const hook = j({ type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'SessionStart', stdout: big } })
  fs.writeFileSync(path.join(claude, 'bbbbbbbb-2222.jsonl'), `${hook}\n${user('Fix the build')}\n${work}\n`)
  // Codex's terminal writes labels around the picture; later it compresses the file.
  const content = [{ type: 'input_text', text: '<image name=[Image #1] path="/tmp/a.png">' }, { type: 'input_image', image_url: big }, { type: 'input_text', text: '</image>' }, { type: 'input_text', text: '[Image #1] match that' }]
  fs.writeFileSync(path.join(codex, 'rollout-x-cccccccc-3333.jsonl.zst'), zlib.zstdCompressSync(Buffer.from([
    j({ type: 'session_meta', timestamp: at, payload: { id: 'cccccccc-3333', originator: 'codex-tui' } }),
    // The empty page must not stop the head scan before the large first request.
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: emptyPage }] } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content } }),
  ].join('\n') + '\n')))
  assert.deepEqual((await listSessions({ home })).map((s) => s.title).sort(), ['Fix the build', 'Match this', '[Image #1] match that'])
})

test('Codex rollout names give the thread and the rollout', () => {
  assert.deepEqual(rolloutIds('/s/rollout-2026-12-13T12-35-05-tttttttt-1111.jsonl'), { thread: 'tttttttt-1111', rollout: 'tttttttt-1111' })
  assert.deepEqual(rolloutIds('/s/rollout-2026-12-13T12-35-05-tttttttt-1111_rrrrrrrr-2222.jsonl.zst'), { thread: 'tttttttt-1111', rollout: 'rrrrrrrr-2222' })
  assert.equal(rolloutIds('/s/notes.jsonl'), null)
})

test('Codex: a thread spanning several rollouts is one session, read from its current rollout back to its start', async () => {
  const home = fakeHome()
  const day = path.join(home, '.codex', 'sessions', '2026', '12', '13')
  fs.mkdirSync(day, { recursive: true })
  const T = 'tttttttt-1111'
  let ord = 0
  const meta = (id, extra = {}) => ({ type: 'session_meta', ordinal: ord++, timestamp: '2026-12-13T08:00:00.000Z', payload: { id, cwd: '/Users/a/shop', originator: 'codex-tui', history_mode: 'paginated', ...extra } })
  const say = (role, text) => ({ type: 'response_item', ordinal: ord++, timestamp: '2026-12-13T08:00:01.000Z', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } })
  const write = (name, entries, at, zst = false) => {
    const f = path.join(day, `rollout-${name}.jsonl${zst ? '.zst' : ''}`)
    const body = Buffer.from(entries.map(j).join('\n'))
    fs.writeFileSync(f, zst ? zlib.zstdCompressSync(body) : body)
    fs.utimesSync(f, new Date(at), new Date(at))
  }
  // The thread's first rollout (compressed by now): ordinals 0–4.
  write(`2026-12-13T08-00-00-${T}`, [meta(T), say('user', 'Add a cart'), say('assistant', 'Cart added.'), say('user', 'Make it blue'), say('assistant', 'It is blue.')], '2026-12-13T08:10:00Z', true)
  // A revert to before "Make it blue": continues the first rollout up to ordinal 3 (exclusive).
  ord = 3
  write(`2026-12-13T09-00-00-${T}_rrrrrrrr-0001`, [meta(T, { history_base: { thread_id: T, end_ordinal_exclusive: 3 } }), say('user', 'Make it green'), say('assistant', 'It is green.')], '2026-12-13T09:10:00Z')
  // The next page after that: continues the revert's rollout to its end.
  ord = 6
  write(`2026-12-13T10-00-00-${T}_rrrrrrrr-0002`, [meta(T, { history_base: { thread_id: 'rrrrrrrr-0001', end_ordinal_exclusive: 6 } }), say('user', 'Add checkout'), say('assistant', 'Checkout added.')], '2026-12-13T10:10:00Z')
  // A fork of the thread after "Cart added.": a thread of its own that starts with that history.
  ord = 3
  write('2026-12-13T11-00-00-ffffffff-3333', [meta('ffffffff-3333', { forked_from_id: T, history_base: { thread_id: T, end_ordinal_exclusive: 3 } }), say('user', 'Try a red cart')], '2026-12-13T11:10:00Z')

  const now = Date.parse('2026-12-14T00:00:00Z')
  const codex = (await listSessions({ home, now })).filter((s) => s.engine === 'codex' && s.id !== 'cccccccc-3333')
  assert.deepEqual(codex.map((s) => [s.id, s.title]), [['ffffffff-3333', 'Add a cart'], [T, 'Add a cart']], 'one row per thread, titled from where it began')
  assert.equal(codex.find((s) => s.id === T).at, Date.parse('2026-12-13T10:10:00Z'))

  const texts = async (id) => (await showSession('codex', id, { home })).messages.map((m) => m.text)
  assert.deepEqual(await texts(T), ['Add a cart', 'Cart added.', 'Make it green', 'It is green.', 'Add checkout', 'Checkout added.'], 'the reverted "Make it blue" is not part of it')
  assert.deepEqual(await texts('ffffffff-3333'), ['Add a cart', 'Cart added.', 'Try a red cart'])
})

test('list and show across all three stores', async () => {
  const home = fakeHome()
  await addAgy(home)
  const list = await listSessions({ home })
  assert.deepEqual(list.map((s) => s.engine + ':' + s.id).sort(), ['antigravity:eeeeeeee-5555', 'claude:aaaaaaaa-1111', 'codex:cccccccc-3333'])
  const agy = await showSession('antigravity', 'eeeeeeee-5555', { home })
  assert.equal(agy.cwd, '/Users/a/trips')
  assert.deepEqual(agy.messages.map((m) => [m.role, m.text]), [['user', 'Plan Lisbonöö'], ['assistant', 'Here is a plan'], ['user', 'And hotels']])
  const cx = await showSession('codex', 'cccccccc-3333', { home })
  assert.deepEqual(cx.messages.map((m) => m.text), ['Add rate limits', 'Added.'])
  assert.equal(await showSession('claude', '../etc/passwd', { home }), null)
})

test('Claude Code: a session copied into several folders (the desktop app\'s scratch workspaces) is listed once', async () => {
  const home = fakeHome()
  const src = path.join(home, '.claude/projects/-Users-a-app/aaaaaaaa-1111.jsonl')
  for (const ws of ['-scratch-1', '-scratch-2', '-scratch-3']) {
    const dir = path.join(home, '.claude', 'projects', ws)
    fs.mkdirSync(dir, { recursive: true })
    fs.copyFileSync(src, path.join(dir, 'aaaaaaaa-1111.jsonl'))
  }
  const list = await listSessions({ home })
  assert.equal(list.filter((s) => s.id === 'aaaaaaaa-1111').length, 1)
  assert.equal((await showSession('claude', 'aaaaaaaa-1111', { home })).title, 'Login page')
})

test('selectMessages keeps the first user message plus the latest 199 messages for long sessions', () => {
  const msgs = Array.from({ length: 250 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `msg-${i}`,
    at: i,
  }))
  const picked = selectMessages(msgs)
  assert.equal(picked.messages.length, 200)
  assert.equal(picked.cut, 50)
  assert.equal(picked.keptFirst, true)
  assert.equal(picked.messages[0].text, 'msg-0', 'original opening user message is preserved')
  assert.equal(picked.messages[1].text, 'msg-51')
  assert.equal(picked.messages[199].text, 'msg-249')
  // Edge cases max <= 1 must never duplicate or return the whole array.
  assert.deepEqual(selectMessages(msgs, 0), { messages: [], cut: 250, keptFirst: false })
  const one = selectMessages(msgs, 1)
  assert.equal(one.messages.length, 1)
  assert.equal(one.messages[0].text, 'msg-249')
  assert.equal(one.keptFirst, false)
})

test('Codex archived_sessions and Claude Desktop claude-code-sessions are discovered and readable', async () => {
  const home = fakeHome()
  const at = new Date().toISOString()
  // Codex archived session
  const arch = path.join(home, '.codex', 'archived_sessions', '2026', '12', '10')
  fs.mkdirSync(arch, { recursive: true })
  fs.writeFileSync(path.join(arch, 'rollout-2026-12-10T08-00-00-11112222-aaaa.jsonl'), [
    j({ type: 'session_meta', timestamp: at, payload: { id: '11112222-aaaa', cwd: '/Users/a/arch', originator: 'codex-tui' } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Archived refactor' }] } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Refactored.' }] } }),
  ].join('\n'))
  // Claude Desktop local Claude Code session (Linux & macOS path pattern)
  const desk = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', 'ws-1')
  fs.mkdirSync(desk, { recursive: true })
  fs.writeFileSync(path.join(desk, '33334444-bbbb.jsonl'), [
    j({ type: 'user', entrypoint: 'claude-desktop', cwd: '/Users/a/desk', timestamp: at, message: { role: 'user', content: 'Desktop code session' } }),
    j({ type: 'assistant', cwd: '/Users/a/desk', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Ready.' }] } }),
  ].join('\n'))

  const list = await listSessions({ home })
  assert.ok(list.some((s) => s.engine === 'codex' && s.id === '11112222-aaaa' && s.title === 'Archived refactor'))
  assert.ok(list.some((s) => s.engine === 'claude' && s.id === '33334444-bbbb' && s.title === 'Desktop code session'))
  const shownArch = await showSession('codex', '11112222-aaaa', { home })
  assert.deepEqual(shownArch.messages.map((m) => m.text), ['Archived refactor', 'Refactored.'])
  const shownDesk = await showSession('claude', '33334444-bbbb', { home })
  assert.deepEqual(shownDesk.messages.map((m) => m.text), ['Desktop code session', 'Ready.'])

  // Subagent transcripts nested under a session folder are never listed as top-level sessions.
  const sub = path.join(home, '.claude', 'projects', '-Users-a-app', 'aaaaaaaa-1111', 'subagents')
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(sub, 'agent-99998888.jsonl'), [
    j({ type: 'user', entrypoint: 'cli', cwd: '/Users/a/app', timestamp: at, message: { role: 'user', content: 'Subagent task' } }),
    j({ type: 'assistant', cwd: '/Users/a/app', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }),
  ].join('\n'))
  const deskSub = path.join(desk, '33334444-bbbb', 'subagents')
  fs.mkdirSync(deskSub, { recursive: true })
  fs.writeFileSync(path.join(deskSub, 'agent-77776666.jsonl'), [
    j({ type: 'user', entrypoint: 'claude-desktop', cwd: '/Users/a/desk', timestamp: at, message: { role: 'user', content: 'Desktop subagent' } }),
  ].join('\n'))
  // When the same Codex rollout exists in both active sessions and archived_sessions, active wins and is listed once.
  fs.writeFileSync(path.join(arch, 'rollout-x-cccccccc-3333.jsonl.zst'), zlib.zstdCompressSync(Buffer.from([
    j({ type: 'session_meta', timestamp: at, payload: { id: 'cccccccc-3333', cwd: '/Users/a/old', originator: 'codex_cli_rs' } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Old copy' }] } }),
  ].join('\n'))))

  const after = await listSessions({ home })
  assert.ok(!after.some((s) => s.id === 'agent-99998888' || s.id === 'agent-77776666'), 'subagent jsonls stay out')
  const activeCx = after.filter((s) => s.engine === 'codex' && s.id === 'cccccccc-3333')
  assert.equal(activeCx.length, 1, 'duplicate active+archived rollout is listed once')
  assert.equal(activeCx[0].title, 'Add rate limits', 'active plain rollout wins over archived copy')
})

test('Claude Code: an incomplete newer copy does not block importing a listed session', async () => {
  const home = fakeHome()
  const id = 'aaaaaaaa-1111'
  const complete = path.join(home, '.claude', 'projects', '-Users-a-app', id + '.jsonl')
  const scratch = path.join(home, '.claude', 'projects', '-scratch')
  fs.mkdirSync(scratch)
  const incomplete = path.join(scratch, id + '.jsonl')
  fs.writeFileSync(incomplete, '{"type":"user"')
  const now = Date.now()
  fs.utimesSync(complete, new Date(now - 60000), new Date(now - 60000))
  fs.utimesSync(incomplete, new Date(now), new Date(now))
  assert.equal((await listSessions({ home, now })).find(s => s.id === id)?.title, 'Login page')
  assert.equal((await showSession('claude', id, { home }))?.title, 'Login page')
})

test('a title or message cut at its limit never ends in half an emoji', async () => {
  const at = new Date().toISOString()
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  const codexTitle = (text) => readCodex([
    j({ type: 'session_meta', timestamp: at, payload: { id: 'cccccccc-3333', cwd: '/x', originator: 'codex_cli_rs' } }),
    j({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text } ] } }),
  ]).meta.title
  const claudeTitle = (text) => readClaude([j({ type: 'user', entrypoint: 'cli', cwd: '/x', timestamp: at, message: { role: 'user', content: text } })], 'aaaaaaaa-1111').meta.title
  for (const title of [codexTitle, claudeTitle]) {
    // The cut at 120 falls inside the emoji: it is left out whole.
    assert.equal(title('a'.repeat(119) + '😀 and more'), 'a'.repeat(119) + '…')
    // An emoji that ends at the limit stays.
    assert.equal(title('a'.repeat(118) + '😀 and more'), 'a'.repeat(118) + '😀…')
    // Exactly at the limit: not cut.
    assert.equal(title('a'.repeat(118) + '😀'), 'a'.repeat(118) + '😀')
  }
  // A message cut at 6000 in show.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sessions-'))
  const proj = path.join(home, '.claude', 'projects', '-x')
  fs.mkdirSync(proj, { recursive: true })
  fs.writeFileSync(path.join(proj, 'aaaaaaaa-1111.jsonl'), [
    j({ type: 'user', entrypoint: 'cli', cwd: '/x', timestamp: at, message: { role: 'user', content: 'x'.repeat(5999) + '🎉 the rest' } }),
    j({ type: 'assistant', cwd: '/x', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
  ].join('\n'))
  const s = await showSession('claude', 'aaaaaaaa-1111', { home })
  assert.equal(s.messages[0].text, 'x'.repeat(5999) + '…')
  assert.ok(!s.messages.some((m) => lone.test(m.text)) && !lone.test(s.title))
})

test('Claude Code: background task notes and command output are not the person\'s words; a ! command with its output are left out', () => {
  const u = (content) => j({ type: 'user', entrypoint: 'cli', cwd: '/x', message: { role: 'user', content } })
  const r = readClaude([
    u('<bash-input>git status</bash-input><bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>'),
    u('Fix the login test'),
    u('<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>'),
    u('<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>'),
    u('<local-command-stderr>Error: nope</local-command-stderr>'),
  ], 'aaaaaaaa-1111')
  assert.deepEqual(r.messages.map((m) => m.text), ['Fix the login test'])
  assert.equal(r.meta.title, 'Fix the login test')
})

test('Claude Code: the desktop app\'s reminders in front of a message are cut off and the person\'s words stay; its own notes are left out', () => {
  const reminder = { type: 'text', text: '<system-reminder>\nLinked sessions now: none.\n</system-reminder>' }
  const u = (text) => j({ type: 'user', entrypoint: 'claude-desktop', cwd: '/x', message: { role: 'user', content: [reminder, reminder, { type: 'text', text }] } })
  const r = readClaude([u('Fix the footer'), u('<side-sessions-event>\nDone.\n</side-sessions-event>'), u('<ci-monitor-event>\nCI failed.\n</ci-monitor-event>')], 'x')
  assert.deepEqual(r?.messages.map((m) => m.text), ['Fix the footer'])
})
