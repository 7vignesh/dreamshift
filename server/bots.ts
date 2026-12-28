// Bots (docs/bots.md): a task with a job instead of an end. A Bot is a task with `bot` set: a name, a face, a job, a
// budget for real company spend and an autonomy level. Its wake-ups are its workflow's fresh runs; what it knows between them lives in
// its folder in the person's home (bot.md, memory.md, threads.md, journal.md), which only its agent reads and writes.
// This module keeps the pure parts (validation, the run note, budget, stats) and the budget check before a wake-up.
import type { ChatEvent, Task } from './store.ts';
import { costOf, paidOf, paidPerUse, tokensOfRow, type LedgerRow, type UsageRow } from './usagelog.ts';
import { botDirOf, fixedBotDefault, slugOf, type BotDataDir } from '../web/botdir.ts';
import { instantOf, wallOf } from '../web/wallclock.ts';
import { clip } from '../web/imagerefs.ts';

/**
 * A Bot of its own (not a messenger chat): Archive never ends it. Only End Bot (`archive` with `endJobs: true`, the Bot
 * menu and Bot settings, with Undo) does; an archived Bot without routines is an ended one (web/TaskRow.tsx isEndedBot,
 * the Ended Bots section) and its other wake-ups (Server Security's scan, a message) skip it.
 */
export const standingBot = (t: { bot?: unknown; channel?: unknown }) => !!t.bot && !t.channel;

/**
 * Archive on a standing Bot's chat, from any place (a row, a swipe, E, the done card, Needs you, the Inbox, a push, a
 * teammate, an agent's task_action) is Back to Bots: idle with nothing to read, so it leaves Chats and Needs you and
 * keeps waking up (web/view.ts viewOf lists an idle Bot in Bots). An open card stops counting until the Bot's next
 * turn, as for an archived task with a schedule (store.ts `closing`).
 */
export const backToBots = () => ({ status: 'input' as const, pending: null, remindAt: null, asking: false });

/** Optional AI usage limit (provider-agnostic across all AI engines; off by default).
 *  `subscription`: percentage of the owner's weekly subscription capacity (`1..100`).
 *  `spend`: actual pay-per-use API dollar spend per calendar month (`0.5..100000`). */
export type AiLimit =
  | { mode: 'subscription'; pct: number }
  | { mode: 'spend'; usd: number };

const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio']);
/** Fallback weekly list-price equivalent ($) when a subscription provider hasn't reported live % yet. */
const WEEKLY_SUBSCRIPTION_FALLBACK_USD = 200;
/** Fallback weekly token allowance for token-only subscription turns (e.g. Antigravity) when no live % is cached. */
const WEEKLY_SUBSCRIPTION_FALLBACK_TOKENS = 40_000_000;

export function aiLimitEqual(a: AiLimit | null | undefined, b: AiLimit | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.mode !== b.mode) return false;
  return a.mode === 'subscription' ? a.pct === (b as { pct: number }).pct : a.usd === (b as { usd: number }).usd;
}

export function aiLimitText(limit: AiLimit): string {
  return limit.mode === 'subscription' ? `${limit.pct}% of subscription` : `$${limit.usd} actual spend`;
}

export function aiLimitState(limit: AiLimit | null | undefined, usage: { subPct: number; paidUsd: number }): BudgetState {
  if (!limit) return 'ok';
  if (limit.mode === 'subscription') {
    return limit.pct <= 0 ? 'ok' : usage.subPct >= limit.pct ? 'over' : usage.subPct >= limit.pct * 0.8 ? 'near' : 'ok';
  }
  return limit.usd <= 0 ? 'ok' : usage.paidUsd >= limit.usd ? 'over' : usage.paidUsd >= limit.usd * 0.8 ? 'near' : 'ok';
}

/** Actual pay-per-use $ spend (OpenRouter, API keys, metered calls) of the Bot and its workers; subscription calls = $0.
 *  `rows` may also be the per-task sums of `sumsByTask` (one pass for many Bots). */
export function paidSpentOf(ids: Set<string>, rows: UsageRow[] | Map<string, number>): number {
  return Math.round(sumOf(ids, rows, paidOf) * 100) / 100;
}

/** `value` of the rows, summed per task: read once, then asked for every Bot. */
export function sumsByTask(rows: UsageRow[], value: (r: UsageRow) => number): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) if (r.task) m.set(r.task, (m.get(r.task) ?? 0) + value(r));
  return m;
}

function sumOf(ids: Set<string>, rows: UsageRow[] | Map<string, number>, value: (r: UsageRow) => number): number {
  let c = 0;
  if (rows instanceof Map) for (const id of ids) c += rows.get(id) ?? 0;
  else for (const r of rows) if (r.task && ids.has(r.task)) c += value(r);
  return c;
}

type Use = { cost: number; tok: number };
/** One owner's subscription use of a week, per provider in all and per task: read once, then asked for every Bot
 *  (`subscriptionPctFrom`). Walking every row for every Bot made the Bots list take seconds. */
export type SubLedger = { owner: Map<string, Use>; byTask: Map<string, Map<string, Use>> };

export function subLedgerOf(
  rows: LedgerRow[],
  owner?: string | null,
  since?: Partial<Record<string, number>>,
  defaultSince = 0,
): SubLedger {
  const sl: SubLedger = { owner: new Map(), byTask: new Map() };
  const add = (m: Map<string, Use>, k: string, cost: number, tok: number) => {
    const u = m.get(k) ?? (m.set(k, { cost: 0, tok: 0 }), m.get(k)!);
    u.cost += cost;
    u.tok += tok;
  };
  for (const r of rows) {
    if (owner && r.p && r.p !== owner) continue;
    let key: string;
    let cost = 0;
    let tok: number;
    if ('antigravityTokens' in r) {
      key = 'antigravity';
      tok = r.antigravityTokens;
    } else {
      if (paidPerUse(r) || (r.v && LOCAL_PROVIDERS.has(r.v))) continue;
      key = r.v || 'claude';
      cost = costOf(r);
      tok = tokensOfRow(r);
    }
    if (r.t < (since?.[key] ?? defaultSince)) continue;
    add(sl.owner, key, cost, tok);
    if (r.task) add(sl.byTask.get(r.task) ?? (sl.byTask.set(r.task, new Map()), sl.byTask.get(r.task)!), key, cost, tok);
  }
  return sl;
}

/** Percentage of the owner's weekly subscription capacity used by the Bot and its workers (`ids`) across all
 *  subscription providers, from the owner's `subLedgerOf`. */
export function subscriptionPctFrom(ids: Set<string>, sl: SubLedger, planPct?: Partial<Record<string, number>>): number {
  const bot = new Map<string, Use>();
  for (const id of ids)
    for (const [k, u] of sl.byTask.get(id) ?? []) {
      const b = bot.get(k) ?? (bot.set(k, { cost: 0, tok: 0 }), bot.get(k)!);
      b.cost += u.cost;
      b.tok += u.tok;
    }
  let maxPct = 0;
  for (const [k, b] of bot) {
    if (b.cost <= 0 && b.tok <= 0) continue;
    const o = sl.owner.get(k) ?? { cost: 0, tok: 0 };
    const live = planPct?.[k];
    let pct: number;
    if (typeof live === 'number' && Number.isFinite(live) && live >= 0) {
      // Cost when both have one; tokens when the Bot's model has no list price (cost 0) but the owner's rows do.
      const share = o.cost > 0 && b.cost > 0 ? Math.min(1, b.cost / o.cost) : o.tok > 0 ? Math.min(1, b.tok / o.tok) : 0;
      pct = live * share;
    } else if (b.cost > 0) {
      pct = (b.cost / WEEKLY_SUBSCRIPTION_FALLBACK_USD) * 100;
    } else {
      pct = (b.tok / WEEKLY_SUBSCRIPTION_FALLBACK_TOKENS) * 100;
    }
    if (pct > maxPct) maxPct = pct;
  }
  return Math.round(maxPct * 10) / 10;
}

/** Percentage of the owner's weekly subscription capacity used by the Bot and its workers across all subscription providers. */
export function subscriptionPctOf(
  ids: Set<string>,
  rows: LedgerRow[],
  opts?: { owner?: string | null; planPct?: Partial<Record<string, number>>; since?: Partial<Record<string, number>>; defaultSince?: number },
): number {
  return subscriptionPctFrom(ids, subLedgerOf(rows, opts?.owner, opts?.since, opts?.defaultSince), opts?.planPct);
}

/** What the Bot may do without asking (everything above it becomes a card). */
/** A face as text for titles and sentences: a drawn glyph ("g:<glyph>:<color>", web/BotFace.tsx) has none. */
export const faceText = (face: string) => (/^g:/.test(face) ? '' : face);
/** "<face> <name>", or just the name for a glyph face: a Bot's own task title. */
export const botTitle = (b: { face: string; name: string }) => [faceText(b.face), b.name].filter(Boolean).join(' ');

export const LEVELS = ['Observe only', 'Draft & ask', 'Act safely', 'Full autonomy'] as const;
export type Level = 0 | 1 | 2 | 3;

export type Bot = {
  goal?: import('./botgoal.ts').Goal;
  moreGoals?: import('./botgoal.ts').Goal[];
  name: string;
  /** An emoji, or a drawn glyph "g:<glyph>:<color>" (web/BotFace.tsx). */
  face: string;
  /** One or two sentences: the outcome it owns. bot.md in its folder holds the whole job. */
  job: string;
  /** USD per month of real company spend the Bot may decide on (domains, mailboxes, tools); not its AI use.
   *  0 = every payment is a card first. Each payment still needs the person's approval (card_fill). */
  budget: number;
  /** What it spent: one row per payment, recorded by its agent (POST /api/tasks/:id/bot {"spend": {...}}). */
  spends?: Spend[];
  level: Level;
  /** Its folder (a path under the person's home, "~/..."). */
  dir: string;
  /** The company or area it works for (e.g. one of several companies of the person); All Bots and the sidebar group by it. */
  company?: string;
  /** Its team in the org, as a path of up to 3 levels from the top ("Engineering / Platform": the subteam Platform
   *  of Engineering). All Bots and the sidebar show the Bots of a company as a tree of teams and subteams. */
  unit?: string;
  since: number;
  /** Its own one-line state, set by the agent at the end of a wake-up (e.g. "master green, 2 flaky tests"). */
  metric?: { text: string; at: number } | null;
  /** Multiplayer: the other people who work with the Bot (besides its owner). They see it in their Bots and write in
   *  its thread like in a group chat; the agent is told who wrote each message. */
  team?: string[];
  /** Who it asks when it needs someone (its cards land in their Needs you, with a push). Default: the owner. */
  manager?: string | null;
  /** "manager" (default): only the manager is asked. "team": everyone on the team. */
  notify?: 'manager' | 'team';
  /** Optional AI usage limit (off/unset by default; pauses scheduled runs when reached). */
  aiLimit?: AiLimit | null;
};

export type Spend = { at: number; usd: number; what: string };

export const DEFAULT_BOT_FACE = 'g:smile';

/** A fixed Bot (a channel task: the Personal Assistant or the Inbox manager) as it shows: its default
 *  (fixedBotDefault in web/botdir.ts, naming the messengers linked now, `via`) under what the person changed. */
export function fixedBotOf(t: Pick<Task, 'channel' | 'bot' | 'createdAt'>, via: string[] = []): Bot {
  return { budget: 0, level: 1, dir: '', since: t.createdAt, spends: [], ...fixedBotDefault(t.channel ?? '', via), ...t.bot };
}

/** What task.bot keeps of a fixed Bot: only what the person changed. A name, face or description equal to the
 *  default is left out, so the description follows the linked messengers and a later default (fixedBotOf). */
export function fixedBotOwn(bot: Bot, channel: string, via: string[] = []): Bot {
  const def = fixedBotDefault(channel, via);
  const own: Partial<Bot> = { ...bot };
  for (const k of ['name', 'face', 'job'] as const) if (own[k] === def[k]) delete own[k];
  return own as Bot; // read through fixedBotOf (botOf)
}

/** A task's Bot settings as they show: a fixed Bot's through fixedBotOf (a channel task has a Bot only as a fixed one). */
export const botOf = (t: Pick<Task, 'channel' | 'bot' | 'createdAt'>, via: string[] = []): Bot | null =>
  t.channel && t.bot ? fixedBotOf(t, via) : (t.bot ?? null);

export function automaticFace(_topic = '', _existing: string[] = []) {
  return DEFAULT_BOT_FACE;
}

export { slugOf };

/** The Bot once these people left it: its manager is the owner again when theirs left, and with nobody else on the team
 *  there is nobody else to ask. */
export function withoutPeople(b: Bot, gone: (id: string) => boolean): Bot {
  const team = (b.team ?? []).filter((p) => !gone(p));
  const bot: Bot = { ...b, team };
  if (!team.length) {
    delete bot.team;
    delete bot.notify;
  }
  if (bot.manager && !team.includes(bot.manager)) delete bot.manager;
  return bot;
}

/** Whether an agent's change would raise a Bot's budget. A new Bot starts with no budget. */
export function raisesBudget(prev: Pick<Bot, 'budget'> | null | undefined, next: Pick<Bot, 'budget'>): boolean {
  return next.budget > (prev?.budget ?? 0);
}

/**
 * A Bot from a request body: new (`prev` absent: name and job are needed) or changed (only the fields given). Returns
 * an error text for bad input. `metric` is the agent's status line; `off: true` is handled by the caller.
 */
/** `data`: the data folder a new Bot's folder goes under (`botDataDirFor`); a Bot that has a folder keeps it. */
export function botFrom(body: Record<string, unknown>, prev: Bot | null | undefined, taskId: string, now = Date.now(), existingFaces: string[] = [], data: BotDataDir = '.taskdesk'): Bot | { error: string } {
  // clip, not slice: a limit inside an emoji drops one character, never half a surrogate pair.
  const str = (v: unknown, max: number) => (typeof v === 'string' ? clip(v.trim(), max) : undefined);
  const name = str(body.name, 40) ?? prev?.name;
  if (!name) return { error: 'Give the Bot a name.' };
  const job = str(body.job, 600) ?? prev?.job;
  if (!job) return { error: 'Say what the Bot owns (job), in one or two sentences.' };
  let budget = prev?.budget ?? 0;
  if (body.budget !== undefined) {
    const b = Number(body.budget);
    if (!Number.isFinite(b) || b < 0 || b > 100_000) return { error: 'The budget is dollars of company spend per month, 0 to 100000 (0 = every payment is a card first).' };
    budget = Math.round(b * 100) / 100;
  }
  let level: Level = prev?.level ?? 1;
  if (body.level !== undefined) {
    const l = Number(body.level);
    if (![0, 1, 2, 3].includes(l)) return { error: 'The level is 0 (watch and tell), 1 (propose), 2 (merge on green) or 3 (deploy).' };
    level = l as Level;
  }
  const face = str(body.face, 40) || prev?.face || automaticFace(name + " " + job, existingFaces);
  const dir = prev?.dir ?? botDirOf(name, taskId, data);
  const metricText = str(body.metric, 120);
  const metric = metricText !== undefined ? (metricText ? { text: metricText, at: now } : null) : (prev?.metric ?? null);
  let spends = prev?.spends ?? [];
  if (body.spend !== undefined) {
    const sp = body.spend as Record<string, unknown> | null;
    const usd = Number(sp?.usd);
    const what = str(sp?.what, 160);
    if (!sp || !Number.isFinite(usd) || usd <= 0 || usd > 100_000 || !what) return { error: 'A spend is {"usd": <dollars paid>, "what": "<what for, from whom>"}.' };
    spends = [...spends, { at: now, usd: Math.round(usd * 100) / 100, what }].slice(-500);
  }
  const id = (v: unknown) => (typeof v === 'string' && /^[a-z0-9_-]{1,40}$/i.test(v.trim()) ? v.trim().toLowerCase() : null);
  let team = prev?.team ?? [];
  if (body.team !== undefined) {
    if (!Array.isArray(body.team) || body.team.length > 20 || body.team.some((x) => !id(x))) return { error: 'The team is a list of person ids, e.g. ["janik"].' };
    team = [...new Set(body.team.map((x) => id(x)!))];
  }
  let manager = prev?.manager ?? null;
  if (body.manager !== undefined) {
    if (body.manager !== null && body.manager !== '' && !id(body.manager)) return { error: 'The manager is a person id, or null for the owner.' };
    manager = body.manager ? id(body.manager) : null;
  }
  let company = prev?.company ?? '';
  if (body.company !== undefined) {
    if (body.company !== null && typeof body.company !== 'string') return { error: 'The company is a short name (e.g. "Acme"), or "" for none.' };
    company = clip((body.company ?? '').trim(), 40);
  }
  let unit = prev?.unit ?? '';
  if (body.unit !== undefined) {
    if (body.unit !== null && typeof body.unit !== 'string') return { error: 'The unit is its team in the org, e.g. "Engineering" or "Engineering / Platform" for a subteam (up to 3 levels), or "" for none.' };
    unit = unitOf(body.unit ?? '');
  }
  let notify = prev?.notify ?? 'manager';
  if (body.notify !== undefined) {
    if (body.notify !== 'manager' && body.notify !== 'team') return { error: 'notify is "manager" (only the manager is asked) or "team" (everyone on the team).' };
    notify = body.notify;
  }
  let aiLimit: AiLimit | null | undefined = prev?.aiLimit ?? null;
  if (body.aiLimit !== undefined) {
    if (body.aiLimit === null || body.aiLimit === '' || body.aiLimit === 'off') {
      aiLimit = null;
    } else if (typeof body.aiLimit === 'object' && !Array.isArray(body.aiLimit)) {
      const lim = body.aiLimit as Record<string, unknown>;
      if (lim.mode === 'subscription') {
        const pct = Math.round(Number(lim.pct));
        if (!Number.isFinite(pct) || pct < 1 || pct > 100) return { error: 'Subscription AI limit must be 1 to 100%.' };
        aiLimit = { mode: 'subscription', pct };
      } else if (lim.mode === 'spend') {
        const usd = Math.round(Number(lim.usd) * 100) / 100;
        if (!Number.isFinite(usd) || usd <= 0 || usd > 100_000) return { error: 'Actual spend AI limit must be between $0.01 and $100,000.' };
        aiLimit = { mode: 'spend', usd };
      } else {
        return { error: 'AI usage limit mode must be "subscription" or "spend".' };
      }
    } else {
      return { error: 'AI usage limit must be { mode: "subscription", pct } or { mode: "spend", usd }, or null (off).' };
    }
  }
  return { ...(prev?.goal ? { goal: prev.goal, moreGoals: prev.moreGoals } : {}), name, face, job, budget, level, dir, since: prev?.since ?? now, metric, spends, ...(company ? { company } : {}), ...(unit ? { unit } : {}), ...(team.length ? { team } : {}), ...(manager ? { manager } : {}), ...(notify === 'team' ? { notify } : {}), ...(aiLimit ? { aiLimit } : {}) };
}

/** A team path, cleaned: levels split at "/", "›" or ">", trimmed, empty ones dropped, at most 3 levels of 30
 *  characters, joined with " / ". */
export function unitOf(raw: string): string {
  return raw
    .split(/[/›>]/)
    .map((x) => clip(x.trim().replace(/\s+/g, ' '), 30))
    .filter(Boolean)
    .slice(0, 3)
    .join(' / ');
}

/** The first instant of a day on the wall clock of `tz` (a UTC stamp whose fields are that day's), else of the
 *  server's zone. A midnight the clocks skip is the time they skip to. */
const dayStart = (day: number, tz?: string | null) => instantOf(day, -Infinity, tz ?? undefined) ?? day;

/** Monday 00:00 of the week `now` is in, where the person is (`tz`, Settings `timeZone`), else in the server's zone. */
export function weekStart(now = Date.now(), tz?: string | null): number {
  const w = new Date(wallOf(now, tz ?? undefined));
  return dayStart(Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate() - ((w.getUTCDay() + 6) % 7)), tz);
}
/** The 1st of the month `now` is in, 00:00 where the person is (`tz`), else in the server's zone. */
export function monthStart(now = Date.now(), tz?: string | null): number {
  const w = new Date(wallOf(now, tz ?? undefined));
  return dayStart(Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), 1), tz);
}
/** Company spend this month (the Bot's own records), the month of its owner's zone (`tz`). */
export const spentThisMonth = (b: Bot, now = Date.now(), tz?: string | null) => Math.round((b.spends ?? []).filter((s) => s.at >= monthStart(now, tz)).reduce((n, s) => n + s.usd, 0) * 100) / 100;
export const weekKey = (now = Date.now(), tz?: string | null) => {
  const d = new Date(wallOf(weekStart(now, tz), tz ?? undefined));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

/** The task and the tasks it started (workers, parentTaskId), as a set of ids. */
export function familyOf(taskId: string, tasks: Pick<Task, 'id' | 'parentTaskId'>[]): Set<string> {
  const ids = new Set([taskId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of tasks) if (t.parentTaskId && ids.has(t.parentTaskId) && !ids.has(t.id)) ids.add(t.id), (grew = true);
  }
  return ids;
}

/** Dollars of AI use of the Bot and its workers in `rows` (list-price equivalent): shown, never capped. */
export function spentOf(ids: Set<string>, rows: UsageRow[] | Map<string, number>): number {
  return Math.round(sumOf(ids, rows, costOf) * 100) / 100;
}

export type BudgetState = 'ok' | 'near' | 'over';
export const budgetState = (budget: number, spent: number): BudgetState => (budget <= 0 ? 'ok' : spent >= budget ? 'over' : spent >= budget * 0.8 ? 'near' : 'ok');

const PR = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
/** Pull requests the Bot named in the last week (its messages, done cards and links): its "shipped" count. */
export function shippedOf(events: readonly ChatEvent[], since: number): string[] {
  const seen = new Set<string>();
  for (const e of events) {
    if (e.at < since || e.hidden) continue;
    const text = e.kind === 'assistant' ? e.text : e.kind === 'done' ? `${e.summary} ${e.links.map((l) => l.url).join(' ')}` : '';
    for (const m of text.match(PR) ?? []) seen.add(m);
  }
  return [...seen];
}

export type BotStats = {
  id: string;
  title: string;
  bot: Bot;
  /** Company spend this month (its records) against its monthly budget. */
  spent: number;
  budget: number;
  budgetState: BudgetState;
  /** AI use of the Bot and its workers this week (list-price equivalent, Settings › AI cost); information only. */
  aiCost: number;
  /** Percentage of the owner's weekly subscription capacity used by the Bot and its workers across subscription providers. */
  aiSubPct: number;
  /** Actual pay-per-use AI dollar spend of the Bot and its workers this calendar month. */
  aiPaid: number;
  /** AI usage limit state when `bot.aiLimit` is set. */
  aiLimitState: BudgetState;
  /** All its routines: checks, runs started and runs that ended quiet (WorkflowJob.tally). */
  tally?: { checks: number; runs: number; quiet: number };
  shipped: number;
  /** The last wake-up that ran (not skipped by its gate). */
  lastWake: number | null;
  nextWake: number | null;
  needsYou: boolean;
  /** Stopped on something only the person fixes (error, limit, a paused job): since when. */
  stuck: { why: string; since: number } | null;
  pending?: Task['pending'];
  working: boolean;
  status: Task['status'];
  /** Set on the fixed Bots of Dreamshift: the personal assistant (`whatsapp`: the chat task of channels.ts, run from a
   *  messenger) and the Inbox manager (`inbox`: server/inboxmanager.ts). */
  channel?: 'whatsapp' | 'inbox';
  wa?: AssistantInfo;
  ib?: ManagerInfo;
};

/** What the Bots views show of the Inbox manager (server/inboxmanager.ts). */
export type ManagerInfo = {
  /** Inbox › Channels and style › Inbox manager. */
  on: boolean;
  /** Conversations it looked at in the last 7 days, of them archived; its drafts that wait for Send; Needs you now. */
  looked: number;
  archived: number;
  drafts: number;
  needs: number;
  /** Conversations waiting for its next round (or in the one that runs). */
  waiting: number;
  lastAt: number | null;
};

/** What the Bots views show of the personal assistant (the WhatsApp chat). */
export type AssistantInfo = {
  linked: boolean;
  /** The messengers it talks on (labels). */
  via?: string[];
  state: string;
  /** The linked number, masked. */
  number: string | null;
  /** Numbers that may write to it, and other people of the server on the same line. */
  allowed: number;
  guests: number;
  /** Messages this week (from 04:00 on Monday, local time). */
  fromYou: number;
  fromAssistant: number;
  lastAt: number | null;
  routines: { cron: string; what: string; nextRunAt: number | null; paused: boolean }[];
};

/** The personal assistant as a row of GET /api/bots: the shape of a Bot (read only), with `channel` and `wa`. Its
 *  cards are answered in WhatsApp, so it never counts as needing the person here. */
export function assistantStats(
  t: Task,
  chat: { at: number; from: 'person' | 'agent' }[],
  wa: { linked: boolean; via?: string[]; state: string; number: string | null; allowed: number; guests: number },
  aiCost: number,
  now = Date.now(),
  tz?: string | null,
  aiUsage: { subPct: number; paidUsd: number } = { subPct: 0, paidUsd: 0 },
): BotStats {
  const since = weekStart(now, tz);
  const week = chat.filter((e) => e.at >= since);
  const jobs = t.workflow?.jobs ?? [];
  // The prompt line with clip: a limit inside an emoji drops one character, never half a surrogate pair.
  const routines = jobs.map((j) => ({ cron: j.cron, what: j.title || clip((j.prompt.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim(), 90), nextRunAt: j.paused ? null : (j.nextRunAt ?? null), paused: !!j.paused }));
  const next = routines.map((r) => r.nextRunAt).filter((n): n is number => !!n);
  const fromYou = week.filter((e) => e.from === 'person').length;
  const fromAssistant = week.length - fromYou;
  const lastAt = chat.length ? Math.max(...chat.map((e) => e.at)) : null;
  const shown = fixedBotOf(t, wa.via);
  const baseBot: Bot = {
    ...(t.bot?.goal ? { goal: t.bot.goal, moreGoals: t.bot.moreGoals } : {}),
    name: shown.name,
    face: shown.face,
    job: shown.job,
    budget: t.bot?.budget ?? 0,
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
    metric: { text: `${fromYou + fromAssistant} messages this week · ${routines.length} routine${routines.length === 1 ? '' : 's'}`, at: now },
  };
  const spent = spentThisMonth(baseBot, now, tz);
  const limitState = aiLimitState(baseBot.aiLimit, aiUsage);
  return {
    id: t.id,
    title: t.title,
    bot: baseBot,
    spent,
    budget: baseBot.budget,
    budgetState: budgetState(baseBot.budget, spent),
    aiCost,
    aiSubPct: aiUsage.subPct,
    aiPaid: aiUsage.paidUsd,
    aiLimitState: limitState,
    shipped: 0,
    lastWake: lastAt,
    nextWake: next.length ? Math.min(...next) : null,
    needsYou: false,
    stuck: !wa.linked ? { why: 'No messenger is linked', since: t.updatedAt } : limitState === 'over' ? { why: 'AI usage limit reached', since: t.updatedAt } : null,
    working: t.status === 'working',
    status: t.status,
    channel: 'whatsapp',
    wa: { ...wa, fromYou, fromAssistant, lastAt, routines },
  };
}

/** Why a Bot stopped on an error or a wait (`pending === 'limit'`), matching `web/rowstatus.ts`. */
export function stuckReason(
  t: Pick<Task, 'pending' | 'updatedAt' | 'limitNoModel' | 'limitRemoved' | 'limitLogin' | 'limitFailed'>,
): { why: string; since: number } | null {
  if (t.pending === 'error') return { why: 'error', since: t.updatedAt };
  if (t.pending !== 'limit') return null;
  const why = t.limitFailed
    ? 'turn failed'
    : t.limitNoModel || t.limitRemoved
      ? 'no model'
      : t.limitLogin
        ? 'login expired'
        : 'usage limit';
  return { why, since: t.updatedAt };
}

/** `events`: the Bot's chat, or the count of PRs it shipped in the last 7 days when the caller keeps that count
 *  (routes/bots.ts: reading every Bot's whole chat on each list build stalled the server). */
export function statsOf(t: Task, events: readonly ChatEvent[] | number, aiCost: number, now = Date.now(), tz?: string | null, aiUsage: { subPct: number; paidUsd: number } = { subPct: 0, paidUsd: 0 }): BotStats {
  const bot = t.bot!;
  const jobs = t.workflow?.jobs ?? [];
  const runs = jobs.map((j) => j.lastRunAt ?? 0).filter(Boolean);
  const next = jobs.filter((j) => !j.paused).map((j) => j.nextRunAt);
  const spent = spentThisMonth(bot, now, tz);
  const state = budgetState(bot.budget, spent);
  const limitState = aiLimitState(bot.aiLimit, aiUsage);
  // Paused after failed runs (countFailure in runner.ts) is stuck; a routine the person paused by hand is not.
  const paused = jobs.find((j) => j.paused && (j.failures ?? 0) >= 3);
  const stuck =
    stuckReason(t)
    ?? (limitState === 'over' ? { why: 'AI usage limit reached', since: t.updatedAt }
    : paused ? { why: 'paused after failed runs', since: paused.paused! }
    : null);
  return {
    id: t.id,
    title: t.title,
    bot,
    spent,
    budget: bot.budget,
    budgetState: state,
    aiCost,
    aiSubPct: aiUsage.subPct,
    aiPaid: aiUsage.paidUsd,
    aiLimitState: limitState,
    shipped: typeof events === 'number' ? events : shippedOf(events, now - 7 * 86_400_000).length,
    tally: jobs.reduce((a, j) => ({ checks: a.checks + (j.tally?.checks ?? 0), runs: a.runs + (j.tally?.runs ?? 0), quiet: a.quiet + (j.tally?.quiet ?? 0) }), { checks: 0, runs: 0, quiet: 0 }),
    lastWake: runs.length ? Math.max(...runs) : null,
    nextWake: next.length ? Math.min(...next) : null,
    needsYou: !!t.asking || t.pending === 'ask',
    stuck,
    pending: t.pending,
    working: t.busy,
    status: t.status,
  };
}

/**
 * The first message of a Bot's wake-up, in place of the fresh run note. The same every wake-up (the prompt cache holds
 * it): what changes (what woke it, the budget left) comes from run_input. `n`: the person's name.
 */
export function botNote(t: Pick<Task, 'id' | 'title'> & { bot: Bot }, n: string, connectors: string[] | null = null, names?: { owner: string; team: string[]; manager: string }, peers: string[] = []): string {
  const b = t.bot;
  const unitNote = b.unit
    ? `\nYour team in the org: ${b.unit.split(' / ').join(' › ')}.${peers.length ? ` Other Bots on it: ${peers.join(', ')}. Work with them, not against them: stay out of what their jobs own, and when your work touches theirs, say so in your report.` : ''}`
    : '';
  const crew = names && names.team.length ? [names.owner, ...names.team] : null;
  const teamNote = crew
    ? `\n\nYour team: ${crew.join(', ')}. Your thread works like a group chat: each of them may write in it, and a message from anyone but ${names!.owner} starts with who wrote it. Answer the person who asked, by name, and keep the others in the loop when it concerns them; input of one is not a decision of the others when they disagree: say so and ask the manager. ${b.notify === 'team' ? `When you need someone, your card goes to everyone on the team: the first answer counts.` : `Your manager is ${names!.manager}: your cards go to ${names!.manager}'s Needs you, so address them to ${names!.manager}; ask the others only by name in your message.`}`
    : '';
  return `[Dreamshift: you are the Bot "${botTitle(b)}", a standing agent of ${n} with a job that does not end. This is one wake-up: a fresh, short session (not the Bot's chat).

Your job: ${b.job}${companyLine(b.company)}${unitNote}

1. Read your folder ${b.dir}: bot.md (your full job, rules and how to report), memory.md (what you learned), threads.md (your detail notes on open work), and the last 40 lines of journal.md. When the folder or bot.md is missing, make it: write bot.md from your job above (outcome, what good looks like, what you never do, how you report) and tell ${n} on a card that it is ready to read.
2. Call \`mcp__taskdesk__run_input\`: what woke you (the gate's output), your company budget left this month, cards still open for ${n}, and your work list.
3. Work toward the outcome. Your level is ${b.level} (${LEVELS[b.level]}): ${levelRule(b.level)} Standing approvals of ${n} in bot.md (e.g. an email text ${n} approved once) count as approved; follow them exactly. Anything else above your level: one ask_user card with your recommendation first. Big or parallel work you may split over several wake-ups: keep its details in threads.md. ${workRule(t.id, n)} Money: your budget is for real company spend (domains, mailboxes, tools), not your AI use. A payment within what is left this month you may start (card_fill still asks ${n} on the phone); above it, a card first. Record every payment at once: POST /api/tasks/${t.id}/bot {"spend": {"usd": <dollars>, "what": "<what, from whom>"}}.
4. Before you end: add one line to journal.md (\`YYYY-MM-DD HH:MM · what you did · result\`), update threads.md and your work list, put real lessons (corrections from ${n}, facts you had to find out) into memory.md (short, no logs; keep it under about 3 KB: merge and drop old lines), and set your status line with the \`api\` tool: POST /api/tasks/${t.id}/bot {"metric": "<state of your outcome in a few words>"}.
Cards (ask_user) and report_done land in the Bot's thread; ${n}'s answer to your card comes back to this session.${connectors ? ` Connectors in this wake-up: ${connectors.length ? connectors.join(', ') : 'none'} (plus Dreamshift's tools); when you need another one, call \`schedule\` again with the same cron and prompt and add it to \`connectors\`.` : ''}${teamNote}]\n\n`;
}

/** How a Bot keeps its work list (web/worklist.ts): in every wake-up and in its chat. */
export const workRule = (id: string, n: string) =>
  `Your work list is what ${n} and your team see of your work (the Work part of your details panel): keep it true. Each new piece of work (a request in a message or card answer, your own finding) gets one item at once, a few words; a question you answer in the same turn needs none: \`api\` POST /api/tasks/${id}/work {"title", "status": "backlog" | "doing" | "done", "note": "<next step, or the result>", "from": "<who asked>", "url": "<PR or issue>"}; change one with its \`id\` (only the fields you give), GET /api/tasks/${id}/work lists it with your routines. Move an item to doing when you start it and to done only when it is shipped (merged and live, or the answer given), with the result as its note. Your routines show there too: give each \`schedule\` an \`about\` (one plain sentence: what each run checks and when it speaks up).`;

/** The Bot's own chat (not a wake-up): who it is and its work list. Stable per Bot, so the prompt cache holds. */
export const botChatNote = (t: Pick<Task, 'id'> & { bot: Pick<Bot, 'name' | 'dir'> }, n: string) =>
  `\n\n# You are a Bot\nThis chat is the Bot "${t.bot.name}": its chat with ${n} and its team, and its wake-ups. Your folder is ${t.bot.dir} (bot.md, memory.md, threads.md, journal.md). ${workRule(t.id, n)}`;

/** Where the Bot works: its company (`bot.company`), so it keeps to that company's repos, accounts, inboxes and name.
 *  "Personal" means the person's own life and work across their companies. */
export const companyLine = (company?: string) => {
  const c = company?.trim();
  if (!c) return '';
  if (c.toLowerCase() === 'personal') return '\nYou work for: the person personally (their own matters, across their companies), not for one company.';
  return `\nYou work for: ${c}. Keep to ${c}'s repos, accounts, inboxes and name; work for another company only when your job says so.`;
};

const levelRule = (l: Level) =>
  [
    'watch, find out and report; change nothing outside your own folder.',
    'you may open pull requests, branches, drafts and issues; merging, publishing, deploying and messages to other people are cards.',
    'you may also merge your own pull requests when CI is green and the repo rules allow it; publishing, deploying and messages to other people are cards.',
    'you may also release and deploy when the repo rules allow it; messages to other people are cards.',
  ][l];

/** The budget line for run_input. */
export function budgetLine(b: Bot, now = Date.now(), tz?: string | null): string {
  const spent = spentThisMonth(b, now, tz);
  return b.budget > 0
    ? `Company budget: $${spent.toFixed(2)} of $${b.budget} spent this month, $${Math.max(0, b.budget - spent).toFixed(2)} left (resets on the 1st).`
    : `Company budget: none; every payment is a card first ($${spent.toFixed(2)} spent this month after approval).`;
}

/** Who sees Bots: on for everyone by default; `TASKDESK_BOTS` "off" (nobody), "on"/"all"/unset (everyone), or a comma
 *  list of person ids (multiplayer) who see them. Off hides the UI and refuses new Bots; existing Bots keep waking up. */
export function botsOn(person: string | null, env = process.env.TASKDESK_BOTS): boolean {
  const v = (env ?? '').trim().toLowerCase();
  if (v === 'off' || v === '0') return false;
  if (!v || v === 'on' || v === 'all' || v === '1') return true;
  return !!person && v.split(',').map((x) => x.trim()).includes(person.toLowerCase());
}
