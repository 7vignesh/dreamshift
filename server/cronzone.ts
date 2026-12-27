// Scheduled jobs in the person's time zone (#1170): "Every day 9:00" is 9:00 where the person is, not where the server
// is. Like reminders (#949), the app sends its time zone (`tz`): the job keeps the one it was made or edited in
// (WorkflowJob.tz); a job without one (made before, or by an agent) follows the person's current zone (Settings
// `timeZone`, which the app reports on start); without that the server's own zone, as before.
import { isMultiplayer } from './people.ts';
import { getSettings } from './settings.ts';
import { listTasks, updateTask } from './store.ts';
import { instantOf, wallOf } from '../web/wallclock.ts';

/** A time zone name this server knows ("America/Los_Angeles"), else null. */
export function zoneOrNull(tz: unknown): string | null {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** A to-do's due date in the person's zone (web/todos.ts `Zone`): turns its wall clock into the instant, a skipped time
 *  into the time the clock skipped to, a doubled one into the first. Undefined without a known zone (the server's). */
export function dueZone(tz: string | null | undefined): ((wall: number) => number) | undefined {
  const zone = zoneOrNull(tz);
  return zone ? (wall) => instantOf(wall, -Infinity, zone)! : undefined;
}

const DAY = 86_400_000;
/** Next time (ms) a 5-field cron matches, after `from`, on the wall clock of `tz` (the server's zone when none or
 *  unknown). Null when the cron is invalid. */
export function nextCron(expr: string, from: number, tz?: string | null): number | null {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  // `max`: the highest number the field may name; `open`: where `*` and a step without an end ("1/2") stop;
  // `sunday7`: the day of week, where 7 is Sunday too (see `dow` below).
  const parse = (field: string, min: number, max: number, open = max, sunday7 = false): Set<number> | null => {
    const out = new Set<number>();
    for (const part of field.split(',')) {
      const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
      if (!m) return null;
      const step = m[2] ? Number(m[2]) : 1;
      let lo = min;
      let hi = open;
      if (m[1] !== '*') {
        const [a, b] = m[1].split('-').map(Number);
        lo = a;
        hi = b ?? (m[2] ? open : a);
        // Sunday as 7 at the start of a part that runs below it ("7-1", "7/2") is 0, as it always was here.
        if (sunday7 && lo === 7 && hi < 7) lo = 0;
      }
      if (step < 1 || lo < min || hi > max || lo > hi) return null;
      for (let v = lo; v <= hi; v += step) out.add(v);
    }
    return out;
  };
  const min = parse(f[0], 0, 59);
  const hour = parse(f[1], 0, 23);
  const dom = parse(f[2], 1, 31);
  const mon = parse(f[3], 1, 12);
  // Day of week: 0 and 7 are both Sunday (crontab(5)). Numbers go up to 7, so a range may end on Sunday ("6-7" the
  // weekend, "0-7" every day); `*` and a step without an end still stop at Saturday. Then 7 counts as 0.
  const dow7 = parse(f[4], 0, 7, 6, true);
  const dow = dow7 && new Set([...dow7].map((v) => v % 7));
  if (!min || !hour || !dom || !mon || !dow) return null;
  // A day field that starts with `*` (`*`, `*/1`, `*/2`) is a star field, not a restriction (crontab(5)): with it the
  // two day fields must both match, so `*/2` still keeps only every other day. Only two restricted day fields use
  // cron's OR rule below.
  const anyDay = (field: string) => field.startsWith('*');
  const domAny = anyDay(f[2]);
  const dowAny = anyDay(f[4]);
  const zone = zoneOrNull(tz) ?? undefined;
  // Walk the wall clock (a UTC date whose fields are the zone's), then turn the match into an instant.
  const wall = wallOf(from, zone);
  // Right after the clock jumped forward, the times it skipped still run (2:30 at 3:30, #2468). `jump`: how far it
  // went forward in the last day. For that long the walk starts on the clock from before the jump; keep the earliest candidate
  // until we reach a real match after the current wall time.
  const jump = wall - wallOf(from - DAY, zone) - DAY;
  // A wildcard or step in the time fields is a cadence; explicit times stay fixed.
  const interval = (min.size > 1 && /[*\/]/.test(f[0])) || (hour.size > 1 && /[*\/]/.test(f[1]));
  // Before a fall-back, a wall time at or before the current clock can still be ahead in real time.
  const repeat = interval ? Math.max(0, wall + DAY - wallOf(from + DAY, zone)) : 0;
  const d = new Date(jump > 0 ? wallOf(from - jump, zone) + jump : wall - repeat);
  let earliest = Infinity;
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);
  for (let i = 0; i < 200_000; i++) {
    if (!mon.has(d.getUTCMonth() + 1)) {
      d.setUTCMonth(d.getUTCMonth() + 1, 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const dayOk = domAny || dowAny ? dom.has(d.getUTCDate()) && dow.has(d.getUTCDay()) : dom.has(d.getUTCDate()) || dow.has(d.getUTCDay());
    if (!dayOk) {
      d.setUTCDate(d.getUTCDate() + 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!hour.has(d.getUTCHours())) {
      d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!min.has(d.getUTCMinutes())) {
      d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    // Fixed times use their first occurrence, even if the scheduler checks again after the clock went back.
    const at = instantOf(d.getTime(), !interval && jump < 0 ? -Infinity : from, zone);
    if (at !== null && at > from) {
      earliest = Math.min(at, earliest);
      // Even before the jump, a skipped time can land after the next real match (2:15 becomes
      // 2:45 on Lord Howe, after 2:40). Keep looking until the clock actually shows the match.
      if (d.getTime() > wall && wallOf(at, zone) === d.getTime()) return earliest;
    }
    d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0);
  }
  return null;
}

/** The person's current time zone (Settings `timeZone`, reported by their app), else null. `owner`: a task's owner. */
export function personZone(owner?: string | null): string | null {
  try {
    return zoneOrNull(getSettings(isMultiplayer() ? (owner ?? null) : null).timeZone);
  } catch {
    // Not a person of this server (any more).
    return null;
  }
}

/** A zone name as TZ reads it. Node also takes an offset such as "+05:30" as a zone, which TZ reads otherwise. */
const ZONE_NAME = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/;

/** The TZ of an agent turn of this task (#2864): the person's zone, so the engine's "today" and `date` in its shell are
 *  theirs, on every engine and place. Nothing without a known zone (the machine's own, as before) and nothing in an
 *  incognito task (it knows nothing of the person). */
export function sessionZoneEnv(task: { owner?: string | null; incognito?: boolean }): Record<string, string> {
  if (task.incognito) return {};
  const tz = personZone(task.owner);
  return tz && ZONE_NAME.test(tz) ? { TZ: tz } : {};
}

/** The time zone a job of this task runs in: its own (set when it was made or edited in the app), else the person's
 *  current one, else null (the server's). */
export function jobZone(task: { owner?: string | null }, job: { tz?: string | null }): string | null {
  return zoneOrNull(job.tz) ?? personZone(task.owner);
}

/** The zone of a job that is made or gets a new time, one rule for every way in (addJob, Edit schedule; #1170, #2386,
 *  #3964, #7992): a zone the app sends wins; `null` follows the person (nothing is kept with the job, so its time moves
 *  with them); none keeps the job's own, and a new job gets the person's current one. `tz` is what the job keeps
 *  (undefined: none), `run` the zone its next run is reckoned in. */
export function zoneForEdit(owner: string | null | undefined, job: { tz?: string | null } | undefined, requested: unknown): { tz: string | undefined; run: string | null } {
  if (requested === null) return { tz: undefined, run: personZone(owner) };
  const own = zoneOrNull(requested) ?? (job ? zoneOrNull(job.tz) : personZone(owner));
  return { tz: own ?? undefined, run: own ?? personZone(owner) };
}

/** A clock time for an activity row or a message to the agent: "09:00", in `tz`, else the server's zone. */
export function clockLabel(at: number, tz?: unknown): string {
  const zone = zoneOrNull(tz);
  return new Date(at).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', ...(zone ? { timeZone: zone } : {}) });
}

/** A time for an activity row: "Mon 21 Nov, 09:00", in `tz`, else the server's zone. A day in another year names it
 *  ("Fri, 17 Dec 2027, 09:00"): a yearly job's next run never reads as yesterday. */
export function timeLabel(at: number, tz?: unknown, now = Date.now()): string {
  const zone = zoneOrNull(tz);
  const inZone: Intl.DateTimeFormatOptions = zone ? { timeZone: zone } : {};
  const year = (t: number) => new Date(t).toLocaleString('en-GB', { year: 'numeric', ...inZone });
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short', ...(year(at) !== year(now) ? { year: 'numeric' } : {}), hour: '2-digit', minute: '2-digit', ...inZone };
  return new Date(at).toLocaleString('en-GB', opts);
}

/**
 * The person's app reported a new time zone: their jobs without a zone of their own plan their next run on its wall
 * clock now (not only after the next run), paused ones too, so Resume runs at the new zone's time. An active run
 * that is already due and a job with its own zone stay.
 */
export function replanJobs(owner: string | null, now = Date.now()): number {
  let n = 0;
  for (const t of listTasks()) {
    if (isMultiplayer() && (t.owner ?? null) !== owner) continue;
    const jobs = t.workflow?.jobs;
    if (!jobs?.length) continue;
    let changed = false;
    const next = jobs.map((j) => {
      if (zoneOrNull(j.tz) || (!j.paused && j.nextRunAt <= now)) return j;
      const at = nextCron(j.cron, now, jobZone(t, j));
      if (at === null || at === j.nextRunAt) return j;
      changed = true;
      n++;
      return { ...j, nextRunAt: at };
    });
    if (changed) updateTask(t.id, { workflow: { jobs: next } });
  }
  return n;
}
