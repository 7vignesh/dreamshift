// A key whose spending limit is used up is a good key: OpenRouter answers 403 "Key limit exceeded", and the chat must
// not send the person to check the key.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-keylimit-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_OWN_LOOP = '1';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

/** The 403's body the API answers with now. */
let body = '';
const api = http.createServer((q, res) => {
  q.resume();
  q.on('end', () => void res.writeHead(403, { 'content-type': 'application/json' }).end(body));
});
await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));

const store = await import('./store.ts');
const providers = await import('./providers.ts');
const { isRunning, keyRefused, keyRefusedText, send } = await import('./runner.ts');
const { notABug } = await import('./bugreport.ts');
const p = providers.addProvider({ kind: 'lmstudio', name: 'My endpoint', baseUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, models: ['mock'] });

after(() => void api.close());

/** The error row of a chat whose model answers this 403. */
async function errorFor(answer: string): Promise<string> {
  body = answer;
  const { id } = store.createTask({ prompt: 'hello', cwd: dir, model: 'mock', provider: p.id });
  await send(id, 'hello', 'wait', 'person');
  await until('the turn ends', () => !isRunning(id) && store.getEvents(id).some((e) => e.kind === 'error'));
  return store.getEvents(id).filter((e) => e.kind === 'error').at(-1)!.text!;
}

test('own loop: a 403 for a used-up spending limit says so, another 403 still names the key', async () => {
  const spent = await errorFor('{"error":{"message":"Key limit exceeded (weekly limit).","code":403,"metadata":{"limit_source":"openrouter_key_limit"}}}');
  assert.equal(spent, 'My endpoint: a spending limit is used up (HTTP 403: Key limit exceeded (weekly limit)). Raise the limit or wait until it resets, then press Resume.');
  assert.ok(notABug(spent), 'no bug report offered');
  assert.match(await errorFor('{"error":{"message":"Key not allowed","code":403}}'), /^My endpoint refused the key \(.*Key not allowed.*\)\. Check the key in Settings › AI providers\.$/);
});

test('Claude Code: the same words of another provider', () => {
  assert.match(keyRefusedText('OpenRouter', 'API Error: 403 Key limit exceeded (total limit).'), /^OpenRouter: a spending limit is used up \(API Error: 403 Key limit exceeded \(total limit\)\)\. Raise/);
  const budget = 'API Error: 403 Org member budget limit exceeded (weekly limit). Contact your org admin.';
  assert.equal(keyRefused([budget, 'Claude Code process exited with code 1']), budget, 'not a crash to try again');
  assert.match(keyRefusedText('OpenRouter', budget), /spending limit is used up/);
  assert.equal(keyRefused(['I raised the budget limit exceeded by the 403 test.']), null, 'the agent writing about it');
  assert.equal(keyRefusedText('OpenRouter', 'API Error: 401 API key is invalid.'), 'OpenRouter refused the key (API Error: 401 API key is invalid). Check the key in Settings › AI providers.');
});
