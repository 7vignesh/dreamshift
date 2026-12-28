import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COPIES, bundle } from './phonesetup-bundle.mjs';

// The bundle is made from these files (FILES in phonesetup-bundle.mjs); their full paths here make a pull request that
// changes one of them run this test (scripts/affected-tests.mjs reads paths, not FILES), not only the merge queue:
// electron/phonesetup.cjs electron/cloudcreate.cjs electron/createflow.cjs electron/createdlist.cjs
// electron/setupwatch.cjs electron/setupclaim.cjs electron/clip.cjs
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the phone apps carry the current Create my server files (run: node scripts/phonesetup-bundle.mjs --write)', () => {
  const want = bundle();
  for (const c of COPIES) assert.equal(fs.readFileSync(path.join(root, c), 'utf8'), want, `${c} is out of date: node scripts/phonesetup-bundle.mjs --write`);
});

test('every bundled file is named above by its path, so a change to it selects this test', async () => {
  const { FILES } = await import('./phonesetup-bundle.mjs');
  const own = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const f of FILES) assert.ok(own.includes(`electron/${f}`), `name electron/${f} in this file`);
});
