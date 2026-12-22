// Automatic model and effort routing ("Automatic" in New tasks use and New task). It works the same on every
// subscription (Claude, ChatGPT through Codex, Google through Antigravity, ACP agents; fallback.ts): small model
// call(s) at the start of a task pick the model tier (strong or fast) and reasoning effort (low, medium or high,
// bounded by the mode), the subscription comes from the person's order or the one with the most room left, and a task
// on the fast model that gets stuck moves up to the strong one (and steps effort up) for the rest of the task. A model
// the person picks by hand always wins and turns routing off for that task.
//
// Pure parts here (tested in modelroute.test.ts); the calls and the task updates are in runner.ts and tools.ts.
import { clip } from '../web/imagerefs.ts';
import { firstJsonObject } from './modeljson.ts';

/** The provider and model id of "Automatic" on the wire (settings `use`, New task, POST /api/tasks). */
export const AUTO_PROVIDER = 'auto';
export const AUTO_MODEL = 'auto';
/** Automatic: the provider `auto`, or the model `auto` without another provider (older clients, Claude). An agent's own
 *  model called `auto` (Kiro, Cursor) is that agent's model, never Automatic. */
export const isAuto = (v: { provider?: unknown; model?: unknown } | null | undefined) =>
  !!v && (v.provider === AUTO_PROVIDER || (v.model === AUTO_MODEL && (!v.provider || v.provider === 'claude')));

/** Reasoning effort levels Automatic can pick across engines (`low`, `medium`, `high`). */
export type RouteEffort = 'low' | 'medium' | 'high';
export const ROUTE_EFFORTS: RouteEffort[] = ['low', 'medium', 'high'];
export const isRouteEffort = (v: unknown): v is RouteEffort => ROUTE_EFFORTS.includes(v as RouteEffort);

/** A task's routing state (Task.route): `pending` until the start call picked; `up`: it moved up after getting stuck.
 *  `pick` names the tier with Claude's model names for stored tasks: `opus` = strong, `sonnet` = fast, on every provider.
 *  `effort`: the routed reasoning level (`low` | `medium` | `high`), kept provider-agnostic across fallback switches.
 *  `turns`: turns done on Sonnet (the early check runs after EARLY_CHECK_TURN of them); `checked`: the early check ran.
 *  `mode`: this task's own mode, picked in the reply box's model picker; none: the person's setting. */
export type Route = { pick: 'pending' | 'opus' | 'sonnet'; effort?: RouteEffort; reason?: string; up?: boolean; errors?: number; turns?: number; checked?: boolean; mode?: RouteMode };

/** How much Automatic leans to the strong model and higher effort (Settings › AI providers, each person's own):
 *  - Economy: 1 start call, model doubt → fast, effort in {low, medium} (equal split, high not allowed).
 *  - Balanced (default): 2 start calls, fast only when both agree, effort in {low, medium, high} (medium preferred for
 *    standard tasks; low and high equally preferred for their respective tasks; disagreement → medium).
 *  - Quality: every task on the strong model, 1 start call for effort in {medium, high} (equal split, low not allowed). */
export type RouteMode = 'economy' | 'balanced' | 'quality';
export const ROUTE_MODES: RouteMode[] = ['economy', 'balanced', 'quality'];
export const routeModeOf = (v: unknown): RouteMode => (ROUTE_MODES.includes(v as RouteMode) ? (v as RouteMode) : 'balanced');
/** The mode a routed task runs in: its own (Route.mode) wins over the person's setting. */
export const taskRouteMode = (route: { mode?: unknown } | null | undefined, personMode: unknown): RouteMode => (ROUTE_MODES.includes(route?.mode as RouteMode) ? (route!.mode as RouteMode) : routeModeOf(personMode));
/** Start calls per mode: Economy 1, Balanced 2, Quality 1 (for effort on the strong model). */
export const routeCalls = (mode: RouteMode) => (mode === 'balanced' ? 2 : 1);

/** Clamps a reasoning effort into the levels allowed by `mode` (Economy: no high; Quality: no low). */
export function clampEffort(mode: RouteMode, effort: RouteEffort): RouteEffort {
  if (mode === 'economy' && effort === 'high') return 'medium';
  if (mode === 'quality' && effort === 'low') return 'medium';
  return effort;
}

/** Steps effort up one notch when a routed task moves up after getting stuck, bounded by `mode`. */
export function stepUpEffort(mode: RouteMode, current?: RouteEffort): RouteEffort {
  if (mode === 'economy') return 'medium';
  return current === 'low' ? 'medium' : 'high';
}

/** The model a task starts on until the router picked: Opus, the fail-safe. */
export const ROUTE_START = 'opus';

export const routeSystem = `You pick the model and reasoning effort for a coding agent's task: model "strong" (the most capable model) or "fast" (a quicker, cheaper one), and effort "low", "medium" or "high". Reply with ONLY one JSON object: {"model":"strong"|"fast","effort":"low"|"medium"|"high","reason":"<one short sentence, max 15 words>"}.
Model:
- Pick "strong" when the agent must change or build something non-trivial: backend or server logic, security, auth, payments, secrets, databases and migrations, deploys or changes to production, architecture or work across many files or apps, long tasks with many steps, and every bug or "fix" whose cause is not obvious (crashes, races, state or sync mismatches, flaky behaviour).
- Pick "fast" when the work is small or only reads: questions and lookups (also about production or a server, when nothing is changed), web research, price or product comparisons, reading and summarising mail, Slack, calls or documents, a small one-setting change on a computer, UI tweaks and styling, copy and text, docs, tests, simple well-described features with an obvious place in the code.
- When still in doubt on model, pick "strong".
Effort:
- Prefer "medium" as the default for standard tasks: writing or updating code, UI components, translations or unit tests, multi-part codebase explanations, normal features, routine debugging, or whenever in doubt.
- Give "low" and "high" equal preference for their respective tasks: pick "low" only for trivial or shallow work (greetings, quick single-fact lookups, short summaries, or a one-line typo, copy or config tweak with no logic); pick "high" for deep or high-stakes reasoning (non-obvious root-cause bugs, races, subtle state mismatches, complex multi-file architecture, security, auth, payments or database migrations).`;

export const economyRouteSystem = `You pick the model and reasoning effort for a coding agent's task: model "strong" (the most capable model) or "fast" (a quicker, cheaper one), and effort "low" or "medium" ("high" is not allowed). Reply with ONLY one JSON object: {"model":"strong"|"fast","effort":"low"|"medium","reason":"<one short sentence, max 15 words>"}.
Model:
- Pick "strong" when the agent must change or build something non-trivial: backend or server logic, security, auth, payments, secrets, databases and migrations, deploys or changes to production, architecture or work across many files or apps, long tasks with many steps, and every bug or "fix" whose cause is not obvious (crashes, races, state or sync mismatches, flaky behaviour).
- Pick "fast" when the work is small or only reads: questions and lookups (also about production or a server, when nothing is changed), web research, price or product comparisons, reading and summarising mail, Slack, calls or documents, a small one-setting change on a computer, UI tweaks and styling, copy and text, docs, tests, simple well-described features with an obvious place in the code.
- When still in doubt on model, pick "fast": only clearly hard work gets "strong".
Effort ("high" is not allowed; aim for an equal split between "low" and "medium"):
- Pick "low" for all read-only work (questions, lookups, web research, summaries, multi-part codebase explanations, PR or diff reviews), greetings, copy/docs/translations, unit tests for an existing helper, and small single-file UI, CSS, validation or config changes.
- Pick "medium" for building new features or UI components with state, CLI commands, multi-file code changes or refactors, backend/API logic, and bug fixes that require investigation.`;

export const qualityRouteSystem = `You pick the reasoning effort for a coding agent's task on the strongest model: "medium" or "high" ("low" is not allowed). Reply with ONLY one JSON object: {"effort":"medium"|"high","reason":"<one short sentence, max 15 words>"}.
Aim for an equal split between "medium" and "high" ("low" is not allowed):
- Pick "medium" for read-only questions, lookups, summaries, codebase explanations, copy, docs, translations, unit tests for an existing helper, and small single-file UI tweaks or typo fixes.
- Pick "high" for building features with state or logic, multi-file changes or refactors, bug fixes and root-cause debugging (crashes, races, state or sync mismatches), architecture, security, auth, payments, secrets, database migrations and production deploys.`;

/** The start call's system text in a mode. */
export const routeSystemFor = (mode: RouteMode) => (mode === 'economy' ? economyRouteSystem : mode === 'quality' ? qualityRouteSystem : routeSystem);

/** The last `max` characters of `text`, without half an emoji at the start (`clip` is the same for the end): strict
 *  model APIs refuse a request with half a surrogate pair. */
const clipStart = (text: string, max: number) => text.slice(-max).replace(/^[\uDC00-\uDFFF]/, '');

/** The question for the start call: the task text (cut) and its folder. */
export function routePrompt(t: { prompt: string; cwd: string; title?: string }, mode?: RouteMode): string {
  const text = t.prompt.length > 5000 ? `${clip(t.prompt, 5000)}\n…(cut)` : t.prompt;
  return `Working folder: ${t.cwd}\n\nTask:\n${text}\n\n${mode === 'quality' ? 'Which effort?' : 'Which model and effort?'} JSON only.`;
}

export type RoutePick = { model: 'opus' | 'sonnet'; effort: RouteEffort; reason: string };

/** Fail-safe pick when the router times out or returns nothing at all, bounded by `mode`. */
export const failSafePick = (mode: RouteMode, reason: string): RoutePick => ({
  model: 'opus',
  effort: mode === 'quality' ? 'high' : 'medium',
  reason,
});

/** The small model's answer as a pick (Balanced bounds). Anything unclear is Opus + Medium (fail safe). */
export function parsePick(text: string): RoutePick {
  try {
    const o = (firstJsonObject(text, (j) => 'model' in j) ?? {}) as { model?: unknown; effort?: unknown; reason?: unknown };
    const reason = typeof o.reason === 'string' ? clip(o.reason.trim().replace(/\s+/g, ' '), 160) : '';
    const effort: RouteEffort = isRouteEffort(o.effort) ? o.effort : 'medium';
    if (o.model === 'fast' || o.model === 'sonnet') return { model: 'sonnet', effort, reason: reason || 'A simpler task.' };
    if (o.model === 'strong' || o.model === 'opus') return { model: 'opus', effort, reason: reason || 'A harder task.' };
  } catch {
    // below
  }
  return { model: 'opus', effort: 'medium', reason: 'The router gave no clear answer, so the chat runs on the strong model.' };
}

/** Two answers of the Balanced start call:
 *  - model: Sonnet only when both say so (borderline tasks flip between runs; they get Opus).
 *  - effort: low or high when both agree; any disagreement settles on medium (exact symmetry between low and high). */
export function combinePicks(
  a: { model: 'opus' | 'sonnet'; effort?: RouteEffort; reason: string },
  b: { model: 'opus' | 'sonnet'; effort?: RouteEffort; reason: string },
): RoutePick {
  const model = a.model === 'sonnet' && b.model === 'sonnet' ? 'sonnet' : 'opus';
  const ea = a.effort ?? 'medium';
  const eb = b.effort ?? 'medium';
  const effort: RouteEffort = ea === eb ? ea : 'medium';
  const donor = (a.model === model && ea === effort ? a : b.model === model && eb === effort ? b : a.model === model ? a : b);
  return { model, effort, reason: donor.reason };
}

/** A parsed pick bounded by `mode`:
 *  - Economy: clamps high → medium; unclear model falls back to Sonnet, missing effort falls back to low on Sonnet / medium on Opus.
 *  - Quality: locks model to Opus; clamps low → medium; unclear effort falls back to high.
 *  - Balanced: low / medium / high, unclear model → Opus, unclear effort → medium. */
export function parsePickIn(mode: RouteMode, text: string): RoutePick {
  if (mode === 'quality') {
    try {
      const o = (firstJsonObject(text, (j) => 'effort' in j) ?? {}) as { effort?: unknown; reason?: unknown };
      const reason = typeof o.reason === 'string' ? clip(o.reason.trim().replace(/\s+/g, ' '), 160) : '';
      if (isRouteEffort(o.effort)) {
        const effort = clampEffort('quality', o.effort);
        return { model: 'opus', effort, reason: reason || (effort === 'high' ? 'A harder task.' : 'A standard task.') };
      }
    } catch {
      // below
    }
    return { model: 'opus', effort: 'high', reason: 'The router gave no clear answer; Quality runs it at high effort.' };
  }
  const p = parsePick(text);
  if (mode === 'economy') {
    let o: { model?: unknown; effort?: unknown } = {};
    try {
      o = (firstJsonObject(text, (j) => 'model' in j) ?? {}) as { model?: unknown; effort?: unknown };
    } catch {
      // below
    }
    const hasModel = o.model === 'opus' || o.model === 'strong' || o.model === 'sonnet' || o.model === 'fast';
    const hasEffort = isRouteEffort(o.effort);
    if (!hasModel) {
      return {
        model: 'sonnet',
        effort: hasEffort ? clampEffort('economy', p.effort) : 'low',
        reason: 'The router gave no clear answer; Economy runs it on the fast model.',
      };
    }
    return {
      model: p.model,
      effort: hasEffort ? clampEffort('economy', p.effort) : p.model === 'sonnet' ? 'low' : 'medium',
      reason: p.reason,
    };
  }
  return { ...p, effort: clampEffort('balanced', p.effort) };
}

/** Sonnet turns after which the early check looks at the task once more (is it bigger than it looked?). */
export const EARLY_CHECK_TURN = 2;

export const earlySystem = `A coding agent works on a task with a fast model. It has done a few turns. Decide if the task turned out bigger or harder than it looked and should move up to the strongest model for the rest. Reply with ONLY one JSON object: {"model":"strong"|"fast","reason":"<one short sentence, max 15 words>"}.
Pick "strong" when the work now clearly needs it: it changes backend or server logic, security, auth, payments, secrets, databases, deploys or production; it spans many files or apps; it hunts a bug whose cause is not obvious; or the agent struggles (wrong guesses, failed attempts, confusion, no progress).
Pick "fast" when the work stays small, reads or answers, or goes well. When in doubt, pick "fast": the task already passed the start check.`;

/** The early check's question: the task and the conversation so far (its newest part when long). */
export function earlyPrompt(t: { prompt: string; cwd: string }, transcript: string): string {
  const task = t.prompt.length > 3000 ? `${clip(t.prompt, 3000)}\n…(cut)` : t.prompt;
  const conv = transcript.length > 12000 ? `…(older part cut)\n${clipStart(transcript, 12000)}` : transcript;
  return `Working folder: ${t.cwd}\n\nTask:\n${task}\n\nConversation so far:\n${conv}\n\nMove up to the strong model? JSON only.`;
}

/** The early check's answer: Opus only when it says so clearly; anything else keeps Sonnet. */
export function parseEarly(text: string): { up: boolean; reason: string } {
  try {
    const o = (firstJsonObject(text, (j) => 'model' in j) ?? {}) as { model?: unknown; reason?: unknown };
    const reason = typeof o.reason === 'string' ? clip(o.reason.trim().replace(/\s+/g, ' '), 160) : '';
    if (o.model === 'strong' || o.model === 'opus') return { up: true, reason: reason || 'the task is bigger than it looked' };
  } catch {
    // below
  }
  return { up: false, reason: '' };
}

/** Whether a turn that just ended is the one after which the early check runs. */
export const earlyCheckDue = (route: Route | null | undefined, turnsAfter: number) => !!route && route.pick === 'sonnet' && !route.checked && turnsAfter >= EARLY_CHECK_TURN;

/** Claude Code's built-in Explore subagent runs on the main model ("inherit", 2.1.328), so an Opus task searched files
 *  with Opus. The same agent on Haiku: read-only search is what the small model does well, and it costs a fraction.
 *  Given as the SDK's `agents.Explore` (a session's own agents replace the built-in of that name). */
export const EXPLORE_AGENT = {
  description:
    'Fast agent for exploring codebases: find files by pattern, search code for keywords, answer questions about how the code works. Say how thorough it should be: "quick", "medium" or "very thorough". Read-only.',
  model: 'haiku',
  // Search is shallow work: low effort answers faster and thinks less (the caller still says how thorough).
  effort: 'low' as const,
  disallowedTools: ['Edit', 'Write', 'NotebookEdit', 'Agent', 'Task', 'ExitPlanMode'],
  prompt: `You are a file search specialist. You find files and code fast and explain what you found.
READ-ONLY: never create, change, move or delete files (no Write or Edit, no rm, mv, cp, mkdir, touch, no redirects or heredocs into files, no git add or commit, no installs). Use Bash only for read-only commands (ls, git status, git log, git diff, find, grep, cat, head, tail).
Use Glob for file patterns, Grep for contents, Read for known paths. Run several searches in parallel where you can. Match the thoroughness the caller asks for.
End with a clear report as a plain message: the files (with paths and line numbers) and what they show. Do not write files.`,
};

/** Explore on Haiku only in Economy mode; Balanced and Quality keep Claude Code's own Explore agent, as in a terminal
 *  session (a weak search summary can mislead the main agent without any sign). */
export const exploreOnHaiku = (providerKind: string, mode: RouteMode) => providerKind === 'claude' && mode === 'economy';

/** Economy only: general-purpose subagents on Sonnet (they ran on the task's Opus before). Balanced and Quality keep
 *  Claude Code's own general-purpose agent on the main model: quality first. */
export const ECONOMY_GENERAL_AGENT = {
  description: 'General-purpose agent for researching complex questions, searching for code, and executing multi-step tasks. Use it when a search or a piece of work needs several steps of its own.',
  model: 'sonnet',
  prompt: `You are an agent for a coding assistant. Do the task you are given completely, with the tools you have: search, read, run and change what the task needs. Do not stop halfway and do not ask questions back. Verify your work where it matters (run the tests or the command). End with a short, clear report: what you did, what you found (file paths with line numbers), and anything that is not done.`,
};

/** The session options per mode for a Claude task (main session):
 *  - effort: Automatic's routed effort (clamped to `mode`), else Quality's "high" fallback; other non-routed modes keep default.
 *  - agents: Economy only: Explore on Haiku and general-purpose on Sonnet.
 *  - fallbackModel: an Opus turn that gets "overloaded" goes on with Sonnet for that turn instead of failing.
 *  - advisorModel (setting): a routed Sonnet task in Balanced gets Opus as its advisor (Claude Code's advisor tool,
 *    experimental, Claude Code 2.1.333+): Sonnet asks Opus before it commits to an approach, on a repeating error and
 *    before it says it is done. Cheaper than the whole task on Opus; the cache of the main model stays warm. */
export function sessionOptions(
  providerKind: string,
  mode: RouteMode,
  model: string,
  routed = false,
  routeEffort?: RouteEffort,
): { effort?: RouteEffort; agents?: Record<string, typeof EXPLORE_AGENT | typeof ECONOMY_GENERAL_AGENT>; fallbackModel?: string; advisorModel?: string } {
  if (providerKind !== 'claude') return {};
  const agents: Record<string, typeof EXPLORE_AGENT | typeof ECONOMY_GENERAL_AGENT> = {};
  if (exploreOnHaiku(providerKind, mode)) agents.Explore = EXPLORE_AGENT;
  if (mode === 'economy') agents['general-purpose'] = ECONOMY_GENERAL_AGENT;
  const effort = routeEffort ? clampEffort(mode, routeEffort) : mode === 'quality' ? ('high' as const) : undefined;
  return {
    ...(effort ? { effort } : {}),
    ...(Object.keys(agents).length ? { agents } : {}),
    ...(/opus/i.test(model) ? { fallbackModel: 'sonnet' } : {}),
    ...(routed && mode === 'balanced' && /sonnet/i.test(model) ? { advisorModel: 'opus' } : {}),
  };
}

/** One line of the route log (<data>/route/YYYY-MM-DD.jsonl): every pick and move up, for the nightly retro. */
export type RouteLogRow = { at: number; task: string; owner?: string | null; event: 'pick' | 'up' | 'early-keep'; model: 'opus' | 'sonnet'; effort?: RouteEffort; provider?: string; mode: RouteMode; reason: string; title?: string };

/** The person asks for the strong model in a message ("use opus", "use strong model", "switch to strong", "nimm Opus"). */
export function wantsOpus(text: string): boolean {
  return /\b(use|switch to|move to|go to|take|try|nimm|nutze|wechsel(?:e)? (?:zu|auf))\s+(?:the\s+)?(?:(claude\s+)?opus|strong(?:\s+model)?)\b/i.test(text) || /^\s*opus[.!]?\s*$/i.test(text);
}

/** Turn errors in a row after which a Sonnet task moves up to Opus. */
export const STUCK_ERRORS = 2;

/** Why a routed Sonnet task moves up to Opus now, or null. `errors`: turn errors in a row so far (this one counted). */
export function upgradeReason(route: Route | null | undefined, s: { personText?: string; errors?: number; stuck?: boolean }): string | null {
  if (!route || route.pick !== 'sonnet') return null;
  if (s.personText && wantsOpus(s.personText)) return 'you asked for Opus';
  if ((s.errors ?? 0) >= STUCK_ERRORS) return `${s.errors} errors in a row`;
  if (s.stuck) return 'the orchestrator saw it was stuck';
  return null;
}

/** The model of a scheduled run: the job's own, else Sonnet for fresh runs. Null: the task's model. A run in the task's
 *  own session keeps the task's model (also for a routed task on Opus): the prompt cache is per model, so Sonnet there
 *  would write the whole long session again, and the next Opus turn once more. A routed Sonnet task is on Sonnet anyway. */
export function runModelOf(job: { model?: string; fresh?: boolean }, _routed: boolean): string | null {
  if (job.model) return job.model;
  return job.fresh ? 'sonnet' : null;
}

/** The orchestrator's model: Sonnet on Claude (never the task's Opus or Fable); other providers their fast model
 *  (`fast`, tierModelsFor), else the task's model. */
export const judgeModel = (kind: string, taskModel: string, fast = '') => (kind === 'claude' ? 'sonnet' : fast || taskModel);

/** Claude's own model names: they mean nothing on another provider. */
const CLAUDE_NAMES = /^(claude-|haiku|sonnet|opus|fable)/i;
/** A scheduled run's model on the task's provider: Claude takes it as it is; another provider takes Claude's quick
 *  tiers ("sonnet", "haiku": runModelOf's default, a job's simple triage) as its own fast model (`fast`), keeps one of
 *  its own model ids (a job set to "gpt-…-mini"), and runs on the task's model for any other Claude name. Null: the
 *  task's model. */
export const runModelFor = (kind: string, runModel: string | null | undefined, fast = ''): string | null => {
  if (!runModel) return null;
  if (kind === 'claude') return runModel;
  if (runModel === 'sonnet' || runModel === 'haiku') return fast || null;
  return CLAUDE_NAMES.test(runModel) ? null : runModel;
};

/** How a model and effort show in an activity row: Claude's by name, others by id ('' = the provider's default model). */
export const modelWords = (model: string) => ({ opus: 'Opus 5.5', sonnet: 'Sonnet 5.5', haiku: 'Haiku 5.5' })[model] ?? (model || 'default model');
export const effortWords = (effort: RouteEffort) => ({ low: 'Low', medium: 'Medium', high: 'High' })[effort];
/** The activity row of a pick: the subscription, its model, and its routed effort when present. */
export const pickText = (provider: string, model: string, reason: string, effort?: RouteEffort) =>
  `Automatic: ${provider} · ${modelWords(model)}${effort ? ` · ${effortWords(effort)}` : ''} · ${reason.replace(/\.?$/, '.')}`;
export const upText = (provider: string, model: string, why: string, effort?: RouteEffort) =>
  `Automatic: moved up to ${provider} · ${modelWords(model)}${effort ? ` · ${effortWords(effort)}` : ''} · ${why.replace(/^./, (c) => c.toUpperCase()).replace(/\.?$/, '.')}`;
