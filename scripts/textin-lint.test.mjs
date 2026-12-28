import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lintRepo, lintText } from './textin-lint.mjs'

const rules = (file, text) => lintText(file, text).map((x) => `${x.rule}:${x.line}`)

test('script-literal: a CJK sign in a character class outside textin and urlfind', () => {
  const ts = [
    "const a = /[，。、]/u",
    "const b = /[.\\u3002]+$/",
    "const c = new RegExp('[^\\\\s\\u{ff0c}]')",
    "const d = /[.]/ // a comment with 。 in [brackets]",
    "/** 。 in [a doc comment] */",
    "const e = '「quoted」 [label]'",
    "const f = /\\[x\\]。/",
    "const g = /[，]/ // textin-lint: allow a test fixture",
    "const h = /(?![\\x00-\\x7f])\\p{P}/u",
    "const i = /[\\t \\u00A0\\u3000\\uFEFF]+/",
  ].join('\n')
  assert.deepEqual(rules('server/x.ts', ts), ['script-literal:1', 'script-literal:2', 'script-literal:3'])
  assert.deepEqual(rules('web/textin.ts', ts), [])
  assert.deepEqual(rules('web/urlfind.ts', ts), [])
  assert.deepEqual(rules('web/x.test.ts', ts), [])
  assert.deepEqual(rules('android/app/src/main/java/dev/taskdesk/mobile/X.kt', 'val re = Regex("[、。]")'), ['script-literal:1'])
  assert.deepEqual(rules('android/app/src/main/java/dev/taskdesk/mobile/TextIn.kt', 'val re = Regex("[、。]")'), [])
  assert.deepEqual(rules('ios/Dreamshift/X.swift', 'let re = try NSRegularExpression(pattern: "[\\\\uFF0C]")'), ['script-literal:1'])
})

test('the repository has no findings', () => {
  assert.deepEqual(lintRepo(), [])
})
