import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dirname, 'js-names.mjs');

test('a name that is not defined fails the check; a type tsc only guesses does not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'js-names-'));
  try {
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { allowJs: true, checkJs: true, noEmit: true, module: 'NodeNext', moduleResolution: 'NodeNext', types: [] }, include: ['*.cjs'] }));
    fs.writeFileSync(path.join(dir, 'lib.cjs'), 'module.exports = { fromOurPage: (e) => !!e };\n');
    fs.writeFileSync(path.join(dir, 'guess.cjs'), "function f(cb = () => {}) { cb(1); }\nf();\n");
    const run = (src) => {
      fs.writeFileSync(path.join(dir, 'main.cjs'), src);
      return spawnSync(process.execPath, [SCRIPT, path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    };
    assert.equal(run("const { fromOurPage } = require('./lib.cjs');\nfromOurPage({});\n").status, 0);
    const renamed = run("const { fromOurPage } = require('./lib.cjs');\nfromTaskdesk({});\n");
    assert.equal(renamed.status, 1);
    assert.match(renamed.stderr, /main\.cjs\(2,1\): error TS2304: Cannot find name 'fromTaskdesk'/);
    assert.doesNotMatch(renamed.stderr, /guess\.cjs/);
    assert.match(run("const { fromTaskdesk } = require('./lib.cjs');\n").stderr, /TS2305/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
