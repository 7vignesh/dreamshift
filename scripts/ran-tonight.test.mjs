// scripts/ran-tonight.sh against a stand-in for gh: which scheduled runs of tonight stop another one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'ran-tonight-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

/** The exit code with these answers of gh: an array of runs (filtered by the script's own jq), or null (gh fails). */
function ran(runs) {
  writeFileSync(join(dir, 'runs.json'), JSON.stringify({ workflow_runs: runs }))
  writeFileSync(join(dir, 'gh'), runs ? `#!/bin/bash\njq -r "$4" ${join(dir, 'runs.json')}\n` : '#!/bin/bash\nexit 1\n', { mode: 0o755 })
  return spawnSync('bash', ['scripts/ran-tonight.sh', 'ios.yml'],
    { env: { PATH: `${dir}:${process.env.PATH}`, REPO: 'o/r', GITHUB_RUN_ID: '50' }, encoding: 'utf8' }).status
}
const run = (id, conclusion) => ({ id, conclusion, html_url: `https://x/${id}` })

test('an earlier scheduled run of tonight stops this one, a cancelled, later or first failed one does not', () => {
  assert.equal(ran([run(50, null), run(49, 'success')]), 0)
  assert.equal(ran([run(50, null), run(49, 'failure')]), 1) // a failed one: one more try
  assert.equal(ran([run(50, null), run(49, 'failure'), run(48, 'failure')]), 0)
  assert.equal(ran([run(50, null), run(49, 'failure'), run(48, 'success')]), 0)
  assert.equal(ran([run(49, null)]), 0) // still running
  assert.equal(ran([run(50, null)]), 1)
  assert.equal(ran([run(51, null), run(49, 'cancelled')]), 1)
  assert.equal(ran(null), 1) // GitHub did not answer: better a second build than none
})
