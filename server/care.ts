// Care: every install keeps itself healthy in the background (docs/care.md). One process per person, managed in
// Settings › Maintenance:
//   1. Detect: what fails goes into the person's failure log (<data>/care/<person>.json): a scheduled run that ends
//      with `Failed:`, a gate that errors or times out, a job Dreamshift paused, a stuck Bot, a turn that ended in an
//      error. GET /api/care reads it.
//   2. Repair at once: the first failure of a scheduled job (per job and day) starts a repair turn in that task
//      (`startRepairs` in runner.ts, `careRepairPrompt`), no card. Setting `careRepair`, on by default.
//   3. Nightly care: the nightly retro job (retro.ts) also checks updates, sweeps the failure log and reports
//      upstream (`careNightlyNote`, added when the run starts).
//   4. Upstream reports: failures whose cause is in Dreamshift itself become a GitHub issue in the Dreamshift repo
//      (setting `careReports`: `issue` by default, or `off`); without a GitHub login the private report
//      endpoint (bugreport.ts). Masked like every bug report.
// The pure parts are tested in care.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './store.ts';
import { clip } from '../web/imagerefs.ts';

export type CareReports = 'issue' | 'off';
// Accept issue+pr from older clients through at least June 2027, as issue-only.
export const CARE_REPORTS = ['issue', 'issue+pr', 'off'] as const;
/** The upstream report setting; anything unknown is the default, `issue`. */
export const careReportsOf = (v: unknown): CareReports => (v === 'off' ? v : 'issue');

export type FailureKind = 'run-failed' | 'gate-error' | 'gate-timeout' | 'paused' | 'stuck' | 'turn-error';
export type Cause = 'taskdesk' | 'own' | 'outside' | 'unknown';
export type RepairState = 'queued' | 'started' | 'dropped';
export type Failure = {
  id: string;
  /** First and last time it happened, and how often (the same failure within the dedupe window counts up). */
  at: number;
  last: number;
  count: number;
  kind: FailureKind;
  task: string;
  title: string;
  job?: string;
  cron?: string;
  text: string;
  repair?: { state: RepairState; at: number; why?: string };
  /** What the repair or the nightly run found (POST /api/care/failures/<id>). */
  cause?: Cause;
  note?: string;
  fixedAt?: number;
  report?: { at: number; via: 'github' | 'private'; url?: string; status?: string };
};
export type CareFile = {
  failures: Failure[];
  /** `<task>:<job>` → the day (YYYY-MM-DD) of its last repair: at most one a day per job. */
  repairs: Record<string, string>;
  /** What the last nightly care run did (POST /api/care/nightly). */
  nightly?: { at: number; summary: string };
};
export type FailureInput = { kind: FailureKind; task: string; title: string; job?: string; cron?: string; text: string };

const KEEP_DAYS = 30;
const MAX = 500;
/** The same failure again within this time counts up instead of a new row (a stuck Bot: once a day). */
const DEDUPE_MS: Record<FailureKind, number> = { 'run-failed': 6 * 3600_000, 'gate-error': 6 * 3600_000, 'gate-timeout': 6 * 3600_000, paused: 6 * 3600_000, stuck: 24 * 3600_000, 'turn-error': 6 * 3600_000 };
/** A queued repair that found no free moment in this time is dropped (the nightly run sweeps it). */
export const REPAIR_WAIT_MS = 2 * 3600_000;
/** Immediate repairs per person and day (each is an agent turn). */
export const REPAIRS_PER_DAY = 3;
/** Kinds that start an immediate repair (a scheduled job's own failure). */
const REPAIRABLE: FailureKind[] = ['run-failed', 'gate-error', 'gate-timeout', 'paused', 'turn-error'];

/** The local day of a time, YYYY-MM-DD. */
export function dayOf(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Numbers, ids and times out: two runs of the same failure read the same. */
const sig = (f: Pick<Failure, 'task' | 'job' | 'kind' | 'text'>) => `${f.task}|${f.job ?? ''}|${f.kind}|${f.text.replace(/\d+/g, '#').slice(0, 200)}`;

/** Adds a failure (pure): the same one within its window counts up; old rows go. Returns the row. */
export function addFailure(file: CareFile, input: FailureInput, now = Date.now()): Failure {
  const text = clip(input.text.trim(), 2000) || '(no text)';
  const s = sig({ ...input, text });
  const same = file.failures.find((f) => !f.fixedAt && sig(f) === s && now - f.last < DEDUPE_MS[input.kind]);
  if (same) {
    same.count += 1;
    same.last = now;
    return same;
  }
  const f: Failure = { id: `f_${randomUUID().replace(/-/g, '').slice(0, 12)}`, at: now, last: now, count: 1, ...input, text };
  file.failures.push(f);
  const cut = now - KEEP_DAYS * 86400_000;
  file.failures = file.failures.filter((x) => x.last >= cut).slice(-MAX);
  for (const [k, d] of Object.entries(file.repairs)) if (d < dayOf(cut)) delete file.repairs[k];
  return f;
}

/** Whether a failure starts an immediate repair now (pure): the setting is on, it is a scheduled job's own failure,
 *  and that job had no repair today. */
export function wantsRepair(file: CareFile, f: Failure, on: boolean, now = Date.now()): boolean {
  if (!on || !f.job || !REPAIRABLE.includes(f.kind) || f.repair) return false;
  const today = dayOf(now);
  // A few a day per person: more failures than that wait for the nightly care run (one turn for all of them).
  if (Object.values(file.repairs).filter((d) => d === today).length >= REPAIRS_PER_DAY) return false;
  return file.repairs[`${f.task}:${f.job}`] !== today;
}

/** Marks a failure's repair as queued (pure; call when wantsRepair said yes). */
export function queueRepair(file: CareFile, f: Failure, now = Date.now()) {
  f.repair = { state: 'queued', at: now };
  file.repairs[`${f.task}:${f.job}`] = dayOf(now);
}

/** A job ran fine again: its open failures are fixed (pure). Returns how many. */
export function jobRanFine(file: CareFile, task: string, job: string, now = Date.now()): number {
  let n = 0;
  for (const f of file.failures) {
    if (f.task === task && f.job === job && !f.fixedAt && f.kind !== 'stuck') {
      f.fixedAt = now;
      n++;
    }
  }
  return n;
}

/** The person id named in a retro job's prompt (`person id "x"`), or null. A retro job for another person (an admin
 *  who runs a colleague's retro from their own task) gets no care steps: care is the job's owner's own. */
export function retroPersonOf(prompt: string): string | null {
  return /person id "([^"]+)"/.exec(prompt)?.[1] ?? null;
}
export const careForJob = (prompt: string, owner: string | null) => {
  const p = retroPersonOf(prompt);
  return p === null || p === (owner ?? '');
};

/** The status line counts of the failure log (pure): the last `days` days. */
export function summary(file: CareFile, now = Date.now(), days = 7) {
  const since = now - days * 86400_000;
  const recent = file.failures.filter((f) => f.last >= since);
  return {
    total: recent.length,
    open: recent.filter((f) => !f.fixedAt).length,
    fixed: recent.filter((f) => f.fixedAt).length,
    repairs: recent.filter((f) => f.repair && f.repair.state !== 'dropped').length,
    reported: recent.filter((f) => f.report).length,
    taskdesk: recent.filter((f) => f.cause === 'taskdesk').length,
  };
}

// ---------- the file ----------

const dir = () => path.join(DATA_DIR, 'care');
const keyOf = (person: string | null | undefined) => (person ? person.replace(/[^a-z0-9_-]/gi, '') || '_' : '_');
const fileOf = (person: string | null | undefined) => path.join(dir(), `${keyOf(person)}.json`);

export function loadCare(person: string | null | undefined): CareFile {
  try {
    const f = JSON.parse(fs.readFileSync(fileOf(person), 'utf8')) as Partial<CareFile>;
    return { failures: Array.isArray(f.failures) ? f.failures : [], repairs: f.repairs && typeof f.repairs === 'object' ? f.repairs : {}, ...(f.nightly ? { nightly: f.nightly } : {}) };
  } catch {
    return { failures: [], repairs: {} };
  }
}

export function saveCare(person: string | null | undefined, file: CareFile) {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const p = fileOf(person);
  fs.writeFileSync(`${p}.tmp`, JSON.stringify(file, null, 2), { mode: 0o600 });
  fs.renameSync(`${p}.tmp`, p);
}

/** Changes one person's file in one step. */
export function withCare<T>(person: string | null | undefined, fn: (file: CareFile) => T): T {
  const file = loadCare(person);
  const out = fn(file);
  saveCare(person, file);
  return out;
}

/** Every person's file that has a queued repair: [person key, failure]. */
export function queuedRepairs(): { person: string | null; failure: Failure }[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir()).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: { person: string | null; failure: Failure }[] = [];
  for (const n of names) {
    const key = n.slice(0, -5);
    const person = key === '_' ? null : key;
    for (const f of loadCare(person).failures) if (f.repair?.state === 'queued') out.push({ person, failure: f });
  }
  return out;
}

/** Sets a failure's repair state. */
export function setRepair(person: string | null, id: string, state: RepairState, why?: string, now = Date.now()) {
  withCare(person, (file) => {
    const f = file.failures.find((x) => x.id === id);
    if (f) f.repair = { state, at: now, ...(why ? { why } : {}) };
  });
}

/** What an agent may change on a failure (POST /api/care/failures/<id>); returns an error text or the new row. */
export function patchFailure(file: CareFile, id: string, body: Record<string, unknown>, now = Date.now()): Failure | string {
  const f = file.failures.find((x) => x.id === id);
  if (!f) return 'No such failure.';
  if (body.cause !== undefined) {
    if (!['taskdesk', 'own', 'outside', 'unknown'].includes(body.cause as string)) return 'cause must be taskdesk, own, outside or unknown';
    f.cause = body.cause as Cause;
  }
  if (typeof body.note === 'string') f.note = clip(body.note.trim(), 500);
  if (body.fixed === true) f.fixedAt = f.fixedAt ?? now;
  if (body.fixed === false) delete f.fixedAt;
  const r = body.report as Record<string, unknown> | undefined;
  if (r && typeof r === 'object') {
    const url = typeof r.url === 'string' && /^https:\/\/github\.com\//.test(r.url) ? r.url : undefined;
    f.report = { at: now, via: url ? 'github' : (f.report?.via ?? 'github'), ...(url ? { url } : {}), ...(typeof r.status === 'string' ? { status: r.status.slice(0, 40) } : {}) };
  }
  return f;
}
