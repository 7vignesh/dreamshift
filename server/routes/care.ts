// Care (care.ts, docs/care.md): the one status and settings API of Settings › Maintenance, and the calls the repair turns and
// the nightly care run make. Each person's own (their failure log, their settings).
//   GET  /api/care[?days=7]                the status: settings, nightly care, updates, the failure log
//   POST /api/care/settings                {repair?, reports?, nightly?}: the person or their own agents
//   POST /api/care/failures/<id>           {cause?, note?, fixed?, report?: {url}}: what a repair or the nightly run found
//   GET  /api/care/failures/<id>/report    the masked report of a failure (what an upstream issue may hold)
//   POST /api/care/failures/<id>/send      sends that report privately to the Dreamshift team (no GitHub login); only
//                                          while upstream reports are on
//   POST /api/care/nightly                 {summary}: what the nightly care run did
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { getTask } from '../store.ts';
import { getSettings, saveSettings } from '../settings.ts';
import { isServer } from '../mode.ts';
import { actingPerson } from '../authz.ts';
import { getPerson, isMultiplayer } from '../people.ts';
import { githubLogin } from '../github.ts';
import { serverUpdate } from '../serverupdate.ts';
import { thisComputerChannel } from '../devices.ts';
import { versionInfo } from '../serverversion.ts';
import { nightlyStatus, setNightly } from '../retro.ts';
import { CARE_REPORTS, careReportsOf, loadCare, patchFailure, summary, withCare, type CareReports, type Failure } from '../care.ts';
import { buildReport, overLimit, previewOf, reportRepo, reportUrl, sendReport, type Report } from '../bugreport.ts';
import { clip } from '../../web/imagerefs.ts';

/** The masked report of a failure: the task's state, steps and error, as a bug report would hold them. */
function reportOf(person: string | null, f: Failure): Report {
  const task = getTask(f.task) ?? null;
  const summaryText = `${f.kind}${f.cron ? ` (job ${f.cron})` : ''}: ${f.text}${f.count > 1 ? ` (${f.count} times)` : ''}${f.note ? `\nFound: ${f.note}` : ''}`;
  return buildReport({ person, source: 'error', kind: 'bug', summary: summaryText, task, include: { screenshot: false }, screenshot: null });
}

export function careStatus(person: string | null, days = 7) {
  const file = loadCare(person);
  const now = Date.now();
  const since = now - days * 86400_000;
  const s = getSettings(person);
  const failures = file.failures.filter((f) => f.last >= since).sort((a, b) => b.last - a.last).slice(0, 100);
  const login = (() => {
    try {
      return githubLogin(person ? getPerson(person) : undefined);
    } catch {
      return null;
    }
  })();
  return {
    settings: { repair: s.careRepair, reports: s.careReports },
    nightly: { ...nightlyStatus(person), ...(file.nightly ? { summary: file.nightly.summary, summaryAt: file.nightly.at } : {}) },
    update: isServer() ? { mode: 'server' as const, ...serverUpdate(), version: versionInfo(serverUpdate().channel) } : { mode: 'computer' as const, version: versionInfo(thisComputerChannel()) },
    summary: summary(file, now, days),
    failures,
    repo: reportRepo(),
    github: login,
    sending: reportUrl() !== null,
  };
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[1] !== 'care') return false;
    const person = ctx.person ?? null;
    if (parts.length === 2 && method === 'GET') {
      const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days')) || 7));
      return json(res, 200, careStatus(person, days));
    }
    if (parts.length === 3 && parts[2] === 'settings' && method === 'POST') {
      // The person's own Care settings; their own sessions/agents may change them too (same as /api/settings and /api/memory).
      if (isMultiplayer() && !actingPerson(ctx)) return json(res, 403, { error: 'Only the person (or their own agents) changes this.' });
      const body = await readBody(req);
      if (body.reports !== undefined && !CARE_REPORTS.includes(body.reports as typeof CARE_REPORTS[number])) return json(res, 400, { error: 'reports must be issue, issue+pr or off' });
      if (body.repair !== undefined && typeof body.repair !== 'boolean') return json(res, 400, { error: 'repair must be true or false' });
      if (body.nightly !== undefined && typeof body.nightly !== 'boolean') return json(res, 400, { error: 'nightly must be true or false' });
      const patch: { careRepair?: boolean; careReports?: CareReports } = {};
      if (typeof body.repair === 'boolean') patch.careRepair = body.repair;
      if (body.reports !== undefined) patch.careReports = careReportsOf(body.reports);
      if (Object.keys(patch).length) saveSettings(patch, person);
      if (typeof body.nightly === 'boolean') setNightly(person, body.nightly);
      return json(res, 200, careStatus(person));
    }
    if (parts.length === 3 && parts[2] === 'nightly' && method === 'POST') {
      const body = await readBody(req);
      const text = typeof body.summary === 'string' ? clip(body.summary.trim(), 600) : '';
      if (!text) return json(res, 400, { error: 'summary is required' });
      withCare(person, (file) => {
        file.nightly = { at: Date.now(), summary: text };
      });
      return json(res, 200, { ok: true });
    }
    if (parts[2] === 'failures' && parts[3]) {
      const id = parts[3];
      if (parts.length === 4 && method === 'POST') {
        const body = await readBody(req);
        const out = withCare(person, (file) => patchFailure(file, id, body));
        if (typeof out === 'string') return json(res, out.startsWith('No such') ? 404 : 400, { error: out });
        return json(res, 200, out);
      }
      const f = loadCare(person).failures.find((x) => x.id === id);
      if (!f) return json(res, 404, { error: 'No such failure.' });
      if (parts.length === 5 && parts[4] === 'report' && method === 'GET') return json(res, 200, previewOf(reportOf(person, f)));
      if (parts.length === 5 && parts[4] === 'send' && method === 'POST') {
        // The private way for the nightly care run without a GitHub login (docs/care.md): allowed by the person's own
        // setting, so no click; never while they turned upstream reports off.
        if (getSettings(person).careReports === 'off') return json(res, 403, { error: 'Upstream reports are off (Settings › Maintenance).' });
        if (!reportUrl()) return json(res, 409, { error: 'Private reports are off on this install (TASKDESK_REPORT_URL=off).' });
        if (overLimit(person)) return json(res, 429, { error: 'Too many reports this hour. Try again later.' });
        const r = reportOf(person, f);
        const sent = await sendReport({ person, source: 'error', kind: 'bug', summary: r.summary, task: getTask(f.task) ?? null, include: { screenshot: false }, screenshot: null });
        withCare(person, (file) => {
          const row = file.failures.find((x) => x.id === id);
          if (row) row.report = { at: Date.now(), via: 'private', status: sent.status };
        });
        return json(res, 200, { id: sent.id, status: sent.status });
      }
    }
    return false;
  });
}
