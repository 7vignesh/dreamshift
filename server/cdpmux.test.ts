import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import type { Socket } from 'node:net';
import { until } from './testuntil.ts';
import { PipeTransport, SocketTransport } from './cdpmux.ts';

test('the Chrome pipe preserves UTF-8 across arbitrary byte boundaries and multiple frames', () => {
  const input = new PassThrough();
  const transport = new PipeTransport(new PassThrough(), input);
  const messages: string[] = [];
  transport.on('message', (s) => messages.push(s));
  for (const byte of Buffer.from('{"text":"€🦊"}')) input.write(Buffer.from([byte]));
  input.write(Buffer.from('\0\0{}\0'));
  assert.deepEqual(messages, ['{"text":"€🦊"}', '{}']);
});

test('bytes from the host handshake precede socket data even in the same turn', async () => {
  const socket = new PassThrough();
  const transport = new SocketTransport(socket as unknown as Socket, Buffer.from('first\0sec'));
  const messages: string[] = [];
  transport.on('message', (s) => messages.push(s));
  socket.write(Buffer.from('ond\0'));
  await Promise.resolve();
  assert.deepEqual(messages, ['first', 'second']);
});

test('the host socket can split a character across the handshake and the next read', async () => {
  const socket = new PassThrough();
  const data = Buffer.from('東京\0');
  const transport = new SocketTransport(socket as unknown as Socket, data.subarray(0, 1));
  const messages: string[] = [];
  transport.on('message', (s) => messages.push(s));
  await Promise.resolve();
  socket.write(data.subarray(1));
  assert.deepEqual(messages, ['東京']);
});

class FakeChrome {
  sent: { method: string; params?: Record<string, unknown> }[] = [];
  private listeners: ((s: string) => void)[] = [];
  on(ev: string, fn: (s: string) => void) {
    if (ev === 'message') this.listeners.push(fn);
    return this;
  }
  send(s: string) {
    const m = JSON.parse(s) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
    this.sent.push({ method: m.method, params: m.params });
    const result = m.method === 'Target.attachToBrowserTarget' ? { sessionId: 'browser-1' } : {};
    setImmediate(() => this.listeners.forEach((fn) => fn(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }))));
  }
  /** An event from Chrome (not an answer to a call). */
  receive(msg: unknown) {
    setImmediate(() => this.listeners.forEach((fn) => fn(JSON.stringify(msg))));
  }
}

test('an agent opens only web pages: file:, chrome:, devtools:, view-source: and data: never reach Chrome', async () => {
  const { CdpMux } = await import('./cdpmux.ts');
  const chrome = new FakeChrome();
  const mux = new CdpMux(chrome as unknown as ConstructorParameters<typeof CdpMux>[0]);
  const answers: { id: number; error?: { message: string } }[] = [];
  const agent = await mux.addClient('agent', (t) => answers.push(JSON.parse(t)));
  const own = await mux.addClient('internal', () => {});
  agent.sessions.add('s-1');
  mux.targets.set('s-1', 'tab-1');
  const bad = ['file:///srv/taskdesk/data/token', 'FILE:///etc/passwd', ' file:///etc/passwd', 'chrome://settings', 'devtools://devtools/bundled/inspector.html', 'view-source:file:///etc/passwd', 'data:text/html,<p>x</p>', 'javascript:alert(1)', 'chrome-extension://abc/x.html', 'filesystem:file:///x'];
  let id = 0;
  for (const url of bad) {
    mux.fromClient(agent, JSON.stringify({ id: ++id, method: 'Page.navigate', params: { url }, sessionId: 's-1' }));
    mux.fromClient(agent, JSON.stringify({ id: ++id, method: 'Target.createTarget', params: { url } }));
    mux.fromClient(agent, JSON.stringify({ id: ++id, method: 'Fetch.continueRequest', params: { requestId: 'r', url }, sessionId: 's-1' }));
  }
  const good = ['https://example.com/', 'http://localhost:5173/x', 'about:blank', ''];
  for (const url of good) {
    mux.fromClient(agent, JSON.stringify({ id: ++id, method: 'Page.navigate', params: { url }, sessionId: 's-1' }));
    mux.fromClient(agent, JSON.stringify({ id: ++id, method: 'Target.createTarget', params: { url } }));
  }
  mux.fromClient(agent, JSON.stringify({ id: ++id, method: 'Fetch.continueRequest', params: { requestId: 'r' }, sessionId: 's-1' }));
  const sentNow = () => chrome.sent.filter((s) => s.method !== 'Target.attachToBrowserTarget' && s.method !== 'Target.setDiscoverTargets');
  await until('the allowed calls reached Chrome and the refused ones were answered', () => sentNow().length >= good.length * 2 + 1 && answers.filter((a) => a.error).length >= bad.length * 3);
  const reached = sentNow().map((s) => String(s.params?.url ?? ''));
  for (const url of bad) assert.ok(!reached.includes(url), `${url} reached Chrome`);
  assert.equal(answers.filter((a) => a.error).length, bad.length * 3, 'each refused call is answered with an error');
  assert.equal(reached.length, good.length * 2 + 1, 'web pages and blank tabs still go through');
  // Dreamshift's own clients are not checked here (the address bar has navUrl).
  own.sessions.add('s-2');
  mux.fromClient(own, JSON.stringify({ id: 99, method: 'Page.navigate', params: { url: 'file:///x' }, sessionId: 's-2' }));
  await until("Dreamshift's own call reached Chrome", () => chrome.sent.some((s) => s.params?.url === 'file:///x'));
});

test('the agent text shown in the live view is cut without half an emoji', async () => {
  const { CdpMux } = await import('./cdpmux.ts');
  const chrome = new FakeChrome();
  const mux = new CdpMux(chrome as unknown as ConstructorParameters<typeof CdpMux>[0]);
  const agent = await mux.addClient('agent', () => {});
  agent.sessions.add('s-1');
  mux.targets.set('s-1', 'tab-1');
  const got: string[] = [];
  mux.on('agentInput', (e: { kind: string; text?: string }) => {
    if (e.kind === 'text' && e.text !== undefined) got.push(e.text);
  });
  mux.fromClient(agent, JSON.stringify({ id: 1, method: 'Input.insertText', params: { text: `${'a'.repeat(39)}📅tail` }, sessionId: 's-1' }));
  await until('the text went through', () => got.length === 1);
  assert.equal(got[0], 'a'.repeat(39));
});

test("an agent's auto-attach to an extension target is let to run before it is detached", async () => {
  const { CdpMux } = await import('./cdpmux.ts');
  const chrome = new FakeChrome();
  const mux = new CdpMux(chrome as unknown as ConstructorParameters<typeof CdpMux>[0]);
  const agent = await mux.addClient('agent', () => {});
  // Chrome tells the agent's auto-attach about the live video's service worker, held until a debugger lets it run.
  chrome.receive({ method: 'Target.attachedToTarget', params: { sessionId: 'sw-1', waitingForDebugger: true, targetInfo: { targetId: 't-sw', type: 'service_worker', url: 'chrome-extension://abc/sw.js' } }, sessionId: agent.browserSession });
  await until('the paused worker was let to run and then detached', () => chrome.sent.some((s) => s.method === 'Runtime.runIfWaitingForDebugger') && chrome.sent.some((s) => s.method === 'Target.detachFromTarget'));
  const run = chrome.sent.findIndex((s) => s.method === 'Runtime.runIfWaitingForDebugger');
  const detach = chrome.sent.findIndex((s) => s.method === 'Target.detachFromTarget');
  assert.ok(run >= 0 && detach > run, `run (${run}) must come before detach (${detach})`);
});
