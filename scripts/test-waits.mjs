#!/usr/bin/env node
// test-waits: ratchet on fixed sleeps in tests (#1411, modeled on scripts/design-lint.mjs).
// Counts fixed waits (`await new Promise((r) => setTimeout(r, ...))`, local `sleep()`/`wait()` wrappers around
// setTimeout, and `timers/promises` `await setTimeout(...)`) per test file against scripts/test-waits-baseline.json.
// Fails when a file's count goes up (use `until(what, ok, ms)` from server/testuntil.ts instead) or when it goes down
// without updating the baseline (so the total only falls).
//
// An intentional wait (e.g. "nothing must happen within 300 ms") gets an `allow: <reason>` comment on its line or the
// line above and is not counted.
//
//   node scripts/test-waits.mjs            check against scripts/test-waits-baseline.json
//   node scripts/test-waits.mjs --update   write scripts/test-waits-baseline.json
//   node scripts/test-waits.mjs --list     print every counted wait with its file and line
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE = 'scripts/test-waits-baseline.json';

// The guard reads every test file: a pull request that changes one runs it (scripts/affected-tests.mjs).
// scans: **/*.test.ts **/*.test.mjs **/*.test.cjs
const TEST_DIRS = [
  { dir: 'server', re: /\.test\.ts$/ },
  { dir: 'server/auth', re: /\.test\.ts$/ },
  { dir: 'server/speech', re: /\.test\.ts$/ },
  { dir: 'web', re: /\.test\.ts$/ },
  { dir: 'web/ui', re: /\.test\.ts$/ },
  { dir: 'electron', re: /\.test\.cjs$/ },
  { dir: 'kit/test', re: /\.test\.mjs$/ },
  { dir: 'scripts', re: /\.test\.mjs$/ },
  { dir: 'push-relay', re: /\.test\.mjs$/ },
  { dir: 'setup-relay', re: /\.test\.mjs$/ },
  { dir: 'hosted', re: /\.test\.mjs$/ },
];

const ALLOW = /(?:\/\/|\/\*)\s*(?:test-waits:\s*)?allow:\s*\S/i;
const INLINE_SLEEP = /\bawait\s+new\s+Promise\s*\(\s*(?:\(?[a-zA-Z_$][\w$]*\)?\s*=>|function\s*\()\s*\{?\s*(?:return\s+)?setTimeout\s*\(/;
const SLEEP_HELPER_DEF = /\b(?:const|let|var)\s+(sleep|wait)\s*=\s*\([^)]*\)\s*=>\s*new\s+Promise\s*\([^\n]*setTimeout\b/;
const TIMERS_PROMISES = /from\s+['"](?:node:)?timers\/promises['"]|require\(\s*['"](?:node:)?timers\/promises['"]\s*\)/;
const LOCAL_UNTIL_DEF = /^\s*(?:export\s+)?(?:async\s+function\s+until\s*\(|const\s+until\s*=\s*async\s*\()/;

const allowed = (raw, i) => ALLOW.test(raw[i]) || (i > 0 && ALLOW.test(raw[i - 1]));

/** Strip comments while keeping line numbers intact. */
function stripComments(text) {
  let out = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  out = out
    .split('\n')
    .map((l) => l.replace(/(^|[^:"'`\\])\/\/.*$/, '$1'))
    .join('\n');
  return out;
}

/** Find fixed waits in one test file: [{ line, text }]. */
export function findWaits(text) {
  const raw = text.split('\n');
  const lines = stripComments(text).split('\n');
  const helpers = new Set();
  for (const l of lines) {
    const m = SLEEP_HELPER_DEF.exec(l);
    if (m) helpers.add(m[1]);
  }
  const helperRe = helpers.size ? new RegExp(`\\bawait\\s+(?:${[...helpers].join('|')})\\s*\\(`) : null;
  const usesTimersPromises = TIMERS_PROMISES.test(text);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (allowed(raw, i)) continue;
    if (INLINE_SLEEP.test(l) || (helperRe && helperRe.test(l)) || (usesTimersPromises && /\bawait\s+setTimeout\s*\(/.test(l))) {
      out.push({ line: i + 1, text: raw[i].trim().slice(0, 160) });
    }
  }
  return out;
}

/** Find local async `until()` definitions that should use server/testuntil.ts instead. */
export function findLocalUntil(text) {
  const raw = text.split('\n');
  const lines = stripComments(text).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (allowed(raw, i)) continue;
    if (LOCAL_UNTIL_DEF.test(lines[i])) out.push({ line: i + 1, text: raw[i].trim().slice(0, 160) });
  }
  return out;
}

/** Every test file covered by `pnpm test`, repo-relative and sorted. */
export function listTestFiles(root = ROOT) {
  const out = [];
  for (const { dir, re } of TEST_DIRS) {
    const full = path.join(root, dir);
    if (!fs.existsSync(full)) continue;
    for (const e of fs.readdirSync(full, { withFileTypes: true })) {
      if (e.isFile() && re.test(e.name)) out.push(`${dir}/${e.name}`);
    }
  }
  return out.sort();
}

/** Scan all test files and return `{ counts, findings, localUntils }`. */
export function countAll(root = ROOT) {
  const counts = {};
  const findings = [];
  const localUntils = [];
  for (const file of listTestFiles(root)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const hits = findWaits(text);
    if (hits.length) {
      counts[file] = hits.length;
      for (const h of hits) findings.push({ file, ...h });
    }
    for (const u of findLocalUntil(text)) localUntils.push({ file, ...u });
  }
  return { counts, findings, localUntils };
}

/** Compare current counts against the baseline: what went up and what went down. */
export function compare(counts, baseline) {
  const up = [];
  const down = [];
  const files = new Set([...Object.keys(counts), ...Object.keys(baseline)]);
  for (const file of [...files].sort()) {
    const now = counts[file] ?? 0;
    const was = baseline[file] ?? 0;
    if (now > was) up.push({ file, was, now });
    else if (now < was) down.push({ file, was, now });
  }
  return { up, down };
}

const total = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

function main(argv) {
  const { counts, findings, localUntils } = countAll();
  const bpath = path.join(ROOT, BASELINE);
  if (argv.includes('--list')) {
    for (const x of findings) console.log(`${x.file}:${x.line}  ${x.text}`);
    console.log(`\n${findings.length} fixed wait(s) in ${Object.keys(counts).length} file(s)`);
    return 0;
  }
  if (argv.includes('--update')) {
    const sorted = Object.fromEntries(Object.keys(counts).sort().map((f) => [f, counts[f]]));
    fs.writeFileSync(bpath, JSON.stringify(sorted, null, 2) + '\n');
    console.log(`test-waits: baseline written, ${total(counts)} fixed wait(s) in ${Object.keys(counts).length} file(s).`);
    return 0;
  }
  const baseline = fs.existsSync(bpath) ? JSON.parse(fs.readFileSync(bpath, 'utf8')) : {};
  const { up, down } = compare(counts, baseline);
  if (localUntils.length) {
    console.error('test-waits: local until() helper found. Import `until` from server/testuntil.ts instead:\n');
    for (const u of localUntils) console.error(`  ${u.file}:${u.line}  ${u.text}`);
  }
  if (up.length) {
    console.error('test-waits: fixed waits increased. Use `until(what, ok, ms)` from server/testuntil.ts instead:\n');
    for (const u of up) {
      console.error(`  ${u.file}: ${u.was} → ${u.now}`);
      for (const x of findings.filter((f) => f.file === u.file)) console.error(`      ${x.line}: ${x.text}`);
    }
    console.error('\nFor an intentional wait (e.g. "nothing happens within 300 ms"), add `// allow: <reason>` on its line.');
  }
  if (down.length) {
    console.error(`test-waits: ${down.length} file(s) reduced fixed waits. Lock it in: node scripts/test-waits.mjs --update`);
    for (const d of down) console.error(`  ${d.file}: ${d.was} → ${d.now}`);
  }
  if (localUntils.length || up.length || down.length) return 1;
  console.log(`test-waits: ok (${total(counts)} fixed waits left in the baseline).`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
