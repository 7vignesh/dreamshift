import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TASKDESK_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), 'td-devices-'));
const { cleanDevice, mergeSeen, noteDevice, seenDevices, resetSeenForTests, thisComputerChannel, FRESH } = await import('./devices.ts');

test('cleanDevice: known kinds only, short strings, trunk reads edge, one possible channel is the channel', () => {
  assert.equal(cleanDevice({ kind: 'toaster', id: 'x' }), null);
  assert.equal(cleanDevice({ kind: 'iphone' }), null);
  assert.deepEqual(cleanDevice({ kind: 'desktop', id: 'd1', name: 'Desktop app on PC', version: '0.4.0', build: '210', channel: 'trunk' }, 5), { id: 'd1', kind: 'desktop', name: 'Desktop app on PC', version: '0.4.0', build: 210, channel: 'edge', at: 5 });
  assert.deepEqual(cleanDevice({ kind: 'iphone', id: 'ios', build: 2000, channels: ['stable', 'stable', 'nope'] }, 5), { id: 'ios', kind: 'iphone', name: 'ios', build: 2000, channel: 'stable', at: 5 });
  assert.deepEqual(cleanDevice({ kind: 'android', id: 'a', build: -1, version: 'x y', channels: ['stable', 'beta'] }, 5), { id: 'a', kind: 'android', name: 'a', channels: ['stable', 'beta'], at: 5 });
  assert.equal(cleanDevice({ kind: 'computer', id: 'm', commit: 'not-a-sha' })?.commit, undefined);
});

test('mergeSeen: replaces the same device, newest first, drops the stale', () => {
  const now = FRESH * 2;
  const old = { id: 'gone', kind: 'iphone' as const, name: 'x', at: 0 };
  const a = { id: 'a', kind: 'desktop' as const, name: 'A', version: '0.3.0', at: now - 10 };
  const a2 = { ...a, version: '0.4.0', at: now };
  assert.deepEqual(mergeSeen([a, old], a2, now), [a2]);
});

test('mergeSeen: a phone with its own id replaces its older build row', () => {
  const old = { id: 'android', kind: 'android' as const, name: 'Android phone', build: 150, at: 1 };
  const other = { id: 'ios', kind: 'iphone' as const, name: 'iPhone', at: 1 };
  const now = { id: 'android-pixel', kind: 'android' as const, name: 'Pixel', build: 160, at: 2 };
  assert.deepEqual(mergeSeen([old, other], now, 3), [now, other]);
});

test('noteDevice / seenDevices: per person', () => {
  resetSeenForTests();
  noteDevice('alice', { kind: 'android', id: 'android', name: 'Pixel', build: 9 }, 100);
  noteDevice('bob', { kind: 'iphone', id: 'ios', build: 1 }, 100);
  assert.deepEqual(seenDevices('alice', 200).map((d) => d.name), ['Pixel']);
  assert.deepEqual(seenDevices(null, 200), []);
});

// Only on a computer: a server reads its own channel (serverupdate.ts) and never runs as a desktop app's service.
test('thisComputerChannel: the channel file; the desktop app\'s own service without one follows its app, never edge (#5762)', { skip: process.env.TASKDESK_MODE === 'server' }, () => {
  resetSeenForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-chan-'));
  const file = path.join(dir, 'update-channel');
  const before = process.env.TASKDESK_DESKTOP;
  try {
    delete process.env.TASKDESK_DESKTOP;
    // A checkout run by hand: no file, follows the trunk.
    assert.equal(thisComputerChannel(null, file), 'edge');
    process.env.TASKDESK_DESKTOP = '0.6.366';
    // The desktop app's service before its app reported: still edge (nothing better known).
    assert.equal(thisComputerChannel(null, file), 'edge');
    noteDevice(null, { kind: 'desktop', id: 'd1', name: 'Desktop app on Linux computer', version: '0.6.2', build: 366, channel: 'beta' });
    assert.equal(thisComputerChannel(null, file), 'beta');
    // The file wins once the app's update check wrote it.
    fs.writeFileSync(file, 'stable\n');
    assert.equal(thisComputerChannel(null, file), 'stable');
    // Another person's desktop app is not this computer's.
    fs.rmSync(file);
    assert.equal(thisComputerChannel('ann', file), 'edge');
  } finally {
    if (before === undefined) delete process.env.TASKDESK_DESKTOP;
    else process.env.TASKDESK_DESKTOP = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanDevice keeps a long device id or name whole at its limit', () => {
  const d = cleanDevice({ kind: 'iphone', id: `${'i'.repeat(79)}\u{1F600}tail`, name: `${'n'.repeat(79)}\u{1F600}tail` }, 5)!;
  assert.equal(d.id, 'i'.repeat(79));
  assert.equal(d.name, 'n'.repeat(79));
});
