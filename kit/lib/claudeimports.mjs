// The `@path` imports of a CLAUDE.md or AGENTS.md as Claude Code reads them, in one place for every reader: the
// doctor's token budget (lib/budget.mjs) and the agent loop's instructions (server/loopturn.ts). Pure but for the
// file checks in importTarget; no dependencies.
import fs from 'node:fs'
import path from 'node:path'

/**
 * Every `@path` import of a text with the line it is on (0-based) and whether that line is only this import: anywhere
 * in the text ("See @README.md for …", at the start or after a space; `\ ` escapes a space), none inside a code span or
 * a fenced code block (``` or ~~~), none in quotes (`@"x.md"`).
 */
export function importRefs(text) {
  const out = []
  let fence = null
  text.split('\n').forEach((line, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.slice(line.indexOf(f[1]) + f[1].length).trim()) fence = null
      return
    }
    if (f && (f[1][0] === '~' || !line.slice(f[0].length).includes('`'))) {
      fence = f[1]
      return
    }
    // Code spans become blanks of the same length, so an `@x` in backticks is no import.
    const masked = line.replace(/(`+)[\s\S]*?(?<!`)\1(?!`)/g, m => ' '.repeat(m.length))
    const raw = [...masked.matchAll(/(^|\s)@((?:\\ |[^\s\\])+)/g)].map(m => m[2])
    for (const r of raw) {
      if (/^["'`]/.test(r)) continue
      out.push({ ref: r.replace(/\\ /g, ' '), line: i, alone: raw.length === 1 && line.trim() === `@${r}` })
    }
  })
  return out
}

const isFile = f => !!fs.statSync(f, { throwIfNoEntry: false })?.isFile()

/**
 * The file an import of `from` names, or null when there is none: `~/` is the home folder, a relative path is from
 * `from`'s folder. "Read @README.md.": the sentence's own punctuation is no part of the path, unless a file has that name.
 */
export function importTarget(ref, from, home) {
  for (const r of new Set([ref, ref.replace(/[.,;:!?)\]]+$/, '')])) {
    if (!r) continue
    // path.join, not a string replace of '~' by the home: on Windows the home has backslashes, and the mixed path
    // broke the dedupe of files already imported (and read oddly in "Contents of ...").
    const p = r.startsWith('~/') ? path.join(home, r.slice(2)) : r
    const abs = path.isAbsolute(p) ? p : path.resolve(path.dirname(from), p)
    if (isFile(abs)) return abs
  }
  return null
}
