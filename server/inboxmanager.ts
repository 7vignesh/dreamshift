// EXPERIMENTAL BETA — NOT READY TO USE:
// The Inbox is an experimental beta feature and is NOT ready for general use. It is hidden by default for new users
// and gated behind an explicit opt-in setting in Settings › App › Advanced (web/features.ts).
//
// The Inbox manager (docs/inbox.md, "The Inbox manager"): one fixed Bot per person, like the Personal Assistant, that
// does the Inbox's work on its own while "Inbox manager" is on (Inbox › Channels and style; off by default). After every
// sync (every 2 minutes) it gets a round: the open conversations with a message from someone else it has not looked at
// yet (`managerQueue` in web/inbox-rules.ts, at most MANAGER_BATCH). It sorts each by the person's rules (Needs you,
// FYI, Done = archived in the channel), writes a one-line summary of what the person needs to know, and a reply draft
// where one makes sense. One round at a time: while it works, the next sync waits.
//
// No conversation gets a session of its own any more unless the person opens one (its first message in the chat view next to the conversation): the
// thread's `task`. A conversation with such a chat still gets its Send through that chat; everything else that used to
// start a session per conversation (Draft it for me, a Send on a channel Dreamshift cannot send in code, a style study)
// goes to the manager.
//
// Its task is an Inbox task (`channel: 'inbox'`, hidden from the task lists, no push, no orchestrator, no cards) whose id
// is `manager` in the person's inbox.json; the Bots views show it next to the Personal Assistant (routes/bots.ts).
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { autoOf, endBatch, managerTaskId, readInbox, setManagerTask, startBatch, type InboxThread } from './inbox.ts';
import { channelName, cheapModelOf, managerQueue, type AutoDraft } from '../web/inbox-rules.ts';
import { createTask, getTask, updateTask, type Task } from './store.ts';
import { botAiLimitReached, send, stop } from './runner.ts';
import { getPerson } from './people.ts';
import { personHome } from './authz.ts';
import { getProvider, listProviders, providerModels, tierModelsFor } from './providers.ts';
import { defaultProvider } from './modelready.ts';
import { openModel } from './openmodels.ts';
import { aiLimitState, budgetState, fixedBotOf, spentThisMonth, stuckReason, type BotStats } from './bots.ts';
import { fixedBotDefault } from '../web/botdir.ts';
import { clip } from '../web/imagerefs.ts';

export const MANAGER_NAME = fixedBotDefault('inbox').name;

/** The provider and the cheaper model the Inbox's agents run on: the person's choice, else their default provider's
 *  cheaper model (Sonnet on Claude, the fast model of a Codex or Antigravity subscription, a mini/flash-class model
 *  elsewhere); none known: the provider's own default model (''), never a Claude name on another provider. */
export async function draftModel(person: string | null, auto: AutoDraft = autoOf(person)): Promise<{ provider: string; model: string }> {
  const providers = listProviders();
  const id = auto.provider && providers.some((p) => p.id === auto.provider) ? auto.provider : defaultProvider(person, providers).provider;
  const p = getProvider(id);
  if (auto.model && (!auto.provider || auto.provider === id)) return { provider: p.id, model: auto.model };
  if (p.kind === 'codex' || p.kind === 'antigravity') {
    const fast = (await tierModelsFor(p, person).catch(() => ({ fast: '' }))).fast;
    if (fast) return { provider: p.id, model: fast };
  }
  const listed = p.models.length ? p.models : await providerModels(p, person).then((m) => m.map((x) => x.id), () => [] as string[]);
  return { provider: p.id, model: cheapModelOf(p.kind, listed, p.kind === 'openrouter' ? openModel('cheap') : undefined) ?? (p.kind === 'claude' ? 'sonnet' : '') };
}

/** Where the Inbox's sessions run: the person's ~/Source when there, else their home. */
export function homeFor(person: string | null): string {
  const p = person ? getPerson(person) : undefined;
  const home = p ? personHome(p) : os.homedir();
  const src = path.join(home, 'Source');
  return fs.existsSync(src) ? src : home;
}

/** Whether this task is the person's Inbox manager. */
export function isManagerTask(task: Pick<Task, 'id' | 'channel' | 'owner'> | undefined): boolean {
  return !!task && task.channel === 'inbox' && managerTaskId(task.owner ?? null) === task.id;
}

/** The manager's task, made when missing (and brought back from the archive). */
export async function ensureManager(person: string | null): Promise<Task> {
  const id = managerTaskId(person);
  const had = id ? getTask(id) : undefined;
  if (had) return had.status === 'archived' ? (updateTask(had.id, { status: 'input', pending: null }) ?? had) : had;
  const m = await draftModel(person);
  const task = createTask({
    prompt: `${MANAGER_NAME}: sorts new messages of the Inbox, archives what the sorting rules say, and writes drafts where they make sense.`,
    cwd: homeFor(person),
    provider: m.provider,
    model: m.model,
    channel: 'inbox',
    title: MANAGER_NAME,
    ...(person ? { owner: person } : {}),
  });
  setManagerTask(person, task.id);
  // A new task counts as working until its first turn; the manager waits for its first round.
  return updateTask(task.id, { status: 'input', pending: null }) ?? task;
}

const busy = (t: Task) => t.busy || t.status === 'working';

/** One line per conversation of a round. Pure. */
export function roundLine(t: Pick<InboxThread, 'id' | 'subject' | 'people' | 'state' | 'source'>, channel?: string): string {
  const who = t.people.slice(0, 3).join(', ') || 'someone';
  return `- ${t.id}: ${who}${t.subject ? ` · "${clip(t.subject, 120)}"` : ''} (${channel ? channelName(channel) : 'channel'}${t.state === 'fyi' ? ', automatic: sort it' : ''})`;
}

/** The round's message. Pure. */
export function roundText(threads: Pick<InboxThread, 'id' | 'subject' | 'people' | 'state' | 'source'>[], channelOf: (source: string) => string | undefined): string {
  return [
    `[Dreamshift Inbox: a round of ${threads.length} conversation${threads.length === 1 ? '' : 's'} with new messages.] Work through each as your instructions say (read, sort, summary, a draft where it makes sense), then one line each here.`,
    ...threads.map((t) => roundLine(t, channelOf(t.source))),
  ].join('\n');
}

const running = new Set<string>();

/**
 * After a sync: the next round, when the manager is on and idle and something waits. Returns the conversations it got.
 */
export async function managerRound(person: string | null, now = Date.now()): Promise<string[]> {
  if (!autoOf(person).on) return [];
  const k = person ?? '';
  if (running.has(k)) return [];
  running.add(k);
  try {
    const d = readInbox(person);
    const cur = d.manager ? getTask(d.manager) : undefined;
    if (cur && busy(cur)) return [];
    // A round whose turn never reported its end (a restart): its conversations count as looked at once it is idle.
    if (d.managerBatch?.length && (!cur || !busy(cur))) endBatch(person, now);
    const queue = managerQueue(readInbox(person), now);
    if (!queue.length) return [];
    const task = await ensureManager(person);
    if (busy(task)) return [];
    if (task.bot?.aiLimit && botAiLimitReached(task, now)) return [];
    const ids = queue.map((t) => t.id);
    startBatch(person, ids, now);
    const src = new Map(readInbox(person).sources.map((s) => [s.id, s.channel]));
    await send(task.id, roundText(queue, (s) => src.get(s)), 'continue', 'system', undefined, { origin: { kind: 'automation', jobId: 'inbox' } });
    return ids;
  } finally {
    running.delete(k);
  }
}

/** One conversation for the manager now (Draft it for me, a Send it must do): sent at once, also into a turn that runs. */
export async function toManager(person: string | null, t: Pick<InboxThread, 'id'>, text: string, research = true): Promise<string> {
  const task = await ensureManager(person);
  if (research) startBatch(person, [t.id]);
  await send(task.id, text, 'continue', 'system', undefined, { origin: { kind: 'automation', jobId: 'inbox' } });
  return task.id;
}

/** Something else for the manager (a style study). */
export async function askManager(person: string | null, text: string): Promise<string> {
  const task = await ensureManager(person);
  await send(task.id, text, 'continue', 'system', undefined, { origin: { kind: 'automation', jobId: 'inbox' } });
  return task.id;
}

/** Turned off: a round that runs stops, and its conversations count as looked at. */
export function stopManager(person: string | null) {
  const id = managerTaskId(person);
  const t = id ? getTask(id) : undefined;
  if (t && busy(t)) stop(t.id);
  managerTurnEnded(person);
}

/** The manager's turn ended (runner.ts afterTurn): its round is done. */
export function managerTurnEnded(person: string | null) {
  try {
    endBatch(person);
  } catch (e) {
    console.error(`[inbox-manager] ${person ?? 'this computer'}: ${(e as Error).message}`);
  }
}

/** The Inbox manager as a row of GET /api/bots, like the Personal Assistant's (read only). Pure but for the inbox file. */
export function managerStats(t: Task, d: Pick<ReturnType<typeof readInbox>, 'threads' | 'sources' | 'managerBatch'>, on: boolean, aiCost: number, now = Date.now(), aiUsage: { subPct: number; paidUsd: number } = { subPct: 0, paidUsd: 0 }, tz?: string | null): BotStats {
  const week = now - 7 * 86_400_000;
  const looked = d.threads.filter((x) => (x.sortedAt ?? 0) >= week);
  const drafts = d.threads.filter((x) => x.state === 'draft' && x.draft?.by === 'agent' && x.draft.state === 'ready').length;
  const needs = d.threads.filter((x) => x.state === 'needs' && !(x.snoozeUntil && x.snoozeUntil > now)).length;
  const archived = looked.filter((x) => x.state === 'done').length;
  const waiting = managerQueue(d, now, 1000).length;
  const last = looked.length ? Math.max(...looked.map((x) => x.sortedAt ?? 0)) : null;
  const limitState = aiLimitState(t.bot?.aiLimit, aiUsage);
  const spent = t.bot ? spentThisMonth(t.bot, now, tz) : 0;
  const budget = t.bot?.budget ?? 0;
  const shown = fixedBotOf(t);
  return {
    id: t.id,
    title: t.title,
    bot: {
      ...(t.bot?.goal ? { goal: t.bot.goal, moreGoals: t.bot.moreGoals } : {}),
      name: shown.name,
      face: shown.face,
      job: shown.job,
      budget,
      level: t.bot?.level ?? 1,
      dir: t.bot?.dir ?? '',
      since: t.bot?.since ?? t.createdAt,
      spends: t.bot?.spends ?? [],
      ...(t.bot?.company ? { company: t.bot.company } : {}),
      ...(t.bot?.unit ? { unit: t.bot.unit } : {}),
      ...(t.bot?.team?.length ? { team: t.bot.team } : {}),
      ...(t.bot?.manager ? { manager: t.bot.manager } : {}),
      ...(t.bot?.notify === 'team' ? { notify: 'team' as const } : {}),
      ...(t.bot?.aiLimit ? { aiLimit: t.bot.aiLimit } : {}),
      metric: { text: `${looked.length} looked at this week · ${archived} archived · ${drafts} drafts ready`, at: now },
    },
    spent,
    budget,
    budgetState: budgetState(budget, spent),
    aiCost,
    aiSubPct: aiUsage.subPct,
    aiPaid: aiUsage.paidUsd,
    aiLimitState: limitState,
    shipped: 0,
    lastWake: last,
    nextWake: null,
    needsYou: false,
    stuck: !on ? { why: 'Turned off in Inbox › Channels and style', since: t.updatedAt } : stuckReason(t) ?? (limitState === 'over' ? { why: 'AI usage limit reached', since: t.updatedAt } : null),
    working: busy(t),
    status: t.status,
    channel: 'inbox',
    ib: { on, looked: looked.length, archived, drafts, needs, waiting: waiting + (d.managerBatch?.length ?? 0), lastAt: last },
  };
}
