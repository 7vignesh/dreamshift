// One scheduled job added to a task: the `schedule` tool of an agent (tools.ts) and the New task screen's Repeat
// (POST /api/tasks with `repeat`, routes/tasks.ts) both go through `addJob`, so both keep the same rules.
import { randomUUID } from 'node:crypto';
import { isOneDateCron } from '../web/repeat.ts';
import { clip } from '../web/imagerefs.ts';
import { type By, activity } from './activity.ts';
import { nameJobs } from './runner.ts';
import { nextCron, timeLabel, zoneForEdit, zoneOrNull } from './cronzone.ts';
import { GATE_MIN_GAP, minGap } from './schedgate.ts';
import { getTask, updateTask, type Task } from './store.ts';
import { metrics } from './goaltypes.ts';

/** A cron with single spaces between its fields: "0  9 * * *" and "0 9 * * *" are the same job. */
export const normalizeCron = (raw: string) => raw.trim().replace(/\s+/g, ' ');

export { isOneDateCron };

export type CronCheck = { ok: true; cron: string; next: number } | { ok: false; why: 'invalid' | 'one-date' | 'often'; gap?: number };

/** The rules every new job's cron meets: valid, recurring, and at most once an hour unless it has a gate. `next` is
 *  its next run on the wall clock of `tz` (the server's zone without one). */
export function checkCron(raw: string, gate?: string, tz?: string | null): CronCheck {
  const cron = normalizeCron(raw);
  const next = nextCron(cron, Date.now(), tz);
  if (next === null) return { ok: false, why: 'invalid' };
  if (isOneDateCron(cron)) return { ok: false, why: 'one-date' };
  const gap = minGap(cron, (c, from) => nextCron(c, from, tz));
  if (!gate && gap !== null && gap < GATE_MIN_GAP) return { ok: false, why: 'often', gap };
  return { ok: true, cron, next };
}

export type JobArgs = {
  cron: string;
  prompt: string;
  gate?: string;
  /** default true: each run is a new short session */
  fresh?: boolean;
  /** fresh runs: the connectors the run gets; null: every connector of the task (a job a person set up) */
  connectors?: string[] | null;
  model?: string;
  title?: string;
  about?: string;
  /** who set it up, for the activity row (activity.ts byOf) */
  by?: By;
  /** the time zone of the app that set it up (`tz` in the request); none: the existing job's own zone, else the person's current one */
  tz?: unknown;
  /** its first run is now (New task's Repeat): Scheduled shows it as its last run, and the job is the person's (`repeat`) */
  ranNow?: boolean;
};

/** The task's job with this cron (any spacing) that is not a Bot's goal check: a schedule with the same time never
 *  takes a goal check over (or resumes it). */
export function jobWithCron(t: Task | undefined, cron: string) {
  const goalIds = new Set(metrics(t?.bot).map((g) => g.id));
  const want = normalizeCron(cron);
  return t?.workflow?.jobs.find((j) => !goalIds.has(j.id) && normalizeCron(j.cron) === want);
}

/** Adds (or, for the same cron, replaces) a job of the task using the cron returned by `checkCron`. */
export function addJob(taskId: string, args: JobArgs) {
  const t = getTask(taskId);
  const { cron } = args;
  const current = t?.workflow?.jobs ?? [];
  const goalIds = new Set(metrics(t?.bot).map((g) => g.id));
  const old = jobWithCron(t, cron);
  // "Every day 9:00" is 9:00 where the person is (#1170): the app's zone, else the existing job's own zone (the same cron keeps it), else the person's current one.
  // A missing or unknown zone in the request is no wish here (only Edit schedule can ask to follow the person).
  const { tz: own, run: tz } = zoneForEdit(t?.owner, old, zoneOrNull(args.tz) ?? undefined);
  const jobs = current.filter((j) => goalIds.has(j.id) || normalizeCron(j.cron) !== cron);
  const next = nextCron(cron, Date.now(), tz)!;
  const gate = args.gate?.trim() || undefined;
  const model = args.model?.trim() || undefined;
  // clip, not slice: half an emoji is invalid text for the phone apps' decoders.
  const title = clip(args.title?.trim() ?? '', 48) || (old?.prompt === args.prompt ? old?.title : undefined);
  const about = clip(args.about?.replace(/\s+/g, ' ').trim() ?? '', 200) || old?.about;
  const fresh = args.fresh !== false;
  const connectors = fresh && args.connectors ? args.connectors : null;
  // New task's Repeat is the person's own schedule, also when the same cron changes it later: no forgotten monitor (straycron.ts).
  const repeat = args.ranNow || old?.repeat;
  // The same cron again: the same job (its id names its state file), resumed if it was paused.
  jobs.push({ id: old?.id ?? randomUUID().slice(0, 8), ...(old?.stateTaskId ? { stateTaskId: old.stateTaskId } : {}), cron, prompt: args.prompt, ...(title ? { title } : {}), ...(about ? { about } : {}), ...(old?.last ? { last: old.last } : {}), nextRunAt: next, ...(own ? { tz: own } : {}), ...(args.ranNow ? { lastRunAt: Date.now() } : {}), ...(repeat ? { repeat: true } : {}), ...(gate ? { gate } : {}), ...(fresh ? { fresh: true } : {}), ...(model ? { model } : {}), ...(connectors ? { connectors } : {}) });
  updateTask(taskId, { workflow: { jobs } });
  if (!title) void nameJobs(taskId).catch(() => {});
  const extras = [gate && 'with a gate', fresh && 'fresh sessions', connectors && (connectors.length ? `connectors: ${connectors.join(', ')}` : 'no connectors'), model].filter(Boolean).join(', ');
  activity(taskId, 'schedule', `${old?.paused ? 'Resumed' : 'Scheduled'} ${cron}${extras ? ` (${extras})` : ''}, next run ${timeLabel(next, tz)}${tz ? ` (${tz})` : ''}`, args.by ? { by: args.by } : undefined);
  return { next, fresh, connectors, task: t, tz };
}
