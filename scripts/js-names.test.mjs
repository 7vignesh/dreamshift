import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dirname, 'js-names.mjs');

test('a name that is not defined fails the check; a type tsc only guesses or a partial .d.mts does not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'js-names-test-'));
  const dir = path.join(root, 'proj');
  fs.mkdirSync(dir);
  try {
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { allowJs: true, checkJs: true, noEmit: true, module: 'NodeNext', moduleResolution: 'NodeNext', types: [] }, include: ['*.cjs', '*.mjs'] }));
    fs.writeFileSync(path.join(dir, 'lib.cjs'), 'module.exports = { fromOurPage: (e) => !!e };\n');
    fs.writeFileSync(path.join(dir, 'guess.cjs'), 'function f(cb = () => {}) { cb(1); }\nf();\n');
    // Like kit/: the module has both exports, its hand-written declaration names only one.
    fs.writeFileSync(path.join(dir, 'util.mjs'), 'export const HOME = "/h";\nexport const KIT = "/k";\n');
    fs.writeFileSync(path.join(dir, 'util.d.mts'), 'export const HOME: string;\n');
    const run = (src) => {
      fs.writeFileSync(path.join(dir, 'main.mjs'), src);
      return spawnSync(process.execPath, [SCRIPT, path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    };
    fs.writeFileSync(path.join(dir, 'user.cjs'), "const { fromOurPage } = require('./lib.cjs');\nfromOurPage({});\n");
    const ok = run("import { KIT } from './util.mjs';\nconsole.log(KIT);\n");
    assert.equal(ok.status, 0, ok.stderr);
    const renamed = run("import { KIT } from './util.mjs';\nfromTaskdesk(KIT);\n");
    assert.equal(renamed.status, 1);
    assert.match(renamed.stderr, /proj\/main\.mjs\(2,1\): error TS2304: Cannot find name 'fromTaskdesk'/);
    assert.doesNotMatch(renamed.stderr, /guess\.cjs/);
    assert.match(run("import { CONFIG } from './util.mjs';\nconsole.log(CONFIG);\n").stderr, /TS2305: Module '"\.\/util\.mjs"' has no exported member 'CONFIG'/);
    fs.writeFileSync(path.join(dir, 'user.cjs'), "const { fromTaskdesk } = require('./lib.cjs');\n");
    assert.match(run('').stderr, /proj\/user\.cjs\(1,9\): error TS2305: Module '"\.\/lib\.cjs"' has no exported member 'fromTaskdesk'/);
    assert.equal(fs.existsSync(path.join(dir, 'util.d.mts')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
