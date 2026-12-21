// The cua-background hook: Cua Driver calls that would take the person's pointer, focus or windows are refused.
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { check } from '../hooks/cua-background.mjs'
import { bareTool } from '../lib/cuabackground.mjs'

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'cua-background.mjs')
const run = call => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(call), encoding: 'utf8' })

test('tool names lose their MCP prefix', () => {
  assert.equal(bareTool('mcp__cua-driver__click'), 'click')
  assert.equal(bareTool('mcp__cua_mac__run_steps'), 'run_steps')
  assert.equal(bareTool('click'), 'click')
})

test('background calls pass, other tools are not looked at', () => {
  assert.equal(check({ tool_name: 'mcp__cua-driver__click', tool_input: { element_token: 's00000001:1' } }), null)
  assert.equal(check({ tool_name: 'mcp__cua-driver__launch_app', tool_input: { bundle_id: 'com.apple.calculator' } }), null)
  assert.equal(check({ tool_name: 'mcp__other__bring_to_front', tool_input: {} }), null)
  assert.equal(check({ tool_name: 'Bash', tool_input: { command: 'echo foreground' } }, { task: true, mac: true }), null)
})

test('focus-taking calls are refused', () => {
  assert.match(check({ tool_name: 'mcp__cua-driver__click', tool_input: { x: 1, y: 2, delivery_mode: 'foreground' } }), /foreground/)
  assert.match(check({ tool_name: 'mcp__cua-driver__bring_to_front', tool_input: { pid: 1 } }), /bring_to_front/)
  assert.match(check({ tool_name: 'mcp__cua-driver__press_key', tool_input: { key: 'return', scope: 'desktop' } }), /desktop/)
  assert.match(check({ tool_name: 'mcp__cua_mac__move_cursor', tool_input: { x: 1, y: 1, scope: 'desktop' } }), /desktop/)
  assert.match(check({ tool_name: 'mcp__cua-driver__run_steps', tool_input: { steps: [{ tool: 'mcp__cua-driver__bring_to_front', args: { pid: 1 } }] } }), /run_steps: bring_to_front/)
  assert.match(check({ tool_name: 'mcp__cua_mac__run_steps', tool_input: { steps: [{ tool: 'mcp__cua_mac__click', args: { scope: 'desktop' } }] } }), /run_steps: click on the desktop scope/)
})

test('the hook exits 2 with a reason, 0 otherwise', () => {
  const bad = run({ tool_name: 'mcp__cua-driver__set_window_frame', tool_input: { pid: 1 } })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /cua-background.*set_window_frame.*background/s)
  assert.equal(run({ tool_name: 'mcp__cua-driver__get_window_state', tool_input: { pid: 1, window_id: 2 } }).status, 0)
  assert.equal(spawnSync(process.execPath, [HOOK], { input: 'not json' }).status, 0)
})

test('in a Dreamshift task on a Mac: shell commands and chrome-devtools calls that raise a window are refused', () => {
  const env = { task: true, mac: true }
  assert.match(check({ tool_name: 'Bash', tool_input: { command: 'open https://example.com' } }, env), /open/)
  assert.match(check({ tool_name: 'Bash', tool_input: { command: 'cd x && open -a "Google Chrome"' } }, env), /browser/)
  assert.match(check({ tool_name: 'Bash', tool_input: { command: `osascript -e 'tell application "Finder" to activate'` } }, env), /activate/)
  assert.equal(check({ tool_name: 'Bash', tool_input: { command: 'TASKDESK_FRONT=1 open https://example.com' } }, env), null)
  assert.equal(check({ tool_name: 'Bash', tool_input: { command: 'git status && echo open' } }, env), null)
  assert.match(check({ tool_name: 'mcp__chrome-devtools__select_page', tool_input: { pageId: 2, bringToFront: true } }, env), /bringToFront/)
  assert.equal(check({ tool_name: 'mcp__chrome-devtools__select_page', tool_input: { pageId: 2 } }, env), null)
  assert.equal(check({ tool_name: 'mcp__chrome-devtools__new_page', tool_input: { url: 'https://example.com' } }, env), null)
})

test('outside a Dreamshift task or off a Mac, shell and chrome-devtools calls are not looked at', () => {
  for (const env of [{ task: false, mac: true }, { task: true, mac: false }]) {
    assert.equal(check({ tool_name: 'Bash', tool_input: { command: 'open https://example.com' } }, env), null)
    assert.equal(check({ tool_name: 'mcp__chrome-devtools__select_page', tool_input: { pageId: 2, bringToFront: true } }, env), null)
  }
  assert.match(check({ tool_name: 'mcp__cua-driver__bring_to_front', tool_input: {} }, { task: false, mac: false }), /bring_to_front/)
})
