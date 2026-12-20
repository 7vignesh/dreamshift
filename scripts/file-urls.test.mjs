// A file's own path comes from fileURLToPath(import.meta.url), never from the URL's .pathname: .pathname keeps the URL
// escapes, so a checkout in a folder with a space or an accent ("open issues", "José") gives paths with %20 or %C3%A9
// that do not exist. This keeps the pattern out of the code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// A pull request that changes a file in these folders runs this test (scripts/affected-tests.mjs).
// scans: server/** web/** kit/** scripts/** electron/** push-relay/** setup-relay/** hosted/**
const DIRS = ['server', 'web', 'kit', 'scripts', 'electron', 'push-relay', 'setup-relay', 'hosted']
const SKIP = new Set(['node_modules', 'dist', 'build', 'out'])
const CODE = /\.(ts|tsx|mjs|cjs|js)$/
const PATHNAME = /new URL\([^()]*import\.meta\.url\)\.pathname/

function* files(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP.has(e.name) && !e.name.startsWith('.')) yield* files(path.join(dir, e.name))
    } else if (CODE.test(e.name)) yield path.join(dir, e.name)
  }
}

test('no file path is taken from the .pathname of import.meta.url', () => {
  const found = []
  for (const d of DIRS) {
    if (!fs.existsSync(path.join(ROOT, d))) continue
    for (const f of files(path.join(ROOT, d))) {
      fs.readFileSync(f, 'utf8')
        .split('\n')
        .forEach((line, i) => PATHNAME.test(line) && found.push(`${path.relative(ROOT, f)}:${i + 1}`))
    }
  }
  assert.deepEqual(found, [], 'use fileURLToPath(import.meta.url) or fileURLToPath(new URL(…, import.meta.url))')
})

test('fileURLToPath undoes the escapes that .pathname keeps', { skip: process.platform === 'win32' }, () => {
  const url = new URL('file:///tmp/open%20issues/Jos%C3%A9/x.mjs')
  assert.equal(url.pathname, '/tmp/open%20issues/Jos%C3%A9/x.mjs')
  assert.equal(fileURLToPath(url), '/tmp/open issues/José/x.mjs')
})
