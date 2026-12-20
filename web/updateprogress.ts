// Update now, step by step: what the update panel shows from the click until the new version runs (or it stopped).
// One model for every computer and the server: the Mac app (scripts/update-mac.sh writes its steps into a progress
// file that electron/main.cjs passes on), the Windows app (Squirrel's download, bytes from the package folder,
// electron/updater.cjs) and a server an admin updates (server/serverupdate.ts, also from the Linux desktop app and the
// browser). Pure, tested in updateprogress.test.ts.

import { t as tr, uiLocale } from './i18n.ts';
import { clip } from './imagerefs.ts';

export type UpdatePhase =
  | 'starting' // asked, nothing reported yet
  | 'waiting' // the server waits for a moment without a working task
  | 'downloading'
  | 'installing'
  | 'building'
  | 'restarting'
  | 'app' // the Mac's desktop app is built again
  | 'finishing' // the Mac: connectors and tools after the restart (kit setup, Cua Driver)
  | 'ready' // done: the new version runs or loads in a moment
  | 'latest' // nothing to do
  | 'failed';

export type UpdateFeed = {
  /** computer: the Mac or Windows app updates this computer; server: an admin updates the server. */
  where: 'mac' | 'windows' | 'server';
  phase: UpdatePhase;
  /** Of the current phase, 0-100, when it is known. */
  percent?: number;
  received?: number;
  total?: number;
  version?: string;
  message?: string;
  /** ms */
  at?: number;
};

export type UpdateStep = { label: string; state: 'done' | 'now' | 'todo' };
export type UpdateView = {
  title: string;
  /** What happens right now, one line. */
  line: string;
  /** Under the line: bytes, a message. */
  detail?: string;
  /** The whole bar, 0-100. */
  percent: number;
  /** The current step has no percent of its own: the bar moves to show that it works. */
  moving: boolean;
  tone: 'busy' | 'done' | 'failed';
  steps: UpdateStep[];
};

const ENDED: UpdatePhase[] = ['ready', 'latest', 'failed'];
export const ended = (f: UpdateFeed | null | undefined) => !!f && ENDED.includes(f.phase);

/** How long the panel stays after the update finished ("Updated", "Up to date"); null while it runs and after a failure (stays until closed). */
export const AUTO_HIDE_MS = 2000;
export const autoHideMs = (f: UpdateFeed | null | undefined): number | null => (f && ended(f) && f.phase !== 'failed' ? AUTO_HIDE_MS : null);

// The steps of each kind, and which step each phase belongs to. English here; updateView translates them.
const STEPS: Record<UpdateFeed['where'], { label: string; phases: UpdatePhase[] }[]> = {
  mac: [
    { label: 'Download', phases: ['starting', 'downloading'] }, // i18n-ignore
    { label: 'Install', phases: ['installing'] }, // i18n-ignore
    { label: 'Build', phases: ['building', 'app'] }, // i18n-ignore
    { label: 'Restart', phases: ['restarting'] }, // i18n-ignore
    { label: 'Finish', phases: ['finishing'] }, // i18n-ignore
  ],
  windows: [
    { label: 'Check', phases: ['starting'] }, // i18n-ignore
    { label: 'Download', phases: ['downloading'] }, // i18n-ignore
    { label: 'Restart', phases: ['restarting'] }, // i18n-ignore
  ],
  server: [
    { label: 'Start', phases: ['starting', 'waiting'] }, // i18n-ignore
    { label: 'Install', phases: ['downloading', 'installing', 'building'] }, // i18n-ignore
    { label: 'Restart', phases: ['restarting'] }, // i18n-ignore
  ],
};

const LINES: Record<UpdatePhase, string> = {
  starting: 'Looking for the newest version…',
  waiting: 'Waiting for a moment without a working chat…',
  downloading: 'Downloading the new version…',
  installing: 'Installing packages…',
  building: 'Building the new version…',
  restarting: 'Restarting into the new version…',
  app: 'Building the desktop app again…',
  finishing: 'Setting up connectors and tools…',
  ready: 'The new version is installed',
  latest: 'Dreamshift is up to date',
  failed: 'The update stopped',
};

export function mb(n: number): string {
  const v = n / (1024 * 1024);
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} MB`;
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));

/** The percent of the current phase: given, or from the bytes. */
export function phasePercent(f: UpdateFeed): number | null {
  if (typeof f.percent === 'number' && Number.isFinite(f.percent)) return clamp(f.percent);
  if (f.total && f.total > 0 && typeof f.received === 'number') return clamp((f.received / f.total) * 100);
  return null;
}

export function updateView(f: UpdateFeed): UpdateView {
  const steps = STEPS[f.where];
  const server = f.where === 'server';
  const version = f.version ? ` ${f.version}` : '';
  if (f.phase === 'latest' || f.phase === 'ready' || f.phase === 'failed') {
    const done = f.phase !== 'failed';
    return {
      title: f.phase === 'latest' ? tr('Up to date') : done ? tr('Updated{version}', { version }) : tr('Update failed'),
      line: f.phase === 'latest' ? (server ? tr('Dreamshift is up to date on this server') : tr('Dreamshift is up to date on this computer')) : done ? (f.where === 'windows' ? tr('Restarting into the new version…') : tr('The new version loads in a moment')) : tr(LINES.failed),
      detail: f.message,
      percent: 100,
      moving: false,
      tone: done ? 'done' : 'failed',
      steps: steps.map((s) => ({ label: tr(s.label), state: done ? 'done' : 'todo' })),
    };
  }
  let at = steps.findIndex((s) => s.phases.includes(f.phase));
  if (at < 0) at = 0;
  const own = phasePercent(f);
  // Each step is an equal share of the bar; a step without its own percent shows a third of its share, moving.
  const percent = clamp(((at + (own ?? 33) / 100) / steps.length) * 100);
  let detail = f.message;
  if (f.phase === 'downloading' && f.total) detail = tr('{received} of {total}', { received: mb(f.received || 0), total: mb(f.total) });
  else if (f.phase === 'downloading' && own !== null) detail = `${Math.round(own)} %`;
  return {
    title: server ? tr('Updating this server{version}', { version }) : tr('Updating this computer{version}', { version }),
    line: tr(LINES[f.phase]),
    detail,
    percent,
    moving: own === null,
    tone: 'busy',
    steps: steps.map((s, i) => ({ label: tr(s.label), state: i < at ? 'done' : i === at ? 'now' : 'todo' })),
  };
}

/** The progress file of the Mac's update script (one JSON object), as a feed; anything odd: null. */
export function parseMacProgress(text: string | null, since = 0): UpdateFeed | null {
  if (!text) return null;
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof raw.phase !== 'string' || !Object.hasOwn(LINES, raw.phase)) return null;
  const phase = raw.phase as UpdatePhase;
  const at = typeof raw.at === 'number' ? raw.at * (raw.at < 1e12 ? 1000 : 1) : 0;
  if (at && at < since) return null; // from an earlier update
  const f: UpdateFeed = { where: 'mac', phase, at: at || Date.now() };
  if (typeof raw.percent === 'number' && Number.isFinite(raw.percent)) f.percent = clamp(raw.percent);
  // clip, not slice: the updater's own words never end in half an emoji.
  if (typeof raw.message === 'string' && raw.message) f.message = clip(raw.message, 300);
  return f;
}

type ServerFacts = { state?: string; message?: string; pending?: boolean; running?: string; checkedAt?: number; updatedAt?: number; working?: number; waitUntil?: number };
/** The server's own state when the admin asked (the answer of POST /api/server-update): its times are the server's clock. */
export type ServerBefore = Pick<ServerFacts, 'running' | 'checkedAt' | 'updatedAt'>;
/** Undefined when the answer has none of them (an older server): then the ask's own time applies (`serverFeed`). */
export const serverBefore = (s: ServerFacts | null | undefined): ServerBefore | undefined =>
  s && (s.running || s.checkedAt || s.updatedAt) ? { running: s.running, checkedAt: s.checkedAt, updatedAt: s.updatedAt } : undefined;

/**
 * A server's update state (GET /api/server-update) since the admin asked at `askedAt`, as a feed. With `before` (the
 * server's state when the admin asked), a result counts as new when the server's own times moved past it or another
 * commit runs: never this device's clock against the server's, which can be seconds apart (an update that had
 * installed then stayed at "Starting" until the panel gave up).
 */
export function serverFeed(s: ServerFacts | null, askedAt: number, unreachable = false, before?: ServerBefore): UpdateFeed {
  const base = { where: 'server' as const, at: Date.now() };
  // The service restarts during an install: the app cannot reach it for a moment.
  if (unreachable) return { ...base, phase: 'restarting' };
  if (!s || s.pending) return { ...base, phase: 'starting' };
  const fresh = (t: number | undefined, was: number | undefined) => !!t && (before ? t > (was ?? 0) : t >= askedAt - 2000);
  // Another commit runs than when the admin asked: it installed (the status file names the deployed commit).
  if (before?.running && s.running && s.running !== before.running && (s.state === 'updated' || s.state === 'current')) return { ...base, phase: 'ready', message: s.message };
  if (s.state === 'waiting') {
    // "2 tasks working · by 14:32 at the latest"
    const parts: string[] = [];
    if (s.working) parts.push(tr(s.working === 1 ? '{n} chat working' : '{n} chats working', { n: s.working }));
    if (s.waitUntil) parts.push(tr('by {time} at the latest', { time: new Date(s.waitUntil).toLocaleTimeString(uiLocale() ?? [], { hour: '2-digit', minute: '2-digit' }) }));
    return { ...base, phase: 'waiting', message: parts.length ? parts.join(' · ') : s.message };
  }
  if (s.state === 'updating') return { ...base, phase: 'installing', message: s.message };
  if (s.state === 'failed' && fresh(s.checkedAt, before?.checkedAt)) return { ...base, phase: 'failed', message: s.message };
  if (s.state === 'updated' && fresh(s.updatedAt, before?.updatedAt)) return { ...base, phase: 'ready', message: s.message };
  if ((s.state === 'current' || s.state === 'updated') && fresh(s.checkedAt, before?.checkedAt)) return { ...base, phase: 'latest' };
  return { ...base, phase: 'starting' };
}
