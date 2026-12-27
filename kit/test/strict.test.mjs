// Strict mode (lib/strict.mjs) and an ENABLE_CLAUDEAI_MCP_SERVERS set by hand in ~/.claude/settings.json.
// HOME is a temp folder, nothing real is touched. Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckstrict-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, 'kit')
const { applyStrict } = await import('../lib/strict.mjs')
const settingsFile = path.join(root, '.claude', 'settings.json')
const env = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env

test('a setup without a strict option keeps the ENABLE_CLAUDEAI_MCP_SERVERS set by hand, --no-strict removes it', () => {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
  fs.writeFileSync(settingsFile, JSON.stringify({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } }))
  assert.match(applyStrict(false), /connectors off by ENABLE_CLAUDEAI_MCP_SERVERS/)
  assert.deepEqual(env(), { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' })
  assert.equal(applyStrict(false, { chosen: true }), 'claude.ai connectors on')
  assert.equal(env(), undefined)
})
