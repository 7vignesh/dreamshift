import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomic, writeAtomicAsync } from './writeatomic.ts';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'td-writeatomic-'));

test('writeAtomic replaces the file whole, with the mode for a new file and its folder made', { skip: process.platform === 'win32' }, () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sub', 'a.json');
  writeAtomic(file, 'one', { mode: 0o600, dirMode: 0o750 });
  writeAtomic(file, Buffer.from('two'), { mode: 0o600 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['a.json'], 'no temporary file stays beside it');
});

test('a write that fails leaves the file as it was and no temporary file', () => {
  const dir = tmpDir();
  const target = path.join(dir, 'taken');
  fs.mkdirSync(path.join(target, 'inside'), { recursive: true }); // a folder that is not empty: the move fails
  assert.throws(() => writeAtomic(target, 'x'));
  assert.deepEqual(fs.readdirSync(dir), ['taken']);
});

test('writeAtomicAsync: the last of several writes wins and nothing is left over', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'b.txt');
  await Promise.all(['1', '2', '3'].map((t) => writeAtomicAsync(file, t)));
  assert.match(fs.readFileSync(file, 'utf8'), /^[123]$/);
  await writeAtomicAsync(file, 'last');
  assert.equal(fs.readFileSync(file, 'utf8'), 'last');
  assert.deepEqual(fs.readdirSync(dir), ['b.txt']);
  await assert.rejects(writeAtomicAsync(path.join(dir, 'missing', 'c.txt'), 'x'));
  assert.deepEqual(fs.readdirSync(dir), ['b.txt']);
});
