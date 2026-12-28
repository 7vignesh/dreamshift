#!/usr/bin/env node
// textin-lint: keeps the signs of Chinese, Japanese and Korean keyboards in one place (.claude/rules/cjk-input.md).
//
//   script-literal  a CJK sign (U+3001–303F, U+FF00–FFEF: 、。「」, full-width ，＠／, half-width ｶ) written into a
//               regex's character class outside the two files that own them (web/textin.ts and its ports TextIn.swift
//               and TextIn.kt, web/urlfind.ts): match a Unicode class instead (\p{P}, \p{Sentence_Terminal},
//               UNSPACED_SCRIPTS), or read a copy made plain (plainInput). The ideographic space U+3000 is not one:
//               it belongs in every list of the spaces JavaScript's \s matches
//
// A line with `textin-lint: allow <reason>` (on it or the line above) is skipped.
//
//   node scripts/textin-lint.mjs          print the findings, exit 1 when there are any
//
// scans: web/** server/** scripts/** ios/Dreamshift/** android/app/src/main/**
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALLOW = /textin-lint:\s*allow\s+\S/i

/** The files a rule reads, and the ones it leaves out (the place the rule lives, tests). */
export const RULES = {
  'script-literal': {
    files: /^(web|server|scripts)\/.*\.(tsx?|mjs)$|^ios\/Dreamshift\/.*\.swift$|^android\/app\/src\/main\/.*\.kt$/,
    skip: /^web\/(textin|urlfind)\.ts$|\/TextIn\.(swift|kt)$|^scripts\/textin-lint\.mjs$|\.test\.(tsx?|mjs)$/,
  },
}

/** A CJK sign as written in source: the character, or its escape (\u3001, \u{ff0c}, \x{3002}). */
const CJK_SIGN = /[\u3001-\u303f\uff00-\uffef]|\\u(?:300[1-9a-f]|30[1-3][0-9a-f]|ff[0-9a-f]{2})|\\(?:u|x)\{0*(?:300[1-9a-f]|30[1-3][0-9a-f]|ff[0-9a-f]{2})\}/giu

/** Whether a line has a CJK sign inside a character class: after a "[" that no "]" has closed yet (an escaped "\]" does
 *  not close it). */
function signInClass(line) {
  for (const m of line.matchAll(CJK_SIGN)) {
    let open = false
    for (let i = 0; i < m.index; i++) {
      if (line[i] === '\\') { i++; continue }
      if (line[i] === '[') open = true
      else if (line[i] === ']') open = false
    }
    if (open) return true
  }
  return false
}

// A line without its comments: a block comment on it and a `//` to its end (strings with `//` in them, like URLs,
// are kept).
const code = (line) => line.replace(/\/\*.*?\*\//g, '').replace(/(^|[^:"'`\\])\/\/.*$/, '$1')

/** The findings in one file's text: [{ rule, line }] (1-based lines). */
export function lintText(file, text) {
  const out = []
  const lines = text.split('\n')
  const allowed = (i) => ALLOW.test(lines[i]) || (i > 0 && ALLOW.test(lines[i - 1]))
  const on = (rule) => RULES[rule].files.test(file) && !RULES[rule].skip.test(file)
  lines.forEach((l, i) => {
    if (allowed(i) || /^\s*(\*|\/\*)/.test(l)) return
    if (on('script-literal') && signInClass(code(l))) out.push({ rule: 'script-literal', line: i + 1 })
  })
  return out
}

/** Every finding in the repository's tracked files: [{ file, rule, line }]. */
export function lintRepo(root = ROOT) {
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter((f) => Object.values(RULES).some((r) => r.files.test(f)))
  return files.flatMap((file) => {
    let text
    try { text = fs.readFileSync(path.join(root, file), 'utf8') } catch { return [] }
    return lintText(file, text).map((x) => ({ file, ...x }))
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = lintRepo()
  for (const f of found) console.log(`${f.file}:${f.line}  ${f.rule}`)
  if (found.length) {
    console.error(`textin-lint: ${found.length} finding(s); see .claude/rules/cjk-input.md`)
    process.exit(1)
  }
}
