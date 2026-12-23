import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CdpCaller } from './cdpmux.ts';
import { watchDownloads, type Download } from './browserdownloads.ts';

test('a download outlives its place in the list and finishes only once', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-downloads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cdp: CdpCaller = new CdpCaller(text => cdp.receive(JSON.stringify({ id: JSON.parse(text).id, result: {} })));
  let list: Download[] = [];
  let busy: string[] = [];
  let changes = 0;
  await watchDownloads({ cdp, dir, taskOf: frame => 'task-' + frame, onChange: (items, frames) => {
    busy = frames;
    assert.ok(items.length <= 20);
    list = items;
    changes++;
  } });
  const progress = (guid: string, state: string) => cdp.emit('event', 'Browser.downloadProgress', { guid, state, receivedBytes: 3, totalBytes: 3 });
  for (let i = 0; i < 41; i++) {
    cdp.emit('event', 'Browser.downloadWillBegin', { guid: 'file-' + i, frameId: String(i), suggestedFilename: 'report.txt' });
  }
  assert.equal(list.some(d => d.id === 'file-0'), false);
  fs.writeFileSync(path.join(dir, 'report.txt'), 'old');
  fs.writeFileSync(path.join(dir, 'file-0'), 'new');
  progress('file-0', 'completed');
  assert.equal(fs.existsSync(path.join(dir, 'file-0')), false);
  const done = list.find(d => d.id === 'file-0')!;
  assert.equal(done.state, 'done');
  assert.equal(done.task, 'task-0');
  assert.equal(done.name, 'report (2).txt');
  assert.equal(fs.readFileSync(done.path!, 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(dir, 'report.txt'), 'utf8'), 'old');
  progress('file-1', 'canceled');
  assert.equal(list.find(d => d.id === 'file-1')?.state, 'canceled');
  const count = changes;
  progress('file-0', 'completed');
  progress('file-0', 'canceled');
  progress('file-1', 'completed');
  assert.equal(changes, count);
  assert.equal(done.state, 'done');
  assert.equal(busy.length, 39);
  assert.ok(busy.includes('2') && !busy.includes('0') && !busy.includes('1'));
  for (let i = 2; i < 41; i++) progress('file-' + i, 'canceled');
  assert.deepEqual(busy, []);
  assert.equal(list.length, 20);
  assert.ok(list.every(d => d.state === 'canceled'));
});

test('a completion without a saved file is canceled and releases its frame', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-downloads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cdp: CdpCaller = new CdpCaller(text => cdp.receive(JSON.stringify({ id: JSON.parse(text).id, result: {} })));
  let list: Download[] = [];
  let busy: string[] = [];
  await watchDownloads({ cdp, dir, taskOf: () => undefined, onChange: (items, frames) => {
    list = items;
    busy = frames;
  } });
  const guid = 'missing';
  cdp.emit('event', 'Browser.downloadWillBegin', { guid, frameId: 'tab', suggestedFilename: 'report.txt' });
  assert.deepEqual(busy, ['tab']);
  cdp.emit('event', 'Browser.downloadProgress', { guid, state: 'completed', receivedBytes: 3, totalBytes: 3 });
  assert.equal(list[0]?.state, 'canceled');
  assert.equal(list[0]?.path, undefined);
  assert.deepEqual(busy, []);
});

test('a second logs.tar.gz keeps both extensions: logs (2).tar.gz', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-downloads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cdp: CdpCaller = new CdpCaller(text => cdp.receive(JSON.stringify({ id: JSON.parse(text).id, result: {} })));
  let list: Download[] = [];
  await watchDownloads({ cdp, dir, taskOf: () => undefined, onChange: items => (list = items) });
  for (const name of ['logs.tar.gz', 'logs.tar.gz', 'notes.gz', 'notes.gz']) {
    const guid = `file-${list.length}`;
    fs.writeFileSync(path.join(dir, guid), 'x');
    cdp.emit('event', 'Browser.downloadWillBegin', { guid, suggestedFilename: name });
    cdp.emit('event', 'Browser.downloadProgress', { guid, state: 'completed', receivedBytes: 1, totalBytes: 1 });
  }
  assert.deepEqual(list.map(d => d.name), ['logs.tar.gz', 'logs (2).tar.gz', 'notes.gz', 'notes (2).gz']);
});
