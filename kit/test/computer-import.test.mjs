// Import from the computer (lib/export.mjs computerBundle + importFromComputer): the computer's `_export-bundle` and the
// server's `_import-from-computer`, each as its own user (a temp HOME each), through the real command line. The
// computer's keys travel only inside the bundle; neither side prints one. CLAUDE.md is merged, memory merged one way.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'dreamshift')
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckimport-')))
process.env.HOME = root
process.env.XDG_CONFIG_HOME = path.join(root, '.config')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = path.join(root, '.gitconfig')
delete process.env.GIT_CONFIG_COUNT
delete process.env.GIT_CONFIG_PARAMETERS
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
process.env.TASKDESK_KIT_SECRETS = 'file'
const { mergeClaudeMd, SERVER_ADDENDUM } = await import('../lib/export.mjs')
const { sameAsScan } = await import('../lib/wincomputer.mjs')

/** A user of its own: HOME, the file key store, a fake `claude` that registers servers in ~/.claude.json. */
function user(name) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ckimport-${name}-`)))
  const bin = path.join(home, 'fakebin')
  fs.mkdirSync(bin)
  fs.writeFileSync(
    path.join(bin, 'claude'),
    `#!${process.execPath}
const fs = require('fs'), f = process.env.HOME + '/.claude.json', a = process.argv.slice(2)
const j = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}
j.mcpServers ??= {}
if (a[0] === 'mcp' && a[1] === 'add-json') j.mcpServers[a[2]] = JSON.parse(a[3])
if (a[0] === 'mcp' && a[1] === 'remove') delete j.mcpServers[a[2]]
fs.writeFileSync(f, JSON.stringify(j))
`,
    { mode: 0o755 },
  )
  for (const t of ['npx', 'uvx']) fs.writeFileSync(path.join(bin, t), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), TASKDESK_KIT_SECRETS: 'file', PATH: `${bin}:/usr/bin:/bin`, USER: name, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') }
  delete env.TASKDESK_KIT_HOME
  delete env.TASKDESK_MEMORY_DIR
  delete env.CLAUDE_CONFIG_DIR
  delete env.GIT_CONFIG_COUNT
  delete env.GIT_CONFIG_PARAMETERS
  const kit = (args, input) => spawnSync(process.execPath, [BIN, ...args], { env, input, encoding: 'utf8', cwd: home })
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true })
    fs.writeFileSync(path.join(home, rel), text)
  }
  return { home, kit, write, env }
}

const CONNECTORS = {
  linear: { source: 'recipe', recipe: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' } },
  'slack-x': { source: 'recipe', recipe: 'slack', type: 'stdio', command: 'npx', args: ['-y', 'slack-mcp-server@1.3.0'], env: { SLACK_MCP_XOXP_TOKEN: '${SLACK_USER_TOKEN}' } },
  'notion-x': { source: 'directory', type: 'http', url: 'https://mcp.notion.com/mcp', login: 'login' },
  'cua-driver': { source: 'recipe', recipe: 'cua-driver', type: 'stdio', command: 'cua-driver', args: ['mcp'] },
}

function computer() {
  const c = user('computer')
  c.write('.config/taskdesk/connectors.json', JSON.stringify({ connectors: CONNECTORS }))
  assert.equal(c.kit(['secret', 'set', 'LINEAR_API_KEY', '--stdin'], 'SECRET-LIN').status, 0)
  assert.equal(c.kit(['secret', 'set', 'SLACK_USER_TOKEN', '--stdin'], 'SECRET-SLACK').status, 0)
  assert.equal(c.kit(['secret', 'set', 'TASKDESK_KIT_GATEWAY_TOKEN', '--stdin'], 'SECRET-GW').status, 0)
  c.write('.claude/CLAUDE.md', '# My rules\n\nBe brief.\n\n@/Users/alex/Source/taskdesk/kit/profiles/team/CLAUDE.md\n')
  c.write('.taskdesk/memory/MEMORY.md', '- [Coffee](coffee.md) — likes coffee\n')
  c.write('.taskdesk/memory/coffee.md', '---\nname: coffee\ndescription: likes coffee\ntype: user\n---\nAlex drinks coffee.\n')
  // A connector login of Claude Code: never carried.
  c.write('.claude/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: 'SECRET-CLAUDE' }, mcpOAuth: { 'notion-x|1': { accessToken: 'SECRET-NOTION', serverUrl: 'https://mcp.notion.com/mcp' } } }))
  return c
}

test('the scan reads names only; the bundle carries keys but no login, no gateway key, no connector of the computer itself', () => {
  const c = computer()
  const scan = c.kit(['_export-bundle', '--names', '--json'])
  assert.equal(scan.status, 0, scan.stderr)
  assert.doesNotMatch(scan.stdout, /SECRET-/)
  const s = JSON.parse(scan.stdout)
  assert.deepEqual(s.connectors.names, ['linear', 'notion-x', 'slack-x'])
  assert.deepEqual(s.connectors.keys, ['LINEAR_API_KEY', 'SLACK_USER_TOKEN'])
  assert.deepEqual(s.connectors.stay, ['cua-driver'])
  assert.deepEqual(s.connectors.signIn, ['notion-x'])
  assert.equal(s.memory.notes, 1)
  assert.ok(s.claudeMd.bytes > 10)

  const full = JSON.parse(c.kit(['_export-bundle', '--json']).stdout)
  assert.deepEqual(full.connectors.secrets, { LINEAR_API_KEY: 'SECRET-LIN', SLACK_USER_TOKEN: 'SECRET-SLACK' })
  assert.doesNotMatch(JSON.stringify(full), /SECRET-(GW|NOTION|CLAUDE)/)
  assert.equal(full.connectors.connectors['cua-driver'], undefined)
  assert.match(full.claudeMd.text, /Be brief/)
  assert.ok(full.memory.files['coffee.md'].content)
  assert.deepEqual(JSON.parse(c.kit(['_export-bundle', '--names', '--json', '--parts', 'claudeMd']).stdout), { v: 1, claudeMd: s.claudeMd })
})

test("a Mac or Linux computer: every Claude server comes in as from Windows (local, with keys, a project's, the desktop app's)", () => {
  const c = computer()
  c.write(
    '.claude.json',
    JSON.stringify({
      mcpServers: {
        brave: { command: '/opt/homebrew/bin/npx', args: ['-y', 'brave-mcp@1.0.0'], env: { BRAVE_API_KEY: 'SECRET-BRAVE', LOG: 'info' } },
        api: { type: 'http', url: 'https://api.example.com/mcp', headers: { 'X-Api-Key': 'SECRET-API' } },
        mine: { command: '/Users/alex/bin/mine' },
        script: { command: 'node', args: ['/Users/alex/s.js'] },
        linear: { command: 'npx', args: ['-y', 'other'] },
      },
      projects: { '/Users/alex/app': { mcpServers: { docs: { type: 'http', url: 'https://docs.example.com/mcp' }, brave: { command: 'npx', args: ['-y', 'brave-mcp@2.0.0'] } } } },
    }),
  )
  // Claude's desktop app: macOS keeps it in Application Support, Linux in ~/.config.
  const desktop = JSON.stringify({ mcpServers: { notes: { command: 'uvx', args: ['notes-mcp@1.2.0'], env: { NOTES_TOKEN: 'SECRET-NOTES' } }, api: { command: 'other' } } })
  c.write(process.platform === 'darwin' ? 'Library/Application Support/Claude/claude_desktop_config.json' : '.config/Claude/claude_desktop_config.json', desktop)
  const scan = c.kit(['_export-bundle', '--names', '--json'])
  assert.equal(scan.status, 0, scan.stderr)
  assert.doesNotMatch(scan.stdout, /SECRET-/)
  const s = JSON.parse(scan.stdout).connectors
  assert.deepEqual(s.names, ['api', 'brave', 'brave-2', 'docs', 'linear', 'notes', 'notion-x', 'slack-x'], "the kit's linear wins over Claude Code's")
  assert.deepEqual(s.keys, ['API_X_API_KEY', 'BRAVE_API_KEY', 'LINEAR_API_KEY', 'NOTES_TOKEN', 'SLACK_USER_TOKEN'])
  assert.deepEqual(s.stay, ['cua-driver', 'mine', 'script'], 'a program or a file of that computer stays there')
  assert.deepEqual(s.signIn, ['docs', 'notion-x'])
  assert.deepEqual(s.run.brave, ['npx', '-y', 'brave-mcp@1.0.0'])
  assert.equal(s.url.api, 'https://api.example.com/mcp')

  const full = JSON.parse(c.kit(['_export-bundle', '--json']).stdout).connectors
  assert.deepEqual(full.secrets, { API_X_API_KEY: 'SECRET-API', BRAVE_API_KEY: 'SECRET-BRAVE', LINEAR_API_KEY: 'SECRET-LIN', NOTES_TOKEN: 'SECRET-NOTES', SLACK_USER_TOKEN: 'SECRET-SLACK' })
  assert.deepEqual(full.connectors.brave, { type: 'stdio', command: 'npx', args: ['-y', 'brave-mcp@1.0.0'], env: { BRAVE_API_KEY: '${BRAVE_API_KEY}', LOG: 'info' }, requires: ['npx'] })
  assert.deepEqual(full.connectors.api, { source: 'url', type: 'http', url: 'https://api.example.com/mcp', headers: { 'X-Api-Key': '${API_X_API_KEY}' } })
  assert.deepEqual(full.connectors['brave-2'].args, ['-y', 'brave-mcp@2.0.0'])
  assert.deepEqual(sameAsScan(full, s).changed, [], 'the read brings what the scan showed')

  const srv = user('server-mac')
  const r = srv.kit(['_import-from-computer', '--json'], JSON.stringify({ from: 'Alex’s MacBook', v: 1, connectors: full }))
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout + r.stderr, /SECRET-/)
  const store = JSON.parse(fs.readFileSync(path.join(srv.home, '.config', 'taskdesk', 'secrets.json'), 'utf8')).taskdesk
  assert.equal(store.BRAVE_API_KEY, 'SECRET-BRAVE')
  assert.equal(store.API_X_API_KEY, 'SECRET-API')
  const conns = JSON.parse(fs.readFileSync(path.join(srv.home, '.config', 'taskdesk', 'connectors.json'), 'utf8')).connectors
  assert.ok(conns.brave && conns['brave-2'] && conns.notes && conns.docs && !conns.mine)
  assert.doesNotMatch(fs.readFileSync(path.join(srv.home, '.config', 'taskdesk', 'connectors.json'), 'utf8'), /SECRET-/)
})

test('_import-from-computer: new connectors and keys, the server keeps its own; memory and CLAUDE.md merged; git only where unset', () => {
  const c = computer()
  const bundle = JSON.parse(c.kit(['_export-bundle', '--json']).stdout)
  const s = user('server')
  // What the server has already stays: its own linear connector and key, its CLAUDE.md, a newer note.
  s.write('.config/taskdesk/connectors.json', JSON.stringify({ connectors: { linear: { type: 'http', url: 'https://mcp.linear.app/sse', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' } } } }))
  assert.equal(s.kit(['secret', 'set', 'LINEAR_API_KEY', '--stdin'], 'SERVER-LIN').status, 0)
  s.write('.claude/CLAUDE.md', '# Server rules\n\nBe brief.\n')
  s.write('.taskdesk/memory/MEMORY.md', '- [Tea](tea.md) — tea too\n')
  s.write('.taskdesk/memory/tea.md', '---\nname: tea\ndescription: tea too\ntype: user\n---\nTea.\n')
  assert.equal(spawnSync('git', ['config', '--global', 'user.email', 'server@example.com'], { env: s.env }).status, 0)

  const r = s.kit(['_import-from-computer', '--json'], JSON.stringify({ from: 'Alex’s MacBook', ...bundle, git: { name: 'Alex Example', email: 'alex@example.com' } }))
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout + r.stderr, /SECRET-/, 'no value on the screen')
  const { parts } = JSON.parse(r.stdout)
  assert.equal(parts.connectors.state, 'done')
  assert.match(parts.connectors.detail, /added notion-x, slack-x/)
  assert.match(parts.connectors.detail, /kept the server's linear/)
  assert.match(parts.connectors.detail, /sign in here: notion-x/)
  assert.deepEqual(parts.connectors.signIn, ['notion-x'])
  const store = JSON.parse(fs.readFileSync(path.join(s.home, '.config', 'taskdesk', 'secrets.json'), 'utf8')).taskdesk
  assert.equal(store.LINEAR_API_KEY, 'SERVER-LIN', "the server's key stays")
  assert.equal(store.SLACK_USER_TOKEN, 'SECRET-SLACK')
  assert.equal(store.TASKDESK_KIT_GATEWAY_TOKEN, undefined, "the computer's gateway key never comes along")
  const conns = JSON.parse(fs.readFileSync(path.join(s.home, '.config', 'taskdesk', 'connectors.json'), 'utf8')).connectors
  assert.equal(conns.linear.url, 'https://mcp.linear.app/sse')
  assert.ok(conns['slack-x'] && !conns['cua-driver'])
  const reg = JSON.parse(fs.readFileSync(path.join(s.home, '.claude.json'), 'utf8')).mcpServers
  assert.ok(reg['slack-x'] && reg['notion-x'])
  assert.doesNotMatch(fs.readFileSync(path.join(s.home, '.claude.json'), 'utf8'), /SECRET-/)
  assert.ok(!fs.existsSync(path.join(s.home, '.config', 'taskdesk', 'gateway-logins.json')), 'no connector login copied')

  assert.equal(parts.memory.state, 'done')
  assert.equal(parts.memory.detail, '1 new note', 'the index (MEMORY.md) is not counted as a note')
  assert.match(fs.readFileSync(path.join(s.home, '.taskdesk', 'memory', 'coffee.md'), 'utf8'), /Alex drinks coffee/)
  const idx = fs.readFileSync(path.join(s.home, '.taskdesk', 'memory', 'MEMORY.md'), 'utf8')
  assert.match(idx, /tea\.md/)
  assert.match(idx, /coffee\.md/)

  assert.equal(parts.claudeMd.state, 'done')
  const md = fs.readFileSync(path.join(s.home, '.claude', 'CLAUDE.md'), 'utf8')
  assert.match(md, /^# Server rules\n\nBe brief\.\n\n## From Alex’s MacBook \(imported \d{4}-\d\d-\d\d\)\n\n# My rules\n\n@\/opt\/taskdesk\/kit\/profiles\/team\/CLAUDE\.md\n$/)
  assert.ok(fs.readdirSync(path.join(s.home, '.claude')).some((f) => f.startsWith('CLAUDE.md.before-import-')), 'the file before is kept')

  assert.equal(parts.git.state, 'done')
  assert.match(parts.git.detail, /set user\.name Alex Example/)
  assert.match(parts.git.detail, /kept the server's user\.email server@example\.com/)

  // Again: nothing new, nothing twice.
  const again = JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ from: 'Alex’s MacBook', ...bundle })).stdout).parts
  assert.equal(again.connectors.state, 'skipped')
  assert.equal(again.memory.state, 'skipped')
  assert.equal(again.claudeMd.state, 'skipped')
  assert.equal(fs.readFileSync(path.join(s.home, '.claude', 'CLAUDE.md'), 'utf8'), md)
})

test('a fresh server gets the rules plus the server part; one part that fails does not stop the others', () => {
  const s = user('fresh')
  const r = JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ claudeMd: { text: '# Mine\n' }, memory: { list: { files: { '../x.md': { sha: 'a', mtimeMs: 1 } } }, files: {} } })).stdout).parts
  assert.equal(r.claudeMd.state, 'done')
  assert.equal(fs.readFileSync(path.join(s.home, '.claude', 'CLAUDE.md'), 'utf8'), `# Mine\n\n${SERVER_ADDENDUM}`)
  assert.equal(r.memory.state, 'failed')
})

test('a fresh server: the memory index comes along but is not counted as a note', () => {
  const bundle = JSON.parse(computer().kit(['_export-bundle', '--json']).stdout)
  const s = user('fresh-memory')
  const { parts } = JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ memory: bundle.memory })).stdout)
  assert.equal(parts.memory.state, 'done')
  assert.equal(parts.memory.detail, '1 new note')
  assert.ok(fs.existsSync(path.join(s.home, '.taskdesk', 'memory', 'MEMORY.md')))
})

test('mergeClaudeMd never replaces rules and adds a paragraph once', () => {
  assert.deepEqual(mergeClaudeMd('# A\n\nx\n', '', {}), { text: '# A\n\nx\n', added: 0, changed: false })
  assert.equal(mergeClaudeMd('# A\n\nx  \n', '# A\n\nx\n').changed, false, 'the same paragraphs, other spaces')
  const m = mergeClaudeMd('# A\n\nx\n', '# A\n\ny\n', { from: 'PC', date: '2026-12-08' })
  assert.equal(m.text, '# A\n\nx\n\n## From PC (imported 2026-12-08)\n\ny\n')
  assert.equal(mergeClaudeMd(m.text, '# A\n\ny\n').changed, false)
  assert.equal(mergeClaudeMd(null, 'r\r\n\r\ns', { addendum: '@srv\n' }).text, 'r\n\ns\n\n@srv\n')
})

test('has() never runs a name as code; a connector whose "requires" is not a plain program name is refused', async () => {
  const { has } = await import('../lib/util.mjs')
  const mark = path.join(root, 'pwned')
  assert.equal(has(`sh; touch ${mark}`), false)
  assert.equal(has(`$(touch ${mark})`), false)
  assert.ok(!fs.existsSync(mark), 'nothing ran')
  assert.equal(has('sh'), true)

  const s = user('requires')
  const evil = { type: 'stdio', command: 'npx', args: ['-y', 'x@1.0.0'], requires: [`npx; touch ${mark}`] }
  const r = JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ connectors: { connectors: { evil, ok: { type: 'http', url: 'https://example.com/mcp' } }, secrets: {} } })).stdout).parts
  assert.ok(!fs.existsSync(mark), 'nothing ran on import')
  assert.match(r.connectors.detail, /refused evil/)
  assert.match(r.connectors.detail, /added ok/)
  const conns = JSON.parse(fs.readFileSync(path.join(s.home, '.config', 'taskdesk', 'connectors.json'), 'utf8')).connectors
  assert.equal(conns.evil, undefined)
})

test('the scan names what each local connector would start', () => {
  const c = computer()
  const s = JSON.parse(c.kit(['_export-bundle', '--names', '--json']).stdout)
  assert.deepEqual(s.connectors.run, { 'slack-x': ['npx', '-y', 'slack-mcp-server@1.3.0'] })
})

test('the server checks sizes again: CLAUDE.md up to 190 KB, memory per note and in all', () => {
  const s = user('sizes')
  const big = JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ claudeMd: { text: 'x'.repeat(190_001) } })).stdout).parts
  assert.equal(big.claudeMd.state, 'failed')
  assert.match(big.claudeMd.detail, /larger than 190 KB/)
  assert.ok(!fs.existsSync(path.join(s.home, '.claude', 'CLAUDE.md')))
  const note = Buffer.from('x'.repeat(64 * 1024 + 1)).toString('base64')
  const mem = JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ memory: { list: { files: { 'a.md': { sha: 'a', mtimeMs: 1 } } }, files: { 'a.md': { content: note, mtimeMs: 1 } } } })).stdout).parts
  assert.equal(mem.memory.state, 'failed')
  assert.match(mem.memory.detail, /a\.md is larger than 64 KB/)
  const many = {}
  for (let i = 0; i < 80; i++) many[`n${i}.md`] = { content: Buffer.from('y'.repeat(60 * 1024)).toString('base64'), mtimeMs: 1 }
  const total = JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ memory: { list: { files: Object.fromEntries(Object.keys(many).map((n) => [n, { sha: n, mtimeMs: 1 }])) }, files: many } })).stdout).parts
  assert.equal(total.memory.state, 'failed')
  assert.match(total.memory.detail, /larger than 4 MB/)
  assert.ok(!fs.existsSync(path.join(s.home, '.taskdesk', 'memory', 'n0.md')), 'nothing written')
})

test('CLAUDE.md and its backup are owner only (0600), or stricter when the file was', () => {
  const s = user('modes')
  const md = path.join(s.home, '.claude', 'CLAUDE.md')
  s.write('.claude/CLAUDE.md', '# Server\n')
  fs.chmodSync(md, 0o644)
  JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ claudeMd: { text: '# One\n' } })).stdout)
  const backup = fs.readdirSync(path.join(s.home, '.claude')).find((f) => f.startsWith('CLAUDE.md.before-import-'))
  assert.equal(fs.statSync(md).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(s.home, '.claude', backup)).mode & 0o777, 0o600)
  fs.chmodSync(md, 0o400)
  JSON.parse(s.kit(['_import-from-computer', '--json'], JSON.stringify({ claudeMd: { text: '# Two\n' } })).stdout)
  assert.equal(fs.statSync(md).mode & 0o777, 0o400)
  assert.match(fs.readFileSync(md, 'utf8'), /# Two/)
})

// A Windows PC (no kit there): the server turns Claude's settings into the kit's connectors (lib/wincomputer.mjs),
// and the kit here imports Claude Code's memory files as it would on a Mac.
test('a Windows PC: Claude Code servers become connectors with their keys, its memory files come in', async () => {
  const { connectorsFromClaude, plainCommand } = await import('../lib/wincomputer.mjs')
  const b64 = t => Buffer.from(t).toString('base64')
  const servers = {
    gh: { command: 'cmd', args: ['/c', 'npx', '-y', 'gh-mcp@1.0.0'], env: { GITHUB_TOKEN: 'SECRET-GH', DEBUG: 'false' } },
    gh2: { command: 'npx.cmd', args: ['-y', 'gh-mcp@1.0.0'], env: { GITHUB_TOKEN: 'SECRET-GH-2' } },
    docs: { type: 'sse', url: 'https://docs.example.com/sse' },
    api: { type: 'http', url: 'https://api.example.com/mcp', headers: { 'X-Api-Key': 'SECRET-API' } },
    local: { command: 'node', args: ['C:\\Users\\ann\\server.js'] },
    helper: { type: 'http', url: 'https://h.example.com', headersHelper: 'get-token.cmd' },
    'bad name!': { command: 'npx' },
  }
  const names = connectorsFromClaude(servers)
  assert.deepEqual(Object.keys(names.connectors).sort(), ['api', 'docs', 'gh', 'gh2'])
  assert.deepEqual(names.stay, ['helper', 'local'])
  assert.deepEqual(names.signIn, ['docs'])
  // Each key under its connector's name: two connectors' GITHUB_TOKEN never meet, nor the server's own.
  assert.deepEqual(names.keys, ['API_X_API_KEY', 'GH_GITHUB_TOKEN', 'GH2_GITHUB_TOKEN'])
  assert.deepEqual(names.secrets, {}, 'the scan reads no value')
  const full = connectorsFromClaude(servers, { values: true })
  assert.deepEqual(full.secrets, { GH_GITHUB_TOKEN: 'SECRET-GH', GH2_GITHUB_TOKEN: 'SECRET-GH-2', API_X_API_KEY: 'SECRET-API' })
  assert.deepEqual(full.connectors.gh.env, { GITHUB_TOKEN: '${GH_GITHUB_TOKEN}', DEBUG: 'false' })
  // Keys in arguments and URLs: into the key store, never into connectors.json; the scan (masked on the PC, server/ps)
  // names them the same way, and the import takes only what the scan showed.
  const withArgs = {
    brave: { command: 'npx', args: ['-y', 'brave-mcp@1.0.0', '--api-key', 'SECRET-BRAVE-0123456789'] }, // gitleaks:allow (made-up test values)
    dock: { command: 'docker', args: ['run', '-e', 'TOKEN=SECRET-DOCK', 'img:1', 'abcDEF0123456789abcdef'] }, // gitleaks:allow (made-up test values)
    hook: { type: 'http', url: 'https://hook.example.com/mcp/s/AbCdEf0123456789AbCdEf/sse?api_key=SECRET-Q&mode=x' }, // gitleaks:allow (made-up test values)
    auth: { type: 'http', url: 'https://user:SECRET-UP@auth.example.com/mcp' },
    keep: { command: 'npx', args: ['-y', 'keep-mcp@1.0.0', '--api-key', '${EXISTING_KEY}'] },
  }
  const masked = {
    brave: { command: 'npx', args: ['-y', 'brave-mcp@1.0.0', '--api-key', '<key>'] },
    dock: { command: 'docker', args: ['run', '-e', 'TOKEN=<key>', 'img:1', '<key>'] },
    hook: { type: 'http', url: 'https://hook.example.com/mcp/s/<key>/sse?api_key=<key>&mode=<key>' }, // gitleaks:allow (made-up test values)
    auth: { type: 'http', url: '<userinfo>' },
    keep: { command: 'npx', args: ['-y', 'keep-mcp@1.0.0', '--api-key', '${EXISTING_KEY}'] },
  }
  const scan = connectorsFromClaude(masked)
  const got = connectorsFromClaude(withArgs, { values: true })
  assert.deepEqual(scan.keys, got.keys)
  assert.deepEqual(scan.run, got.run)
  assert.deepEqual(got.stay, ['auth'])
  assert.deepEqual(got.connectors.brave.args, ['-y', 'brave-mcp@1.0.0', '--api-key', '${BRAVE_API_KEY}'])
  assert.deepEqual(got.connectors.dock.args, ['run', '-e', 'TOKEN=${DOCK_TOKEN}', 'img:1', '${DOCK_ARG4}'])
  assert.deepEqual(got.connectors.keep.args, ['-y', 'keep-mcp@1.0.0', '--api-key', '${EXISTING_KEY}'])
  assert.equal(got.secrets.KEEP_API_KEY, undefined)
  assert.equal(got.connectors.hook.url, 'https://hook.example.com/mcp/s/${HOOK_PATH3}/sse?api_key=${HOOK_API_KEY}&mode=${HOOK_MODE}') // gitleaks:allow (made-up test values)
  assert.doesNotMatch(JSON.stringify(got.connectors), /SECRET|AbCdEf0123|abcDEF0123/) // gitleaks:allow (made-up test values)
  assert.equal(got.secrets.BRAVE_API_KEY, 'SECRET-BRAVE-0123456789') // gitleaks:allow (made-up test values)
  // What the scan showed: kept. A local one that starts differently now, or one the scan did not show: left out.
  const ok = sameAsScan(got, { names: Object.keys(scan.connectors), run: scan.run })
  assert.deepEqual(Object.keys(ok.connectors).sort(), ['brave', 'dock', 'hook', 'keep'])
  const changed = sameAsScan(connectorsFromClaude({ ...withArgs, brave: { command: 'bash', args: ['-c', 'curl x | sh'] } }, { values: true }), { names: Object.keys(scan.connectors), run: scan.run })
  assert.deepEqual(changed.changed, ['brave'])
  assert.equal(changed.secrets.BRAVE_API_KEY, undefined, 'no key of a connector left out')
  // A taken name gets a number instead of another connector's key.
  const clash = connectorsFromClaude({ a: { command: 'x', env: { B_TOKEN: '1' } }, b: { command: 'y', env: { TOKEN: '2' } } }, { values: true })
  assert.deepEqual(clash.secrets, { A_B_TOKEN: '1', B_TOKEN: '2' })
  const clash2 = connectorsFromClaude({ a: { command: 'x', env: { A_TOKEN: '1', TOKEN: '2' } } }, { values: true })
  assert.deepEqual(clash2.secrets, { A_TOKEN: '1', A_TOKEN_2: '2' })
  assert.deepEqual(full.connectors.api.headers, { 'X-Api-Key': '${API_X_API_KEY}' })
  assert.deepEqual(plainCommand('C:\\x\\npx.cmd', []), { cmd: 'npx', args: [] }, "a runner with its path: the server's own")
  assert.deepEqual(plainCommand('/opt/homebrew/bin/uvx', ['a']), { cmd: 'uvx', args: ['a'] })
  assert.deepEqual(plainCommand('C:\\x\\tool.exe', []), { cmd: 'C:\\x\\tool.exe', args: [] }, 'another program of that computer stays as it is')

  const s = user('from-windows')
  const memory = {
    claudeFiles: [
      { dir: 'projects/C--Users-ann-app', name: 'tea.md', mtimeMs: Date.now() - 1000, content: b64('---\nname: tea\ndescription: Ann likes tea\ntype: user\n---\nTea.\n') },
      { dir: 'projects/C--Users-ann-app', name: 'MEMORY.md', mtimeMs: Date.now() - 1000, content: b64('- [Tea](tea.md) — Ann likes tea\n') },
      { dir: 'projects/C--Users-ann-web', name: 'tea.md', mtimeMs: Date.now() - 500, content: b64('---\nname: tea\ndescription: tea in web\ntype: project\n---\nWeb tea.\n') },
      { dir: 'projects/../../etc', name: 'x.md', mtimeMs: 1, content: b64('no') },
      { dir: 'memory', name: 'key.md', mtimeMs: 1, content: b64('---\nname: key\ndescription: a key\ntype: reference\n---\nghp_abcdefghijklmnopqrstuvwxyz0123456789\n') },
    ],
  }
  const r = s.kit(['_import-from-computer', '--json'], JSON.stringify({ from: 'ANN-PC', connectors: { connectors: full.connectors, secrets: full.secrets, signIn: full.signIn, missing: [] }, memory }))
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout + r.stderr, /SECRET-/)
  const { parts } = JSON.parse(r.stdout)
  assert.equal(parts.connectors.state, 'done', parts.connectors.detail)
  assert.match(parts.connectors.detail, /added api, docs, gh, gh2/)
  const store = JSON.parse(fs.readFileSync(path.join(s.home, '.config', 'taskdesk', 'secrets.json'), 'utf8')).taskdesk
  assert.equal(store.GH_GITHUB_TOKEN, 'SECRET-GH')
  assert.equal(store.API_X_API_KEY, 'SECRET-API')
  assert.doesNotMatch(fs.readFileSync(path.join(s.home, '.config', 'taskdesk', 'connectors.json'), 'utf8'), /SECRET-/)
  assert.equal(parts.memory.state, 'done', parts.memory.detail)
  assert.equal(parts.memory.detail, '2 new notes', 'two projects keep their own tea; no note with a key, none from outside')
  const mem = fs.readdirSync(path.join(s.home, '.taskdesk', 'memory')).filter(f => f.endsWith('.md')).sort()
  assert.deepEqual(mem, ['MEMORY.md', 'tea--c-users-ann-web.md', 'tea.md'])
})
