import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { relayStatus } from './relaystatus.ts';

// A data folder of its own, set before the share module reads it (the default one holds the person's real shares).
process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-relaystatus-'));
const { createShare, proxyShare } = await import('./meshshare.ts');

test('relayStatus keeps valid codes and maps the rest to 502', () => {
  assert.equal(relayStatus(200), 200);
  assert.equal(relayStatus(100), 100);
  assert.equal(relayStatus(599), 599);
  assert.equal(relayStatus(99), 502);
  assert.equal(relayStatus(0), 502);
  assert.equal(relayStatus(600), 502);
  assert.equal(relayStatus(undefined), 502);
});

test('proxyShare answers 502 for an upstream with a sub-100 status line', async () => {
  const upstream = net.createServer((s) => {
    s.on('data', () => s.end('HTTP/1.1 099 x\r\ncontent-length: 0\r\n\r\n'));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const share = createShare({ port: (upstream.address() as { port: number }).port, label: 'Bad', owner: 'alice' });
  const front = http.createServer((req, res) => proxyShare(req, res, share, '/', '', { prefix: false }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  try {
    const status = await new Promise<number>((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port: (front.address() as { port: number }).port, path: '/' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on('error', reject);
    });
    assert.equal(status, 502);
  } finally {
    front.close();
    upstream.close();
  }
});
