// A new place's id comes from its name: names in any script get their own id, accents stay part of the word, and the
// same name is still refused as taken.
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-places-'));
const data = path.join(dir, 'data');
const file = path.join(data, 'places.json');
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
// A stand-in scp: `scp … host:/path to` copies the place's file, which lives under <dir>/remote.
const bin = path.join(dir, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'scp'), `#!/bin/sh\nfor a; do last2=$last; last=$a; done\ncp "${dir}/remote\${last2#*:}" "$last"\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => fs.rmSync(file, { force: true }));

const { fetchFiles, listPlaces, removePlace, savePlace } = await import('./places.ts');

const add = (name: string, n: number) => savePlace({ name, ssh: `user@192.0.2.${n}` });

test('names without Latin letters each get their own id', () => {
  const ids = ['Сервер', 'Офис', '東京', 'サーバー', 'Γραφείο', 'অফিস'].map((name, i) => add(name, i + 10).id);
  for (const id of ids) assert.match(id, /^place-[0-9a-f]{8}$/);
  assert.equal(new Set(ids).size, ids.length, ids.join(' '));
  assert.deepEqual(listPlaces().filter((p) => p.id !== 'mac').map((p) => p.name), ['Сервер', 'Офис', '東京', 'サーバー', 'Γραφείο', 'অফিস']);
});

test('the same name is still taken, in any script', () => {
  add('Сервер', 10);
  assert.throws(() => add('Сервер', 11), /already there/);
  add('Build box', 12);
  assert.throws(() => add('build box', 13), /already there/);
});

test('accents stay part of the word; plain names keep their id', () => {
  assert.equal(add('Büro Server', 10).id, 'buro-server');
  assert.equal(add('Straße 5', 11).id, 'strasse-5');
  assert.equal(add('Linux box (home)', 12).id, 'linux-box-home');
  assert.equal(add('A very long name for a build machine in the office', 13).id, 'a-very-long-name-for-a-build-m');
});

test('saving creates the places file, and adding and editing a second place preserve the first', () => {
  assert.equal(fs.existsSync(file), false);
  const first = add('First', 10);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(read(), [first]);

  const second = add('Second', 11);
  assert.deepEqual(read(), [first, second]);
  const edited = savePlace({ ...second, name: 'Edited second', ssh: 'user@192.0.2.12' });
  assert.equal(edited.id, second.id);
  assert.deepEqual(read(), [first, edited]);

  removePlace(edited.id);
  assert.deepEqual(read(), [first]);
});

test('removing a place from a missing file leaves it missing', () => {
  removePlace('missing');
  assert.equal(fs.existsSync(file), false);
});

test('duplicate SSH host and duplicate name on edit are rejected', () => {
  const first = savePlace({ name: 'Dev box', ssh: 'alice@192.0.2.50' });
  assert.throws(() => savePlace({ name: 'Dev box copy', ssh: 'ALICE@192.0.2.50' }), /already added as "Dev box"/);
  // Same host with a different home folder is allowed.
  const otherHome = savePlace({ name: 'Dev box alt', ssh: 'alice@192.0.2.50', home: '/srv/alt' });
  assert.equal(otherHome.home, '/srv/alt');
  // Editing a place to take another place's name (case-insensitive) is rejected.
  assert.throws(() => savePlace({ id: otherHome.id, name: 'dev box', ssh: 'alice@192.0.2.50', home: '/srv/alt' }), /already there/);
  // Editing a place in place with its own name and host succeeds.
  assert.equal(savePlace({ id: first.id, name: 'Dev box', ssh: 'alice@192.0.2.50' }).id, first.id);
});

test("a file from an SSH place is the place's, also when this computer has a file of that path", async () => {
  const f = path.join(dir, 'ui-walkthroughs', 'login', 'shot.png');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, 'old, this computer');
  fs.mkdirSync(path.dirname(path.join(dir, 'remote', f)), { recursive: true });
  fs.writeFileSync(path.join(dir, 'remote', f), 'new, the place');
  const [got] = await fetchFiles({ id: 'box', name: 'Build box', ssh: 'user@192.0.2.10' }, [f], 't1', null);
  assert.equal(fs.readFileSync(got, 'utf8'), 'new, the place');
});

test('a place name cut at 40 characters keeps whole characters', () => {
  const p = add(`${'a'.repeat(39)}\u{1F600}tail`, 20);
  assert.equal(p.name, 'a'.repeat(39));
  assert.ok(!/[\uD800-\uDBFF]$/.test(p.name));
});
