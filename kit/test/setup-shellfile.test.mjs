// `taskdesk setup`: the file that gets the PATH line (lib/setup.mjs `shellFile`).
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { shellFile } from '../lib/setup.mjs'

test('bash: a new ~/.bash_profile never switches off a ~/.profile that is there', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-shellfile-'))
  try {
    assert.equal(shellFile({ home, shell: '/bin/bash' }), path.join(home, '.bash_profile'))
    fs.writeFileSync(path.join(home, '.profile'), '')
    assert.equal(shellFile({ home, shell: '/bin/bash' }), path.join(home, '.profile'))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
