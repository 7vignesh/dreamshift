// The agent's text of the moment for a window that connects (issue #6237): `/ws` sends one `streams` message with the
// text every chat's agent is writing right now, so a reload or a reconnect shows what was written so far and nothing of
// a finished answer. A real multiplayer service (testservice.ts) whose entry also drives its store: the test streams
// text in it as runner.ts does (`delta`, `delta-clear`) and opens windows as Ann and Bob.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { until } from './testuntil.ts';
import { removeServiceDirs, req, startService, tempDir, type Service } from './testservice.ts';

type Msg = { type?: string; taskId?: string; text?: string; texts?: Record<string, string> };

let svc: Service;
let ctl = '';

before(async () => {
  const dir = tempDir('td-streams-');
  ctl = path.join(dir, 'ctl.sock');
  const entry = path.join(dir, 'entry.mjs');
  // The service, plus a small control socket into its own store (the same module instance index.ts uses).
  fs.writeFileSync(
    entry,
    `import http from 'node:http';
const root = process.cwd();
const store = await import(root + '/server/store.ts');
await import(root + '/server/index.ts');
http.createServer((rq, rs) => {
  let b = '';
  rq.on('data', (d) => (b += d)).on('end', async () => {
    const { op, args } = JSON.parse(b);
    let out = null;
    if (op === 'broadcast') store.broadcast(args);
    else if (op === 'create') out = store.createTask(args).id;
    else if (op === 'update') store.updateTask(args.id, args.patch);
    else if (op === 'delete') store.deleteTask(args.id);
    else if (op === 'stream')
      // Many small pieces, one per millisecond, while the test opens windows: like an agent that writes fast.
      await new Promise((done) => {
        let i = 0;
        const t = setInterval(() => {
          store.broadcast({ type: 'delta', taskId: args.taskId, text: 'p' + i + ' ' });
          if (++i >= args.n) clearInterval(t), done();
        }, 1);
      });
    rs.end(JSON.stringify({ out }));
  });
}).listen(process.env.TD_CTL_SOCK);
`,
  );
  svc = await startService('streams', true, { TD_CTL_SOCK: ctl }, undefined, entry);
  await until('the control socket', () => fs.existsSync(ctl), 10_000, { detail: () => svc.log() });
});
after(async () => {
  await svc?.stop();
  removeServiceDirs();
});

const call = async (op: string, args: unknown) => {
  const r = await req({ socketPath: ctl }, 'POST', '/', {}, { op, args });
  assert.equal(r.status, 200, r.body);
  return r.json().out;
};
const say = (taskId: string, text: string) => call('broadcast', { type: 'delta', taskId, text });
const clear = (taskId: string) => call('broadcast', { type: 'delta-clear', taskId });
/** A chat whose agent is at work (a turn runs: busy), owned by `owner`. */
const working = async (owner: string, extra: Record<string, unknown> = {}) => {
  const id = (await call('create', { prompt: 'p', cwd: path.join(svc.peopleHome, `td-${owner}`), model: 'm', owner, ...extra })) as string;
  await call('update', { id, patch: { busy: true, status: 'working' } });
  return id;
};

/** A window of the app as `who`; every live message in order (a batch is several). */
function open(who: string, batch = true) {
  return new Promise<{ got: Msg[]; ws: WebSocket }>((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${svc.sock}:/ws${batch ? '?batch=1' : ''}`, { headers: { 'x-forwarded-host': 'localhost', 'Tailscale-User-Login': `${who}@taskdesk.invalid` } });
    const got: Msg[] = [];
    ws.on('message', (d) => got.push(...[JSON.parse(String(d))].flat()));
    ws.on('open', () => resolve({ got, ws }));
    ws.on('error', reject);
  });
}
const snapshotOf = (got: Msg[]) => got.find((m) => m.type === 'streams');
const snapshot = async (w: { got: Msg[] }) => {
  await until('the streams message', () => snapshotOf(w.got), 3000, { detail: () => JSON.stringify(w.got.slice(0, 5)) });
  return snapshotOf(w.got)!.texts ?? {};
};

test('text written while no window was open reaches a window that opens later', async () => {
  const id = await working('ann');
  // No window is connected: index.ts's live handler stops at `if (!clients.size) return`. The text must still be kept.
  await say(id, 'hello ');
  await say(id, 'world');
  const w = await open('ann');
  try {
    assert.equal((await snapshot(w))[id], 'hello world');
    assert.equal(w.got[0]?.type, 'streams', 'the first message of the window');
  } finally {
    w.ws.close();
  }
  await clear(id);
});

test('the snapshot comes before any later piece, with and without batches: nothing lost, nothing twice', async () => {
  const id = await working('ann');
  await say(id, 'start ');
  const n = 300;
  // Windows open while the agent writes a piece every millisecond.
  const streaming = call('stream', { taskId: id, n });
  const windows = await Promise.all([open('ann'), open('ann', false), open('bob'), open('bob', false)]);
  await streaming;
  await clear(id);
  const full = 'start ' + Array.from({ length: n }, (_, i) => `p${i} `).join('');
  try {
    for (const [i, w] of windows.entries()) {
      await until(`window ${i} hears the end`, () => w.got.some((m) => m.type === 'delta-clear' && m.taskId === id), 3000);
      const at = w.got.findIndex((m) => m.type === 'streams');
      assert.ok(at >= 0, `window ${i}: a streams message`);
      assert.ok(!w.got.slice(0, at).some((m) => m.type === 'delta' && m.taskId === id), `window ${i}: no piece before the snapshot`);
      const end = w.got.findIndex((m) => m.type === 'delta-clear' && m.taskId === id);
      const before = (w.got[at].texts ?? {})[id] ?? '';
      const after = w.got.slice(at + 1, end).filter((m) => m.type === 'delta' && m.taskId === id).map((m) => m.text).join('');
      assert.ok(before.startsWith('start '), `window ${i}: the snapshot has the text written before it opened`);
      assert.equal(before + after, full, `window ${i}: snapshot + pieces = the whole text`);
    }
  } finally {
    for (const w of windows) w.ws.close();
  }
});

test("a messenger chat's text reaches only its owner, in the snapshot as live", async () => {
  const chat = await working('ann', { channel: 'whatsapp' });
  const shared = await working('bob');
  await say(chat, 'secret');
  await say(shared, 'team');
  const ann = await open('ann');
  const bob = await open('bob');
  try {
    const a = await snapshot(ann);
    const b = await snapshot(bob);
    assert.equal(a[chat], 'secret');
    assert.equal(b[chat], undefined, "not in Bob's snapshot");
    assert.equal(a[shared], 'team', 'a teammate reads an ordinary chat, live and in the snapshot');
    assert.equal(b[shared], 'team');
    // Live too (the same rule): Ann gets the next piece, Bob does not.
    await say(chat, ' more');
    await until('Ann hears the piece', () => ann.got.some((m) => m.type === 'delta' && m.taskId === chat));
    assert.ok(!bob.got.some((m) => m.taskId === chat), 'nothing of the chat reaches Bob');
  } finally {
    ann.ws.close();
    bob.ws.close();
  }
  await clear(chat);
  await clear(shared);
});

test('a finished or deleted chat is not in the snapshot', async () => {
  const done = await working('ann');
  const gone = await working('ann');
  const still = await working('ann');
  await say(done, 'answer');
  await say(gone, 'answer');
  await say(still, 'writing');
  // The text became a message, or the turn stopped or failed: runner.ts settleTurn sends delta-clear in every case.
  await clear(done);
  await call('delete', { id: gone });
  const w = await open('ann');
  try {
    const t = await snapshot(w);
    assert.deepEqual(Object.keys(t).filter((k) => [done, gone, still].includes(k)), [still]);
  } finally {
    w.ws.close();
  }
  await clear(still);
});

test('text over the cap is cut, never in the middle of an emoji', async () => {
  const id = await working('ann');
  const cap = 200_000;
  await say(id, 'a'.repeat(cap - 1));
  // The emoji is two UTF-16 units: only its first would fit. It is left out whole, and so is everything after the cap.
  await say(id, '😀 more');
  await say(id, 'later');
  const w = await open('ann');
  try {
    const text = (await snapshot(w))[id] ?? '';
    assert.equal(text.length, cap - 1);
    assert.ok(!/[\ud800-\udbff]$/.test(text), 'no half emoji at the end');
  } finally {
    w.ws.close();
  }
  await clear(id);
});
