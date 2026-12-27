// The kit's small shared helpers (lib/util.mjs): slug, fill and placeholders, readJson's fallback and writeJson's
// atomic write. HOME / TASKDESK_KIT_HOME are temp folders, set before the import (util.mjs reads them at import time).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckutil-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, 'kit')
const { CONFIG_DIR, HOME, expandKitPath, fill, placeholders, readJson, slug, writeFileAtomic, writeJson } = await import('../lib/util.mjs')

test('HOME and the config folder come from the environment at import time', () => {
  assert.equal(HOME, root)
  assert.equal(CONFIG_DIR, path.join(root, 'kit'))
})

test('slug: lower case, words joined by one dash, no dashes at the ends', () => {
  assert.equal(slug('Notion Work!'), 'notion-work')
  assert.equal(slug('  Google -- Drive  '), 'google-drive')
  assert.equal(slug('!!!'), '')
})

test('slug: letters that do not split into a base letter and a mark are spelled, not dropped', () => {
  assert.equal(slug('Akıncı Notları'), 'akinci-notlari')
  assert.equal(slug('Søren Łukasz'), 'soren-lukasz')
  assert.equal(slug('Groß'), 'gross')
})

test('slug: plain titles', () => {
  assert.equal(slug('Hello World'), 'hello-world')
  assert.equal(slug('  --Zoom Meetings!  '), 'zoom-meetings')
})

test('slug: accented letters lose the mark and keep the letter (#1157)', () => {
  assert.equal(slug('Café'), 'cafe')
  assert.equal(slug('Déjà Vu'), 'deja-vu')
  assert.equal(slug('José Müller'), 'jose-muller')
})

test('slug: ß becomes ss, like the server\'s slug (server/folderpick.ts)', () => {
  assert.equal(slug('Größe Über Ärger'), 'grosse-uber-arger')
  assert.equal(slug('STRASSE ẞ'), 'strasse-ss')
})

test('fill: ${HOME} and ${TASKDESK_KIT_HOME} are paths, other names come from the lookup', () => {
  const keys = { API_KEY: 'k-123' }
  const lookup = name => keys[name] ?? ''
  assert.equal(fill('${HOME}/notes', lookup), `${root}/notes`)
  assert.equal(fill('${TASKDESK_KIT_HOME}/google', lookup), `${root}/kit/google`)
  assert.equal(fill('Bearer ${API_KEY}', lookup), 'Bearer k-123')
  assert.equal(fill('${HOME}:${API_KEY}:${MISSING}', lookup), `${root}:k-123:`)
  assert.equal(fill('no placeholders here', lookup), 'no placeholders here')
})

test('expandKitPath: ${HOME} and ${TASKDESK_KIT_HOME} (the config folder, or the one given) filled in, nothing else', () => {
  assert.equal(expandKitPath('${TASKDESK_KIT_HOME}/ms365/a.json'), path.join(root, 'kit', 'ms365/a.json'))
  assert.equal(expandKitPath('${HOME}/x/${TASKDESK_KIT_HOME}', '/other'), `${root}/x//other`)
  assert.equal(expandKitPath('${OTHER}/y'), '${OTHER}/y')
  assert.equal(expandKitPath(undefined), '')
})

test('placeholders: the key names a value needs, never HOME or TASKDESK_KIT_HOME', () => {
  assert.deepEqual(placeholders('${HOME}/x ${API_KEY} ${TASKDESK_KIT_HOME} ${OTHER_1}'), ['API_KEY', 'OTHER_1'])
  assert.deepEqual(placeholders('${HOME}'), [])
  assert.deepEqual(placeholders('plain'), [])
  assert.deepEqual(placeholders(42), [])
})

test('readJson: the fallback for a missing file or bad JSON, other errors are thrown', () => {
  const dir = fs.mkdtempSync(path.join(root, 'read-'))
  assert.deepEqual(readJson(path.join(dir, 'missing.json'), { empty: true }), { empty: true })
  fs.writeFileSync(path.join(dir, 'bad.json'), '{ not json')
  assert.equal(readJson(path.join(dir, 'bad.json'), null), null)
  fs.writeFileSync(path.join(dir, 'good.json'), '{"a":[1,2]}')
  assert.deepEqual(readJson(path.join(dir, 'good.json'), null), { a: [1, 2] })
  assert.throws(() => readJson(dir, null), { code: 'EISDIR' })
})

test('writeJson: makes the folders, writes mode 600 and leaves no temp file behind', () => {
  const file = path.join(root, 'write', 'nested', 'data.json')
  writeJson(file, { b: 1 })
  assert.equal(fs.readFileSync(file, 'utf8'), '{\n  "b": 1\n}\n')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['data.json'])

  writeJson(file, { b: 2 }, { indent: 0, mode: 0o644 })
  assert.equal(fs.readFileSync(file, 'utf8'), '{"b":2}\n')
  assert.deepEqual(readJson(file, null), { b: 2 })
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['data.json'])
})

test('writeJson: a linked file (dotfiles) stays a link', () => {
  const real = path.join(root, 'dotfiles.json')
  const link = path.join(root, 'linked.json')
  fs.writeFileSync(real, '{}')
  fs.symlinkSync(real, link)
  writeJson(link, { a: 1 })
  assert.ok(fs.lstatSync(link).isSymbolicLink())
  assert.deepEqual(readJson(real), { a: 1 })
})

test('writeFileAtomic: text as it is, the mode and time given, a link stays a link, no temp file left', () => {
  const dir = fs.mkdtempSync(path.join(root, 'atomic-'))
  const real = path.join(dir, 'dotfiles', 'MEMORY.md')
  fs.mkdirSync(path.dirname(real))
  fs.writeFileSync(real, 'old\n')
  const link = path.join(dir, 'MEMORY.md')
  fs.symlinkSync(real, link)
  writeFileAtomic(link, '- [A](a.md)\n', { mtimeMs: 1e12 })
  assert.ok(fs.lstatSync(link).isSymbolicLink())
  assert.equal(fs.readFileSync(real, 'utf8'), '- [A](a.md)\n')
  assert.equal(fs.statSync(real).mtimeMs, 1e12)
  assert.equal(fs.statSync(real).mode & 0o777, 0o600)
  assert.deepEqual(fs.readdirSync(path.dirname(real)), ['MEMORY.md'])
  const plain = path.join(dir, 'new', 'hosts')
  writeFileAtomic(plain, 'x', { mode: 0o700 })
  assert.equal(fs.statSync(plain).mode & 0o777, 0o700)
  assert.deepEqual(fs.readdirSync(path.dirname(plain)), ['hosts'])
})

test('writeJson: removes its temp file if the rename fails', () => {
  const dir = fs.mkdtempSync(path.join(root, 'write-err-'))
  const targetDir = path.join(dir, 'occupied.json')
  fs.mkdirSync(targetDir)
  assert.throws(() => writeJson(targetDir, { ok: true }))
  assert.deepEqual(fs.readdirSync(dir), ['occupied.json'])
})

test('writeJson: concurrent writers across processes do not collide or leave temp files', async t => {
  const dir = fs.mkdtempSync(path.join(root, 'write-concurrent-'))
  const file = path.join(dir, 'shared.json')
  const moduleUrl = new URL('../lib/util.mjs', import.meta.url).href
  const steps = 25

  const startWorker = async i => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { writeJson } from ${JSON.stringify(moduleUrl)}
      process.send('ready')
      process.once('message', () => {
        for (let step = 0; step < ${steps}; step++) {
          writeJson(${JSON.stringify(file)}, { worker: ${i}, step })
        }
        process.disconnect()
      })
    `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    t.after(() => child.kill())
    const exit = once(child, 'exit')
    await Promise.race([once(child, 'message'), exit.then(() => { throw new Error('child exited before ready') })])
    return { child, exit }
  }

  const workers = await Promise.all(Array.from({ length: 8 }, (_, i) => startWorker(i)))
  for (const { child } of workers) child.send('go')
  for (const { exit } of workers) assert.deepEqual(await exit, [0, null])

  assert.deepEqual(fs.readdirSync(dir), ['shared.json'])
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(typeof parsed.worker, 'number')
  assert.equal(typeof parsed.step, 'number')
})
