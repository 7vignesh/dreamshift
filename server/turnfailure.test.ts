// What a failed turn was, from each engine's own fields (and words only as a fallback), and what Dreamshift does about
// it (turnfailure.ts). The shapes are the engines' own: the Claude Agent SDK's types, recorded Codex app-server turns,
// ACP JSON-RPC errors, an OpenAI-compatible API's status.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServerMapper } from './codexturn.ts';
import {
  ENGINE_MISSING,
  acpFailure,
  claudeAssistantFailure,
  claudeResultFailure,
  codexFailure,
  crashRetryDelay,
  failureFromText,
  failurePolicy,
  httpFailure,
  localFailure,
  retryAfterMs,
  retryDelay,
  type FailureKind,
} from './turnfailure.ts';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/codex-appserver');
const recorded = (name: string) => fs.readFileSync(path.join(FIX, `${name}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('failurePolicy: only a quota or a sign-in moves at once; a short outage after its retries; the rest never', () => {
  const table = Object.fromEntries((['quota', 'auth', 'transient', 'session', 'request', 'local', 'setup', 'unknown'] as FailureKind[]).map((k) => [k, failurePolicy(k)]));
  assert.deepEqual(table, {
    quota: { retry: 'no', move: 'now' },
    auth: { retry: 'no', move: 'now' },
    transient: { retry: 'ladder', move: 'after-retries' },
    session: { retry: 'new-session', move: 'never' },
    request: { retry: 'no', move: 'never' },
    local: { retry: 'if-passes', move: 'never' },
    setup: { retry: 'no', move: 'never' },
    unknown: { retry: 'if-passes', move: 'never' },
  });
});

test('retryDelay: the ladder for a short outage, a new session at once, the crash retry only when the cause passes', () => {
  const f = (kind: FailureKind, extra = {}) => ({ kind, text: 'x', source: 'structured' as const, ...extra });
  // A short outage whose words name nothing known still goes on the ladder: the engine said what it was.
  assert.equal(retryDelay(f('transient'), 'stream disconnected before completion', 1, 3), 30);
  assert.equal(retryDelay(f('transient'), 'x', 3, 3), 90);
  assert.equal(retryDelay(f('transient'), 'x', 4, 3), null, 'used up: the move to another subscription comes next');
  assert.equal(retryDelay(f('transient', { retryAfterMs: 120_000 }), 'x', 1, 3), 120, 'never sooner than the API asked');
  assert.equal(retryDelay(f('session'), 'x', 1, 3), 2);
  assert.equal(retryDelay(f('session'), 'x', 2, 3), 60);
  for (const kind of ['quota', 'auth', 'request', 'setup'] as const) assert.equal(retryDelay(f(kind), 'API Error: 529 overloaded', 1, 3), null, kind);
  assert.equal(retryDelay(f('unknown'), 'Claude Code process exited with code 1', 1, 3), 30, 'a bare crash, as crashRetryDelay');
  assert.equal(retryDelay(f('unknown'), 'Cannot read properties of undefined', 1, 3), null);
  assert.equal(retryDelay(f('local'), 'Claude Code process exited with code 1. stderr: Unit td-x.service was already loaded or has a fragment file.', 1, 3), 30);
  assert.equal(crashRetryDelay('Codex: stream disconnected before completion', 1, 3), 30, 'a dropped stream passes');
});

test('failureFromText: the known words only, everything else unknown', () => {
  const kind = (t: string | null | undefined) => failureFromText(t).kind;
  assert.equal(kind('Claude Code is not installed here, so the agent cannot start. Install it (curl -fsSL https://claude.ai/install.sh | bash), then press Resume.'), 'setup');
  assert.equal(kind('Unable to locate Codex CLI binaries for aarch64-unknown-linux-musl.'), 'setup');
  assert.equal(kind('Claude Code returned an error result: No conversation found with session ID: a0cfcb56-d0cb-42aa-a1c4-5fa8d64b2816'), 'session');
  assert.equal(kind('session 01a29133-c344-7ac1-b3e9-6c3ad8ef563d is archived. Run `codex unarchive 01a29133-c344-7ac1-b3e9-6c3ad8ef563d` to unarchive it first.'), 'session');
  assert.equal(kind('no rollout found for thread id 019b0000-0000-7000-8000-00000000abcd'), 'session');
  assert.equal(kind('Invalid request: unknown variant `no-such-mode`, expected one of `read-only`, `workspace-write`, `danger-full-access`'), 'unknown', 'a bad request is no lost thread');
  assert.equal(kind('invalid session id: invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-], found `n` at 1'), 'unknown');
  assert.equal(kind('Google Antigravity stopped answering: nothing came from it for 30 minutes, so Dreamshift ended the turn'), 'transient');
  assert.equal(kind('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), 'transient');
  assert.equal(kind('UNAVAILABLE (code 503): The service is currently unavailable.'), 'transient');
  assert.equal(kind('API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited'), 'transient', 'a busy server is no quota');
  assert.equal(kind('429 Too Many Requests'), 'transient');
  assert.equal(kind('Claude Code process exited with code 1. stderr: Failed to start transient service unit: Unit td-x.service was already loaded or has a fragment file.'), 'local');
  assert.equal(kind('OpenAI Codex is not signed in for Sam. Sign in with ChatGPT once'), 'auth');
  assert.equal(kind('Your workspace is out of credits. Ask your workspace owner to refill in order to continue.'), 'quota');
  assert.equal(kind("You've hit your session limit · resets 3pm"), 'quota');
  assert.equal(kind('402 Insufficient credits. Add more using https://openrouter.ai/settings/credits'), 'quota');
  assert.equal(kind('You exceeded your current quota, please check your plan and billing details.'), 'quota', 'OpenAI without credits');
  assert.equal(kind('Claude Code process exited with code 1'), 'unknown', 'a bare crash names no cause');
  assert.equal(kind('INVALID_ARGUMENT (code 400): missing field.'), 'unknown');
  assert.equal(kind('Invalid input for the selected model.'), 'unknown');
  assert.equal(kind(''), 'unknown');
  assert.equal(failureFromText('429 Too Many Requests').source, 'text');
});

test('localFailure: only a JS runtime error of Dreamshift itself, never an engine error or a passing one', () => {
  assert.equal(localFailure(new TypeError("Cannot read properties of undefined (reading 'id')"), "Cannot read properties of undefined (reading 'id')")?.kind, 'local');
  assert.equal(localFailure(new TypeError('fetch failed'), 'fetch failed'), null, 'the network, which passes');
  assert.equal(localFailure(new Error('Antigravity ended (exit 1)'), 'Antigravity ended (exit 1)'), null);
});

test('Claude Agent SDK: the assistant message error and the result fields (sdk.d.ts)', () => {
  const kind = (error: string, rejected = false) => claudeAssistantFailure(error, rejected, 'API Error: …').kind;
  for (const e of ['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'billing_error', 'cloud_credential_error']) assert.equal(kind(e), 'auth', e);
  assert.equal(kind('rate_limit', true), 'quota', 'a refused rate_limit_event in the turn');
  assert.equal(kind('rate_limit', false), 'transient', 'a busy API for a moment');
  for (const e of ['overloaded', 'server_error']) assert.equal(kind(e), 'transient', e);
  for (const e of ['invalid_request', 'model_not_found', 'max_output_tokens']) assert.equal(kind(e), 'request', e);
  assert.equal(kind('unknown'), 'unknown');
  assert.deepEqual(claudeAssistantFailure('overloaded', false, 'API Error: 529'), { kind: 'transient', text: 'API Error: 529', source: 'structured', code: 'overloaded' });

  const result = (r: Record<string, unknown>) => claudeResultFailure({ subtype: 'error_during_execution', ...r } as never, 'The session ended with: error_during_execution')?.kind ?? null;
  for (const subtype of ['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries']) assert.equal(result({ subtype }), 'request', subtype);
  assert.equal(result({ subtype: 'success', is_error: true, terminal_reason: 'prompt_too_long' }), 'request');
  assert.equal(result({ startup_failure_reason: 'resume_target_not_found', errors: ['No conversation found'] }), 'session');
  for (const why of ['org_signin_ended', 'gateway_signin_required', 'gateway_access_denied']) assert.equal(result({ startup_failure_reason: why }), 'auth', why);
  assert.equal(result({ startup_failure_reason: 'cwd_unavailable' }), 'setup');
  assert.equal(result({ startup_failure_reason: 'org_config_required_unavailable' }), 'transient', 'retrying may succeed');
  assert.equal(result({}), null, 'nothing in its fields: its words decide');
});

test('Codex app-server: codexErrorInfo, also carried through the mapper from a recorded turn', () => {
  const kind = (info: unknown) => codexFailure(info, 'x')?.kind;
  assert.equal(kind('usageLimitExceeded'), 'quota');
  assert.equal(kind('workspaceOwnerSpendLimitExceeded'), 'quota');
  assert.equal(kind('unauthorized'), 'auth');
  for (const k of ['rateLimitExceeded', 'serverOverloaded', 'flexUnavailable', 'internalServerError', 'responseTooManyFailedAttempts']) assert.equal(kind(k), 'transient', k);
  for (const k of ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected']) assert.equal(kind({ [k]: { httpStatusCode: 502 } }), 'transient', k);
  for (const k of ['contextWindowExceeded', 'badRequest', 'modelNotFound', 'sessionBudgetExceeded', 'cyberPolicy', 'bioPolicy', 'misalignmentPolicyViolation', 'inferenceHookDenied']) assert.equal(kind(k), 'request', k);
  for (const k of ['activeTurnNotSteerable', 'threadRollbackFailed']) assert.equal(kind(k), 'session', k);
  assert.equal(kind('sandboxError'), 'local');
  assert.equal(kind('other'), 'unknown');
  assert.equal(kind(undefined), undefined, 'exec gives words only');
  assert.equal(kind(null), undefined);

  // signedout.jsonl: Codex retried a 401 five times (willRetry, no failure), then gave up with httpConnectionFailed 401.
  const m = new AppServerMapper();
  const events = recorded('signedout').flatMap((x) => m.feed(x));
  const error = events.find((e) => e.type === 'error') as { message: string; codexErrorInfo?: unknown };
  const failed = events.at(-1) as { type: string; error: { message: string; codexErrorInfo?: unknown } };
  assert.deepEqual(error.codexErrorInfo, { httpConnectionFailed: { httpStatusCode: 401 } });
  assert.equal(failed.type, 'turn.failed');
  assert.deepEqual(failed.error.codexErrorInfo, { httpConnectionFailed: { httpStatusCode: 401 } });
  assert.deepEqual(codexFailure(failed.error.codexErrorInfo, failed.error.message), { kind: 'auth', text: failed.error.message, source: 'structured', code: 'httpConnectionFailed' });
});

test('ACP: the JSON-RPC code decides; -32603 and errors without a code by their words', () => {
  const kind = (code: number | undefined, message = 'x', data?: unknown) => acpFailure({ message, code, data }).kind;
  assert.equal(kind(-32000, 'Authentication required'), 'auth');
  assert.equal(kind(-32003, 'Quota exceeded'), 'quota');
  assert.equal(acpFailure({ message: 'Quota exceeded', code: -32003, data: { resetsAt: 1_900_000_000 } }).resetsAt, 1_900_000_000_000);
  assert.equal(acpFailure({ message: 'Quota exceeded', code: -32003, data: { resetsAt: '2030-03-17T17:46:40Z' } }).resetsAt, Date.parse('2030-03-17T17:46:40Z'));
  assert.equal(kind(-32004, 'Service temporarily unavailable'), 'transient');
  assert.equal(kind(-32002, 'Resource not found: session s-1'), 'session');
  for (const code of [-32600, -32601, -32602]) assert.equal(kind(code, 'rate limit exceeded, please log in'), 'request', `${code}: the code wins over the words`);
  // agy refuses a prompt while the one before waits for an answer: the session is stuck, a new one goes on.
  const waiting = "Can't add this prompt to session X: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again";
  assert.deepEqual(acpFailure({ message: waiting, code: -32603 }), { kind: 'session', text: waiting, source: 'text', code: -32603 });
  assert.equal(kind(-32603, 'Internal error'), 'unknown', 'an internal error names nothing: no move');
  assert.equal(kind(-32603, 'UNAVAILABLE (code 503): try again later'), 'transient');
  assert.equal(kind(-32603, 'RESOURCE_EXHAUSTED: quota reached'), 'quota');
  // The agent process ended: the caller hands its stderr along, which may say why.
  assert.equal(acpFailure({ message: 'Antigravity ended (exit 1)' }, 'Antigravity ended (exit 1) Error: rate limit exceeded').kind, 'quota');
  assert.equal(acpFailure({ message: 'Antigravity ended (exit 1)' }, 'Antigravity ended (exit 1) please log in').kind, 'auth');
  assert.equal(acpFailure({ message: 'Antigravity ended (exit 1)' }).kind, 'unknown');
});

test('structured signals that replaced word patterns give the same kind', () => {
  // A Codex steer into a compact turn: its words ("cannot steer a compact turn") never matched the old pattern; the
  // turn error in the answer's data says it (codexturn.ts isPermanentCodexSteerError).
  assert.equal(codexFailure({ activeTurnNotSteerable: { turnKind: 'compact' } }, 'cannot steer a compact turn')?.kind, 'session');
  assert.equal(codexFailure({ activeTurnNotSteerable: { turnKind: 'compact' } }, '')?.code, 'activeTurnNotSteerable');
  // Codex's sign-in, without the words CODEX_SIGNED_OUT looks for.
  assert.equal(codexFailure('unauthorized', 'Your session ended.')?.kind, 'auth');
  assert.equal(codexFailure({ responseStreamConnectionFailed: { httpStatusCode: 401 } }, 'stream failed')?.kind, 'auth');
  // An ACP agent's sign-in by its code alone (acpprobe.ts read "-32000" in the words before).
  assert.equal(acpFailure({ message: 'Request failed', code: -32000 }).kind, 'auth');
  // The one pattern for an agent's sign-in words (agy, the ACP agents, the probe) where no code says it.
  for (const words of ['Authentication required', 'auth required', 'Not logged in', 'not signed in', 'Please sign in', 'log in to continue', 'login required', 'Unauthorized', 'no credentials found']) {
    assert.equal(acpFailure({ message: words }).kind, 'auth', words);
    assert.equal(acpFailure({ message: words, code: -32603 }).kind, 'auth', `${words} (-32603)`);
  }
  // goose before `goose configure`: no provider yet, a setup it needs like a sign-in (#5786).
  const goose = 'Internal error: Failed to resolve provider and model: Configuration value not found: GOOSE_PROVIDER';
  assert.equal(acpFailure({ message: goose, code: -32603 }).kind, 'auth');
  assert.equal(acpFailure({ message: 'Internal error: Configuration value not found: GOOSE_MODEL', code: -32603 }).kind, 'auth');
  assert.equal(acpFailure({ message: 'Internal error: Configuration value not found: GOOSE_TEMPERATURE', code: -32603 }).kind, 'unknown');
});

test('own loop: the HTTP status, a 429 a pause unless its body says the credits or the budget are gone', () => {
  const kind = (status: number, body = '{"error":{"message":"x"}}') => httpFailure(status, body).kind;
  assert.equal(kind(401), 'auth');
  assert.equal(kind(403), 'auth');
  assert.equal(kind(402), 'quota');
  assert.equal(kind(429, '{"error":{"message":"Rate limit exceeded: too many requests per minute"}}'), 'transient');
  assert.equal(kind(429, '{"error":{"message":"Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day"}}'), 'quota');
  assert.equal(kind(429, 'Your monthly budget is used up'), 'quota');
  // OpenAI's answer to a key without credits: also a 429, and waiting does not help.
  assert.equal(kind(429, '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","param":null,"code":"insufficient_quota"}}'), 'quota');
  assert.equal(kind(429, '{"error":{"code":"insufficient_quota"}}'), 'quota');
  assert.equal(kind(429, '{"error":{"message":"Rate limit reached for requests","type":"requests","code":"rate_limit_exceeded"}}'), 'transient');
  for (const s of [408, 500, 502, 503, 504]) assert.equal(kind(s), 'transient', String(s));
  for (const s of [400, 404, 413]) assert.equal(kind(s), 'request', String(s));
  assert.equal(httpFailure(429, 'slow down', 20_000).retryAfterMs, 20_000);
  assert.equal(httpFailure(400, 'bad', 20_000).retryAfterMs, undefined);
  assert.equal(retryAfterMs('20'), 20_000);
  assert.equal(retryAfterMs(new Date(Date.UTC(2030, 0, 1, 0, 1)).toUTCString(), Date.UTC(2030, 0, 1)), 60_000);
  assert.equal(retryAfterMs(null), undefined);
  assert.equal(retryAfterMs('soon'), undefined);
});

test('an engine that is missing or too old, and a setup start without a model, read in German, Spanish and French (#5763)', async () => {
  const { serverText, setLang } = await import('../web/i18n.ts');
  const texts = [...ENGINE_MISSING.map(([, t]) => t), 'Connect a model first: then your agent finishes the setup with you.'];
  for (const lang of ['de', 'es', 'fr'] as const) {
    setLang(lang);
    try {
      for (const t of texts) assert.notEqual(serverText(t), t, `${lang}: ${t}`);
    } finally {
      setLang('en');
    }
  }
});
