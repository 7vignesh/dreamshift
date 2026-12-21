// Errors of the web app: cut to what helps, repeats and floods dropped, one line per report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-clienterr-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

const { cleanReport, ErrorGate, recordClientError, errorsDir } = await import('./clienterrors.ts');

test('cleanReport: needs a message, keeps only the path, cuts long text', () => {
  assert.equal(cleanReport({ message: '  ' }), null);
  const r = cleanReport({ kind: 'weird', message: 'x'.repeat(900), where: 'https://host.example.com/a/b?task=1#x', stack: 's' })!;
  assert.equal(r.kind, 'error');
  assert.equal(r.message.length, 500);
  assert.equal(r.where, '/a/b');
  assert.equal(cleanReport({ kind: 'rejection', message: 'm' })!.kind, 'rejection');
});

test('ErrorGate: the same message once per 10 min, at most 60 an hour per person', () => {
  const g = new ErrorGate();
  const t = 1_000_000_000;
  assert.equal(g.allow('a', 'boom', t), true);
  assert.equal(g.allow('a', 'boom', t + 60_000), false);
  assert.equal(g.allow('b', 'boom', t + 60_000), true);
  assert.equal(g.allow('a', 'boom', t + 11 * 60_000), true);
  const h = new ErrorGate();
  let kept = 0;
  for (let i = 0; i < 80; i++) if (h.allow('a', `m${i}`, t + i)) kept++;
  assert.equal(kept, 60);
});

test('recordClientError writes one line per kept report', () => {
  const now = Date.UTC(2026, 11, 5, 12);
  assert.equal(recordClientError('td-alice', { message: 'TypeError: x is undefined', where: '/' }, undefined, now), true);
  assert.equal(recordClientError('td-alice', { message: 'TypeError: x is undefined' }, undefined, now + 1000), false);
  assert.equal(recordClientError('td-alice', { message: '' }, undefined, now), false);
  const lines = fs.readFileSync(path.join(errorsDir(), 'client-2026-12-05.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { at: now, person: 'td-alice', kind: 'error', message: 'TypeError: x is undefined', where: '/' });
});

test('cleanReport keeps a long message, stack or where whole at its limit', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const r = cleanReport({ message: `${'a'.repeat(499)}\u{1F600}tail`, stack: `${'s'.repeat(3999)}\u{1F600}tail`, where: `/${'w'.repeat(298)}\u{1F600}` })!;
  assert.equal(r.message, 'a'.repeat(499));
  assert.equal(r.stack, 's'.repeat(3999));
  assert.ok(!lone.test(r.where ?? ''), JSON.stringify(r.where));
});
