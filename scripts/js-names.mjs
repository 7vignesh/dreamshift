#!/usr/bin/env node
// Name check for plain JavaScript (part of `pnpm typecheck`): runs tsc's checker over the JS projects
// electron/tsconfig.json and kit/tsconfig.json and fails on the errors a JS file can really break on at run time,
// a name or an imported member that does not exist (a function renamed in one place and still called by its old
// name). Type mismatches in untyped JS are left out: they are tsc guessing, not bugs.
//
// The JS is checked as Node runs it. kit/ has hand-written `.d.mts`/`.d.cts` files next to some modules that
// describe only what the service imports, and tsc reads those instead of the module itself; its commands
// (kit/bin/dreamshift) are ES modules without a file extension, which no tsconfig `include` matches. So a top-level
// project folder with either is checked in a temporary copy: no declarations, each such command also as
// `<name>.mjs`; everything next to the folder (server/, node_modules/) is linked in, so imports outside it resolve
// as before.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSC = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const DECLARATION = /\.d\.[mc]?ts$/;

// Cannot find name (2304, 2552 with a suggestion, 2582-2584 with a lib hint), used before its declaration
// (2448, 2449), declared twice (2300, 2451), shorthand property with no value (18004), no such module (2307), no
// such exported member (2305, 2724, 2459 declared but not exported, 2460 exported under another name), no default
// export (1192, 2613, 2614).
export const NAME_ERRORS = new Set([2304, 2552, 2582, 2583, 2584, 2448, 2449, 2300, 2451, 18004, 2307, 2305, 2724, 2459, 2460, 1192, 2613, 2614]);
// tsc could not check at all: an error with no file (a missing tsconfig, no input files) or one in the tsconfig
// itself (an unknown option).
const NOT_CHECKED = /^(\S*tsconfig[^(]*\.json\(\d+,\d+\): )?error TS\d+:/m;

// The name errors of tsc's output in files of the folder `dir` (tsc also reports on files it follows imports into).
export function nameErrors(output, dir) {
  return output.split('\n').filter((line) => {
    const code = /\): error TS(\d+):/.exec(line)?.[1];
    return code !== undefined && NAME_ERRORS.has(Number(code)) && line.startsWith(`${dir}/`);
  });
}

// Node commands without a file extension (`#!/usr/bin/env node` with import/export: ES modules), relative to `dir`.
function commands(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => {
    if (path.extname(f) || f.split(path.sep).includes('node_modules')) return false;
    const file = path.join(dir, f);
    if (!fs.statSync(file).isFile()) return false;
    const src = fs.readFileSync(file, 'utf8');
    return /^#!.*\bnode\b/.test(src) && /^(import|export) /m.test(src);
  });
}

function needsCopy(dir) {
  return fs.readdirSync(dir, { recursive: true }).some((f) => DECLARATION.test(String(f)) && !String(f).split(path.sep).includes('node_modules')) || commands(dir).length > 0;
}

// A copy of `parent` where `dir` comes without declaration files and with its commands also as `<name>.mjs`; every
// other entry is a link.
function mirror(parent, dir) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'js-names-'));
  for (const name of fs.readdirSync(parent)) {
    const from = path.join(parent, name);
    const to = path.join(tmp, name);
    if (name === dir) {
      fs.cpSync(from, to, { recursive: true, filter: (f) => !DECLARATION.test(f) });
      for (const f of commands(from)) fs.copyFileSync(path.join(from, f), path.join(to, `${f}.mjs`));
    } else if (fs.statSync(from).isDirectory()) fs.symlinkSync(from, to, 'junction');
    else fs.copyFileSync(from, to);
  }
  return tmp;
}

export function check(project) {
  const config = path.resolve(ROOT, project);
  const parent = path.dirname(path.dirname(config));
  const dir = path.basename(path.dirname(config));
  if (!fs.existsSync(config)) throw new Error(`js-names: no ${project}`);
  const cwd = needsCopy(path.dirname(config)) ? mirror(parent, dir) : parent;
  try {
    const run = spawnSync(TSC, ['-p', path.join(dir, path.basename(config)), '--pretty', 'false'], { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
    if (run.error) throw run.error;
    const output = `${run.stdout}\n${run.stderr}`;
    // tsc exits 1 or 2 with errors found; anything else (killed, crashed, not found), or an error that means it
    // checked nothing, must not pass as "no undefined names".
    if (run.signal || ![0, 1, 2].includes(run.status) || (run.status !== 0 && !/error TS\d+:/.test(output)) || NOT_CHECKED.test(output)) {
      throw new Error(`js-names: tsc did not check ${project} (exit ${run.status ?? run.signal}):\n${output.trim()}`);
    }
    return nameErrors(output, dir).map((line) => line.replace(/^(\S+?)\.mjs\(/, (m, file) => (fs.existsSync(path.join(parent, file)) && !fs.existsSync(path.join(parent, `${file}.mjs`)) ? `${file}(` : m)));
  } finally {
    if (cwd !== parent) fs.rmSync(cwd, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const projects = process.argv.slice(2);
  let bad = 0;
  for (const project of projects.length ? projects : ['electron/tsconfig.json', 'kit/tsconfig.json']) {
    const found = check(project);
    for (const line of found) console.error(line);
    bad += found.length;
  }
  if (bad) {
    console.error(`js-names: ${bad} undefined name${bad === 1 ? '' : 's'}`);
    process.exit(1);
  }
}
