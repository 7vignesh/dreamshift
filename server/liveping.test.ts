// The window's own check of its live connection (server/index.ts, web/liveprobe.ts): `{"type":"ping","id":n}` on `/ws`
// gets `{"type":"pong","id":n}` at once, also in batch mode, and anything else a window sends is ignored.
// Runs server/index.ts in a child process with its own data folder (no service sockets).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { until } from './testuntil.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

test('a ping on the live connection gets its pong at once; other messages are ignored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-liveping-'));
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(dir, 'home'));
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ name: 'Alex', keepAwake: false, onboardedAt: 1 }));
  const port = await freePort();
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: path.join(dir, 'home'), TASKDESK_DATA: data, TASKDESK_PORT: String(port), TASKDESK_MOBILE: '0', TASKDESK_CLAUDE: '/usr/bin/false', TASKDESK_RETRO: 'off' };
  const child = spawn(process.execPath, ['server/index.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  try {
    await until('the service listens', () => log.includes(`127.0.0.1:${port}`), 10_000, { detail: () => log });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?batch=1`, { headers: { origin: `http://127.0.0.1:${port}` } });
    const frames: unknown[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(String(d))));
    await new Promise((r, j) => (ws.on('open', r), ws.on('error', j)));
    const pongs = () => frames.flatMap((f) => (Array.isArray(f) ? f : [f])).filter((m) => (m as { type?: string }).type === 'pong');
    const t0 = Date.now();
    ws.send(JSON.stringify({ type: 'ping', id: 7 }));
    await until('the pong', () => pongs().length, 3000, { poll: 5 });
    assert.deepEqual(pongs(), [{ type: 'pong', id: 7 }]);
    assert.ok(Date.now() - t0 < 1000, 'answered at once');
    // Junk, a too-long message and another type: no answer, the connection stays.
    ws.send('not json');
    ws.send(JSON.stringify({ type: 'ping', id: 8, pad: 'x'.repeat(200) }));
    ws.send(JSON.stringify({ type: 'hello' }));
    ws.send(JSON.stringify({ type: 'ping', id: 9 }));
    const t1 = Date.now();
    await until('the second pong', () => pongs().length >= 2, 3000, { poll: 5 });
    assert.deepEqual(pongs().map((p) => (p as { id: number }).id), [7, 9]);
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.close();
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => (child.exitCode !== null ? r(null) : child.once('exit', r)));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
