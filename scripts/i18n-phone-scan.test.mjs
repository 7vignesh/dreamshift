import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { keysUsed } from './i18n-phone-scan.mjs'

test('keysUsed: an escaped backslash before n stays a backslash and an n', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'td-i18n-scan-')), 'a.swift')
  fs.writeFileSync(file, 'tr("a\\\\nb") + tr("c\\nd \\"e\\"")')
  assert.deepEqual(keysUsed('ios', [path.relative('.', file)]).map((k) => k.key), ['a\\nb', 'c\nd "e"'])
})

test('keysUsed: plural() hands both of its keys to tr()', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'td-i18n-scan-')), 'a.kt')
  fs.writeFileSync(file, 'Text(plural("1 login", "{n} logins", count("login"), "vault" to v))')
  assert.deepEqual(keysUsed('android', [path.relative('.', file)]).map((k) => k.key), ['1 login', '{n} logins'])
})
