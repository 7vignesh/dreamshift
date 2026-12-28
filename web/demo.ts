// The demo: Dreamshift with sample tasks and no server of one's own (the desktop app's start page "Try the demo", D;
// web/demo.html). The app's calls are answered here, in the page: nothing leaves the device. A reply or a picked
// next step makes a task work, and a few seconds later it comes back with a done card, like an agent would. The
// sample tasks are web/demo.json, the same file the phone apps' demo (ios/Dreamshift/Demo.swift, Android's Demo.kt)
// and the welcome tour's practice (web/practice.ts) read, so the demo looks the same everywhere. Pure rules here
// (tested in demo.test.ts); web/demomode.ts puts them between the app and the network.
import data from './demo.json' with { type: 'json' };
import { t as tr } from './i18n.ts';
import { matches } from './search.ts';
import { clip } from './imagerefs.ts';
import { cleanLabel, groupKeyFor, isGroupKey } from './issues.ts';
import { cleanGroupName, nextColor } from './todos.ts';
import { PRACTICE_BOT_ID } from './demolink.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Obj = Record<string, any>;

export type DemoData = typeof data;

export type DemoState = {
  tasks: Obj[];
  events: Record<string, Obj[]>;
  todos: Obj[];
  todoGroups: Obj[];
  issues: Obj[];
  issueGroups: Obj[];
  issueLabels: Obj[];
  removedIssues: Record<string, Obj>;
  /** When a working task comes back with its done card. */
  workUntil: Record<string, number>;
  settings: Obj;
  n: number;
  /** The welcome tour's practice: work never ends, so no task comes back into Needs you while someone practises. */
  still?: boolean;
};

/** The answer to one call: the status and the JSON the service would send. */
export type DemoAnswer = { status: number; body: unknown };

const DAY = 86_400_000;
/** The keys of web/demo.json that are relative times or the folder, never part of an answer. */
const RELATIVE = ['ago', 'remindInDays', 'pinnedAgo', 'dueInDays', 'dueTime', 'doneAgo', 'folder'];

const strip = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([k]) => !RELATIVE.includes(k)));
function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** A local calendar day `days` from `now`, as yyyy-mm-dd (the to-dos' due dates). */
export function dayIn(now: number, days: number): string {
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The next time it is `hour`:00 here. */
function nextHour(now: number, hour: number): number {
  const d = new Date(now);
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** A dated item of web/demo.json (a to-do or an issue) with its times made absolute. */
function dated(raw: Obj, now: number): Obj {
  const o = strip(raw);
  if (typeof raw.ago === 'number') {
    o.at = now - raw.ago;
    o.updatedAt = now - raw.ago;
  }
  if (typeof raw.dueInDays === 'number') o.due = dayIn(now, raw.dueInDays) + (raw.dueTime ? `T${raw.dueTime}` : '');
  if (typeof raw.doneAgo === 'number') o.doneAt = now - raw.doneAgo;
  return o;
}

/** A sample task with its times made absolute. */
function taskOf(raw: Obj, now: number, d: DemoData): Obj {
  const t: Obj = { status: 'input', busy: false, ...strip(raw), cwd: d.dir + raw.folder, updatedAt: now - (raw.ago ?? 0) };
  if (typeof raw.remindInDays === 'number') t.remindAt = Math.floor(now / DAY) * DAY + raw.remindInDays * DAY + 8 * 3_600_000;
  if (typeof raw.pinnedAgo === 'number') t.pins = { '': now - raw.pinnedAgo };
  // A routine's next run: the next time its hour comes (the samples run daily at a fixed hour).
  for (const j of (t.workflow?.jobs ?? []) as Obj[]) j.nextRunAt ??= nextHour(now, Number(String(j.cron).split(' ')[1]) || 0);
  return t;
}

/** How far apart two sample messages are whose `at` differs by one. */
const STEP = 60_000;

/** A sample chat with its times made absolute. In web/demo.json an event's `at` is only its place in the chat (1, 2,
 *  5); shown as a time it would be 1970. The last event gets the task's own time (`end`), the ones before it are a
 *  minute per step earlier, and events with the same number keep the same time. */
function eventsOf(raw: Obj[], end: number): Obj[] {
  const last = Math.max(...raw.map((e) => Number(e.at) || 0));
  return raw.map((e) => ({ ...clone(e), at: end - (last - (Number(e.at) || 0)) * STEP }));
}

/** web/demo.json in the person's language, by its own rule (`i18n`, the same in Demo.swift and Demo.kt): the strings
 *  under its `text` keys, in its `lists` arrays, the `name` of each item under its `named` keys and the `text` keys
 *  inside the JSON strings under its `json` keys go through `say`; everything else (ids, times, commands, a tool's JSON
 *  answer) stays. */
export function localize(d: DemoData = data, say: (s: string) => string = (s) => tr(s)): DemoData {
  const rule = d.i18n;
  const walk = (v: unknown, key = ''): unknown => {
    if (typeof v === 'string') {
      if (rule.text.includes(key)) return v.startsWith('{') ? v : say(v);
      if (rule.json.includes(key)) {
        try {
          const o = JSON.parse(v) as unknown;
          if (o && typeof o === 'object' && !Array.isArray(o)) return JSON.stringify(walk(o));
        } catch {
          /* not JSON: stays */
        }
      }
      return v;
    }
    if (Array.isArray(v)) {
      if (rule.lists.includes(key)) return v.map((x) => (typeof x === 'string' ? say(x) : walk(x)));
      if (rule.named.includes(key)) return v.map((x) => (x && typeof x === 'object' && typeof (x as Obj).name === 'string' ? { ...(walk(x) as Obj), name: say((x as Obj).name) } : walk(x)));
      return v.map((x) => walk(x));
    }
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === '_about' || k === 'i18n' ? x : walk(x, k)]));
    return v;
  };
  return walk(d) as DemoData;
}

/** The demo as it starts: the sample tasks of web/demo.json, fresh each time it is opened. */
export function seed(now: number, d: DemoData = data): DemoState {
  const issues = d.issues.map((i, k) => ({ creator: d.person.id, order: k, ...dated(i, now) }));
  const workUntil: Record<string, number> = {};
  for (const [id, ms] of Object.entries(d.working)) workUntil[id] = now + ms;
  const tasks = d.tasks.map((t) => taskOf(t, now, d));
  const events: Record<string, Obj[]> = {};
  for (const [id, list] of Object.entries(d.events as Record<string, Obj[]>)) events[id] = eventsOf(list, tasks.find((t) => t.id === id)?.updatedAt ?? now);
  return {
    tasks,
    events,
    todos: d.todos.map((t) => dated(t, now)),
    todoGroups: clone(d.todoGroups),
    issues,
    issueGroups: clone(d.issueGroups),
    issueLabels: clone(d.issueLabels),
    removedIssues: {},
    workUntil,
    settings: { name: d.person.name, onboardedAt: now - 30 * DAY, brandRevealed: true, use: 'work', keepAwake: false, voice: false, gitSeen: true, bots: false },
    n: 100,
  };
}

/** The guide shows a recurring Bot using the same sidebar and task model as the app. */
export function seedPractice(s: DemoState, now: number) {
  s.settings.bots = true;
  s.still = true;
  const example = s.tasks.find((t) => t.id === PRACTICE_BOT_ID);
  const job = example?.workflow?.jobs[0];
  if (!example || !job) return;
  example.bot = { name: example.title, face: 'g:checklist:green', job: job.prompt, level: 0, budget: 0, since: now, dir: example.cwd };
}

/** The tasks whose demo work is over come back with the done card, as an agent would. Returns their ids. */
export function finishWork(s: DemoState, now: number, d: DemoData = data): string[] {
  const done: string[] = [];
  if (s.still) return done;
  for (const [id, until] of Object.entries(s.workUntil)) {
    if (until > now) continue;
    delete s.workUntil[id];
    const t = s.tasks.find((x) => x.id === id);
    if (!t?.busy) continue;
    s.n += 1;
    (s.events[id] ??= []).push({ id: `r${s.n}`, at: now, kind: 'done', summary: d.done.summary, links: [], todos: [], nextSteps: clone(d.done.nextSteps) });
    Object.assign(t, { busy: false, status: 'input', pending: 'done', now: null, preview: d.done.preview, updatedAt: now });
    done.push(id);
  }
  return done;
}

/** When the next working task comes back, or null. */
export const nextFinish = (s: DemoState): number | null => {
  if (s.still) return null;
  const at = Object.values(s.workUntil);
  return at.length ? Math.min(...at) : null;
};

const ok = (body: unknown = { ok: true }): DemoAnswer => ({ status: 200, body });
const missing = (what = 'Not in the demo'): DemoAnswer => ({ status: 404, body: { error: what } });
const bad = (what: string): DemoAnswer => ({ status: 400, body: { error: what } });
/** A colour as the server takes it. */
const COLOR = /^#[0-9a-f]{6}$/i;

function newTask(s: DemoState, now: number, prompt: string, cwd: unknown, d: DemoData): Obj {
  s.n += 1;
  const id = `t${s.n}`;
  // clip, not slice: a limit inside an emoji drops one character, never half a surrogate pair.
  const title = clip(prompt.split('\n')[0] || 'New chat', 48);
  const t: Obj = { id, title, cwd: typeof cwd === 'string' && cwd ? cwd : `${d.dir}api`, status: 'working', busy: true, updatedAt: now, now: { text: d.newTaskNow } };
  s.tasks.unshift(t);
  s.events[id] = [{ id: `u${s.n}`, at: now, kind: 'user', text: prompt, by: 'person', mode: 'continue' }];
  s.workUntil[id] = now + d.workMs;
  return t;
}

/** What the list call answers: open tasks and the ones archived in the last day (server/tasklist.ts). */
const activeList = (s: DemoState, now: number) => s.tasks.filter((t) => t.status !== 'archived' || now - (t.archivedAt ?? 0) < DAY);

/**
 * One call of the app, answered as the service would. `path` is the URL's path with its query. Writes change `s`.
 * Calls the demo has nothing for answer 404 ("Not in the demo"), which the app shows like any failed call.
 */
export function handle(s: DemoState, method: string, path: string, body: unknown, now: number, d: DemoData = data): DemoAnswer {
  finishWork(s, now, d);
  const [url, query = ''] = path.split('?');
  const q = new URLSearchParams(query);
  const p = url.split('/').filter(Boolean);
  const b: Obj = body && typeof body === 'object' ? (body as Obj) : {};
  if (method === 'GET') {
    switch (url) {
      case '/api/tasks':
        return ok(q.get('archived') === 'none' ? activeList(s, now) : s.tasks);
      case '/api/tasks/archive': {
        const query = q.get('q') ?? '';
        return ok({ tasks: s.tasks.filter((t) => t.status === 'archived' && matches([t.title, t.prompt, t.brief, t.cwd, t.id], query)), next: null });
      }
      case '/api/me':
        return ok({ person: d.person.id, name: d.person.name, multiplayer: false, admin: true, demo: true, brandRevealed: true });
      case '/api/settings':
        return ok(s.settings);
      case '/api/todos':
        return ok({ todos: s.todos, groups: s.todoGroups });
      case '/api/issues':
        return ok({ issues: s.issues, groups: s.issueGroups, labels: s.issueLabels, people: [{ id: d.person.id, name: d.person.name }], me: d.person.id });
      case '/api/folders':
        return ok(['api', 'web-app', 'admin', 'infra', 'docs'].map((f, i) => ({ path: d.dir + f, recent: i < 2 })));
      case '/api/models':
        return ok([
          // i18n-ignore (the service's own words: model names)
          { provider: 'claude', id: 'opus', label: 'Opus 5.6', isDefault: true },
          // i18n-ignore (the service's own words: model names)
          { provider: 'claude', id: 'sonnet', label: 'Sonnet 5.6' },
        ]);
      case '/api/providers':
        return ok({ providers: [{ id: 'claude', kind: 'claude', name: 'Claude', ready: true, status: 'ok' }] });
      case '/api/people':
        return ok([{ id: d.person.id, name: d.person.name }]);
      case '/api/bots':
        return ok(s.tasks.filter((t) => t.bot && t.status !== 'archived').map((t) => ({
          id: t.id, title: t.title, bot: t.bot, spent: 0, budget: t.bot.budget, budgetState: 'ok', aiCost: 0,
          shipped: 0, lastWake: t.updatedAt, nextWake: t.workflow?.jobs[0]?.nextRunAt ?? null,
          needsYou: false, stuck: null, working: t.busy, status: t.status,
        })));
      case '/api/version':
        return ok({ behind: 0 });
      // What the app reads once at start, as a fresh single-person install with a Claude account answers it.
      case '/api/setup':
        return ok({ name: d.person.name, claude: true, login: { email: 'alice@example.com', org: 'Example', plan: 'Max' }, chrome: false, extension: false, profiles: [], folders: 5, connections: [], kit: false, walkthrough: true, root: d.dir, mode: 'server', hub: tr('Demo'), models: { ready: true, which: ['claude'] }, caps: {} });
      case '/api/setup-items':
        return ok({ platform: 'server', items: [], open: 0, agentTask: null, setupTask: null });
      case '/api/system':
        return ok({ free: 120e9, total: 500e9, low: false, saveError: null, cpu: 12, cpuAvg: 10, cpuHigh: false, memUsed: 9e9, memTotal: 32e9, memLow: false });
      case '/api/account':
        return ok({ code: { email: 'alice@example.com', org: 'Example', plan: 'Max' }, chrome: null, connections: [], kit: false });
      case '/api/places':
        return ok([{ id: 'local', name: tr('Demo'), default: true, tasks: 2, status: { ok: true, checkedAt: now } }]);
      case '/api/bug-reports':
        return ok({ sending: false, offers: false, reports: [] });
      case '/api/build':
        return ok({ build: 'demo' });
      case '/api/chat':
        return ok({ taskId: null, via: null, channels: [] });
      case '/api/clipboard':
        return ok({ clip: null });
      case '/api/inbox':
        return ok({ sources: [], threads: [] });
      case '/api/dictate':
        return ok({ installed: false, off: true });
      case '/api/secrets/needs':
        return ok({ secrets: 0, connectors: 0, total: 0 });
    }
    if (p[0] === 'api' && p[1] === 'tasks' && p.length >= 3) {
      const t = s.tasks.find((x) => x.id === p[2]);
      if (!t) return missing('No such task');
      if (p.length === 3) return ok(t);
      if (p[3] === 'events') {
        const list = s.events[p[2]] ?? [];
        // The paged forms (?v=1, ?tail=, ?limit=) get a page; ?since= gets the whole chat again.
        if (q.has('since')) return ok({ whole: list });
        if (q.has('v') || q.has('tail') || q.has('limit')) return ok({ events: list, older: 0 });
        return ok(list);
      }
    }
    return missing();
  }

  // The app's own error reports stay in the page.
  if (url === '/api/client-error') return ok();
  if (url === '/api/settings') {
    Object.assign(s.settings, b);
    return ok(s.settings);
  }
  if (url === '/api/tasks' && method === 'POST') {
    const todo = b.todo as Obj | undefined;
    const own = todo?.id ? s.todos.find((x) => x.id === todo.id) : undefined;
    return ok(newTask(s, now, String(own?.text ?? (typeof b.prompt === 'string' && b.prompt.trim() ? b.prompt : 'New chat')), b.cwd, d));
  }
  if (p[1] === 'settings' && p.length === 3) {
    // Settings the person changes in the demo stay for the demo only.
    const key = p[2].replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
    s.settings[key] = 'on' in b ? b.on : (b[key] ?? b.value ?? b.mode ?? b);
    return ok({ ok: true, ...b });
  }
  if (p[1] === 'issues') {
    if (p[2] === 'labels' && p.length === 3 && method === 'POST') {
      const n = cleanLabel(b.name);
      if (!n) return bad('A label needs a name.');
      // The server's rule (server/issues.ts setLabel): a rename onto a label there already merges into that one, with its
      // own spelling, and a to-do keeps it once.
      const same = (a: unknown, c: unknown) => String(a).toLowerCase() === String(c).toLowerCase();
      const was = typeof b.was === 'string' ? s.issueLabels.find((x) => same(x.name, b.was)) : undefined;
      let l = s.issueLabels.find((x) => same(x.name, n)) ?? was;
      if (was && was.name !== n) {
        const next = l !== was ? String(l!.name) : n;
        for (const i of s.issues) {
          const labels = (i.labels as string[]) ?? [];
          if (labels.some((x) => same(x, was.name))) i.labels = [...new Set(labels.map((x) => (same(x, was.name) || same(x, next) ? next : x)))];
        }
        if (l === was) was.name = n;
        else s.issueLabels = s.issueLabels.filter((x) => x !== was);
      }
      if (!l) {
        l = { name: n, color: nextColor(s.issueLabels.map((x) => String(x.color))) };
        s.issueLabels.push(l);
      }
      if (typeof b.color === 'string' && COLOR.test(b.color)) l.color = b.color.toLowerCase();
      return ok(l);
    }
    if (p[2] === 'labels' && p.length === 4 && method === 'DELETE') {
      const name = decodeURIComponent(p[3]).toLowerCase();
      s.issueLabels = s.issueLabels.filter((x) => String(x.name).toLowerCase() !== name);
      for (const i of s.issues) i.labels = ((i.labels as string[]) ?? []).filter((x) => x.toLowerCase() !== name);
      return ok();
    }
    if (p[2] === 'groups' && p.length === 3 && method === 'POST') {
      const n = cleanGroupName(b.name);
      if (!n) return bad('A group needs a name.');
      const same = s.issueGroups.find((x) => String(x.name).toLowerCase() === n.toLowerCase());
      if (same) return ok(same);
      // The server's rule (server/issues.ts addGroupTo): a typed key when it is free and valid, else one from the name.
      const taken = s.issueGroups.map((x) => String(x.key));
      const typed = typeof b.key === 'string' ? b.key.toUpperCase() : '';
      const key = isGroupKey(typed) && !taken.includes(typed) ? typed : groupKeyFor(n, taken);
      s.n += 1;
      const color = typeof b.color === 'string' && COLOR.test(b.color) ? b.color.toLowerCase() : nextColor(s.issueGroups.map((x) => String(x.color)));
      const g: Obj = { id: `ig${s.n}`, name: n, color, key, owner: d.person.id, shared: b.shared !== false };
      s.issueGroups.push(g);
      return ok(g);
    }
    if (p[2] === 'groups' && p.length === 4 && method === 'POST') {
      const g = s.issueGroups.find((x) => x.id === p[3]);
      if (!g) return missing('No such group.');
      // The server's answers (server/issues.ts updateGroup), also when it refuses.
      if ('name' in b) {
        const n = cleanGroupName(b.name);
        if (!n) return bad('A group needs a name.');
        if (s.issueGroups.some((x) => x !== g && String(x.name).toLowerCase() === n.toLowerCase())) return bad(`There is a group "${n}" already.`);
        g.name = n;
      }
      if (typeof b.color === 'string' && COLOR.test(b.color)) g.color = b.color.toLowerCase();
      if (typeof b.shared === 'boolean') g.shared = b.shared;
      if (typeof b.key === 'string') {
        const k = b.key.trim().toUpperCase();
        if (k !== g.key) {
          if (!isGroupKey(k)) return bad('A key is 1 to 6 capital letters or digits, starting with a letter (e.g. TD).');
          if (s.issueGroups.some((x) => x !== g && x.key === k) || s.issues.some((x) => x.group !== g.id && String(x.key).startsWith(`${k}-`))) return bad(`The key ${k} is taken.`);
          for (const i of s.issues) if (i.group === g.id && typeof i.key === 'string') i.key = `${k}-${i.key.split('-').pop()}`;
          g.key = k;
        }
      }
      return ok(g);
    }
    if (p[2] === 'groups' && p.length === 4 && method === 'DELETE') {
      s.issueGroups = s.issueGroups.filter((x) => x.id !== p[3]);
      for (const i of s.issues) if (i.group === p[3]) i.group = null;
      return ok();
    }
    if (p[2] === 'restore' && p.length === 3 && method === 'POST') {
      const id = String((b.issue as Obj | undefined)?.id ?? b.id ?? '');
      const i = s.removedIssues[id];
      if (!i) return missing('No such issue.');
      delete s.removedIssues[id];
      if (!s.issueGroups.some((x) => x.id === i.group)) i.group = null;
      i.updatedAt = now;
      s.issues.push(i);
      return ok(i);
    }
    const f: Obj = { ...b };
    if ('title' in f) {
      f.text = f.title;
      delete f.title;
    }
    delete f.tidy;
    if (p.length === 2) {
      s.n += 1;
      const i = { id: `i${s.n}`, key: `API-${s.n}`, status: 'backlog', priority: 0, labels: [], group: 'ig2', assignee: null, creator: d.person.id, at: now, updatedAt: now, order: -now, ...f };
      s.issues.push(i);
      return ok(i);
    }
    const i = s.issues.find((x) => x.key === p[2] || x.id === p[2]);
    if (!i) return missing('No such issue.');
    if (method === 'DELETE') {
      s.issues = s.issues.filter((x) => x !== i);
      s.removedIssues[String(i.id)] = i;
      return ok();
    }
    if (f.status === 'done') f.doneAt = now;
    Object.assign(i, f, { updatedAt: now });
    return ok(i);
  }
  if (p[1] === 'todos') {
    const id = p[2];
    if (method === 'DELETE') s.todos = s.todos.filter((t) => t.id !== id);
    else if (id === 'groups') return ok({ id: `g${s.n + 1}`, name: cleanGroupName(b.name) ?? '', color: '#6b46c1' });
    else if (!id) {
      s.n += 1;
      s.todos.push({ id: `o${s.n}`, at: now, ...b });
    } else Object.assign(s.todos.find((t) => t.id === id) ?? {}, b);
    return ok();
  }
  if (p[1] !== 'tasks' || p.length < 4) return missing();
  const t = s.tasks.find((x) => x.id === p[2]);
  if (!t) return missing('No such task');
  const id = t.id as string;
  const list = (s.events[id] ??= []);
  const work = () => {
    Object.assign(t, { busy: true, status: 'working', pending: null, asking: false, remindAt: null, now: { text: d.workingNow } });
    s.workUntil[id] = now + d.workMs;
  };
  const answer = (askId: unknown) => {
    const e = list.find((x) => x.id === askId);
    if (e) e.answered = true;
  };
  const lastDone = list.findLastIndex((e) => e.kind === 'done');
  switch (p[3]) {
    case 'reply': {
      answer(b.askId);
      s.n += 1;
      list.push({ id: `u${s.n}`, at: now, kind: 'user', text: String(b.text ?? ''), by: 'person', mode: b.mode ?? 'continue' });
      if (b.mode !== 'wait') work();
      break;
    }
    case 'next': {
      if (lastDone < 0) return ok();
      const steps = (list[lastDone].nextSteps ?? []) as Obj[];
      const picked: number[] = Array.isArray(b.indices) ? b.indices : typeof b.index === 'number' ? [b.index] : [];
      list[lastDone].chosen = picked[0] ?? null;
      if (picked.length > 1) list[lastDone].chosenMany = picked;
      const labels = picked.map((i) => steps[i]?.label).filter(Boolean) as string[];
      s.n += 1;
      const text = labels.length > 1 ? `Do all of these:\n${labels.map((l, i) => `${i + 1}. ${l}`).join('\n')}` : (labels[0] ?? '');
      list.push({ id: `u${s.n}`, at: now, kind: 'user', by: 'person', mode: 'continue', text });
      work();
      break;
    }
    case 'todo': {
      const todos = lastDone >= 0 ? (list[lastDone].todos as Obj[] | undefined) : undefined;
      const i = b.index;
      if (todos && typeof i === 'number' && todos[i]) {
        todos[i].done = b.done === true;
        t.openTodos = todos.map((x, k) => ({ i: k, text: x.text, done: x.done })).filter((x) => !x.done).map(({ i: k, text }) => ({ i: k, text }));
      }
      break;
    }
    case 'explain': {
      s.n += 1;
      list.push({ id: `x${s.n}`, at: now, kind: 'assistant', explain: true, text: d.explain.replace('{n}', String((Number(b.index) || 0) + 1)) });
      break;
    }
    case 'archive':
      Object.assign(t, { status: 'archived', pending: null, busy: false, archivedAt: now });
      delete s.workUntil[id];
      break;
    case 'unarchive':
    case 'restore':
      Object.assign(t, { status: 'input', pending: t.pending ?? 'done', archivedAt: null, remindAt: null });
      break;
    case 'delete':
      s.tasks = s.tasks.filter((x) => x !== t);
      delete s.events[id];
      return ok();
    case 'remind':
      t.remindAt = typeof b.until === 'number' ? b.until : now + DAY;
      break;
    case 'unremind':
      t.remindAt = null;
      break;
    case 'rename':
      if (typeof b.title === 'string' && b.title.trim()) t.title = b.title.trim();
      break;
    case 'pin': {
      const pins = { ...(t.pins ?? {}) };
      if (b.on === true) pins[''] = pins[''] ?? now;
      else delete pins[''];
      t.pins = pins;
      break;
    }
    case 'priority':
      t.priority = b.on === true ? { at: now, until: typeof b.minutes === 'number' ? now + b.minutes * 60_000 : null } : null;
      break;
    case 'seen':
      // The demo is one person (`/api/me` says multiplayer: false), so the mark goes under '' like the server's
      // `ctx.person ?? ''` and the app's `myId() ?? ''`. Under d.person.id the open chat stayed unread for the app, which
      // marked it seen again at once: an endless loop that crashed the practice (React #185).
      t.seen = { ...(t.seen ?? {}), ['']: b.unread === true ? -1 : now };
      return ok();
    case 'model':
      Object.assign(t, { provider: b.provider, model: b.model });
      break;
    case 'stop':
      Object.assign(t, { busy: false, status: 'input', pending: 'stopped', now: null });
      delete s.workUntil[id];
      break;
    case 'resume':
      work();
      break;
    default:
      return missing();
  }
  t.updatedAt = now;
  return ok();
}
