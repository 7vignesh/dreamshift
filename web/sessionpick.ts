// The rules of "Bring in sessions" (ImportSessions.tsx): the rows to pick from, what "Recent" ticks, the words.
// Pure, tested in sessionpick.test.ts.
import type { OutsideSession, SessionEngine, SessionPick, SessionSource } from './api.ts';
import { t } from './i18n.ts';
import { agoText } from './ago.ts';

export const ENGINE_LABEL: Record<SessionEngine, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

/** One row: a session and where it is. `key` is unique across sources. */
export type Row = OutsideSession & { from: string; fromName: string; computer: boolean; key: string };

export const rowKey = (from: string, id: string) => `${from}/${id}`;

/** Every source's sessions as rows, newest first. */
export function rowsOf(sources: SessionSource[]): Row[] {
  const rows: Row[] = [];
  for (const s of sources) for (const x of s.sessions) rows.push({ ...x, from: s.id, fromName: s.name, computer: s.computer, key: rowKey(s.id, x.id) });
  return rows.sort((a, b) => b.at - a.at);
}

/** "Recent": the sessions of the last `days` days (default 3), at most 20. */
export function recentKeys(rows: Row[], now = Date.now(), days = 3): Set<string> {
  return new Set(rows.filter((r) => now - r.at <= days * 864e5).slice(0, 20).map((r) => r.key));
}

export const picksOf = (rows: Row[], keys: Set<string>): SessionPick[] => rows.filter((r) => keys.has(r.key)).map((r) => ({ from: r.from, engine: r.engine, id: r.id }));

/** Picks per request: the server brings in at most 100 at once (`MAX_PICKS` in server/sessionimport.ts). */
export const PICKS_PER_REQUEST = 100;

/** The picks in requests of at most `n` each, in order, so "Bring in all" brings in all of them. */
export function batches<T>(list: T[], n = PICKS_PER_REQUEST): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/** Count local dates for both the heading and the row, even when a day lasts 23 or 25 hours. */
function daysAgo(at: number, now: number): number {
  const midnight = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
  return Math.round((midnight(now) - midnight(at)) / 864e5);
}

/** "5 min ago", "3 h ago", "2 days ago", from two weeks on the date (agoText of web/ago.ts). */
export const ago = (at: number, now = Date.now()): string => agoText(at, now, { dayAfter: 14 });

/** The folder's last part, for the row (the whole path is its tooltip). */
export const folderName = (cwd: string | null) => (cwd ? cwd.replace(/\/+$/, '').split('/').pop() || cwd : '');

/** Which engines were found, in words: "Claude Code and Codex" ("und" in German). */
export function enginesFound(rows: Row[]): string {
  const names = [...new Set(rows.map((r) => ENGINE_LABEL[r.engine]))];
  return names.length <= 1 ? (names[0] ?? '') : t('{list} and {last}', { list: names.slice(0, -1).join(', '), last: names[names.length - 1] });
}


/** The heading a row sits under in the pick list: Today, Yesterday, This week, This month, Older. */
export function dayGroup(at: number, now = Date.now()): string {
  const d = daysAgo(at, now);
  if (d <= 0) return 'Today';
  if (d === 1) return 'Yesterday';
  if (d <= 6) return 'This week';
  if (d <= 29) return 'This month';
  return 'Older';
}

/** Rows (newest first) in their day groups, in order. */
export function grouped(rows: Row[], now = Date.now()): { label: string; rows: Row[] }[] {
  const out: { label: string; rows: Row[] }[] = [];
  for (const r of rows) {
    const label = dayGroup(r.at, now);
    if (out[out.length - 1]?.label === label) out[out.length - 1].rows.push(r);
    else out.push({ label, rows: [r] });
  }
  return out;
}
