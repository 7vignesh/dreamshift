// The sign-in log: rows per day and per person, the summary, and that no token ever reaches the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-authevents-'));
const { recordAuthEvent, recordSignIn, readAuthEvents, summarizeAuthEvents, redactAuthText, KEEP_DAYS } = await import('./authevents.ts');

/** 10:00 UTC, `days` days ago: the log keeps only the last KEEP_DAYS days. */
const daysAgo = (days: number) => Date.parse(`${new Date(Date.now() - days * 864e5).toISOString().slice(0, 10)}T10:00:00Z`);

test('recordAuthEvent + readAuthEvents: by time and by person, summary per provider', () => {
  const t0 = daysAgo(5);
  recordAuthEvent({ at: t0, provider: 'codex', account: 'codex-2', person: 'tim', kind: 'signed_out', task: 'a', concurrent: 2 });
  recordAuthEvent({ at: t0 + 60e3, provider: 'antigravity', account: 'antigravity', person: 'tim', kind: 'signed_out' });
  recordAuthEvent({ at: t0 + 864e5, provider: 'claude', account: 'acc1', person: null, kind: 'renewed', detail: { force: false } });
  assert.equal(readAuthEvents(t0 - 1, t0 + 2 * 864e5, null).length, 3);
  assert.equal(readAuthEvents(t0 - 1, t0 + 2 * 864e5, 'tim').length, 2);
  assert.equal(readAuthEvents(t0 + 864e5 - 1, t0 + 2 * 864e5, null).length, 1, 'since cuts the older day');
  assert.deepEqual(summarizeAuthEvents(readAuthEvents(t0 - 1, t0 + 2 * 864e5, null)), {
    codex: { signed_out: 1 },
    antigravity: { signed_out: 1 },
    claude: { renewed: 1 },
  });
});

test('recordSignIn: a signed_in row with how it came in, counted in the summary', () => {
  const before = Date.now();
  const e = recordSignIn('codex', 'codex-3', 'kim', 'browser', { extra: 1 });
  assert.equal(e.kind, 'signed_in');
  assert.deepEqual(e.detail, { how: 'browser', extra: 1 });
  const rows = readAuthEvents(before - 1, Date.now() + 1, 'kim').filter((r) => r.account === 'codex-3');
  assert.deepEqual(rows.map((r) => [r.provider, r.kind, r.detail?.how]), [['codex', 'signed_in', 'browser']]);
  assert.deepEqual(summarizeAuthEvents(rows), { codex: { signed_in: 1 } });
});

test('redactAuthText: tokens, JWTs, Google tokens and long opaque strings never pass', () => {
  const jwt = `eyJhbGciOiJSUzI1NiJ9.${'a'.repeat(40)}.${'b'.repeat(30)}`;
  const cases = [
    `Claude refused (401): sk-ant-oat01-${'x'.repeat(60)}`,
    `bad token ${jwt} here`,
    `refresh_token=1//0g${'y'.repeat(50)}`,
    `{"access_token":"ya29.${'z'.repeat(80)}"}`,
    `opaque ${'Q'.repeat(64)} end`,
    `Authorization: Bearer ${'x'.repeat(36)}`,
    `key AIzaSy${'a'.repeat(33)}`,
    `api_key=${'y'.repeat(30)}`,
    `{\\"refresh_token\\":\\"rt_${'z'.repeat(43)}\\"}`,
    `ghp_${'Q'.repeat(36)}`,
    `mixed a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6`,
  ];
  for (const c of cases) {
    const out = redactAuthText(c);
    assert.ok(!/x{20}|a{20}|y{20}|z{20}|Q{20}|a1b2c3d4e5f6a1b2/.test(out), `leaked: ${out}`);
  }
  assert.equal(redactAuthText('Not logged in'), 'Not logged in');
  assert.ok(redactAuthText('e'.repeat(1000)).length <= 300);
});

test('recordAuthEvent: reason and string details are redacted in the file', () => {
  const at = daysAgo(4);
  recordAuthEvent({ at, provider: 'claude', account: 'acc2', person: 'bob', kind: 'renew_failed', reason: `refused sk-ant-ort01-${'s'.repeat(50)}`, detail: { note: `code=${'c'.repeat(40)}`, status: 400 } });
  const file = fs.readFileSync(path.join(process.env.TASKDESK_DATA!, 'auth', `${new Date(at).toISOString().slice(0, 10)}.jsonl`), 'utf8');
  assert.ok(!file.includes('s'.repeat(20)) && !file.includes('c'.repeat(20)), file);
  const [row] = readAuthEvents(at - 1, at + 1, 'bob');
  assert.equal(row.detail?.status, 400);
});

test('the log keeps KEEP_DAYS days: older files go on the next write, and a read never goes further back', () => {
  const dir = path.join(process.env.TASKDESK_DATA!, 'auth');
  const old = new Date(Date.now() - (KEEP_DAYS + 2) * 864e5).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dir, `${old}.jsonl`), `${JSON.stringify({ at: Date.parse(`${old}T10:00:00Z`), provider: 'codex', account: 'c', person: 'x', kind: 'signed_out' })}\n`);
  assert.equal(readAuthEvents(0, Date.now(), 'x').length, 0, 'not read beyond KEEP_DAYS');
  // The prune ran once today already (earlier tests wrote): it runs again only on a new day, so call it through a fresh module.
  return import(`./authevents.ts?fresh=${Date.now()}`).then((m) => {
    m.recordAuthEvent({ provider: 'codex', account: 'c', person: 'x', kind: 'renewed' });
    assert.ok(!fs.existsSync(path.join(dir, `${old}.jsonl`)), 'old file removed');
  });
});

test('redactAuthText keeps a long reason whole at its 300-character limit', () => {
  const head = `${'ab '.repeat(99)}cd`;
  const out = redactAuthText(head + '\u{1F600}tail');
  assert.equal(out, head);
  assert.ok(!/[\uD800-\uDBFF]$/.test(out));
});
