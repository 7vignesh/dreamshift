// To-dos with a due date, reminders and groups: the pure rules shared by the server (todos.ts: when a reminder fires)
// and the web (Todos.tsx: labels, order). Tested in todos.test.ts.
//
// A due date is local time as the date and time inputs give it: "2026-12-24" (a day, no time) or "2026-12-24T15:00".
// Local is the person's: the web reads it in this device's zone, the server in the person's (`Zone`, cronzone.ts).
// A day without a time is due at DAY_TIME that day: its "due" reminder fires then, the others count back from it.
// `remind`: minutes before the due time; the reminder at the due time itself always fires (0 need not be listed).

import { clip } from './imagerefs.ts';
import { otherYear } from './dayyear.ts';

export const DAY_TIME = '09:00';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** Translates a label for the web (web/i18n.ts useT); the default gives the English text, as the server needs it. */
export type Tr = (key: string, vars?: Record<string, string | number>) => string;
const plain: Tr = (k, v) => (v ? k.replace(/\{(\w+)\}/g, (m, x: string) => (x in v ? String(v[x]) : m)) : k);

/** The reminder steps the editors offer (minutes before the due time). The web translates `label` when it shows it. */
export const REMIND_STEPS: { min: number; label: string }[] = [
  { min: 15, label: '15 min' }, // i18n-ignore: translated where shown,
  { min: 60, label: '1 hour' }, // i18n-ignore: translated where shown,
  { min: 180, label: '3 hours' }, // i18n-ignore: translated where shown,
  { min: 1440, label: '1 day' }, // i18n-ignore: translated where shown,
  { min: 2880, label: '2 days' }, // i18n-ignore: translated where shown,
  { min: 10080, label: '1 week' }, // i18n-ignore: translated where shown,
];

const DUE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;

/** A due date as the inputs give it, or null for anything else (also an impossible date). */
export function cleanDue(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = DUE_RE.exec(v.trim());
  if (!m) return null;
  const [y, mo, d, h = '00', mi = '00'] = m.slice(1).map((x) => x ?? undefined) as string[];
  const date = new Date(+y, +mo - 1, +d, +h, +mi);
  if (date.getFullYear() !== +y || date.getMonth() !== +mo - 1 || date.getDate() !== +d || +h > 23 || +mi > 59) return null;
  return v.trim();
}

export const hasTime = (due: string) => due.includes('T');

/** Turns a wall-clock time (a UTC time stamp whose fields are the wall clock's) into the instant in the person's zone.
 *  The server passes one (cronzone.ts `dueZone`); without one it is this device's zone. */
export type Zone = (wall: number) => number;

/** When a due date is due (ms, local time, or in `zone`). */
export function dueAt(due: string, zone?: Zone): number {
  const m = DUE_RE.exec(due);
  if (!m) return NaN;
  const [h, mi] = (m[4] ? `${m[4]}:${m[5]}` : DAY_TIME).split(':').map(Number);
  return zone ? zone(Date.UTC(+m[1], +m[2] - 1, +m[3], h, mi)) : new Date(+m[1], +m[2] - 1, +m[3], h, mi).getTime();
}

/** Reminder steps as given (minutes before, whole numbers, at most four weeks, no duplicates, largest first). */
export function cleanRemind(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<number>();
  for (const x of v) {
    const n = Math.round(Number(x));
    if (Number.isFinite(n) && n > 0 && n <= 28 * 1440) out.add(n);
  }
  return [...out].sort((a, b) => b - a).slice(0, 8);
}

/** "1 day", "3 hours", "90 min": a reminder step for the person. */
export function remindLabel(min: number, tr: Tr = plain): string {
  const step = REMIND_STEPS.find((s) => s.min === min);
  if (step) return tr(step.label);
  if (min % 10080 === 0) return tr('{n} weeks', { n: min / 10080 });
  if (min % 1440 === 0) return tr('{n} days', { n: min / 1440 });
  if (min % 60 === 0) return tr('{n} hours', { n: min / 60 });
  return tr('{n} min', { n: min });
}

export type Fire = { key: string; at: number; before: number };

/** Every reminder of a to-do, earliest first: one per step and the due time itself. The key names the step and the
 *  due date, so a new due date arms them again. */
export function fireTimes(due: string, remind: number[] = [], zone?: Zone): Fire[] {
  const base = dueAt(due, zone);
  if (!Number.isFinite(base)) return [];
  return [...new Set([...remind, 0])].map((before) => ({ key: `${before}@${due}`, at: base - before * MIN, before })).sort((a, b) => a.at - b.at);
}

/** What fires now: reminders that are due and not sent yet. One that was due more than `late` ago (the service was
 *  off) is only marked, not sent, except the due one itself. */
export function dueFires(due: string, remind: number[], fired: string[], now: number, zone?: Zone, late = 12 * 3600_000): { send: Fire[]; skip: Fire[] } {
  const send: Fire[] = [];
  const skip: Fire[] = [];
  for (const f of fireTimes(due, remind, zone)) {
    if (f.at > now || fired.includes(f.key)) continue;
    (f.before === 0 || now - f.at <= late ? send : skip).push(f);
  }
  // Several at once (a to-do made late, a restart): only the latest is worth a notification.
  if (send.length > 1) skip.push(...send.splice(0, send.length - 1));
  return { send, skip };
}

/** Reminders already past when a to-do gets its due date (or a new one): marked so they never fire late. The due one
 *  itself stays armed when it is still ahead. */
export function pastFires(due: string, remind: number[], now: number, zone?: Zone): string[] {
  return fireTimes(due, remind, zone).filter((f) => f.at <= now).map((f) => f.key);
}

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export type Tone = 'overdue' | 'today' | 'soon' | 'later';

/** Calendar days from today to `at`: 0 today, 1 tomorrow, -1 yesterday (rounded, so a day the clocks change counts as one). */
function daysAway(at: number, now: number): number {
  const startOf = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
  return Math.round((startOf(at) - startOf(now)) / DAY);
}

/** "Today 15:00", "Tomorrow", "Fri", "24 Dec", "3 days overdue": a due date for a row, and how urgent it is. */
export function dueLabel(due: string, now = Date.now(), tr: Tr = plain): { text: string; tone: Tone } {
  const at = dueAt(due);
  const d = new Date(at);
  const today = new Date(now);
  const time = hasTime(due) ? ` ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '';
  const days = daysAway(at, now);
  const overdue = hasTime(due) ? at < now : days < 0;
  if (overdue) {
    if (days < 0) return { text: days === -1 ? tr('Yesterday{time}', { time }) : tr('{n} days overdue', { n: -days }), tone: 'overdue' };
    return { text: tr('Today{time}', { time }), tone: 'overdue' };
  }
  if (sameDay(d, today)) return { text: tr('Today{time}', { time }), tone: 'today' };
  if (days === 1) return { text: tr('Tomorrow{time}', { time }), tone: 'soon' };
  if (days < 7) return { text: `${tr(WD[d.getDay()])}${time}`, tone: days <= 3 ? 'soon' : 'later' };
  const year = otherYear(at, now) ? ` ${d.getFullYear()}` : '';
  return { text: `${tr('{day} {month}', { day: d.getDate(), month: tr(MO[d.getMonth()]) })}${year}${time}`, tone: 'later' };
}

export type Bucket = 'Overdue' | 'Today' | 'Next 7 days' | 'Later' | 'No date';
export const BUCKETS: Bucket[] = ['Overdue', 'Today', 'Next 7 days', 'Later', 'No date'];

/** Which heading a to-do sorts under in the list: by calendar day, like its label, so a day is never split in two. */
export function bucketOf(due: string | null | undefined, now = Date.now()): Bucket {
  if (!due) return 'No date';
  const { tone } = dueLabel(due, now);
  if (tone === 'overdue') return 'Overdue';
  if (tone === 'today') return 'Today';
  return daysAway(dueAt(due), now) < 7 ? 'Next 7 days' : 'Later';
}

/** The list's order: by due time (earliest, so overdue, first), then the ones without a date, newest first. */
export function byDue<T extends { due?: string | null; at: number }>(a: T, b: T): number {
  if (a.due && b.due) return dueAt(a.due) - dueAt(b.due) || b.at - a.at;
  if (a.due) return -1;
  if (b.due) return 1;
  return b.at - a.at;
}

/** The group filter after the groups loaded: a group that is gone (removed here or on another device) shows All (#4844). */
export const cleanTodoFilter = (filter: string, groups: { id: string }[]) =>
  filter === 'all' || filter === 'none' || groups.some((g) => g.id === filter) ? filter : 'all';

/** How the list groups open to-dos (this device, `todos:by`): by due date (the default) or by priority. */
export type TodoGrouping = 'due' | 'priority';
export const cleanGrouping = (v: string | null | undefined): TodoGrouping => (v === 'priority' ? 'priority' : 'due');

/** The headings by priority (web/issues.ts PRIORITY_NAMES): urgent first, no priority last. */
export type PrioBucket = 'Urgent' | 'High' | 'Medium' | 'Low' | 'No priority';
export const PRIO_BUCKETS: PrioBucket[] = ['Urgent', 'High', 'Medium', 'Low', 'No priority'];
export function prioBucketOf(priority: number | null | undefined): PrioBucket {
  return priority && priority >= 1 && priority <= 4 ? PRIO_BUCKETS[priority - 1] : 'No priority';
}

/** A group's name: trimmed, one line, at most 40 characters, never half an emoji (clip). */
export function cleanGroupName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = clip(v.replace(/\s+/g, ' ').trim(), 40);
  return s || null;
}

/** The colours a group can have (the list's dot); a new group takes the next one not in use. */
export const GROUP_COLORS = ['#2563eb', '#16a34a', '#d97706', '#9333ea', '#dc2626', '#0891b2', '#db2777', '#65a30d'];
export function nextColor(used: string[]): string {
  return GROUP_COLORS.find((c) => !used.includes(c)) ?? GROUP_COLORS[used.length % GROUP_COLORS.length];
}
