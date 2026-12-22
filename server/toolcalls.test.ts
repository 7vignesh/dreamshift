// The orchestrator sees the taskdesk tools the agent called: the chat hides them, so without the list it sent the
// agent back to "call set_title" after it had (a live Claude engine test, 06.12.2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-toolcalls-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { dreamshiftTools } = await import('./tools.ts');
const { transcript } = await import('./runner.ts');
const { argsLine, noteToolCall, toolCallsOf, forgetToolCalls, clearToolCallsCache } = await import('./toolcalls.ts');

test('argsLine: one short line', () => {
  assert.equal(argsLine({ title: 'Hi' }), '{"title":"Hi"}');
  const long = argsLine({ text: 'x'.repeat(500) });
  assert.equal(long.length, 160);
  assert.ok(long.endsWith('…'));
  assert.equal(argsLine(undefined), '{}');
  // An emoji across the cut goes whole: half of it is a broken character.
  assert.equal(argsLine({ t: `${'x'.repeat(152)}😀😀` }), `{"t":"${'x'.repeat(152)}…`);
});

test('ask_user and report_done are not kept (their own events show them); the list is capped', () => {
  noteToolCall('t1', 'ask_user', {}, false);
  noteToolCall('t1', 'report_done', {}, false);
  assert.equal(toolCallsOf('t1').length, 0);
  for (let i = 0; i < 40; i++) noteToolCall('t1', 'set_title', { title: String(i) }, false, i);
  const all = toolCallsOf('t1');
  assert.equal(all.length, 30);
  assert.equal(all[0].args, '{"title":"10"}');
  assert.equal(toolCallsOf('t1', 35).length, 5);
  forgetToolCalls('t1');
  assert.equal(toolCallsOf('t1').length, 0);
});

test('a set_title call shows in the orchestrator transcript, in its place by time', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.addEvent(t.id, { kind: 'user', text: 'Set the title, then report done.', by: 'person', mode: 'continue' } as never);
  const setTitle = dreamshiftTools(t.id, () => ({ ask: null, done: null })).find((d) => d.name === 'set_title')!;
  const r = await setTitle.handler({ title: 'Engine test' });
  assert.ok(!r.isError);
  await new Promise((ok) => setTimeout(ok, 5));
  store.addEvent(t.id, { kind: 'done', summary: 'Done.', links: [], media: [] } as never);
  const lines = transcript(t.id).split('\n');
  const at = lines.findIndex((l) => l.startsWith('[agent tool] taskdesk set_title {"title":"Engine test"}'));
  assert.ok(at > 0, lines.join('\n'));
  assert.ok(lines[at + 1].startsWith('[agent reports done]'), 'before the done report');
});

test('tool calls persist durably across a service restart and scrub secrets', async () => {
  const t = store.createTask({ prompt: 'restart test', cwd: dir, model: 'opus' });
  const now = Date.now();
  store.addEvent(t.id, { kind: 'user', text: 'Run checks', by: 'person', mode: 'continue' } as never);
  noteToolCall(t.id, 'schedule', { cron: '0 9 * * *', token: 'super-secret-value', note: 'Bearer abcdef1234567890' }, false, now + 1);
  // Simulate service restart: drop in-memory cache without touching disk.
  clearToolCallsCache();
  const restored = toolCallsOf(t.id);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].name, 'schedule');
  assert.ok(!restored[0].args.includes('super-secret-value'), 'secret key scrubbed');
  assert.ok(!restored[0].args.includes('abcdef1234567890'), 'bearer token scrubbed');
  assert.ok(restored[0].args.includes('[hidden]'), 'redaction marker shown');
  const tr = transcript(t.id);
  assert.ok(tr.includes('[agent tool] taskdesk schedule'), 'restored tool call appears in transcript');
  // Deleting the task cleans up the persisted toolcalls file too.
  const file = path.join(dir, 'data', 'toolcalls', `${t.id}.jsonl`);
  assert.ok(fs.existsSync(file), 'toolcalls file written to disk');
  store.deleteTask(t.id);
  assert.ok(!fs.existsSync(file), 'toolcalls file removed on deleteTask');
});

test('argsLine scrubs OAuth-style keys and secrets at any nesting depth', () => {
  const access = argsLine({ access_token: 'abc123', refresh_token: 'def456', client_secret: 's3cr3t', 'x-api-key': 'k9', title: 'Keep me' });
  assert.ok(!access.includes('abc123'));
  assert.ok(!access.includes('def456'));
  assert.ok(!access.includes('s3cr3t'));
  assert.ok(!access.includes('k9'));
  assert.ok(access.includes('"title":"Keep me"'));
  const deep = argsLine({ a: { b: { c: { d: { e: { password: 'hunter2' } } } } }, t: 'x' });
  assert.ok(!deep.includes('hunter2'));
  assert.ok(deep.includes('"t":"x"'));
});

test('argsLine hides one-time-code secrets in login fields', () => {
  for (const otp of ['otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP', 'JBSWY3DPEHPK3PXP']) {
    const line = argsLine({ op: 'edit', fields: { title: 'GitHub', otp } });
    assert.ok(!line.includes('JBSWY3DPEHPK3PXP'), line);
    assert.match(line, /"otp":"\[hidden\]"/);
  }
});

test('argsLine hides camelCase secret keys and the value of a stored key', () => {
  const camel = argsLine({ maxTokens: 5, title: 'Keep', clientSecret: 'cs1', accessToken: 'at1', apiKey: 'ak1' });
  const more = argsLine({ privateKey: 'pk1', refreshToken: 'rt1', secretAccessKey: 'sk1' });
  for (const v of ['cs1', 'at1', 'ak1']) assert.ok(!camel.includes(v), camel);
  for (const v of ['pk1', 'rt1', 'sk1']) assert.ok(!more.includes(v), more);
  assert.ok(camel.includes('"maxTokens":5'), camel);
  assert.ok(camel.includes('"title":"Keep"'), camel);
  // POST /api/secrets/set takes { name, value }: the value is the key itself.
  for (const path of ['/api/secrets/set', '/api/secrets/set?x=1']) {
    const set = argsLine({ method: 'POST', path, body: { name: 'OPENAI', value: 'plain-key-123' } });
    assert.ok(!set.includes('plain-key-123'), set);
    assert.ok(set.includes('"name":"OPENAI"'), set);
  }
  // Only there: a value elsewhere stays.
  assert.ok(argsLine({ method: 'POST', path: '/api/settings', body: { name: 'x', value: 'shown' } }).includes('shown'));
  assert.ok(argsLine({ method: 'POST', path: '/api/secrets/settings', body: { value: 'shown' } }).includes('shown'));
});

test('tool calls written before the stricter rules are scrubbed when read back (and so in the handover)', () => {
  const t = store.createTask({ prompt: 'old file', cwd: dir, model: 'opus' });
  const file = path.join(dir, 'data', 'toolcalls', `${t.id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = [
    { at: 1, name: 'api', args: '{"method":"POST","path":"/api/secrets/set","body":{"name":"K","value":"plain-key-123"}}', failed: false },
    { at: 2, name: 'x', args: '{"clientSecret":"cs-old","title":"Keep"}', failed: false },
    { at: 3, name: 'api', args: '{"method":"POST","path":"/api/secrets/set","body":{"name":"K","value":"cut-shor', failed: false },
  ];
  fs.writeFileSync(file, `${old.map((o) => JSON.stringify(o)).join('\n')}\n`);
  clearToolCallsCache();
  const back = toolCallsOf(t.id).map((c) => c.args).join('\n');
  for (const v of ['plain-key-123', 'cs-old', 'cut-shor']) assert.ok(!back.includes(v), back);
  assert.ok(back.includes('"title":"Keep"'), back);
  assert.ok(!transcript(t.id).includes('plain-key-123'));
  store.deleteTask(t.id);
});
