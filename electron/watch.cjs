// Notifications from the saved servers the app does not show right now (multi-server phase 2, desktop app; every
// platform). main.cjs keeps one light watcher per other saved server: it reads that server's task list (GET
// /api/tasks?archived=none, slim and with an ETag, so most reads are a 304) every minute, longer after failures, and
// shows a system notification when a task newly needs the person there. A click switches to that server and opens the
// task. The rule of "needs the person" is the server's badge rule (server/push.ts badgeFor: web/view.ts viewOf,
// quietAway, needsPerson, and a teammate's task offered to the person, offeredTo), written again here for CommonJS and
// run against web/view.cases.json (watch.test.cjs).

/** The task waits for the person: an open card, or a stop not yet put away (web/view.ts needsYou). */
const needsYou = (t) => !!t.asking || (!t.busy && t.status !== 'working' && !!t.pending && t.pending !== 'reply');

/** The list a task shows in (web/view.ts viewOf). */
function viewOf(t, now = Date.now()) {
  const workflow = !!t.workflow?.jobs?.length;
  if (t.status === 'archived' && !workflow) return 'archived';
  if (!t.asking && (t.busy || t.status === 'working')) return 'working';
  if (t.remindAt && t.remindAt > now) return 'reminders';
  if (needsYou(t)) return 'input';
  // A Bot that is not ended counts like a schedule even without routines (web/view.ts viewOf, rule 5).
  if ((workflow || !!t.bot) && !(t.status === 'input' && t.pending === 'reply')) return 'workflows';
  return 'input';
}

/** The nightly care task with nothing for the person (web/view.ts quietAway, for Needs you). */
const quietAway = (t) => !!t.quiet && !t.asking && !['ask', 'error', 'limit', 'stopped'].includes(t.pending ?? '');

/** Whom a task's Needs you is for (web/view.ts needsPerson); `person` null: a single-person server, everyone. */
function needsPerson(t, person) {
  if (person === null || person === undefined) return true;
  const b = t.bot;
  if (!b || !t.owner) return !t.owner || t.owner === person || !!t.followers?.includes(person);
  if (b.notify === 'team') return !t.owner || t.owner === person || !!b.team?.includes(person);
  return (b.manager || t.owner) === person;
}

/** A teammate's task offered to the person, not taken yet (web/view.ts offeredTo): it waits for their Take it over. */
const offeredTo = (t, person) => person !== null && person !== undefined && t.owner !== person && !!t.ownerOffer && t.ownerOffer.to === person && !t.ownerOffer.taken;

/** A task the lists hide (server/store.ts isHiddenTask): the assistant's chat, the Inbox's sessions. The server counts one
 *  only as a fixed Bot with a row (server/fixedbots.ts: it works or needs the person). Which Inbox session is the
 *  manager is in the server's inbox.json, not in this list, so here a hidden task counts while it needs the person. */
const hiddenTask = (t) => t.channel === 'whatsapp' || (t.channel === 'inbox' && !t.listed);

/** The tasks of a server's list that need the person now (the server's own badge count, also the offers to them). */
function needing(tasks, person, now = Date.now()) {
  return (Array.isArray(tasks) ? tasks : []).filter((t) => t && typeof t.id === 'string' && (!hiddenTask(t) || needsYou(t)) && (offeredTo(t, person) || (viewOf(t, now) === 'input' && !quietAway(t) && needsPerson(t, person))));
}

/**
 * What is new since the last read: the first read only remembers (nothing old pops up when the app starts), later reads
 * give the tasks that were not in the list before. `ids` is what to remember next.
 */
function freshOf(seen, list) {
  const ids = new Set(list.map((t) => t.id));
  return { fresh: seen ? list.filter((t) => !seen.has(t.id)) : [], ids };
}

const MINUTE = 60_000;
/** The wait before the next read: a minute, doubled after each failure up to 15 minutes. */
const nextDelay = (fails) => Math.min(15 * MINUTE, MINUTE * 2 ** Math.max(0, Math.min(fails, 4)));

/** The notification's words: "<server>: <task title>" and what the task waits for (+ how many more). */
function notifyText(server, fresh, L = (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (v && k in v ? String(v[k]) : m))) {
  const t = fresh[0];
  const why =
    t.pending === 'ask' || t.asking ? L('Has a question') : t.pending === 'done' ? L('Is done') : t.pending === 'limit' ? L('Hit a usage limit') : t.pending === 'error' ? L('Stopped with an error') : t.pending === 'stopped' ? L('Stopped') : L('Needs you');
  const more = fresh.length > 1 ? ` ${L('(+{n} more)', { n: fresh.length - 1 })}` : '';
  return { title: `${server}: ${String(t.title || L('A chat')).slice(0, 120)}`, body: `${why}${more}` };
}

/**
 * One watcher: reads the list of `base` with `headers` through `fetchImpl` and reports {count, fresh, seen} after each read
 * that worked. start/stop; nothing runs after stop. `person` comes from GET /api/me once. `seen` (the last watcher's for this
 * server) carries what it saw, so a watcher made again notifies what began to wait in between.
 */
/** The Dreamshift network's proxy says this computer was removed from that server (meshclient's ErrorHeader). */
const removedAnswer = (r) => r?.status === 502 && r.headers?.get?.('x-taskdesk-net-error') === 'removed';

function createWatcher({ base, headers = {}, seen: seenBefore = null, fetchImpl, onRead, onRemoved = () => {}, log = () => {}, delay = nextDelay, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  let stopped = false;
  let inFlight = false;
  let pendingPoke = false;
  let fails = 0;
  let etag = '';
  let tasks = [];
  let person;
  let seen = seenBefore;
  const get = (p, extra = {}) => fetchImpl(`${base}${p}`, { headers: { 'x-taskdesk': '1', ...headers, ...extra }, cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  // Removed from that server on another device: no read gets through again, the app signs out there (main.cjs).
  function removed() {
    stopped = true;
    if (timer) clearTimer(timer);
    timer = null;
    onRemoved();
  }
  async function read() {
    if (person === undefined) {
      const r = await get('/api/me');
      if (stopped) return;
      if (removedAnswer(r)) return removed();
      if (!r.ok) throw new Error(`me ${r.status}`);
      const me = await r.json();
      if (stopped) return;
      person = me?.multiplayer && me.person ? String(me.person) : null;
    }
    const r = await get('/api/tasks?archived=none', etag ? { 'if-none-match': etag } : {});
    if (stopped) return;
    if (removedAnswer(r)) return removed();
    if (r.status !== 304) {
      if (!r.ok) throw new Error(`tasks ${r.status}`);
      const list = await r.json();
      if (stopped) return;
      tasks = Array.isArray(list) ? list : Array.isArray(list?.tasks) ? list.tasks : [];
      etag = r.headers?.get?.('etag') || '';
    }
    const now = needing(tasks, person);
    const { fresh, ids } = freshOf(seen, now);
    seen = ids;
    onRead({ count: now.length, fresh, seen });
  }
  async function tick() {
    timer = null;
    if (stopped || inFlight) return;
    inFlight = true;
    pendingPoke = false;
    try {
      await read();
      fails = 0;
    } catch (err) {
      fails += 1;
      if (fails === 1 || fails % 5 === 0) log(`${base}: ${err?.message || err}`);
    } finally {
      inFlight = false;
    }
    if (!stopped) {
      const next = pendingPoke ? 1000 : delay(fails);
      pendingPoke = false;
      if (timer) clearTimer(timer);
      timer = setTimer(tick, next);
    }
  }
  return {
    start(first = 0) {
      if (timer || inFlight || stopped) return;
      timer = setTimer(tick, first);
    },
    stop() {
      stopped = true;
      pendingPoke = false;
      if (timer) clearTimer(timer);
      timer = null;
    },
    /** Read again soon (back from sleep, the network back). */
    poke() {
      if (stopped) return;
      if (inFlight) {
        pendingPoke = true;
        return;
      }
      if (timer) clearTimer(timer);
      timer = setTimer(tick, 1000);
    },
  };
}

/**
 * Which saved servers get a watcher: every one but the current. `local` (this computer's own service) only where it
 * runs while a server is shown (the Mac). A server on the Dreamshift network needs its own node running (main.cjs starts it in the background).
 */
function watchPlan(entries, currentId, { localRuns = false } = {}) {
  return entries.filter((e) => e.id !== currentId && (e.id !== 'local' || localRuns));
}

/** The pending "open this task" after a click switched servers: kept only for that server and for 2 minutes. */
function pendingOpen(saved, currentId, now = Date.now()) {
  if (!saved || saved.server !== currentId || typeof saved.task !== 'string' || !/^[\w-]{1,80}$/.test(saved.task)) return null;
  if (!(now - Number(saved.at) < 120_000)) return null;
  return saved.task;
}

/** The address the window loads to open a task: the page reads ?task=<id> (web/App.tsx). */
function withTask(address, task) {
  if (!task) return address;
  return `${address}${address.includes('?') ? '&' : address.endsWith('/') ? '?' : '/?'}task=${encodeURIComponent(task)}`;
}

module.exports = { needsYou, viewOf, quietAway, needsPerson, needing, freshOf, nextDelay, notifyText, removedAnswer, createWatcher, watchPlan, pendingOpen, withTask };
