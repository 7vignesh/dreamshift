// Writing a file whole: the data goes into a temporary file beside it, is flushed to disk and then moved over the file.
// A reader (or a service that stops halfway and starts again) sees the old or the new content, never an empty or a half
// file, as a plain writeFileSync leaves it between opening the file and the end of its data.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type WriteAtomicOptions = {
  /** The mode of a new file (the umask applies), e.g. 0o600 for what only the service may read. */
  mode?: number;
  /** Makes the folder first (recursive) with this mode. */
  dirMode?: number;
};

/** A name beside `file` that no other write uses at the same time (another call, another process). */
const tmpOf = (file: string) => `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;

/** Writes `data` to `file` whole. Throws when it could not; the file is then as it was and no temporary file stays. */
export function writeAtomic(file: string, data: string | Buffer, opts: WriteAtomicOptions = {}): void {
  if (opts.dirMode !== undefined) fs.mkdirSync(path.dirname(file), { recursive: true, mode: opts.dirMode });
  const tmp = tmpOf(file);
  try {
    const fd = fs.openSync(tmp, 'w', opts.mode);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** writeAtomic without blocking the service. */
export async function writeAtomicAsync(file: string, data: string | Buffer, opts: WriteAtomicOptions = {}): Promise<void> {
  if (opts.dirMode !== undefined) await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: opts.dirMode });
  const tmp = tmpOf(file);
  try {
    const fh = await fs.promises.open(tmp, 'w', opts.mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}
