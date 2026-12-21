// The sign-in log: every sign-in, renewal, refusal and sign-out of an AI provider's login (Claude, Codex, Antigravity, other ACP
// agents), one JSON line each in <data>/auth/YYYY-MM-DD.jsonl, and one line in the service log. It is the evidence for
// the login rework (docs/logins.md): which provider and account signs out, how often, after what, and how many turns ran
// on that login at the time (two processes that renew one rotating refresh token sign each other out).
//
// Never a secret: no token, code or key goes in. `reason` and every string of `detail` pass `redactAuthText`, which
// cuts tokens (Claude `sk-ant-…`, JWTs, long opaque strings) and keeps the first 300 characters.
// Read with GET /api/auth-events (the caller's own rows; a server admin's view has every person's).
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.ts';
import { clip } from '../web/imagerefs.ts';

export type AuthProviderKind = 'claude' | 'codex' | 'antigravity' | 'acp';

export type AuthEventKind =
  /** A sign-in finished (`detail.how`: browser, loopback, paste, setup-token, terminal, key, from computer, moved). */
  | 'signed_in'
  /** An access token was renewed with the refresh token. */
  | 'renewed'
  /** A renewal failed (network, 5xx, or the provider refused it; `detail.terminal` when the login ended for good). */
  | 'renew_failed'
  /** The provider refused the login a turn used (Claude: the account is marked rejected). */
  | 'rejected'
  /** A turn found the provider signed out (Codex, Antigravity, ACP agents). */
  | 'signed_out';

export type AuthEvent = {
  at: number;
  provider: AuthProviderKind;
  /** Dreamshift's id of the provider (`codex-2`) or of the Claude account. */
  account: string;
  /** The person whose login it is (null: single user). */
  person: string | null;
  kind: AuthEventKind;
  reason?: string;
  /** The task whose turn found it, if any. */
  task?: string;
  /** Other turns that ran on the same provider and person at that moment. */
  concurrent?: number;
  /** Plain facts for the diagnosis (file times, a refresh's age, whether the login is shared). Never a secret. */
  detail?: Record<string, string | number | boolean | null>;
};

const dir = () => path.join(DATA_DIR, 'auth');
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const MAX_TEXT = 300;
/** Days a log file is kept, and how far back GET /api/auth-events reads. */
export const KEEP_DAYS = 90;
/** Rows one read returns at most (the newest). */
const MAX_ROWS = 5000;
let prunedDay = '';

/** Deletes the day files older than KEEP_DAYS, at most once a day. */
function prune(now: number) {
  const today = dayOf(now);
  if (prunedDay === today) return;
  prunedDay = today;
  const oldest = dayOf(now - KEEP_DAYS * 864e5);
  try {
    for (const f of fs.readdirSync(dir())) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < oldest) fs.rmSync(path.join(dir(), f), { force: true });
  } catch {
    // no folder yet
  }
}

/** Cuts anything that could be a credential out of a text before it is logged. */
export function redactAuthText(text: string): string {
  const redacted = text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '<jwt>')
    .replace(/\b(ya29|1\/\/)[A-Za-z0-9._-]{10,}/g, '<google-token>')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '<google-key>')
    .replace(/\b(gh[pousr]_|github_pat_|xox[abprs]-|sk-)[A-Za-z0-9_-]{16,}/g, '$1…')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 …')
    .replace(/\b(access_token|refresh_token|id_token|api[_-]?key|client_secret|secret|password|code|token)(\\?["']?\s*[=:]\s*\\?["']?)[^\s"'\\&,}]{8,}/gi, '$1$2…')
    .replace(/(?=[A-Za-z0-9_\-+/=]*\d)(?=[A-Za-z0-9_\-+/=]*[A-Za-z])[A-Za-z0-9_\-+/=]{32,}/g, '…')
    .replace(/[A-Za-z0-9_\-+/=]{48,}/g, '…');
  return clip(redacted, MAX_TEXT);
}

function clean(e: AuthEvent): AuthEvent {
  const detail = e.detail
    ? Object.fromEntries(Object.entries(e.detail).map(([k, v]) => [k, typeof v === 'string' ? redactAuthText(v) : v]))
    : undefined;
  return { ...e, ...(e.reason !== undefined ? { reason: redactAuthText(e.reason) } : {}), ...(detail ? { detail } : {}) };
}

/** Records one event: a JSON line in today's file and one line in the service log. Never throws. */
export function recordAuthEvent(event: Omit<AuthEvent, 'at'> & { at?: number }): AuthEvent {
  const e = clean({ ...event, at: event.at ?? Date.now() });
  try {
    fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir(), `${dayOf(e.at)}.jsonl`), `${JSON.stringify(e)}\n`, { mode: 0o600 });
    prune(Date.now());
  } catch (err) {
    console.warn('[auth] log failed:', (err as Error).message);
  }
  const extra = [e.concurrent !== undefined ? `concurrent=${e.concurrent}` : '', e.task ? `task=${e.task}` : '', e.reason ? `(${e.reason})` : ''].filter(Boolean).join(' ');
  console.warn(`[auth] ${e.provider} ${e.account}${e.person ? ` of ${e.person}` : ''}: ${e.kind}${extra ? ` ${extra}` : ''}`);
  return e;
}

/** Records a finished sign-in (`signed_in`). `how`: the way it came in, a plain word, never a code or token. */
export function recordSignIn(provider: AuthProviderKind, account: string, person: string | null, how: string, detail: AuthEvent['detail'] = {}): AuthEvent {
  return recordAuthEvent({ provider, account, person, kind: 'signed_in', detail: { how, ...detail } });
}

/** The events from `since` to `until` (not further back than KEEP_DAYS), oldest first, the newest MAX_ROWS; `person`
 *  null: everyone's. */
export function readAuthEvents(since: number, until: number, person: string | null): AuthEvent[] {
  since = Math.max(since, Date.now() - KEEP_DAYS * 864e5);
  const rows: AuthEvent[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir()).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  } catch {
    return rows;
  }
  for (const f of files.sort()) {
    const day = f.slice(0, 10);
    if (day < dayOf(since) || day > dayOf(until)) continue;
    for (const line of fs.readFileSync(path.join(dir(), f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as AuthEvent;
        if (r.at < since || r.at > until) continue;
        if (person !== null && r.person !== person) continue;
        rows.push(r);
      } catch {
        // a cut line
      }
    }
  }
  return rows.length > MAX_ROWS ? rows.slice(-MAX_ROWS) : rows;
}

/** Counts per provider and kind, for the summary of GET /api/auth-events. */
export function summarizeAuthEvents(rows: AuthEvent[]): Record<string, Partial<Record<AuthEventKind, number>>> {
  const out: Record<string, Partial<Record<AuthEventKind, number>>> = {};
  for (const r of rows) {
    const p = (out[r.provider] ??= {});
    p[r.kind] = (p[r.kind] ?? 0) + 1;
  }
  return out;
}
