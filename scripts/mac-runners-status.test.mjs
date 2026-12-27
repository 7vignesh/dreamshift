// scripts/mac-runners/status.sh: the label mac-runner:ready sends master's iOS builds to a team Mac (ios.yml). It must
// come off when the runners cannot be read, or builds keep going to a Mac that may be gone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./mac-runners/status.sh', import.meta.url))

// A home with stand-ins for `taskdesk` and `gh` ahead on PATH. `gh api` prints IDLE or fails with API=down,
// and every gh call is written to $HOME/calls.
function server() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-mac-runners-'))
  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'taskdesk'), '#!/usr/bin/env bash\necho token\n', { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/usr/bin/env bash',
    'echo "$*" >> "$HOME/calls"',
    'if [ "$1" = api ]; then',
    '  [ "${API:-}" = down ] && { echo "gh: Bad credentials (HTTP 401)" >&2; exit 1; }',
    '  printf "%s\\n" "${IDLE:-}"',
    'fi',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 })
  const state = path.join(home, '.local/state/taskdesk-mac-runners')
  return {
    run(env = {}) {
      fs.rmSync(path.join(home, 'calls'), { force: true })
      const r = spawnSync('bash', [SCRIPT], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...env }, encoding: 'utf8' })
      const calls = fs.existsSync(path.join(home, 'calls')) ? fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n') : []
      return {
        status: r.status,
        label: fs.readFileSync(path.join(state, 'label'), 'utf8').trim(),
        last: fs.readFileSync(path.join(state, 'last'), 'utf8').trim(),
        edits: calls.filter(c => c.startsWith('issue edit')),
      }
    },
  }
}

test('a failed read of the runners takes the label off, and the run fails', () => {
  const s = server()
  s.run({ IDLE: 'mac-one' })
  const r = s.run({ IDLE: 'mac-one', API: 'down' })
  assert.equal(r.status, 1)
  assert.equal(r.label, 'off')
  assert.deepEqual(r.edits, ['issue edit 975 -R dreamshiftdev/dreamshift --remove-label mac-runner:ready'])
  assert.match(r.last, /off idle= \(read failed\)$/)
})
