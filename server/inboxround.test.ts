// The Inbox manager's round ends with its turn (runner.ts afterTurn): a turn that ends normally closes the round,
// with the manager on or off, so its conversations count as looked at and no longer say "Researching".
// Runs against a fake Claude Code that answers "ok" and ends its turn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-inboxround-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
process.env.TASKDESK_INBOX_SYNC = 'off';
process.env.TASKDESK_JUDGE_TIMEOUT_MS = '500';

const fake = path.join(dir, 'fake.mjs');
fs.writeFileSync(fake, `import readline from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n'); const sid = 's1';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [], models: [], account: {}, output_style: 'default', available_output_styles: [] } } });
  else if (m.type === 'control_request') out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
  else if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: sid, mcp_servers: [], tools: [], model: 'x', cwd: process.cwd(), permissionMode: 'bypassPermissions', apiKeySource: 'none', slash_commands: [], output_style: 'default', uuid: 'i1' });
    out({ ...m, session_id: sid, isReplay: true }); // read: Claude Code acknowledges the message
    out({ type: 'assistant', message: { id: 'm1', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: null, usage: {} }, parent_tool_use_id: null, session_id: sid, uuid: 'a' + Math.random() });
    out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'ok', session_id: sid, total_cost_usd: 0, usage: {}, uuid: 'r' + Math.random() });
    process.exit(0);
  }
});
process.stdin.on('end', () => process.exit(0));
`);
const sh = path.join(dir, 'claude');
fs.writeFileSync(sh, `#!/bin/bash\nexec '${process.execPath}' '${fake}' "$@"\n`, { mode: 0o755 });
process.env.TASKDESK_CLAUDE = sh;

const inbox = await import('./inbox.ts');
const { getEvents, getTask } = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

const agentCtx = { ...LOCAL_CTX, via: 'agent-task' };
const api = async (method: 'GET' | 'POST', p: string, body?: Record<string, unknown>, ctx = LOCAL_CTX) => {
  const r = await callApi(ctx, method, p, body);
  return { status: r.status, body: r.body as Record<string, any> };
};

for (const on of [true, false]) {
  test(`a manager turn that ends normally closes its round (manager ${on ? 'on' : 'off'})`, async () => {
    const src = (await api('POST', '/api/inbox/sources', { channel: 'email', account: `round-${on}@example.com` })).body.source;
    await api('POST', '/api/inbox/auto', { on });
    const t = (await api('POST', '/api/inbox/threads', { source: src.id, ext: `round-${on}`, messages: [{ id: `r-${on}`, from: 'Ann', at: Date.now(), text: 'Price for 12 months?' }] }, agentCtx)).body;
    const before = Date.now();
    // On: the next round takes it by itself. Off: Draft it for me hands it to the manager.
    if (on) await until('the round to take it', () => inbox.readInbox(null).managerBatch?.includes(t.id), 5000, { poll: 10 });
    else await api('POST', `/api/inbox/threads/${t.id}/research`);
    const manager = inbox.readInbox(null).manager!;
    await until('the manager to answer', () => getEvents(manager).some((e) => e.kind === 'assistant' && e.at >= before), 10_000);
    await until('the round to end with its turn', () => inbox.readInbox(null).managerBatch === undefined, 10_000);
    assert.equal(getTask(manager)?.pending, null, 'the turn ended normally');
    const after = inbox.findThread(null, t.id)!;
    assert.equal(after.researching, undefined);
    assert.ok((after.sortedAt ?? 0) >= before, 'counts as looked at');
  });
}
