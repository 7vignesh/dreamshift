// Why a turn failed, and what Dreamshift does about it (pure, tested in turnfailure.test.ts). Each engine says what went
// wrong in its own structured way: the Claude Agent SDK's error fields, Codex's `codexErrorInfo`, the JSON-RPC code of
// an ACP agent's answer, the HTTP status of the own loop's API. Those become one `TurnFailure` at the engine's edge
// (runner.ts). Words are read only when an engine gave nothing else (`failureFromText`). `failurePolicy` is the one
// table that decides the reaction in `settleTurn`: only a used-up quota or a failed sign-in moves a chat to the owner's
// next subscription at once; a short outage is tried again on the same provider first.
import { BARE_EXIT } from './stderrtail.ts';
import { STALLED } from './turnwatch.ts';
import { quotaText, signedOutError } from './fallback.ts';

export type FailureKind = 'quota' | 'auth' | 'transient' | 'request' | 'session' | 'local' | 'setup' | 'unknown';

export type TurnFailure = {
  kind: FailureKind;
  /** The engine's words for it. */
  text: string;
  /** Read from the engine's own error fields, or guessed from its words. */
  source: 'structured' | 'text';
  /** The engine's own code: an SDK error name, a Codex error kind, a JSON-RPC code, an HTTP status. */
  code?: string | number;
  /** How long the API asked to wait before the next try (Retry-After). */
  retryAfterMs?: number;
  /** When a used-up quota resets (ms). */
  resetsAt?: number;
};

export type FailurePolicy = {
  /** Try the same provider again: on the crash-retry ladder, with a new session first, only when the error says its
   *  cause passes (crashRetryDelay), or not at all. */
  retry: 'ladder' | 'new-session' | 'if-passes' | 'no';
  /** Move to the owner's next ready subscription: at once, once the tries on the same provider are used up, or never. */
  move: 'now' | 'after-retries' | 'never';
};

const POLICY: Record<FailureKind, FailurePolicy> = {
  quota: { retry: 'no', move: 'now' },
  auth: { retry: 'no', move: 'now' },
  transient: { retry: 'ladder', move: 'after-retries' },
  session: { retry: 'new-session', move: 'never' },
  request: { retry: 'no', move: 'never' },
  local: { retry: 'if-passes', move: 'never' },
  setup: { retry: 'no', move: 'never' },
  unknown: { retry: 'if-passes', move: 'never' },
};

/** How Dreamshift reacts to a failed turn of this kind. Whatever is not tried again ends in the error card (or, for a
 *  kind that may move and finds no subscription with room now, in the wait for one). */
export const failurePolicy = (kind: FailureKind): FailurePolicy => POLICY[kind];

/** Tries per failed turn on the same provider before the task waits for the person (then the Resume button) or moves on. */
export const CRASH_RETRIES = Number(process.env.TASKDESK_CRASH_RETRIES ?? 3);
/** The engine cannot resume the task's session: Claude Code's transcript is gone (another user or machine, a cleaned
 *  folder), or Codex's thread was archived in Codex or its rollout file is gone. Codex says it only in words: its
 *  -32600 is also the code of any bad request. */
export const SESSION_LOST = /No conversation found with session ID|\bsession \S+ is archived\b|no rollout found for thread id/i;
/** Claude's API was busy: a rate limit that is not the account's own ("… not your usage limit"). */
export const NOT_YOUR_LIMIT = /\bnot your usage limit\b/i;
/** Errors of the API or the network that pass by themselves. */
export const TRANSIENT_ERROR = new RegExp(
  String.raw`\b(overloaded(_error)?|API Error: (5\d\d|529)|Internal server error|Bad Gateway|Service Unavailable|Gateway Time-?out|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|Connection error|Request timed out|stream disconnected)\b|${NOT_YOUR_LIMIT.source}|` +
    String.raw`\b(?:INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED|UNKNOWN)\s*\(code\s+(?:5\d\d|529)\)|\bNOT_FOUND\s*\(code\s+404\)\s*:\s*Requested entity was not found\b`,
  'i',
);
/** systemd-run's refusal when a unit of that name still exists. */
export const UNIT_BUSY = /already loaded or has a fragment file/i;
/** Claude Code's own words for a usage limit. */
export const LIMIT_TEXT = /you['’]ve hit your .*limit|usage limit reached/i;
/** No more credits or budget: the account has nothing left until it is topped up or its window resets. OpenAI, and the
 *  APIs that copy its errors, say "You exceeded your current quota, please check your plan and billing details" with the
 *  code `insufficient_quota`. */
const QUOTA_WORDS = /insufficient[ _](credits|balance|quota)|quota exceeded|exceeded your (current )?quota|credit balance|credit.?limit/i;
// In unstructured errors, a bare 402 may be the only status we have.
const QUOTA_ERROR = new RegExp(`\\b402\\b|${QUOTA_WORDS.source}`, 'i');
/** Too many requests for a moment: the API asks to slow down, the quota itself is not gone. */
const RATE_LIMITED = /rate.?limit|too many requests|\b429\b/i;
/** Errors of other providers that mean "no more credits or quota" (or "too many requests"): read where an engine
 *  reports its limit only in words (Codex exec, the ACP agents, Claude Code on another provider's endpoint). */
export const LIMIT_ERROR = new RegExp(`${QUOTA_ERROR.source}|${RATE_LIMITED.source}`, 'i');
/** An agent's words for a missing sign-in. Read only where it says nothing else: an ACP error without a code or with the
 *  bare internal one (-32603, agy's), the process's end with its stderr, agy's in-band "⚠ …" warnings and its CLI's
 *  output (`agy -p`). A JSON-RPC -32000 says it without words (acpFailure). goose before `goose configure` has no
 *  provider: -32603 "Failed to resolve provider and model: Configuration value not found: GOOSE_PROVIDER" (#5786). */
export const AGENT_SIGNED_OUT = /\bauth(entication)? required|not (logged|signed) in|sign in|log in|login (first|required|to)|unauthori[sz]ed|no credentials|failed to resolve provider|configuration value not found: \w*(provider|model)\b/i;
/** An ACP agent's words for a used-up quota: agy reports it only so (-32603 or "⚠ …"); -32003 is still unstable in ACP. */
const ACP_LIMIT = /quota|limit (reached|exceeded)|RESOURCE_EXHAUSTED/i;
/** agy refuses a prompt while the one before still waits for a permission or question answer, as the bare -32603 with
 *  these words (agy 1.5.21): that session is stuck. Also read by isAcpSteerBusy (antigravity.ts). */
export const AGY_WAITING = /running prompt is waiting for a permission or question answer/i;

/** The SDKs' words for an engine that is missing or too old, as one plain sentence. "is not installed" / "is too old"
 *  keep these out of bug report offers (`notABug`), and none is retried. */
export const ENGINE_MISSING: [RegExp, string][] = [
  [/^Claude Code native binary not found\b/, 'Claude Code is not installed here, so the agent cannot start. Install it (curl -fsSL https://claude.ai/install.sh | bash), then press Resume.'],
  [/^Unable to locate Codex CLI binaries\b/, 'The Codex CLI is not installed here, so the agent cannot start. Pick another model for this chat or install Dreamshift again, then press Resume.'],
  [/^This Claude Code is too old to read MCP servers over stdin\b/, 'Claude Code is too old, Dreamshift needs 2.1.326 or newer. Update it (claude update, or: curl -fsSL https://claude.ai/install.sh | bash), then press Resume.'],
];

/**
 * Seconds until the same provider tries a failed turn again, or null. The Claude Code process ended without a reason we
 * know (a bare "exited with code 1": a crash, an OOM kill, a cut connection), the API or the network failed for a short
 * time (overloaded, a 5xx, a reset connection), the engine stopped answering (STALLED), or the session the task resumes
 * is gone (SESSION_LOST: the next try starts a new session with a handover). Errors that name another cause (stderr, a
 * bad model, a full disk) are not retried: the same turn would fail the same way.
 */
export function crashRetryDelay(error: string | undefined, tries: number, max = CRASH_RETRIES): number | null {
  if (!error || tries > max) return null;
  const e = error.trim();
  if (SESSION_LOST.test(e)) return tries === 1 ? 2 : 30 * tries;
  // The silence watchdog ended a turn the engine never ended (turnwatch.ts): the next try resumes the session.
  if (BARE_EXIT.test(e) || TRANSIENT_ERROR.test(e) || STALLED.test(e)) return 30 * tries;
  // systemd-run found the unit's name still taken (ownerSpawner stops that unit): the next try starts in a free one.
  if (/^Claude Code process exited with code \d+\. stderr: /.test(e) && UNIT_BUSY.test(e)) return 30 * tries;
  return null;
}

/** Seconds until the same provider tries this failure again (failurePolicy), or null when it does not. */
export function retryDelay(failure: TurnFailure, error: string, tries: number, max = CRASH_RETRIES): number | null {
  const { retry } = failurePolicy(failure.kind);
  if (retry === 'no' || tries > max) return null;
  if (retry === 'if-passes') return crashRetryDelay(error, tries, max);
  // A new session can start at once; the same API is asked again only after a pause, never sooner than it asked for.
  const secs = retry === 'new-session' && tries === 1 ? 2 : 30 * tries;
  return failure.retryAfterMs ? Math.max(secs, Math.ceil(failure.retryAfterMs / 1000)) : secs;
}

const fromText = (kind: FailureKind, text: string): TurnFailure => ({ kind, text, source: 'text' });
const structured = (kind: FailureKind, text: string, code: string | number): TurnFailure => ({ kind, text, source: 'structured', code });

/**
 * A failure from words alone, for engines that gave nothing structured (`codex exec`, Antigravity's "⚠ …" warnings, a
 * bare process exit with its stderr). Only the patterns Dreamshift already knows; everything else is `unknown`, which
 * never moves the chat.
 */
export function failureFromText(text: string | null | undefined): TurnFailure {
  const t = (text ?? '').trim();
  if (!t) return fromText('unknown', '');
  if (ENGINE_MISSING.some(([re, plain]) => re.test(t) || t === plain)) return fromText('setup', t);
  if (SESSION_LOST.test(t)) return fromText('session', t);
  // A busy server ("not your usage limit") before the limit words: it names a rate limit that is not the account's.
  if (STALLED.test(t) || TRANSIENT_ERROR.test(t)) return fromText('transient', t);
  if (/^Claude Code process exited with code \d+\. stderr: /.test(t) && UNIT_BUSY.test(t)) return fromText('local', t);
  if (signedOutError(t)) return fromText('auth', t);
  if (LIMIT_TEXT.test(t) || quotaText(t) || QUOTA_ERROR.test(t)) return fromText('quota', t);
  if (RATE_LIMITED.test(t)) return fromText('transient', t);
  return fromText('unknown', t);
}

/** Dreamshift's own code threw inside the turn, not the engine: a JS runtime error whose words name nothing known
 *  ("fetch failed" is a TypeError too, and passes). Null for any other error. */
export function localFailure(err: unknown, text: string): TurnFailure | null {
  const own = err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || err instanceof SyntaxError;
  return own && failureFromText(text).kind === 'unknown' ? { kind: 'local', text, source: 'structured' } : null;
}

// ---- Claude Agent SDK (sdk.d.ts: SDKAssistantMessageError, SDKResultError, SDKStartupFailureReason, TerminalReason)

const CLAUDE_ERRORS: Record<string, FailureKind> = {
  authentication_failed: 'auth',
  oauth_org_not_allowed: 'auth',
  account_on_hold: 'auth',
  verification_required: 'auth',
  billing_error: 'auth',
  cloud_credential_error: 'auth',
  overloaded: 'transient',
  server_error: 'transient',
  invalid_request: 'request',
  model_not_found: 'request',
  max_output_tokens: 'request',
  unknown: 'unknown',
};

/** The `error` of a Claude Code assistant message. A rate limit is the account's quota only when this turn saw a
 *  refused `rate_limit_event`; else the API was busy for a moment. */
export function claudeAssistantFailure(error: string, rejected: boolean, text: string): TurnFailure {
  if (error === 'rate_limit') return structured(rejected ? 'quota' : 'transient', text, error);
  return structured(CLAUDE_ERRORS[error] ?? 'unknown', text, error);
}

const STARTUP_AUTH = new Set(['org_signin_ended', 'gateway_signin_required', 'gateway_access_denied', 'org_config_refused', 'consumer_terms_review_in_terminal', 'consumer_terms_accept_on_web']);
const STARTUP_TRANSIENT = new Set(['org_config_required_unavailable', 'remote_settings_required_unavailable', 'worktree_unverified', 'org_verify_failed']);
const REQUEST_RESULTS = new Set(['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries']);

/** A Claude Code result that ended the turn with an error, when its fields say why; null when only its words could. */
export function claudeResultFailure(r: { subtype: string; terminal_reason?: string; startup_failure_reason?: string }, text: string): TurnFailure | null {
  const why = r.startup_failure_reason;
  if (why === 'resume_target_not_found') return structured('session', text, why);
  if (why && STARTUP_AUTH.has(why)) return structured('auth', text, why);
  if (why && STARTUP_TRANSIENT.has(why)) return structured('transient', text, why);
  // Every other refusal to start (cwd_unavailable, a too old CLI, invalid settings, …) is fixed on this machine.
  if (why) return structured('setup', text, why);
  if (REQUEST_RESULTS.has(r.subtype)) return structured('request', text, r.subtype);
  if (r.terminal_reason === 'prompt_too_long') return structured('request', text, r.terminal_reason);
  return null;
}

// ---- Codex app-server (codexErrorInfo on an `error` notification or a failed turn)

const CODEX_ERRORS: Record<string, FailureKind> = {
  usageLimitExceeded: 'quota',
  unauthorized: 'auth',
  rateLimitExceeded: 'transient',
  serverOverloaded: 'transient',
  flexUnavailable: 'transient',
  httpConnectionFailed: 'transient',
  responseStreamConnectionFailed: 'transient',
  responseStreamDisconnected: 'transient',
  internalServerError: 'transient',
  responseTooManyFailedAttempts: 'transient',
  contextWindowExceeded: 'request',
  badRequest: 'request',
  modelNotFound: 'request',
  sessionBudgetExceeded: 'request',
  cyberPolicy: 'request',
  bioPolicy: 'request',
  misalignmentPolicyViolation: 'request',
  inferenceHookDenied: 'request',
  activeTurnNotSteerable: 'session',
  threadRollbackFailed: 'session',
  sandboxError: 'local',
  other: 'unknown',
};

/** Codex's `codexErrorInfo`: a kind's name ("usageLimitExceeded") or an object with one ({ httpConnectionFailed:
 *  { httpStatusCode: 401 } }). A 401 is a sign-in, whatever the kind. Null when there is none. */
export function codexFailure(info: unknown, text: string): TurnFailure | null {
  const name = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : undefined;
  if (!name) return null;
  const status = info && typeof info === 'object' ? (info as Record<string, { httpStatusCode?: unknown } | null>)[name]?.httpStatusCode : undefined;
  const kind = status === 401 ? 'auth' : (CODEX_ERRORS[name] ?? (/SpendLimitExceeded$/.test(name) ? 'quota' : 'unknown'));
  return structured(kind, text, name);
}

// ---- ACP agents (the JSON-RPC error of the prompt's answer)

/** When a used-up quota resets, from an error's `data.resetsAt` (seconds or ms since 1970, or a date). */
function resetsAtOf(data: unknown): number | undefined {
  const v = data && typeof data === 'object' ? (data as { resetsAt?: unknown }).resetsAt : undefined;
  const ms = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/** An ACP agent's words, for an error without a code that names the cause (the process ended, -32603). */
function acpTextFailure(text: string): TurnFailure {
  if (AGY_WAITING.test(text)) return fromText('session', text);
  if (AGENT_SIGNED_OUT.test(text)) return fromText('auth', text);
  if (LIMIT_TEXT.test(text) || LIMIT_ERROR.test(text) || quotaText(text) || ACP_LIMIT.test(text)) return fromText('quota', text);
  return failureFromText(text);
}

/**
 * A failed ACP request: by its JSON-RPC code (-32000 sign-in, -32003 quota, -32004 a passing outage, -32002 the
 * session is gone, -32600/-32601/-32602 a bad request), else by `text`: the error's message, and the agent's stderr only
 * when the agent process ended (the caller decides; a connector's log line there says nothing about the provider).
 */
export function acpFailure(e: { message: string; code?: unknown; data?: unknown }, text = e.message): TurnFailure {
  const code = typeof e.code === 'number' ? e.code : undefined;
  switch (code) {
    case undefined:
      return acpTextFailure(text);
    case -32000:
      return structured('auth', e.message, code);
    case -32003: {
      const resetsAt = resetsAtOf(e.data);
      return { ...structured('quota', e.message, code), ...(resetsAt ? { resetsAt } : {}) };
    }
    case -32004:
      return structured('transient', e.message, code);
    case -32002:
      return structured('session', e.message, code);
    case -32600:
    case -32601:
    case -32602:
      return structured('request', e.message, code);
    default:
      // -32603 (an internal error) and other agents' own codes name nothing: their words do.
      return { ...acpTextFailure(e.message), code };
  }
}

// ---- The own loop (an OpenAI-compatible API's HTTP status)

/** A Retry-After header: seconds, or a date. */
export function retryAfterMs(header: string | null | undefined, now = Date.now()): number | undefined {
  const h = header?.trim();
  if (!h) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(h) ? Number(h) * 1000 : Date.parse(h) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** An API's error status. A 429 is a pause, never an hour-long quota, unless its body says the credits or the budget are gone. */
export function httpFailure(status: number, body: string, retryAfter?: number): TurnFailure {
  const quota = LIMIT_TEXT.test(body) || quotaText(body) || QUOTA_WORDS.test(body) || /\bbudget\b|\bcredits?\b/i.test(body);
  const kind: FailureKind =
    status === 401 || status === 403 ? 'auth'
    : status === 402 ? 'quota'
    : status === 429 ? (quota ? 'quota' : 'transient')
    : status === 408 || status >= 500 ? 'transient'
    : status === 400 || status === 404 || status === 413 ? 'request'
    : failureFromText(body).kind;
  return { ...structured(kind, body, status), ...(kind === 'transient' && retryAfter ? { retryAfterMs: retryAfter } : {}) };
}
