// The task list as the apps load it (GET /api/tasks on the web and the phone listener). A server's list grew to
// several MB: hundreds of archived tasks, and per task fields only the open task needs (its session's slash
// commands, connectors, subagents). Over the Dreamshift network or mobile data that was the seconds before the phone app showed
// anything, every 4 s again. So a list is slim (no session details), the archive comes in pages as the person scrolls,
// and the answer is gzipped with an ETag, so an unchanged list costs one small 304. Pure, tested in tasklist.test.ts.

import type { Task } from './store.ts';
import { clip } from '../web/imagerefs.ts';
import { viewFor } from '../web/view.ts';
import { HEAVY } from '../web/tasksync.ts';
import { matches as searchMatches } from '../web/search.ts';

export { HEAVY };

/** How much of an archived task's prompt and brief the list keeps (search and the row's preview). */
export const ARCHIVED_TEXT = 600;

/** A task for a list: without its session details; an archived one also with its prompt and brief cut. */
export function slimTask<T extends Partial<Task>>(t: T): T {
  const out: Record<string, unknown> = { ...t };
  for (const k of HEAVY) delete out[k];
  if (t.status === 'archived') {
    for (const k of ['prompt', 'brief'] as const) {
      const v = out[k];
      if (typeof v === 'string' && v.length > ARCHIVED_TEXT) out[k] = clip(v, ARCHIVED_TEXT);
    }
  }
  return out as T;
}

/** Fields of a task the iPhone app never reads (its TaskItem decodes none of them): `?for=phone` leaves them out.
 *  The phone loads the whole list again whenever any task changes, every few seconds while agents work, and decodes
 *  and merges it each time; on a server with a thousand chats these and full prompts were about half of it. `prs`
 *  stays: the phones' chat search finds a chat by its pull request like the web's (web/prs.ts; "owner/repo#123", about
 *  30 bytes each, only on chats that name one). */
export const PHONE_SKIP = [
  'sessionId', 'lastUuid', 'account', 'accountPin', 'costUsd', 'contextUsed', 'contextUsedAt', 'reportedContext',
  'lastMode', 'sessionProvider', 'sessionPlace', 'freshCards', 'freshRun', 'freshSince', 'createdBy', 'chrome', 'queue',
  'providerRetryAt', 'limitFrom', 'limitSignedOut', 'autoTurns', 'googleVerificationAt', 'heavyWait', 'macWait', 'resumeAt',
  'undo',
] as const;

/** How long a new task keeps its whole prompt in the phone's list: the chat shows it as the first message until the
 *  server's chat has it (the app uses it for 10 minutes). */
export const PHONE_FULL_PROMPT = 15 * 60_000;

/** How much of a workflow job's prompt the phone's list keeps: the apps show it only as a row's name when the job has
 *  no title (two or three lines), never edit it. A Bot's routines carried ~1.7 KB each, a third of the phone's list. */
export const PHONE_JOB_PROMPT = 300;
/** How much of a Bot work item's note the phone's list keeps (the Bot sheet shows it under the item's title). */
export const PHONE_WORK_NOTE = ARCHIVED_TEXT;

/** A task for the phone's list (`?for=phone`): slim, without the fields it never reads, and long texts it only shows
 *  as a line or two cut short: an older task's prompt (the app searches titles and folders only), its workflow jobs'
 *  prompts and its Bot work notes. The stored task is not changed. */
export function phoneTask<T extends Partial<Task>>(t: T, now = Date.now()): T {
  const out: Record<string, unknown> = slimTask(t);
  for (const k of PHONE_SKIP) delete out[k];
  const p = out.prompt;
  if (typeof p === 'string' && p.length > ARCHIVED_TEXT && now - (t.createdAt ?? 0) > PHONE_FULL_PROMPT) out.prompt = clip(p, ARCHIVED_TEXT);
  const jobs = t.workflow?.jobs;
  if (jobs?.some((j) => typeof j.prompt === 'string' && j.prompt.length > PHONE_JOB_PROMPT)) {
    out.workflow = { ...t.workflow, jobs: jobs.map((j) => (typeof j.prompt === 'string' && j.prompt.length > PHONE_JOB_PROMPT ? { ...j, prompt: clip(j.prompt, PHONE_JOB_PROMPT) } : j)) };
  }
  const work = t.work;
  if (work?.some((w) => typeof w.note === 'string' && w.note.length > PHONE_WORK_NOTE)) {
    out.work = work.map((w) => (typeof w.note === 'string' && w.note.length > PHONE_WORK_NOTE ? { ...w, note: clip(w.note, PHONE_WORK_NOTE) } : w));
  }
  return out as T;
}

/** `?for=phone`: the iPhone app's list (`phoneTask`). Other apps and agents get the list as before. */
export const forPhone = (url: URL) => url.searchParams.get('for') === 'phone';

/** `?archived=none`: the list without the archive (the apps load it in pages, `archivePage`). Without it the whole
 *  list as before (older apps, agents). */
export const withoutArchive = (url: URL) => url.searchParams.get('archived') === 'none';

/** How long an archived task stays in the list without the archive: Undo, the toast and "Agent finished" find it. */
export const RECENT_ARCHIVE = 24 * 3600_000;

/** The phones' list (the phone listener, mobile.ts) keeps a plain archived chat only this long: the rest of the day's
 *  finished chats come in pages with the Archive (`archivePage`), as older ones did already. A phone opens on the list
 *  without them (on a busy server they were a fifth of it); one that leaves the list is `gone` in a delta and stays on
 *  a phone that loaded it in an archive page (iPhone `Store.mergeLoaded`, Android `TaskListMerge.loaded`). */
export const PHONE_RECENT_ARCHIVE = 3600_000;

/**
 * Whether a task is in the list without the archive: every task that is not archived, and the archived ones the apps
 * still show outside the Archive: a workflow's (its runs go on, Workflows), a Bot, open to-dos of its done card
 * ("Your to-dos" across tasks), an open handover offer (`viewFor`: it waits in the recipient's Needs you) and one
 * archived in the last day.
 */
export function inActiveList(t: Pick<Task, 'status' | 'archivedAt' | 'updatedAt' | 'workflow' | 'bot' | 'openTodos' | 'ownerOffer'>, now = Date.now(), recent = RECENT_ARCHIVE): boolean {
  if (t.status !== 'archived') return true;
  if (t.workflow?.jobs?.length || t.bot || t.openTodos?.length || (t.ownerOffer && !t.ownerOffer.taken)) return true;
  return now - archivedTime(t) < recent;
}

/** The list a request asks for: all of it, or without the archive (`inActiveList`; `recent`: how long a plain archived
 *  chat stays, RECENT_ARCHIVE, the phones' PHONE_RECENT_ARCHIVE). */
export const listOf = <T extends Parameters<typeof inActiveList>[0]>(all: T[], url: URL, now = Date.now(), recent = RECENT_ARCHIVE) => (withoutArchive(url) ? all.filter((t) => inActiveList(t, now, recent)) : all);

/** When a task went into the archive: the archive's order (newest first), as the apps sort it. */
export const archivedTime = (t: Pick<Task, 'archivedAt' | 'updatedAt'>) => t.archivedAt ?? t.updatedAt;

export const PAGE = 50;
export const MAX_PAGE = 200;

export type ArchivePage<T> = { tasks: T[]; /** The cursor of the next page, null at the end. */ next: string | null; /** How many tasks the archive holds (matching `q`). */ total?: number };

/** Every term somewhere in the task's title, prompt, brief, folder or id (case and accents do not count). */
export function matches(t: Pick<Task, 'id' | 'title' | 'prompt' | 'cwd'> & { brief?: string }, q: string): boolean {
  return searchMatches([t.title, t.prompt, t.brief, t.cwd, t.id], q);
}

/**
 * One page of the archive, newest first. `before`: the cursor of the page before (`<time>_<id>`, from `next`);
 * `limit`: how many (default 50, at most 200); `q`: only tasks that match all its words. The cursor is a position,
 * not an offset, so a task archived meanwhile neither repeats nor skips a row.
 */
export function archivePage<T extends Pick<Task, 'id' | 'title' | 'prompt' | 'cwd' | 'status' | 'archivedAt' | 'updatedAt'> & { brief?: string }>(
  list: T[],
  opts: { before?: string | null; limit?: number | null; q?: string | null; /** the viewer: the same `viewFor` rule as `archiveCounts` */ person?: string | null },
): ArchivePage<T> {
  const asked = Math.floor(Number(opts.limit));
  const limit = Math.min(MAX_PAGE, asked > 0 ? asked : PAGE);
  const cur = parseCursor(opts.before);
  const q = opts.q ?? '';
  const person = opts.person ?? null;
  let total = 0;
  const after: T[] = [];
  for (const t of list) {
    if (t.status !== 'archived' || viewFor(t as never, person) !== 'archived' || !matches(t, q)) continue;
    // The total includes earlier pages, but only the remaining rows need sorting.
    total++;
    if (!cur || archivedTime(t) < cur.time || (archivedTime(t) === cur.time && t.id < cur.id)) after.push(t);
  }
  after.sort((a, b) => archivedTime(b) - archivedTime(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const tasks = after.slice(0, limit);
  const last = tasks[tasks.length - 1];
  return { tasks, next: after.length > limit && last ? `${archivedTime(last)}_${last.id}` : null, total };
}

/** Counts for the Archive tile, before pagination. A scheduled workflow stays in Scheduled and a handover
 *  offered to the viewer stays in Needs you. The web sidebar gives ended Bots a section of their own. */
export function archiveCounts(list: Task[], person: string | null, admin: boolean) {
  let total = 0, mine = 0, chats = 0, myChats = 0;
  for (const t of list) {
    if (t.status !== 'archived' || viewFor(t, person) !== 'archived') continue;
    total++;
    if (!t.bot) chats++;
    if (person === null || (t.owner ? t.owner === person : admin)) {
      mine++;
      if (!t.bot) myChats++;
    }
  }
  return { total, mine, chats, myChats };
}

export function parseCursor(s: string | null | undefined): { time: number; id: string } | null {
  const m = /^(\d{1,16})_([0-9a-z-]{1,64})$/.exec(String(s ?? ''));
  return m ? { time: Number(m[1]), id: m[2] } : null;
}

/** The archive page's query from a request URL. */
export const archiveQuery = (url: URL) => ({ before: url.searchParams.get('before'), limit: Number(url.searchParams.get('limit')) || null, q: url.searchParams.get('q') });
