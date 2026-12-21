// A Bot's work list (docs/bots.md, "Work list"): the one list of what the Bot works on, so the person sees at one
// glance what it does now, what waits and what runs on a schedule, without scrolling through its chat. One-off
// items (a request, a fix, a feature) live on the task (`Task.work`), with the status Backlog, In progress or Done;
// the continuous work is the Bot's routines (its workflow jobs), shown next to them with what each checks, how often,
// the last run and its result. The Bot keeps the list itself through the `api` tool (POST /api/tasks/self/work);
// the person and its team may change it too. Pure functions shared by the server and the web, tested in
// server/worklist.test.ts; server/worklist.ts adds how a routine's run ended.

import { clip } from './imagerefs.ts';

export type WorkStatus = 'backlog' | 'doing' | 'done';
export const STATUSES: readonly WorkStatus[] = ['backlog', 'doing', 'done'];
export const STATUS_LABEL: Record<WorkStatus, string> = { backlog: 'Backlog', doing: 'In progress', done: 'Done' };

export type WorkItem = {
  id: string;
  /** What it is, a few words ("Fix the suggestions from Jakob"). */
  title: string;
  status: WorkStatus;
  /** One line: the next step, what it waits for, or (done) the result. */
  note?: string;
  /** Who asked for it (a name), when it came from someone. */
  from?: string;
  /** A link to the work: a PR, an issue, a page. */
  url?: string;
  createdAt: number;
  updatedAt: number;
  /** When it moved to Done. */
  doneAt?: number;
};

/** Open items kept at most; done items beyond DONE_KEEP drop out (oldest first). */
export const OPEN_MAX = 100;
export const DONE_KEEP = 50;

const str = (v: unknown, max: number) => (typeof v === 'string' ? clip(v.replace(/\s+/g, ' ').trim(), max) : undefined);
const statusOf = (v: unknown): WorkStatus | null => {
  const s = typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s_-]+/g, '') : '';
  return s === 'backlog' || s === 'todo' || s === 'open' ? 'backlog' : s === 'doing' || s === 'inprogress' || s === 'active' ? 'doing' : s === 'done' || s === 'closed' ? 'done' : null;
};
const newId = (now: number, list: WorkItem[]) => {
  let id = `w${now.toString(36)}`;
  for (let n = 2; list.some((w) => w.id === id); n++) id = `w${now.toString(36)}${n}`;
  return id;
};

/**
 * One change to the list from a request body: a new item (no `id`: `title` needed), a change of the item `id` (only
 * the fields given; `""` clears note, from or url) or its removal (`remove: true`). Returns the new list and the item,
 * or an error text for the caller (agent or person) to fix.
 */
export function applyWork(list: WorkItem[], body: Record<string, unknown>, now = Date.now()): { list: WorkItem[]; item: WorkItem | null; removed?: boolean } | { error: string } {
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  const prev = id ? list.find((w) => w.id === id) : undefined;
  if (id && !prev) return { error: `No work item "${id}". GET /api/tasks/<task>/work lists them.` };
  if (body.remove === true) {
    if (!prev) return { error: 'Say which item to remove: {"id": "...", "remove": true}.' };
    return { list: list.filter((w) => w.id !== id), item: null, removed: true };
  }
  const title = str(body.title, 120);
  if (!prev && !title) return { error: 'A new work item needs a title: {"title": "<what, a few words>", "status": "backlog" | "doing" | "done", "note": "<next step or result>", "from": "<who asked>", "url": "<PR or issue>"}.' };
  if (body.title !== undefined && !title) return { error: 'The title cannot be empty.' };
  let status: WorkStatus = prev?.status ?? 'backlog';
  if (body.status !== undefined) {
    const s = statusOf(body.status);
    if (!s) return { error: 'The status is "backlog", "doing" (in progress) or "done".' };
    status = s;
  }
  const opt = (k: 'note' | 'from' | 'url', max: number): string | undefined => (body[k] === undefined ? prev?.[k] : str(body[k], max) || undefined);
  const url = opt('url', 500);
  if (url && !/^https?:\/\/\S+$/.test(url)) return { error: 'The url is a web link (https://...).' };
  const item: WorkItem = {
    id: prev?.id ?? newId(now, list),
    title: title ?? prev!.title,
    status,
    ...(opt('note', 240) ? { note: opt('note', 240) } : {}),
    ...(opt('from', 40) ? { from: opt('from', 40) } : {}),
    ...(url ? { url } : {}),
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
    ...(status === 'done' ? { doneAt: prev?.status === 'done' ? (prev.doneAt ?? now) : now } : {}),
  };
  const open = list.filter((w) => w.status !== 'done' && w.id !== item.id).length + (status === 'done' ? 0 : 1);
  if (open > OPEN_MAX) return { error: `The list has ${OPEN_MAX} open items already: move finished ones to done or remove stale ones first.` };
  const next = prev ? list.map((w) => (w.id === item.id ? item : w)) : [...list, item];
  return { list: trimDone(next), item };
}

/** Keeps the newest DONE_KEEP done items. */
export function trimDone(list: WorkItem[]): WorkItem[] {
  const done = list.filter((w) => w.status === 'done').sort((a, b) => (b.doneAt ?? b.updatedAt) - (a.doneAt ?? a.updatedAt));
  if (done.length <= DONE_KEEP) return list;
  const keep = new Set(done.slice(0, DONE_KEEP).map((w) => w.id));
  return list.filter((w) => w.status !== 'done' || keep.has(w.id));
}

/** The list in the order it shows: In progress, Backlog (oldest first, so old requests do not sink), then Done (newest first). */
export function sortWork(list: WorkItem[]): WorkItem[] {
  const rank: Record<WorkStatus, number> = { doing: 0, backlog: 1, done: 2 };
  return [...list].sort((a, b) => rank[a.status] - rank[b.status] || (a.status === 'done' ? (b.doneAt ?? b.updatedAt) - (a.doneAt ?? a.updatedAt) : a.createdAt - b.createdAt));
}

/** The open items as text for a Bot's run input: what it works on, so each wake-up starts from the list. */
export function workText(list: WorkItem[] | undefined): string {
  const open = sortWork((list ?? []).filter((w) => w.status !== 'done'));
  if (!open.length) return 'Your work list: empty (no open one-off work).';
  const line = (w: WorkItem) => `- [${w.id}] ${STATUS_LABEL[w.status]}: ${w.title}${w.from ? ` (from ${w.from})` : ''}${w.note ? ` · ${w.note}` : ''}${w.url ? ` · ${w.url}` : ''}`;
  return `Your work list (open items):\n${open.map(line).join('\n')}`;
}

/** How the last run of a routine ended (server/worklist.ts jobLast): quiet (nothing new), a report, or failed. */
export type JobLast = { at: number; end: 'quiet' | 'report' | 'failed'; text: string };
