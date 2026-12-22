// The phone apps' push stream (GET /api/stream on the phone listener, mobile.ts): Server-Sent Events that tell the app
// when to load again, so it no longer polls every few seconds. The events carry no task data, only what changed (and,
// with `?list=`, the change of the person's own list, the same as GET /api/tasks gives them):
//   event: hello     data: {"hb":<heartbeat ms>}   once, right after the stream opens
//   event: tasks     data: {}                      the task list changed (the app loads the list with its ETag)
//   event: tasks     data: {"etag":…,"from":…,"changed":[…],"gone":[…]}
//                                                  the same, with the change inline (`?list=<ETag>`): the tasks that
//                                                  changed and the ids that left since the list `from` names; the app
//                                                  takes it only when it has that list, else it loads the list
//   event: task      data: {"id":"<task id>"}      a task's chat changed (an open chat loads it)
//   event: replaced  data: {}                      a newer stream of the same person took this one's place; it ends
//   event: delta     data: {"id":…,"at":n,"text":…} the open chat's agent writes (`?task=`): `text` goes at UTF-16
//                                                  offset `at` of the text it writes now (0: a new text, replace it)
//   event: delta-end data: {"id":"<task id>"}      that text is done (it is a message now, or the turn ended); the
//                                                  app keeps it on screen until its next load brings the message
//   event: restart   data: {"update":true|false}   the service stops in a moment (an update installs, or a restart;
//                                                  serverupdate.ts restartNotice): while it is away the app says
//                                                  "Updating your server…" calmly instead of "Offline"
//   : hb                                           a comment every HEARTBEAT_MS, so a dead path shows
// Only about tasks the stream's person may read (authz.ts `can(ctx, task, 'read')`; the WhatsApp chat is its owner's
// alone, as in the events route), and `tasks` only for tasks the phone's list shows or showed (store.ts isHiddenTask).
// No server-wide counter goes out (it would tell of other people's work).
// Changes are batched per stream: `task` at most once per GAP_MS, `tasks` at most once per LIST_GAP_MS. At every
// heartbeat each stream's token is checked again (`still`, mobile.ts: the same check as a request): a revoked token or
// a removed person ends it. mobile.ts also watches the token files and asks for that check at once on a change
// (`recheckStreams`, `closeStreamsFor`). At most MAX_PER_PERSON streams per person (single-user: all phones share one cap): a new
// one ends the oldest, which first gets `replaced` (a live phone then polls for a while instead of coming straight
// back and pushing out another one; a phone that changed networks left its old one dead, and that one just goes).
// `?task=<id>` names the open chat (a readable task only, checked again before every write): the agent's text of that
// one task as it writes it (`delta` messages, runner.ts; the web shows the same). The server keeps each task's text
// of the moment (`partials`, cleared with `delta-clear`, at most MAX_PARTIAL); each stream remembers how much of it
// went out (`sent`) and writes only the rest, at most every DELTA_GAP_MS and MAX_CHUNK per event. A new stream starts
// at 0, so a phone that reconnects gets the whole text again (nothing missed). The app opens a new stream when another
// chat opens.
// `?list=<ETag>`: the ETag of the list the phone has (GET /api/tasks?archived=none&for=phone). A `tasks` event then
// carries what changed since (`ListDelta`, router.ts listDelta, the same list and rules as `?delta=1`), at most
// MAX_INLINE bytes; nothing when the list is the same after all; `{}` when that version is not kept or the change
// is too big. Either way the stream then takes the list now as the phone's (the phone loads it after `{}`; a phone
// that missed a step sees `from` differ from its ETag and loads the list itself).
import type http from 'node:http';
import { can } from './authz.ts';
import type { Ctx } from './ctx.ts';
import { getTask, isHiddenTask, listTasks, onChange, type Task } from './store.ts';
import { fixedBotShown } from './fixedbots.ts';

const num = (v: string | undefined, d: number) => (v && Number(v) > 0 ? Number(v) : d);
export const HEARTBEAT_MS = num(process.env.TASKDESK_STREAM_HEARTBEAT_MS, 20_000);
/** The least time between two `task` writes of one stream (an agent at work adds events many times a second). */
export const GAP_MS = num(process.env.TASKDESK_STREAM_GAP_MS, 1000);
/** The least time between two `tasks` writes: each one makes the phone load the list. */
export const LIST_GAP_MS = num(process.env.TASKDESK_STREAM_LIST_GAP_MS, 3000);
/** A first change after a quiet while waits this long for the ones that come with it. */
const BATCH_MS = 100;
/** The least time between two `delta` writes of one stream (at most 10 a second). */
export const DELTA_GAP_MS = num(process.env.TASKDESK_STREAM_DELTA_GAP_MS, 100);
/** One `delta` event carries at most this many UTF-16 units (escaped JSON stays well below the app's 64 KB line). */
export const MAX_CHUNK = 8000;
/** A task's text of the moment is kept up to this length; more comes with the message itself. */
export const MAX_PARTIAL = 200_000;
export const MAX_PER_PERSON = 6;
/** The largest inline change of a `tasks` event in bytes of UTF-8 (the iPhone reads lines up to 64K; a bigger change:
 *  `{}`). Bytes, not characters: titles in other scripts take up to three bytes a character. */
export const MAX_INLINE = 48_000;
/** What changed in the stream's person's list since the version `from` names (mobile.ts, router.ts listDelta). */
export type ListDelta = (from: string) => { etag: string; same: true } | { etag: string; same: false; text: string | null };
/** The app tries again this long after the stream broke (SSE `retry:`; the iPhone app has its own backoff). */
const RETRY_MS = 2000;
/** A client that does not read (a dead path the kernel still buffers for): its stream ends. */
const MAX_BUFFERED = 64 * 1024;

type Seen = Pick<Task, 'id' | 'owner' | 'channel' | 'listed' | 'status' | 'busy' | 'pending' | 'asking' | 'remindAt' | 'workflow'>;
/** Is the stream's token still good (the person still there)? Asked at every heartbeat. */
export type StillValid = () => Promise<boolean>;

type Lane = { due: boolean; timer: NodeJS.Timeout | null; last: number };
type Stream = {
  ctx: Ctx;
  res: http.ServerResponse;
  at: number;
  still: StillValid;
  /** The open chat (`?task=`): its agent's text goes out as `event: delta`. */
  watch: string | null;
  list: Lane;
  chats: Lane;
  /** The watched task's text: which one (`gen`) and how much of it went out. */
  text: Lane;
  gen: number;
  sent: number;
  ids: Set<string>;
  /** The list's change for `tasks` (null: the plain signal, `{}`). */
  delta: ListDelta | null;
  /** The ETag of the list the phone has, as far as this stream knows (`?list=`, then each `tasks` it sent). */
  etag: string | null;
};

/** A task's text the agent writes right now (`delta` messages since the last `delta-clear`); `gen` tells texts apart. */
type Partial = { text: string; gen: number };
const partials = new Map<string, Partial>();
let gens = 0;

const streams = new Set<Stream>();
/** Who may see each task, also after it is deleted or hidden (`task-deleted` has only the id). */
const known = new Map<string, Seen>();
let listening = false;
let beat: NodeJS.Timeout | null = null;

// A fixed Bot (fixedbots.ts) is in the list only while it works or needs the person, so its state is part of what was seen.
const seen = (t: Seen): Seen => ({ id: t.id, owner: t.owner, channel: t.channel, listed: t.listed, status: t.status, busy: t.busy, pending: t.pending, asking: t.asking, remindAt: t.remindAt, workflow: t.workflow });
const lane = (): Lane => ({ due: false, timer: null, last: 0 });
/** The person's phone list shows (or showed) this task. */
const inList = (s: Stream, t: Seen | undefined) => !!t && (!isHiddenTask(t) || fixedBotShown(t)) && can(s.ctx, t, 'read');

/** Open streams (tests). */
export const streamCount = () => streams.size;

function listen() {
  if (listening) return;
  listening = true;
  for (const t of listTasks()) known.set(t.id, seen(t));
  onChange((msg) => {
    const m = msg as { type?: string; task?: Task; id?: string; taskId?: string };
    if (m.type === 'server-restart') {
      // Out at once to every stream (no task in it): the service stops right after.
      const text = `event: restart\ndata: ${JSON.stringify({ update: (msg as { update?: unknown }).update === true })}\n\n`;
      for (const s of streams) write(s, text);
    } else if (m.type === 'task' && m.task?.id) {
      const before = known.get(m.task.id);
      const now = seen(m.task);
      known.set(m.task.id, now);
      // Also when it just left the list (hidden now): who saw it there must load the list without it.
      for (const s of streams) if (inList(s, now) || inList(s, before)) markList(s);
    } else if (m.type === 'task-deleted' && m.id) {
      const t = known.get(m.id);
      known.delete(m.id);
      partials.delete(m.id);
      for (const s of streams) if (inList(s, t)) markList(s);
    } else if (m.type === 'event' && m.taskId) {
      const t = getTask(m.taskId);
      if (t) for (const s of streams) if (can(s.ctx, t, 'read')) markChat(s, m.taskId);
    } else if (m.type === 'delta' && m.taskId) {
      const text = (msg as { text?: unknown }).text;
      if (typeof text !== 'string' || !text) return;
      let p = partials.get(m.taskId);
      if (!p) partials.set(m.taskId, (p = { text: '', gen: ++gens }));
      if (p.text.length >= MAX_PARTIAL) return;
      let add = text.slice(0, MAX_PARTIAL - p.text.length);
      // Cut at the cap: never in the middle of a surrogate pair.
      if (add.length < text.length && /[\ud800-\udbff]$/.test(add)) add = add.slice(0, -1);
      p.text += add;
      for (const s of streams) if (s.watch === m.taskId) markText(s);
    } else if (m.type === 'delta-clear' && m.taskId) {
      const p = partials.get(m.taskId);
      partials.delete(m.taskId);
      for (const s of streams) if (s.watch === m.taskId) endText(s, p);
    }
  });
}

function schedule(s: Stream, l: Lane, gap: number, send: () => string) {
  l.due = true;
  if (l.timer) return;
  const wait = Math.max(BATCH_MS, l.last + gap - Date.now());
  l.timer = setTimeout(() => {
    l.timer = null;
    l.last = Date.now();
    l.due = false;
    const out = send();
    if (out) write(s, out);
  }, wait);
  l.timer.unref();
}

function markList(s: Stream) {
  schedule(s, s.list, LIST_GAP_MS, () => listEvent(s));
}

const PLAIN_TASKS = 'event: tasks\ndata: {}\n\n';

/** The `tasks` event: with the change since the list the phone has, when the stream knows it and it is small. */
function listEvent(s: Stream): string {
  if (!s.delta || !s.etag) return PLAIN_TASKS;
  let d: ReturnType<ListDelta>;
  try {
    d = s.delta(s.etag);
  } catch {
    s.etag = null;
    return PLAIN_TASKS;
  }
  if (d.same) return '';
  const from = s.etag;
  // The phone has the list now: after an inline change, or after it loaded it on `{}`.
  s.etag = d.etag;
  if (d.text === null || Buffer.byteLength(d.text) > MAX_INLINE) return PLAIN_TASKS;
  return `event: tasks\ndata: {"etag":${JSON.stringify(d.etag)},"from":${JSON.stringify(from)},${d.text.slice(1)}\n\n`;
}

function markChat(s: Stream, id: string) {
  s.ids.add(id);
  schedule(s, s.chats, GAP_MS, () => {
    let out = '';
    for (const i of s.ids) out += `event: task\ndata: ${JSON.stringify({ id: i })}\n\n`;
    s.ids.clear();
    return out;
  });
}

/** The watched task, while the stream's person may still read it (a task can be moved or its sharing change). */
function watched(s: Stream): string | null {
  if (!s.watch) return null;
  const t = getTask(s.watch);
  if (t && can(s.ctx, t, 'read')) return t.id;
  s.watch = null;
  return null;
}

/** The watched task's agent wrote more: the part this stream has not had goes out (batched, DELTA_GAP_MS). */
function markText(s: Stream) {
  schedule(s, s.text, DELTA_GAP_MS, () => {
    const id = watched(s);
    const p = id ? partials.get(id) : undefined;
    if (!id || !p) return '';
    if (p.gen !== s.gen) {
      s.gen = p.gen;
      s.sent = 0;
    }
    if (s.sent >= p.text.length) return '';
    let end = Math.min(p.text.length, s.sent + MAX_CHUNK);
    // Never between the two halves of a surrogate pair (the app could not decode either half).
    if (end < p.text.length && end > s.sent + 1) {
      const c = p.text.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end--;
    }
    const at = s.sent;
    s.sent = end;
    // More than one event's worth: the rest goes in the next round.
    if (end < p.text.length) markText(s);
    return `event: delta\ndata: ${JSON.stringify({ id, at, text: p.text.slice(at, end) })}\n\n`;
  });
}

/** The text is done (a message now, or the turn ended): a stream that had some of it gets the rest (one piece at
 *  most) and the end at once, so the phone shows the whole text until its load brings the message. */
function endText(s: Stream, p: Partial | undefined) {
  const l = s.text;
  if (l.timer) clearTimeout(l.timer);
  l.timer = null;
  l.due = false;
  const at = s.sent;
  const had = at > 0 && !!p && p.gen === s.gen;
  s.sent = 0;
  s.gen = 0;
  const id = watched(s);
  if (!had || !id) return;
  const rest = p.text.length > at && p.text.length - at <= MAX_CHUNK ? `event: delta\ndata: ${JSON.stringify({ id, at, text: p.text.slice(at) })}\n\n` : '';
  write(s, `${rest}event: delta-end\ndata: ${JSON.stringify({ id })}\n\n`);
}

function write(s: Stream, text: string) {
  if (s.res.writableEnded || s.res.destroyed) return close(s);
  if (s.res.writableLength > MAX_BUFFERED) return void s.res.destroy();
  s.res.write(text);
}

function close(s: Stream, last?: string) {
  if (!streams.delete(s)) return;
  for (const l of [s.list, s.chats, s.text]) if (l.timer) clearTimeout(l.timer);
  s.list.timer = s.chats.timer = s.text.timer = null;
  if (!streams.size && beat) {
    clearInterval(beat);
    beat = null;
  }
  if (!s.res.writableEnded && !s.res.destroyed) s.res.end(last);
}

let beating = false;
let again = false;
async function heartbeat() {
  // A check never runs twice at once; one asked for meanwhile runs right after it.
  if (beating) {
    again = true;
    return;
  }
  beating = true;
  try {
    do {
      again = false;
      await beatAll();
    } while (again);
  } finally {
    beating = false;
  }
}

/** The phone tokens changed (mobile.ts watches their files): every stream's token is checked again now, not only at
 *  the next heartbeat, so a revoked or rotated token ends its streams at once. */
export function recheckStreams() {
  if (streams.size) void heartbeat();
}

/** Ends every open stream of this person (null: the single-user one), e.g. when their token is gone. */
export function closeStreamsFor(person: string | null) {
  for (const s of [...streams]) if (s.ctx.person === person) close(s);
}
async function beatAll() {
  for (const s of [...streams]) {
    let ok = false;
    try {
      ok = await s.still();
    } catch {
      ok = false;
    }
    if (!streams.has(s)) continue;
    if (!ok) close(s);
    else write(s, ': hb\n\n');
  }
}

/** GET /api/stream for an authenticated phone request (mobile.ts has checked the bearer token and made `ctx`; `still`
 *  checks it again the same way). */
export function openStream(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL, still: StillValid, delta: ListDelta | null = null) {
  listen();
  const asked = url.searchParams.get('task');
  const chat = asked ? getTask(asked) : undefined;
  const s: Stream = { ctx, res, at: Date.now(), still, watch: chat && can(ctx, chat, 'read') ? chat.id : null, list: lane(), chats: lane(), text: lane(), gen: 0, sent: 0, ids: new Set(), delta, etag: delta ? url.searchParams.get('list')?.slice(0, 200) || null : null };
  // The person's oldest streams end (one phone that came back on a new network, or many phones of one person).
  const mine = [...streams].filter((o) => o.ctx.person === ctx.person).sort((a, b) => a.at - b.at);
  for (const o of mine.slice(0, Math.max(0, mine.length - MAX_PER_PERSON + 1))) close(o, 'event: replaced\ndata: {}\n\n');
  streams.add(s);
  const sock = req.socket;
  sock.setTimeout(0);
  sock.setNoDelay(true);
  sock.setKeepAlive(true, HEARTBEAT_MS);
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    // No proxy on the way (the Dreamshift network's node and its serve) may keep it or hold it back.
    'cache-control': 'no-cache, no-store, no-transform',
    'x-accel-buffering': 'no',
    connection: 'keep-alive',
  });
  res.write(`retry: ${RETRY_MS}\nevent: hello\ndata: ${JSON.stringify({ hb: HEARTBEAT_MS })}\n\n`);
  res.on('close', () => close(s));
  res.on('error', () => close(s));
  // The open chat's agent is writing: what it wrote so far comes right after the hello.
  if (s.watch && partials.has(s.watch)) markText(s);
  beat ??= setInterval(() => void heartbeat(), HEARTBEAT_MS);
  beat.unref();
}
