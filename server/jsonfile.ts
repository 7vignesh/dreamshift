// Small JSON files of the service (settings of a person, channel state, the tour): written whole through a temporary
// file and renamed over, so a crash mid-write never leaves a cut-off file.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setAside } from './setaside.ts';

/** Writes `value` as JSON to `file` (owner-only, folder made as needed) through a temporary file. */
export function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The JSON in `file`, or `fallback` when it is missing or broken (a broken one is set aside, never written over). */
export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (e) {
    if (e instanceof SyntaxError) setAside(file, e);
    return fallback;
  }
}
