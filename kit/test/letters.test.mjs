import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accountName, asciiFold } from '../lib/letters.mjs'

test('asciiFold drops accents and spells letters NFKD keeps, case and other characters stay', () => {
  assert.equal(asciiFold('Müller Bot'), 'Muller Bot')
  assert.equal(asciiFold('Søren Łódź'), 'Soren Lodz')
  assert.equal(asciiFold('Straße'), 'Strasse')
  // A spelled letter with an accent on it (ǿ is ø with an acute) is spelled too.
  assert.equal(asciiFold('Bjǿrn Ǽsa'), 'Bjorn AEsa')
  assert.equal(asciiFold('東京 ok'), '東京 ok')
})

test('accountName: folded, lower case, dashes, at most 40, empty when nothing is left', () => {
  assert.equal(accountName(' Work Büro '), 'work-buro')
  assert.equal(accountName('Đorđe'), 'dorde')
  assert.equal(accountName('東京'), '')
  assert.equal(accountName('a'.repeat(50)).length, 40)
})
