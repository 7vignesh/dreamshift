// A subagent's progress on the step that started it (pure, shared by the server and the web; the phone apps port it).
// The server copies a subagent's state (task.subagents, runner.ts) onto its `agent` step as `sub`; every client shows
// it the same way: closed, a quiet meta after the label ("Running · 12 tool uses · 1m 4s", "8 tool uses · 2m 3s",
// "Failed · 3 tool uses"); opened, its result summary. shared/items/stepsub.cases.json holds the cases for all three apps.
import { clip } from '../../web/imagerefs.ts';

export type SubStatus = 'running' | 'completed' | 'failed' | 'stopped';
/** A subagent's state as its step carries it. */
export type StepSub = { status: SubStatus; toolUses?: number; tokens?: number; summary?: string; startedAt?: number; endedAt?: number };

/** A part of the meta line: a key to translate (with its vars), or a text that reads the same in every language. */
export type MetaPart = { key: string; vars?: Record<string, string | number> } | { text: string };

/** The longest summary a step keeps. */
export const SUB_SUMMARY_MAX = 400;

/** A duration in short words that read the same in every language ("4s", "1m 4s", "1h 5m"); at least 1s. */
export function stepTime(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

const STATUS_KEY: Partial<Record<SubStatus, string>> = { running: 'Running', failed: 'Failed', stopped: 'Stopped' };

/** The meta line's parts: the state (none when it finished well), the tool uses, the time it ran (to `now` while it
 *  runs). Unknown or broken values are left out, never shown as NaN or a negative time. */
export function subMeta(sub: StepSub | null | undefined, now: number): MetaPart[] {
  if (!sub || typeof sub !== 'object') return [];
  const out: MetaPart[] = [];
  const key = STATUS_KEY[sub.status];
  if (key) out.push({ key });
  const n = sub.toolUses;
  if (typeof n === 'number' && Number.isFinite(n) && n > 0) out.push(n === 1 ? { key: '1 tool use' } : { key: '{n} tool uses', vars: { n: Math.round(n) } });
  const start = sub.startedAt;
  const end = sub.status === 'running' ? now : sub.endedAt;
  if (typeof start === 'number' && typeof end === 'number' && Number.isFinite(start) && Number.isFinite(end) && end >= start && start > 0) out.push({ text: stepTime(end - start) });
  return out;
}

type Tr = (key: string, vars?: Record<string, string | number>) => string;

/** The meta line in the app's language, its parts joined by " · " ("" when there is nothing to say). */
export function subMetaText(sub: StepSub | null | undefined, now: number, tr: Tr): string {
  return subMeta(sub, now)
    .map((p) => ('text' in p ? p.text : tr(p.key, p.vars)))
    .join(' · ');
}

/** Every key the meta line uses (each has German on the web, iOS and Android; shared/items/stepsub.test.ts). */
export const SUB_KEYS = ['Running', 'Failed', 'Stopped', '1 tool use', '{n} tool uses', 'Subagent result'];

/** A subagent of the task (server store.ts Subagent) as its step's `sub`: only the fields a step shows, the summary cut. */
export function stepSubOf(a: { status: SubStatus; toolUses?: number; tokens?: number; summary?: string; startedAt?: number; endedAt?: number }): StepSub {
  const summary = typeof a.summary === 'string' ? clip(a.summary.trim(), SUB_SUMMARY_MAX) : '';
  return {
    status: a.status,
    ...(typeof a.toolUses === 'number' ? { toolUses: a.toolUses } : {}),
    ...(typeof a.tokens === 'number' ? { tokens: a.tokens } : {}),
    ...(summary ? { summary } : {}),
    ...(typeof a.startedAt === 'number' ? { startedAt: a.startedAt } : {}),
    ...(typeof a.endedAt === 'number' ? { endedAt: a.endedAt } : {}),
  };
}
