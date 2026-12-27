import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { codexRewindPoint, compactCodexThread, compactRequest, forkCodexThread, lastCodexTurn, readCodexContext, revertCodexThread, stopAppServer } from './codexcontext.ts';

function appServer() {
  const script = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const reply = (value) => console.log(JSON.stringify(value));
    const usage = (threadId, totalTokens) => reply({
      method: 'thread/tokenUsage/updated',
      params: { threadId, tokenUsage: { last: { totalTokens }, modelContextWindow: 100 } },
    });
    lines.on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'thread/turns/list') {
        return reply({ id, result: { data: [{ id: 'previous', status: 'completed' }] } });
      }
      if (method === 'thread/revert') {
        return params.beforeTurnId === 'previous'
          ? reply({ id, result: { thread: { id: params.threadId } } })
          : reply({ id, error: { code: -32602 } });
      }
      if (method === 'thread/fork') {
        const forked = params.threadId === 'thread' && params.lastTurnId === 'previous';
        return reply({ id, result: { thread: { id: forked ? 'new-thread' : params.threadId } } });
      }
      if (id) reply({ id, result: {} });
      if (method === 'thread/resume') {
        usage('different-thread', 99);
        usage(params.threadId, 73);
      }
      if (method === 'thread/compact/start') {
        const { threadId } = params;
        reply({ method: 'turn/started', params: { threadId, turn: { id: 'compact' } } });
        usage(threadId, 14);
        reply({ method: 'turn/completed', params: { threadId, turn: { id: 'compact', status: 'completed' } } });
      }
    });
  `;
  return spawn(process.execPath, ['-e', script], { stdio: 'pipe' });
}

test('reads the saved context for the requested Codex thread', async () => {
  assert.deepEqual(await readCodexContext(appServer(), 'thread'), { used: 73, capacity: 100 });
});

test('waits for the compact turn and reports its context instead of the resumed context', async () => {
  assert.deepEqual(await compactCodexThread(appServer(), 'thread', new AbortController().signal), {
    usage: { used: 14, capacity: 100 },
  });
});

test('cancels a compact request without waiting for the engine', async () => {
  const controller = new AbortController();
  const result = compactCodexThread(appServer(), 'thread', controller.signal);
  controller.abort();
  assert.equal(await result, undefined);
});

test('uses the completed Codex turn as the inclusive native fork boundary', async () => {
  const turn = (await lastCodexTurn(appServer(), 'thread'))?.id;
  assert.equal(turn, 'previous');
  assert.equal(await forkCodexThread(appServer(), 'thread', turn), 'new-thread');
  assert.equal(await forkCodexThread(appServer(), 'thread', 'unknown'), undefined);
});

test('rewinds only when Codex confirms the native history replacement', async () => {
  assert.equal(await revertCodexThread(appServer(), 'thread', 'previous'), true);
  assert.equal(await revertCodexThread(appServer(), 'thread', 'unknown'), false);
});

test('/compact with or without instructions is a compaction; other text stays a message', () => {
  assert.deepEqual(compactRequest('/compact'), { instructions: '' });
  assert.deepEqual(compactRequest('/COMPACT'), { instructions: '' });
  assert.deepEqual(compactRequest('／ｃｏｍｐａｃｔ 保留决定'), { instructions: '保留决定' });
  assert.deepEqual(compactRequest('  /compact  '), { instructions: '' });
  assert.deepEqual(compactRequest('/compact keep the API decisions'), { instructions: 'keep the API decisions' });
  assert.deepEqual(compactRequest('/COMPACT keep the API decisions'), { instructions: 'keep the API decisions' });
  assert.deepEqual(compactRequest('/compact\nkeep the plan\nand the open PRs'), { instructions: 'keep the plan\nand the open PRs' });
  assert.equal(compactRequest('/compacting is slow'), null);
  assert.equal(compactRequest('please /compact'), null);
  assert.equal(compactRequest('/clear'), null);
});

/** An app server that keeps a thread of real turns and replaces its history on thread/revert, as Codex 0.174 does. */
function threadServer(turns: string[]) {
  const script = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const reply = (value) => console.log(JSON.stringify(value));
    let turns = ${JSON.stringify(turns)};
    lines.on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'thread/revert') {
        const at = turns.indexOf(params.beforeTurnId);
        if (at < 0) return reply({ id, error: { code: -32602 } });
        turns = turns.slice(0, at);
        return reply({ id, result: { thread: { id: params.threadId, turns } } });
      }
      if (id) reply({ id, result: {} });
    });
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'pipe' });
  return child;
}

async function revertAndCount(turns: string[], beforeTurnId: string) {
  const child = threadServer(turns);
  let left: string[] | undefined;
  child.stdout.on('data', (d: Buffer) => {
    for (const line of d.toString().split('\n')) {
      try {
        const m = JSON.parse(line);
        if (m.id === 3 && m.result) left = m.result.thread.turns;
      } catch { /* partial line */ }
    }
  });
  const ok = await revertCodexThread(child, 'thread', beforeTurnId);
  return { ok, left };
}

test('a rewind to the first message empties the thread; to the last message removes only its turn', async () => {
  const turns = ['t1', 't2', 't3'];
  // Each message's position is its own turn (runCodex records the turn after the message as turnId).
  const first = codexRewindPoint({ threadId: 'thread', turnId: 't1' }, 'thread');
  const last = codexRewindPoint({ threadId: 'thread', parentId: 't2', turnId: 't3' }, 'thread');
  assert.deepEqual(first, { threadId: 'thread', beforeTurnId: 't1' });
  assert.deepEqual(last, { threadId: 'thread', beforeTurnId: 't3' });
  assert.deepEqual(await revertAndCount(turns, first!.beforeTurnId), { ok: true, left: [] });
  assert.deepEqual(await revertAndCount(turns, last!.beforeTurnId), { ok: true, left: ['t1', 't2'] });
  assert.deepEqual(await revertAndCount(turns, 't2'), { ok: true, left: ['t1'] });
});

test('no rewind point without a recorded turn or on an older thread of the task', () => {
  assert.equal(codexRewindPoint(undefined, 'thread'), null);
  assert.equal(codexRewindPoint({ threadId: 'thread' }, 'thread'), null);
  assert.equal(codexRewindPoint({ threadId: 'old-thread', turnId: 't1' }, 'thread'), null);
  assert.equal(codexRewindPoint({ threadId: 'thread', turnId: 't1' }, null), null);
});

/** An app server that, like Codex 0.175+, holds the thread's writer lock from thread/resume until its process is gone,
 *  and takes a moment to stop (it writes the thread out first). */
function lockingServer(lock: string, stopMs: number) {
  const script = `
    const fs = require('node:fs');
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const reply = (value) => console.log(JSON.stringify(value));
    process.on('SIGTERM', () => setTimeout(() => { fs.rmSync(${JSON.stringify(lock)}, { force: true }); process.exit(0); }, ${stopMs}));
    lines.on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (method === 'thread/resume') fs.writeFileSync(${JSON.stringify(lock)}, String(process.pid), { flag: 'wx' });
      if (method === 'thread/turns/list') return reply({ id, result: { data: [{ id: 'previous', status: 'completed' }] } });
      if (id) reply({ id, result: {} });
      if (method === 'thread/resume') reply({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', tokenUsage: { last: { totalTokens: 5 }, modelContextWindow: 100 } } });
    });
  `;
  return spawn(process.execPath, ['-e', script], { stdio: 'pipe' });
}

test('a Codex thread lookup returns only once its app server is gone, so the next Codex process gets the thread', async () => {
  const lock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'td-codex-lock-')), 'thread.lock');
  try {
    const child = lockingServer(lock, 300);
    // runCodex looks up the last turn, then starts `codex exec resume` on the same thread at once.
    assert.equal((await lastCodexTurn(child, 'thread'))?.id, 'previous');
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'the app server has exited');
    assert.equal(fs.existsSync(lock), false, 'the thread is free for the turn');
    // The same for the context read after a turn.
    const again = lockingServer(lock, 300);
    assert.deepEqual(await readCodexContext(again, 'thread'), { used: 5, capacity: 100 });
    assert.equal(fs.existsSync(lock), false);
  } finally {
    fs.rmSync(path.dirname(lock), { recursive: true, force: true });
  }
});

test('an app server that ignores the stop is killed hard; one that never started is no wait', async () => {
  const stuck = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: 'pipe' });
  await new Promise((r) => stuck.stdout.once('data', r));
  const started = Date.now();
  await stopAppServer(stuck, 100);
  assert.equal(stuck.signalCode, 'SIGKILL');
  assert.ok(Date.now() - started < 1000, 'killed hard after the grace time');
  const missing = spawn(path.join(os.tmpdir(), 'td-no-such-codex'), [], { stdio: 'pipe' });
  missing.on('error', () => {});
  const t = Date.now();
  await stopAppServer(missing, 5000);
  assert.ok(Date.now() - t < 1000, 'no wait for a process that never ran');
});

test('a shared sign-in: compacting logs in with the owner\'s token first and answers Codex\'s token request', async () => {
  // Refuses the thread until the external login came; asks for a new token in the compact turn and ends it once answered.
  const script = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const reply = (value) => console.log(JSON.stringify(value));
    let token = null, experimental = false;
    lines.on('line', (line) => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { experimental = !!(m.params.capabilities && m.params.capabilities.experimentalApi); return reply({ id: m.id, result: {} }); }
      if (m.method === 'account/login/start') { token = experimental ? m.params.accessToken : null; return reply(token ? { id: m.id, result: {} } : { id: m.id, error: { code: -32600 } }); }
      if (m.method === 'thread/resume') return reply(token ? { id: m.id, result: {} } : { id: m.id, error: { code: -32001, message: 'not signed in' } });
      if (m.method === 'thread/compact/start') {
        reply({ id: m.id, result: {} });
        reply({ method: 'turn/started', params: { threadId: m.params.threadId, turn: { id: 'c' } } });
        return reply({ id: 'r1', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized' } });
      }
      if (m.id === 'r1' && m.result) {
        reply({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', tokenUsage: { last: { totalTokens: m.result.accessToken === 'new' ? 9 : 1 }, modelContextWindow: 100 } } });
        reply({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'c', status: 'completed' } } });
      }
    });
  `;
  const child = () => spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  const auth = { tokens: async () => ({ accessToken: 'old', chatgptAccountId: 'a', chatgptPlanType: null }), refresh: async () => ({ accessToken: 'new', chatgptAccountId: 'a', chatgptPlanType: null }) };
  assert.deepEqual(await compactCodexThread(child(), 'thread', new AbortController().signal, auth), { usage: { used: 9, capacity: 100 } });
  assert.equal(await compactCodexThread(child(), 'thread', new AbortController().signal), undefined, 'without the shared sign-in Codex cannot compact');
});
