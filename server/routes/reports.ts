// Bug reports to the Dreamshift team (bugreport.ts, docs/bug-reports.md). Every client uses the same calls:
//   GET  /api/bug-reports              the person's sent reports, whether offers are on, whether sending is on
//   POST /api/bug-reports/preview      the report exactly as it would leave (masked; the screenshot as its size), and
//                                      `issue` {title, body, url}: it as a GitHub issue for the dialogs' fallback
//   POST /api/bug-reports              send it (the person's own click only, never an agent)
//   GET  /api/bug-reports/<id>         an offered report (from an offer card's "See it first"), as a preview
//   POST /api/bug-reports/github       take it to GitHub instead (the preferred way): a new task opens the issue and the fix
//   POST /api/bug-reports/offer        put an offer card into a task ({task, summary}); agents may (the card asks the person).
//                                      With {kind, title, text}: the agent's issue text on a card with Send (offerDraft)
//   POST /api/settings/bug-offers      {on}: Dreamshift's offers on errors, each person's own
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import type { Ctx } from '../ctx.ts';
import { can } from '../authz.ts';
import { getEvents, getTask, patchEvent, updateTask } from '../store.ts';
import { closeAsk, openAsks } from '../runner.ts';
import { waitsForComputer } from '../macchannel.ts';
import { activity, byOf, refOf } from '../activity.ts';
import { getSettings, saveSettings, userName } from '../settings.ts';
import { clip } from '../../web/imagerefs.ts';
import { githubReportOf, startGithubReport } from './tasks.ts';
import { githubLogin } from '../github.ts';
import { getPerson } from '../people.ts';
import { buildReport, getStored, issueOf, offerDraft, offerReport, overLimit, prefilledIssueUrl, previewOf, reportRepo, reportUrl, reportsOf, sendReport, SCREENSHOT_MAX_BYTES, type BuildInput, type ClientInfo, type Parts } from '../bugreport.ts';

const BODY = Math.ceil(SCREENSHOT_MAX_BYTES * 1.4) + 64 * 1024;

/** The input of preview and send, from a client's body. */
function inputOf(ctx: Ctx, body: Record<string, unknown>): BuildInput | { error: string; status: number } {
  const taskId = typeof body.task === 'string' && body.task ? body.task : null;
  const task = taskId ? getTask(taskId) : null;
  if (taskId && (!task || !can(ctx, task, 'read'))) return { error: 'No such chat.', status: 404 };
  const inc = (body.include && typeof body.include === 'object' ? body.include : {}) as Partial<Record<keyof Parts, unknown>>;
  const include: Partial<Parts> = {};
  for (const k of ['system', 'errors', 'steps', 'screenshot'] as const) if (typeof inc[k] === 'boolean') include[k] = inc[k] as boolean;
  return {
    person: ctx.person,
    kind: body.kind === 'idea' ? 'idea' : 'bug',
    source: body.source === 'crash' ? 'crash' : undefined,
    text: typeof body.text === 'string' ? body.text : '',
    contact: typeof body.contact === 'string' ? body.contact : undefined,
    task,
    include,
    client: (body.client && typeof body.client === 'object' ? body.client : undefined) as ClientInfo | undefined,
    clientErrors: Array.isArray(body.clientErrors) ? (body.clientErrors as unknown[]).filter((x): x is string => typeof x === 'string') : undefined,
    clientPerf: Array.isArray(body.clientPerf) ? (body.clientPerf as unknown[]).filter((x): x is string => typeof x === 'string') : undefined,
    screenshot: typeof body.screenshot === 'string' ? body.screenshot : null,
  };
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[1] === 'settings' && parts[2] === 'bug-offers' && parts.length === 3 && method === 'POST') {
      if (ctx.actor.kind === 'agent' || ctx.via) return json(res, 403, { error: 'Only the person changes this.' });
      const body = await readBody(req);
      if (typeof body.on !== 'boolean') return json(res, 400, { error: 'on must be true or false' });
      return json(res, 200, { on: saveSettings({ bugOffers: body.on }).bugOffers });
    }
    if (parts[1] !== 'bug-reports') return false;
    if (parts.length === 2 && method === 'GET') return json(res, 200, { sending: reportUrl() !== null, offers: getSettings().bugOffers, reports: reportsOf(ctx.person), repo: reportRepo(), github: githubLogin(ctx.person ? getPerson(ctx.person) : undefined) });
    if (parts.length === 3 && parts[2] === 'offer' && method === 'POST') {
      const body = await readBody(req);
      const raw = String(body.task ?? '');
      // "self": the asking agent's task; in single-user mode the actor is 'system' and `via` names the task.
      const taskId = raw === 'self' ? (ctx.actor.kind === 'agent' ? ctx.actor.taskId : ctx.via ?? '') : raw;
      const task = getTask(taskId);
      if (!task || !can(ctx, task, 'reply')) return json(res, 404, { error: 'No such chat.' });
      // Only the task's own agent (or the person): another task's agent must not put a report card into this chat.
      if (byOf(ctx, task.id).foreign) return json(res, 403, { ok: false, error: 'Only the agent of this chat puts its card up.' });
      // An agent's issue text (bug or idea) for the person to approve: a card with the text and Send (offerDraft).
      if (typeof body.text === 'string' && body.text.trim()) {
        const r = offerDraft(task.id, body.kind === 'idea' ? 'idea' : 'bug', String(body.title ?? ''), body.text);
        if (!r.ok) return json(res, 400, { ok: false, error: `Not shown: ${r.why}.` });
        // One open card at a time: it replaces the agent's earlier open card (not one whose command waits for a computer).
        for (const a of openAsks(task.id)) if (a.id !== r.card && !waitsForComputer(a)) closeAsk(task.id, a.id, 'Replaced by a newer card.');
        updateTask(task.id, { status: 'input', pending: 'ask' });
        return json(res, 200, { ok: true, report: r.id, text: `Shown to ${userName(task.owner ?? null) || 'the person'} on a card with the exact text and the buttons Report it (via GitHub) and Report it (via Email). End your turn now. Their click is the approval: via GitHub Dreamshift starts a chat that posts it, via Email it goes to support@dreamshift.dev; either way you are told. A message from them means they want a change (put the new text up the same way).` });
      }
      const summary = clip(String(body.summary ?? '').trim(), 500);
      if (!summary) return json(res, 400, { error: 'summary: one sentence about what went wrong' });
      const r = offerReport(task.id, 'orchestrator', summary);
      return json(res, 200, r.ok ? { ok: true, text: 'Shown to the person on a card. Go on with your work; do not ask again.' } : { ok: false, text: `Not shown: ${r.why}.` });
    }
    if (parts.length === 3 && parts[2] === 'github' && method === 'POST') {
      // The person's click only: an agent posts in public in their name.
      if (ctx.actor.kind === 'agent' || ctx.via) return json(res, 403, { error: 'Only the person takes a report to GitHub. Put your issue text on a card for them instead: POST /api/bug-reports/offer with {"task": "self", "kind": "bug" or "idea", "title", "text"}; their Send there is the approval.' });
      const body = await readBody(req, BODY);
      const input = inputOf(ctx, body);
      if ('error' in input) return json(res, input.status, { error: input.error });
      const offer = typeof body.offer === 'string' ? getStored(body.offer) : null;
      const mine = offer && (offer.person ?? null) === (ctx.person ?? null) ? offer : null;
      if (!input.text?.trim() && !input.task && !mine) return json(res, 400, { error: 'Say in a few words what happened.' });
      const task = input.task ?? (mine?.task ? getTask(mine.task) : null);
      // An offered report goes as its preview shows it: masked, and without the parts the person switched off.
      const report = githubReportOf({ ...input, task, ...(mine ? { source: mine.report.source, summary: mine.report.summary, id: mine.id } : {}) });
      const g = await startGithubReport(ctx, report, task, mine?.id);
      if ('error' in g) return json(res, g.status, { error: g.error });
      const from = input.task?.id ?? mine?.task;
      if (mine && from) {
        const card = getEvents(from).find((e) => e.kind === 'ask' && e.proposal?.kind === 'bug' && e.proposal.report === mine.id && !e.answered);
        if (card) patchEvent(from, card.id, { answered: true });
      }
      if (from) activity(from, 'report', 'Taken to GitHub', { ref: refOf(g.task) });
      return json(res, 200, { ok: true, task: g.task });
    }
    if (parts.length === 3 && parts[2] === 'preview' && method === 'POST') {
      const body = await readBody(req, BODY);
      const input = inputOf(ctx, body);
      if ('error' in input) return json(res, input.status, { error: input.error });
      // An offered report previews as it will be sent: its source and error summary.
      const offered = typeof body.offer === 'string' ? getStored(body.offer) : null;
      const mine = offered && (offered.person ?? null) === (ctx.person ?? null) ? offered : null;
      const report = buildReport({ ...input, ...(mine ? { source: mine.report.source, summary: mine.report.summary, id: mine.id } : {}) });
      // `issue`: the report as a GitHub issue for the dialog's fallback (Copy report, Open a prefilled GitHub issue).
      const issue = issueOf(report);
      return json(res, 200, { report: previewOf(report), sending: reportUrl() !== null, issue: { ...issue, url: prefilledIssueUrl(reportRepo(), issue) } });
    }
    if (parts.length === 3 && method === 'GET') {
      const s = getStored(parts[2]);
      if (!s || (s.person ?? null) !== (ctx.person ?? null)) return json(res, 404, { error: 'No such report.' });
      return json(res, 200, { id: s.id, status: s.status, task: s.task ?? null, report: previewOf(s.report) });
    }
    if (parts.length === 2 && method === 'POST') {
      // Only the person sends: the report leaves this machine.
      if (ctx.actor.kind === 'agent' || ctx.via) return json(res, 403, { error: 'Only the person sends a bug report (Report a bug, or the card).' });
      const body = await readBody(req, BODY);
      const input = inputOf(ctx, body);
      if ('error' in input) return json(res, input.status, { error: input.error });
      if (!input.text?.trim() && !input.task && typeof body.offer !== 'string') return json(res, 400, { error: 'Say in a few words what happened.' });
      if (overLimit(ctx.person)) return json(res, 429, { error: 'At most 10 reports an hour. Try again later.' });
      // Only the person's own offer: another person's offer and its card are not theirs to send or answer.
      const stored = typeof body.offer === 'string' ? getStored(body.offer) : null;
      const offer = stored && (stored.person ?? null) === (ctx.person ?? null) ? stored.id : undefined;
      const s = await sendReport({ ...input, offerId: offer });
      // Sent from an offer's "See it first": its card is answered.
      if (offer && s.task) {
        const card = getEvents(s.task).find((e) => e.kind === 'ask' && e.proposal?.kind === 'bug' && e.proposal.report === offer && !e.answered);
        if (card) {
          patchEvent(s.task, card.id, { answered: true });
          activity(s.task, 'report', s.status === 'sent' ? 'Bug report sent to the Dreamshift team' : "Bug report kept: Dreamshift sends it when the team's server answers");
        }
      }
      return json(res, 200, { id: s.id, status: s.status, error: s.status === 'sent' ? null : (s.lastError ?? null) });
    }
    return json(res, 404, { error: 'Not found' });
  });
}
