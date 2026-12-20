import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromeTime, hide, hiddenOf, readHistory, suggestFor } from './browserhistory.ts';

const toChrome = (ms: number) => (ms + 11_644_473_600_000) * 1000;

async function fakeProfile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-hist-test-'));
  const dir = path.join(root, 'profiles', 'tim');
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(path.join(dir, 'Default', 'History'));
  // Chrome's own table (the columns we read).
  d.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER)');
  const add = d.prepare('INSERT INTO urls (url, title, visit_count, typed_count, last_visit_time, hidden) VALUES (?, ?, ?, ?, ?, ?)');
  const now = Date.now();
  add.run('https://github.com/dreamshiftdev/dreamshift', 'taskdesk on GitHub', 5, 3, toChrome(now - 1000), 0);
  add.run('https://docs.example.com/guide', 'Guide', 1, 0, toChrome(now - 86_400_000 * 40), 0);
  add.run('https://hidden.example.com/', 'Hidden by Chrome', 9, 9, toChrome(now), 1);
  add.run('chrome://settings/', 'Settings', 9, 9, toChrome(now), 0);
  d.close();
  return { root, dir };
}

test("Chrome's history: real pages only, with Chrome's times turned into ours", async () => {
  const { root, dir } = await fakeProfile();
  const list = await readHistory(dir);
  assert.deepEqual(list.map((e) => e.url), ['https://github.com/dreamshiftdev/dreamshift', 'https://docs.example.com/guide']);
  assert.equal(list[0].typed, 3);
  assert.ok(Math.abs(list[0].last - (Date.now() - 1000)) < 5000);
  assert.equal(chromeTime(toChrome(1234) / 1000), 1234);
  assert.ok(!fs.readdirSync(os.tmpdir()).some((f) => f.startsWith('td-hist-') && fs.existsSync(path.join(os.tmpdir(), f, 'History'))), 'the copy is removed');
  fs.rmSync(root, { recursive: true, force: true });
});

test('suggestions rank the history and leave out removed pages', async () => {
  const { root, dir } = await fakeProfile();
  assert.deepEqual((await suggestFor(root, 'tim', dir, 'git')).map((e) => e.url), ['https://github.com/', 'https://github.com/dreamshiftdev/dreamshift']);
  assert.deepEqual(await suggestFor(root, 'tim', dir, '   '), []);
  hide(root, 'tim', 'https://github.com/');
  assert.deepEqual((await suggestFor(root, 'tim', dir, 'git', 1)).map((e) => e.url), ['https://github.com/dreamshiftdev/dreamshift']);
  hide(root, 'tim', 'https://docs.example.com/guide#x');
  hide(root, 'tim', 'javascript:alert(1)');
  assert.deepEqual([...hiddenOf(root, 'tim')], ['https://github.com/', 'https://docs.example.com/guide']);
  assert.deepEqual(await suggestFor(root, 'tim', dir, 'guide'), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a profile without history has no suggestions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-hist-none-'));
  assert.deepEqual(await readHistory(path.join(root, 'nope')), []);
  fs.rmSync(root, { recursive: true, force: true });
});
