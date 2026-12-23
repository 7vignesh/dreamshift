// One connector tool with a schema that OpenAI and Gemini refuse (an array without `items`) failed every turn of
// Dreamshift's own loop: the API refuses the whole request, also for "hello".
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-loopschema-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_OWN_LOOP = '1';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

// A connector with one tool, over stdio.
const connector = path.join(dir, 'crm.mjs');
fs.writeFileSync(connector, `
import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'crm', version: '1' } }
    : method === 'tools/list' ? { tools: [{ name: 'search', description: 'Search', inputSchema: { type: 'object', properties: { values: { type: 'array' } } } }] } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`);
fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers: { crm: { type: 'stdio', command: process.execPath, args: [connector] } } }));

/** The connector tool's parameters in the last request to the model. */
let sent: { properties?: { values?: unknown } } | undefined;
const model = http.createServer((q, res) => {
  let body = '';
  q.on('data', (d) => (body += d));
  q.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (!q.url?.includes('chat/completions')) return void res.end('{}');
    const { tools = [] } = JSON.parse(body) as { tools?: { function: { name: string; parameters: typeof sent } }[] };
    sent = tools.find((t) => t.function.name === 'mcp__crm__search')?.function.parameters ?? sent;
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  });
});
await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
after(() => void model.close());

const store = await import('./store.ts');
const providers = await import('./providers.ts');
const { isRunning, send } = await import('./runner.ts');
const { closeProxies } = await import('./mcpproxy.ts');
after(closeProxies);

test('own loop: an array without items in a connector\'s tool gets them before the model sees it', async () => {
  const p = providers.addProvider({ kind: 'lmstudio', name: 'Loop', baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}`, models: ['mock'] });
  const { id } = store.createTask({ prompt: 'hello', cwd: dir, model: 'mock', provider: p.id });
  await send(id, 'hello', 'wait', 'person');
  await until('the turn ends', () => !isRunning(id) && store.getTask(id)?.status === 'input');
  assert.deepEqual(sent?.properties?.values, { type: 'array', items: {} });
});
