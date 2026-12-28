#!/usr/bin/env node
// The one script the phone apps load into their hidden web view for "Create my server" (TAS-291,
// electron/phoneloader.js): the desktop app's own files as text, then the loader. Written into the iOS and Android apps
// (`--write`); `pnpm test` fails when a copy is not what this makes (scripts/phonesetup-bundle.test.mjs), so a change
// to these files reaches the phones (and TestFlight) in the same PR.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FILES = ['phonesetup.cjs', 'cloudcreate.cjs', 'createflow.cjs', 'createdlist.cjs', 'setupwatch.cjs', 'setupclaim.cjs', 'clip.cjs'];
export const COPIES = ['ios/Dreamshift/phonesetup.bundle.js', 'android/app/src/main/assets/phonesetup.bundle.js'];

export function bundle() {
  const files = Object.fromEntries(FILES.map((f) => [f, fs.readFileSync(path.join(root, 'electron', f), 'utf8')]));
  const head = '// Made by scripts/phonesetup-bundle.mjs --write from electron/ (do not edit here).\n';
  return `${head}(function (root) { root.DreamshiftPhone = root.DreamshiftPhone || {}; root.DreamshiftPhone.files = ${JSON.stringify(files)}; })(typeof window !== 'undefined' ? window : globalThis);\n${fs.readFileSync(path.join(root, 'electron/phoneloader.js'), 'utf8')}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = bundle();
  if (process.argv.includes('--write')) {
    for (const c of COPIES) {
      fs.mkdirSync(path.dirname(path.join(root, c)), { recursive: true });
      fs.writeFileSync(path.join(root, c), out);
    }
    console.log(`wrote ${COPIES.join(', ')}`);
  } else process.stdout.write(out);
}
