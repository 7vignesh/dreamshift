import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Its own data folder, never the real ~/.taskdesk (a session's TASKDESK_DATA included): set before store.ts loads,
// so every import of it below is dynamic.
process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-media-'));
const { DATA_DIR } = await import('./store.ts');
const { homeMediaRoots, mediaServable, mediaProblem } = await import('./routes/media.ts');
assert.equal(DATA_DIR, process.env.TASKDESK_DATA);

test('card media in a person\'s home: both folders the tools name are served (walkthroughs and ~/.taskdesk/uploads)', () => {
  // With the system's separator (path.join): \ on Windows, where the test runs too.
  const roots = homeMediaRoots('/home/td-alice').map((r) => r.split(path.sep).join('/'));
  assert.deepEqual(roots, ['/home/td-alice/ui-walkthroughs', '/home/td-alice/.taskdesk/uploads']);
});

test('a card shows only media files in the media folders; another folder is refused (no broken image on the card)', () => {
  fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });
  const ok = path.join(DATA_DIR, 'uploads', 'shot.png');
  const txt = path.join(DATA_DIR, 'uploads', 'notes.txt');
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'td-elsewhere-')), 'shot.png');
  for (const f of [ok, txt, outside]) fs.writeFileSync(f, 'x');
  try {
    assert.equal(mediaServable(ok), true);
    assert.equal(mediaServable(txt), false);
    assert.equal(mediaServable(outside), false);
    assert.equal(mediaServable(path.join(DATA_DIR, 'uploads', 'missing.png')), false);
  } finally {
    // TASKDESK_DATA may be a real data folder (a shell that has it set): leave nothing behind there.
    for (const f of [ok, txt, outside]) fs.rmSync(f, { force: true });
  }
});

test('a media file the service may not read is "unreadable", so the card tool asks for chmod instead of a broken image', () => {
  fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });
  const f = path.join(DATA_DIR, 'uploads', 'locked.png');
  fs.rmSync(f, { force: true });
  fs.writeFileSync(f, 'x');
  try {
    assert.equal(mediaProblem(f), null);
    fs.chmodSync(f, 0o000);
    // root reads every file: the check only means something for a normal user. Windows has no such mode: chmod there
    // only sets the read-only flag, and the file stays readable.
    if (process.getuid?.() !== 0 && process.platform !== 'win32') assert.equal(mediaProblem(f), 'unreadable');
    assert.equal(mediaProblem(path.join(DATA_DIR, 'uploads', 'missing.png')), 'invalid');
  } finally {
    // A locked file left behind made the next run fail (EACCES on writeFileSync).
    fs.rmSync(f, { force: true });
  }
});
