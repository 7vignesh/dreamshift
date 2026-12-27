#!/usr/bin/env node
// Name check for plain JavaScript (part of `pnpm typecheck`): runs tsc's checker over a JS project (default
// electron/tsconfig.json) and fails on the errors a JS file can really break on at run time, a name or an
// imported member that does not exist (a function renamed in one place and still called by its old name).
// Type mismatches in untyped JS are left out: they are tsc guessing, not bugs.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Cannot find name (2304, 2552 with a suggestion, 2582-2584 with a lib hint), used before its declaration
// (2448, 2449), declared twice (2300, 2451), shorthand property with no value (18004), no such exported member
// (2305, 2724), no default export (1192, 2613, 2614).
export const NAME_ERRORS = new Set([2304, 2552, 2582, 2583, 2584, 2448, 2449, 2300, 2451, 18004, 2305, 2724, 1192, 2613, 2614]);

export function nameErrors(output) {
  return output.split('\n').filter((line) => {
    const code = /\): error TS(\d+):/.exec(line)?.[1];
    return code !== undefined && NAME_ERRORS.has(Number(code));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const projects = process.argv.slice(2);
  let bad = 0;
  for (const project of projects.length ? projects : ['electron/tsconfig.json']) {
    const tsc = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
    const run = spawnSync(tsc, ['-p', project, '--pretty', 'false'], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
    if (run.error) throw run.error;
    const found = nameErrors(`${run.stdout}\n${run.stderr}`);
    for (const line of found) console.error(line);
    bad += found.length;
  }
  if (bad) {
    console.error(`js-names: ${bad} undefined name${bad === 1 ? '' : 's'}`);
    process.exit(1);
  }
}
