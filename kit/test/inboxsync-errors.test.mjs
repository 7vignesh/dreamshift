// Inbox sync error texts (lib/inboxsync.mjs): a long invalid address or error keeps whole characters.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckinbox-text-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, 'kit')
fs.mkdirSync(path.join(process.env.TASKDESK_KIT_HOME, 'google'), { recursive: true })
const s = await import('../lib/inboxsync.mjs')

test('gmailNew keeps a long invalid address whole at 80 characters', () => {
  const bad = `${'a'.repeat(79)}\u{1F600}tail`
  assert.throws(
    () => s.gmailNew({ to: bad, text: 'x' }),
    (e) => e.message === `not a mail address: ${'a'.repeat(79)}`,
  )
})
