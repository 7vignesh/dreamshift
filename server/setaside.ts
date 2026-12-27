// A data file that does not read (cut off, a hand edit, a disk error) must not be saved over with an empty list: the
// next save would wipe what the person had. It moves to `<file>.broken-<time>`, where they or an admin can repair it,
// and the module starts empty. A missing file is no error: nothing moves and it returns null. Tests: setaside.test.ts.
import fs from 'node:fs';
import path from 'node:path';

export function setAside(file: string, err: unknown): string | null {
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
  const to = `${file}.broken-${Date.now()}`;
  fs.renameSync(file, to);
  // A parse error's message quotes the file (some hold sealed tokens): only its kind goes to the log.
  const why = err instanceof SyntaxError ? err.name : (err as Error).message;
  console.error(`[taskdesk] ${path.basename(file)} does not read (${why}); kept as ${to}`);
  return to;
}
