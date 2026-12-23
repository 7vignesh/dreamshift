// Site reports to the Dreamshift team (docs/hard-sites.md): a person ticked "Report to Dreamshift" on a blocked-site card
// (siteblock.ts) and picked an option there. Nothing leaves without that click, never an agent's call.
//
// What leaves (schema taskdesk.site-report/1): the site's registrable domain, the kind of block (whose bot check), the
// exit it came through (the server's own address, a proxy or VPN, the residential IP), whether the site is on Dreamshift's list
// already, the Dreamshift version, and `server`: an HMAC of the site with this install's own random key, so the receiver
// counts different servers per site without being able to link one server's reports across sites. No address path,
// page, account, name or IP of anyone (the receiver keeps no request addresses either: site-reports/README.md).
//
// Sending: POST JSON to TASKDESK_SITE_REPORT_URL (default the team's receiver; `off`, or TASKDESK_REPORT_URL=off, keeps
// nothing and sends nothing), 15 s, no redirects. Not answered: kept and tried again every hour for 7 days. At most
// DAY_MAX a day. State in <data>/site-reports.json (0600).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appVersion } from './bugreport.ts';
import { hardSiteOf } from './hardsites.ts';
import type { BlockExit, BlockHow } from './siteblock.ts';
import { homeData } from './datahome.ts';

export const SITE_SCHEMA = 'taskdesk.site-report/1';
export const DEFAULT_SITE_REPORT_URL = 'https://site-reports.taskdesk.dev/v1/report';
const DAY_MAX = 30;
const KEEP_MS = 7 * 24 * 3600_000;
const RETRY_MS = 3600_000;

export type SiteReport = { schema: string; site: string; how: BlockHow; exit: BlockExit; listed: boolean; version: string; server: string };
type Queued = { report: SiteReport; at: number; tries: number };
/** days: what went out per day (site|how|exit), for the daily cap and to send the same thing once a day */
type State = { key: string; queue: Queued[]; days: Record<string, string[]> };

/** Where site reports go, or null when sending is off. */
export function siteReportUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (/^off$/i.test(env.TASKDESK_REPORT_URL?.trim() ?? '')) return null;
  const v = env.TASKDESK_SITE_REPORT_URL?.trim();
  if (!v) return DEFAULT_SITE_REPORT_URL;
  if (/^off$/i.test(v)) return null;
  return /^https:\/\//.test(v) || /^http:\/\/127\.0\.0\.1[:/]/.test(v) ? v : null;
}

const file = (env: NodeJS.ProcessEnv) => path.join(env.TASKDESK_DATA ?? homeData(env.HOME || env.USERPROFILE || undefined), 'site-reports.json');

function load(env: NodeJS.ProcessEnv): State {
  try {
    const s = JSON.parse(fs.readFileSync(file(env), 'utf8')) as Partial<State>;
    if (typeof s.key === 'string' && /^[0-9a-f]{64}$/.test(s.key)) return { key: s.key, queue: Array.isArray(s.queue) ? s.queue : [], days: s.days && typeof s.days === 'object' ? s.days : {} };
  } catch {
    // none yet
  }
  return { key: crypto.randomBytes(32).toString('hex'), queue: [], days: {} };
}

function save(s: State, env: NodeJS.ProcessEnv) {
  const f = file(env);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f + '.tmp', JSON.stringify(s), { mode: 0o600 });
  fs.renameSync(f + '.tmp', f);
}

/** This install's id for one site: the same server reports the same site under the same id, other sites under others. */
export const serverIdFor = (key: string, site: string): string => crypto.createHmac('sha256', key).update(`site:${site}`).digest('hex').slice(0, 32);

/** The report as it leaves (pure). */
export function buildSiteReport(key: string, r: { site: string; how: BlockHow; exit: BlockExit }, version = appVersion()): SiteReport {
  return { schema: SITE_SCHEMA, site: r.site, how: r.how, exit: r.exit, listed: !!hardSiteOf(r.site), version, server: serverIdFor(key, r.site) };
}

type Fetcher = (url: string, init: RequestInit) => Promise<{ status: number }>;

/** One queued report: the time it was ticked and this install's id for its site. */
const queuedId = (q: Queued) => `${q.at}|${q.report.server}`;

/** Sends what waits; keeps what the receiver did not take (a 4xx other than 429 is dropped: it would never pass). */
export async function flushSiteReports(env: NodeJS.ProcessEnv = process.env, fetcher: Fetcher = fetch as Fetcher, now = Date.now()): Promise<number> {
  const url = siteReportUrl(env);
  const s = load(env);
  if (!url) {
    if (s.queue.length) save({ ...s, queue: [] }, env);
    return 0;
  }
  if (!s.queue.length) return 0;
  let sent = 0;
  const keep: Queued[] = [];
  for (const q of s.queue) {
    if (now - q.at > KEEP_MS) continue;
    if (q.tries > 0 && now - q.at < q.tries * RETRY_MS) {
      keep.push(q);
      continue;
    }
    try {
      const res = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': `Taskdesk/${q.report.version}` }, body: JSON.stringify(q.report), redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      if (res.status >= 200 && res.status < 300) sent++;
      else if (res.status >= 400 && res.status < 500 && res.status !== 429) continue;
      else keep.push({ ...q, tries: q.tries + 1 });
    } catch {
      keep.push({ ...q, tries: q.tries + 1 });
    }
  }
  // A report ticked while this flush waited on the receiver was saved (queueSiteReport) after the queue was read here:
  // it stays for the next flush instead of being written over.
  const read = new Set(s.queue.map(queuedId));
  const now2 = load(env);
  save({ ...now2, queue: [...keep, ...now2.queue.filter((q) => !read.has(queuedId(q)))] }, env);
  return sent;
}

/** Sends what waits: once at start (a report kept before a restart) and every hour. */
export function startSiteReports(env: NodeJS.ProcessEnv = process.env) {
  void flushSiteReports(env).catch(() => {});
  setInterval(() => void flushSiteReports(env).catch(() => {}), RETRY_MS).unref();
}

/** A ticked blocked-site card: the report goes out now (or later, when the receiver does not answer). */
export function queueSiteReport(r: { site: string; how: BlockHow; exit: BlockExit }, env: NodeJS.ProcessEnv = process.env, now = Date.now()): boolean {
  if (!siteReportUrl(env)) return false;
  const s = load(env);
  const day = new Date(now).toISOString().slice(0, 10);
  const today = Array.isArray(s.days[day]) ? s.days[day] : [];
  const what = `${r.site}|${r.how}|${r.exit}`;
  // The same site, block and exit once a day is enough: the receiver counts servers, not clicks.
  if (today.length >= DAY_MAX || today.includes(what)) return false;
  const report = buildSiteReport(s.key, r);
  save({ key: s.key, queue: [...s.queue, { report, at: now, tries: 0 }], days: { [day]: [...today, what] } }, env);
  void flushSiteReports(env).catch(() => {});
  return true;
}
