import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { homeData } from './datahome.ts';
import { buildSiteReport, flushSiteReports, queueSiteReport, startSiteReports } from './sitereport.ts';
import { until } from './testuntil.ts';

test('the site reports file is in the home folder, also where HOME is not set (Windows)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sitehome-'));
  let hits = 0;
  const srv = http.createServer((_req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const was = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  // os.homedir() reads USERPROFILE on Windows, where HOME is normally not set, and HOME everywhere else
  if (process.platform === 'win32') {
    delete process.env.HOME;
    process.env.USERPROFILE = home;
  } else {
    process.env.HOME = home;
  }
  try {
    const env = { TASKDESK_SITE_REPORT_URL: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1/report` };
    assert.equal(queueSiteReport({ site: 'home.example', how: 'denied', exit: 'server' }, env), true);
    await until('site report flushed', () => hits === 1 && JSON.parse(fs.readFileSync(path.join(homeData(home), 'site-reports.json'), 'utf8')).queue.length === 0);
  } finally {
    srv.close();
    for (const [k, v] of Object.entries(was)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a report ticked while an earlier flush waits on the receiver is kept, not written over', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-siterace-'));
  // The second report's own flush goes to a closed port, so it fails at once and keeps the report for later.
  const env = { TASKDESK_DATA: data, TASKDESK_SITE_REPORT_URL: 'http://127.0.0.1:1/v1/report' };
  const file = path.join(data, 'site-reports.json');
  const queued = () => (JSON.parse(fs.readFileSync(file, 'utf8')).queue as { report: { site: string } }[]).map((q) => q.report.site);
  const key = 'a'.repeat(64);
  fs.writeFileSync(file, JSON.stringify({ key, queue: [{ report: buildSiteReport(key, { site: 'first.example', how: 'cloudflare', exit: 'server' }), at: Date.now(), tries: 0 }], days: {} }));
  try {
    // A slow receiver: while it answers the first report, the person ticks a second card.
    const sent = await flushSiteReports(env, async () => {
      assert.equal(queueSiteReport({ site: 'second.example', how: 'datadome', exit: 'server' }, env), true);
      await new Promise((r) => setTimeout(r, 500)); // allow: a slow receiver, so the second tick lands while the flush waits
      return { status: 200 };
    });
    assert.equal(sent, 1);
    assert.deepEqual(queued(), ['second.example']);
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('a report kept before a restart is sent once the server starts again', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-siterestart-'));
  const file = path.join(data, 'site-reports.json');
  const key = 'a'.repeat(64);
  fs.writeFileSync(file, JSON.stringify({ key, queue: [{ report: buildSiteReport(key, { site: 'kept.example', how: 'cloudflare', exit: 'server' }), at: Date.now() - 2 * 3600_000, tries: 1 }], days: {} }));
  let hits = 0;
  const srv = http.createServer((_req, res) => (hits++, res.writeHead(200).end()));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    startSiteReports({ TASKDESK_DATA: data, TASKDESK_SITE_REPORT_URL: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1/report` });
    await until('the kept report is sent', () => hits === 1 && JSON.parse(fs.readFileSync(file, 'utf8')).queue.length === 0);
  } finally {
    srv.close();
    fs.rmSync(data, { recursive: true, force: true });
  }
});
