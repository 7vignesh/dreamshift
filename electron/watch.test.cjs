// The watchers of the other saved servers (watch.cjs): the "needs you" rule against the shared view cases, what is new,
// the backoff, the words, and one watcher against a fake server (ETag, first read only remembers).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const W = require('./watch.cjs');

const NOW = 1_800_000_000_000;
const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'web', 'view.cases.json'), 'utf8'));
const taskOf = ({ remindIn, workflow, bot, ...t }) => ({
  ...t,
  ...(bot ? { bot: {} } : {}),
  remindAt: remindIn === undefined ? null : NOW + remindIn * 1000,
  workflow: workflow ? { jobs: [{ id: 'j' }] } : null,
});
for (const c of cases) test(`view: ${c.name}`, () => assert.equal(W.viewOf(taskOf(c.task), NOW) === 'input', c.view === 'input'));

test('needing: the badge rule (quiet care task, the person in a shared server)', () => {
  const tasks = [
    { id: 'a', status: 'input', busy: false, pending: 'ask', asking: true, owner: 'td-alice' },
    { id: 'b', status: 'input', busy: false, pending: 'done', owner: 'td-bob' },
    { id: 'c', status: 'input', busy: false, pending: 'done', quiet: true },
    { id: 'd', status: 'working', busy: true, pending: null },
    { id: 'e', status: 'input', busy: false, pending: 'error', owner: 'td-bob', bot: { manager: 'td-alice' } },
  ];
  assert.deepEqual(W.needing(tasks, null, NOW).map((t) => t.id), ['a', 'b', 'e']);
  assert.deepEqual(W.needing(tasks, 'td-alice', NOW).map((t) => t.id), ['a', 'e']);
  assert.deepEqual(W.needing('nope', null), []);
});

test('needing: a teammate’s chat offered to the person counts, like the server’s badge (web/view.ts viewFor)', () => {
  const offer = (o) => ({ to: 'td-alice', from: 'td-bob', at: 1, ...o });
  const tasks = [
    // Bob hands Alice a chat that works on, or one he has nothing to do in: it waits for Alice's Take it over.
    { id: 'a', status: 'working', busy: true, pending: null, owner: 'td-bob', ownerOffer: offer() },
    { id: 'b', status: 'input', busy: false, pending: 'reply', owner: 'td-bob', ownerOffer: offer() },
    // Taken already (it moves at the end of its turn), offered to someone else, or Alice's own: nothing new for her.
    { id: 'c', status: 'working', busy: true, pending: null, owner: 'td-bob', ownerOffer: offer({ taken: true }) },
    { id: 'd', status: 'working', busy: true, pending: null, owner: 'td-bob', ownerOffer: offer({ to: 'td-carol' }) },
    { id: 'e', status: 'working', busy: true, pending: null, owner: 'td-alice', ownerOffer: offer() },
  ];
  assert.deepEqual(W.needing(tasks, 'td-alice', NOW).map((t) => t.id), ['a', 'b']);
  assert.deepEqual(W.needing(tasks, 'td-bob', NOW).map((t) => t.id), ['b']);
  // A single-person server has no offers.
  assert.deepEqual(W.needing(tasks, null, NOW).map((t) => t.id), ['b']);
});

test('freshOf: the first read only remembers', () => {
  const one = W.freshOf(null, [{ id: 'a' }]);
  assert.deepEqual(one.fresh, []);
  const two = W.freshOf(one.ids, [{ id: 'a' }, { id: 'b' }]);
  assert.deepEqual(two.fresh.map((t) => t.id), ['b']);
});

test('nextDelay: a minute, doubled after failures, at most 15 minutes', () => {
  assert.equal(W.nextDelay(0), 60_000);
  assert.equal(W.nextDelay(1), 120_000);
  assert.equal(W.nextDelay(3), 480_000);
  assert.equal(W.nextDelay(9), 900_000);
});

test('notifyText: the server, the task and what it waits for', () => {
  assert.deepEqual(W.notifyText('Office', [{ id: 'a', title: 'Fix the build', pending: 'ask', asking: true }]), { title: 'Office: Fix the build', body: 'Has a question' });
  assert.deepEqual(W.notifyText('Office', [{ id: 'a', title: 'X', pending: 'done' }, { id: 'b' }, { id: 'c' }]).body, 'Is done (+2 more)');
});

test('watchPlan: every saved server but the current; this computer only beside a server and with its window closed', () => {
  const list = [{ id: 'local' }, { id: 'https://a.example.com' }, { id: 'net:192.0.2.10' }];
  assert.deepEqual(W.watchPlan(list, 'https://a.example.com').map((e) => e.id), ['net:192.0.2.10']);
  assert.deepEqual(W.watchPlan(list, 'https://a.example.com', { localRuns: true }).map((e) => e.id), ['local', 'net:192.0.2.10']);
});

test('pendingOpen and withTask: only for that server, fresh, and a plain id', () => {
  const at = NOW - 10_000;
  assert.equal(W.pendingOpen({ server: 's', task: 't1', at }, 's', NOW), 't1');
  assert.equal(W.pendingOpen({ server: 's', task: 't1', at }, 'other', NOW), null);
  assert.equal(W.pendingOpen({ server: 's', task: 't1', at: NOW - 600_000 }, 's', NOW), null);
  assert.equal(W.pendingOpen({ server: 's', task: '../x?y', at }, 's', NOW), null);
  assert.equal(W.withTask('https://a.example.com', 't1'), 'https://a.example.com/?task=t1');
  assert.equal(W.withTask('http://127.0.0.1:41234/?taskdesk-net=s', 't1'), 'http://127.0.0.1:41234/?taskdesk-net=s&task=t1');
  assert.equal(W.withTask('https://a.example.com', null), 'https://a.example.com');
});

test('createWatcher: reads with the headers, sends the ETag, reports counts and new tasks', async () => {
  const calls = [];
  let list = [{ id: 'a', title: 'A', status: 'input', busy: false, pending: 'done' }];
  const fetchImpl = async (u, o) => {
    calls.push([u, o.headers]);
    if (u.endsWith('/api/me')) return { ok: true, status: 200, json: async () => ({ person: null, multiplayer: false }) };
    if (o.headers['if-none-match'] === 'v2') return { ok: false, status: 304, headers: new Headers() };
    return { ok: true, status: 200, json: async () => list, headers: new Headers({ etag: list.length > 1 ? 'v2' : 'v1' }) };
  };
  const reads = [];
  const timers = [];
  const w = W.createWatcher({ base: 'https://a.example.com', headers: { 'X-Taskdesk-Net': 's' }, fetchImpl, onRead: (r) => reads.push(r), setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: () => {} });
  w.start();
  await timers.shift()();
  list = [...list, { id: 'b', title: 'B', status: 'input', busy: false, pending: 'ask', asking: true }];
  await timers.shift()();
  await timers.shift()();
  w.stop();
  assert.deepEqual(reads.map((r) => [r.count, r.fresh.map((t) => t.id)]), [[1, []], [2, ['b']], [2, []]]);
  assert.equal(calls[0][1]['X-Taskdesk-Net'], 's');
  assert.equal(calls[0][1]['x-taskdesk'], '1');
  assert.equal(calls.filter((c) => c[0].endsWith('/api/me')).length, 1);
  assert.equal(calls.at(-1)[1]['if-none-match'], 'v2');
});

test('createWatcher: the network says this computer was removed from that server: it stops and says so once', async () => {
  let removedNow = false;
  const gone = { ok: false, status: 502, headers: new Headers({ 'x-taskdesk-net-error': 'removed' }) };
  const fetchImpl = async (u) => {
    if (u.endsWith('/api/me')) return { ok: true, status: 200, json: async () => ({ person: null, multiplayer: false }) };
    if (removedNow) return gone;
    return { ok: true, status: 200, json: async () => [], headers: new Headers({ etag: 'v1' }) };
  };
  const timers = [];
  let removed = 0;
  const w = W.createWatcher({ base: 'http://127.0.0.1:1', fetchImpl, onRead: () => {}, onRemoved: () => removed++, setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: () => {} });
  w.start();
  await timers.shift()();
  assert.equal(removed, 0);
  removedNow = true;
  await timers.shift()();
  assert.equal(removed, 1);
  assert.equal(timers.length, 0, 'no next read');
  // A 502 of another kind (the server restarting, a broken path) is an ordinary failure.
  assert.equal(W.removedAnswer({ status: 502, headers: new Headers({ 'x-taskdesk-net-error': 'unreachable' }) }), false);
  assert.equal(W.removedAnswer({ status: 502, headers: new Headers() }), false);
  assert.equal(W.removedAnswer(null), false);
  assert.equal(W.removedAnswer(gone), true);
});

test('createWatcher: poke() during an in-flight read does not spawn duplicate poll loops', async () => {
  let nextTimerId = 1;
  const activeTimers = new Map();
  const setTimer = (fn, ms) => {
    const id = nextTimerId++;
    activeTimers.set(id, { fn, ms });
    return id;
  };
  const clearTimer = (id) => {
    activeTimers.delete(id);
  };

  let inFlightFetches = 0;
  let maxConcurrentFetches = 0;
  let taskFetches = 0;
  let resolveFirstTasks;
  let firstTasksEntered;
  const firstTasksReady = new Promise((r) => { firstTasksEntered = r; });

  const fetchImpl = async (u) => {
    inFlightFetches += 1;
    maxConcurrentFetches = Math.max(maxConcurrentFetches, inFlightFetches);
    try {
      if (u.endsWith('/api/me')) {
        return { ok: true, status: 200, json: async () => ({ person: null, multiplayer: false }) };
      }
      taskFetches += 1;
      if (taskFetches === 1) {
        firstTasksEntered();
        await new Promise((r) => { resolveFirstTasks = r; });
      }
      return { ok: true, status: 200, json: async () => [], headers: new Headers() };
    } finally {
      inFlightFetches -= 1;
    }
  };

  const reads = [];
  const w = W.createWatcher({ base: 'https://a.example.com', fetchImpl, onRead: (r) => reads.push(r), setTimer, clearTimer });
  w.start();
  assert.equal(activeTimers.size, 1);

  const [[firstId, firstTimer]] = [...activeTimers.entries()];
  activeTimers.delete(firstId);
  const tick1 = firstTimer.fn();

  await firstTasksReady;
  assert.equal(taskFetches, 1);
  assert.equal(inFlightFetches, 1);

  w.poke();
  w.poke();
  assert.equal(activeTimers.size, 0);
  assert.equal(taskFetches, 1);

  resolveFirstTasks();
  await tick1;

  assert.equal(reads.length, 1);
  assert.equal(activeTimers.size, 1);
  const [[secondId, secondTimer]] = [...activeTimers.entries()];
  assert.equal(secondTimer.ms, 1000);

  activeTimers.delete(secondId);
  await secondTimer.fn();

  assert.equal(reads.length, 2);
  assert.equal(maxConcurrentFetches, 1);
  assert.equal(activeTimers.size, 1);
  const [[, thirdTimer]] = [...activeTimers.entries()];
  assert.equal(thirdTimer.ms, 60_000);

  w.stop();
  assert.equal(activeTimers.size, 0);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
}

function watcherFixture(fetchImpl, publish = () => {}) {
  const timers = new Map();
  const reads = [];
  const logs = [];
  let next = 0;
  const w = W.createWatcher({
    base: 'https://a.example.com', fetchImpl,
    onRead: (r) => { reads.push(r); publish(r); },
    log: (line) => logs.push(line),
    setTimer: (fn, ms) => { const id = ++next; timers.set(id, { fn, ms }); return id; },
    clearTimer: (id) => timers.delete(id),
  });
  const tick = () => {
    assert.equal(timers.size, 1);
    const [[id, timer]] = timers;
    timers.delete(id);
    return timer.fn();
  };
  return { w, timers, reads, logs, tick };
}

const identity = { multiplayer: false };
const attention = { id: 'a', title: 'A', status: 'input', pending: 'ask', asking: true };
const response = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });

for (const stage of ['identity fetch', 'identity body', 'tasks fetch', 'tasks body', 'tasks 304']) {
  test(`createWatcher: stop during ${stage} does not publish or start another read`, async () => {
    const entered = deferred();
    const pending = deferred();
    const firstRead = stage.startsWith('identity');
    let taskFetches = 0;
    let lateBodyReads = 0;
    const lateResponse = (body) => ({ ...response(body), json: async () => { lateBodyReads++; return body; } });
    const f = watcherFixture(async (u) => {
      if (u.endsWith('/api/me')) {
        if (stage === 'identity fetch') { entered.resolve(); return pending.promise; }
        if (stage === 'identity body') return { ...response(identity), json: () => { entered.resolve(); return pending.promise; } };
        return response(identity);
      }
      taskFetches++;
      if (firstRead) return response([attention]);
      if (taskFetches === 1) return response(stage === 'tasks 304' ? [attention] : []);
      if (stage === 'tasks body') return { ...response([]), json: () => { entered.resolve(); return pending.promise; } };
      entered.resolve();
      return pending.promise;
    });
    f.w.start();
    if (!firstRead) await f.tick();
    const read = f.tick();
    await entered.promise;
    f.w.stop();
    f.w.poke();
    if (stage === 'identity fetch') pending.resolve(lateResponse(identity));
    else if (stage === 'identity body') pending.resolve(identity);
    else if (stage === 'tasks fetch') pending.resolve(lateResponse([attention]));
    else if (stage === 'tasks 304') pending.resolve({ ...lateResponse(null), ok: false, status: 304 });
    else pending.resolve([attention]);
    await read;
    assert.equal(f.timers.size, 0);
    assert.equal(lateBodyReads, 0, 'a response arriving after stop must not have its body consumed');
    assert.equal(taskFetches, firstRead ? 0 : 2);
    assert.deepEqual(f.reads, firstRead ? [] : [{ count: stage === 'tasks 304' ? 1 : 0, fresh: [], seen: new Set(stage === 'tasks 304' ? ['a'] : []) }]);
  });
}

test('createWatcher: a watcher made again for the same server notifies what changed in between', async () => {
  let list = [{ id: 'chat1', title: 'Fix the login page', status: 'working', busy: true, pending: null }];
  const fetchImpl = async (u) => (u.endsWith('/api/me') ? { ok: true, status: 200, json: async () => ({ multiplayer: false }) } : { ok: true, status: 200, json: async () => list, headers: new Headers() });
  const reads = [];
  const read = async (seen) => {
    const timers = [];
    const w = W.createWatcher({ base: 'https://b.example.com', seen, fetchImpl, onRead: (r) => reads.push(r), setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: () => {} });
    w.start();
    await timers.shift()();
    w.stop();
  };
  await read();
  list = [{ ...list[0], status: 'input', busy: false, pending: 'done' }];
  await read(reads.at(-1).seen);
  assert.deepEqual(reads.map((r) => [r.count, r.fresh.map((t) => t.id)]), [[0, []], [1, ['chat1']]]);
});
