// Errors of the web app (and the Mac app's window): the browser reports them (web/errors.ts → POST /api/client-error)
// and they go to <data>/errors/client-YYYY-MM-DD.jsonl, one line each, so a maintainer or an error-watch agent finds
// them next to the task errors and the service log. Never the page's content: message, stack, where and which build.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.ts';
import { clip } from '../web/imagerefs.ts';

export type ClientError = { at: number; person: string | null; kind: string; message: string; stack?: string; where?: string; build?: string };

const MAX_PER_HOUR = 60;
const SAME_GAP = 10 * 60_000;

/** Cuts a report to what helps find the bug, and drops what is not one. */
export function cleanReport(body: Record<string, unknown>): Omit<ClientError, 'at' | 'person'> | null {
  const str = (v: unknown, n: number) => (typeof v === 'string' ? clip(v, n) : undefined);
  const message = str(body.message, 500)?.trim();
  if (!message) return null;
  const kind = ['error', 'rejection', 'render'].includes(String(body.kind)) ? String(body.kind) : 'error';
  // Only the path of the page (no query, no hash: they can carry a task id or a search).
  let where = str(body.where, 300);
  if (where) {
    try {
      where = new URL(where, 'http://x').pathname;
    } catch {
      where = undefined;
    }
  }
  return { kind, message, stack: str(body.stack, 4000), where, build: str(body.build, 40) };
}

/** Rate limit and repeat filter per person, in memory. */
export class ErrorGate {
  private recent = new Map<string, number[]>();
  private seen = new Map<string, number>();
  allow(person: string | null, message: string, now = Date.now()): boolean {
    const key = person ?? '';
    const sig = `${key}\u0000${message}`;
    const last = this.seen.get(sig);
    if (last !== undefined && now - last < SAME_GAP) return false;
    const times = (this.recent.get(key) ?? []).filter((t) => now - t < 3_600_000);
    if (times.length >= MAX_PER_HOUR) return false;
    times.push(now);
    this.recent.set(key, times);
    this.seen.set(sig, now);
    if (this.seen.size > 2000) for (const [k, t] of this.seen) if (now - t > SAME_GAP) this.seen.delete(k);
    return true;
  }
}

const gate = new ErrorGate();

export function errorsDir(dataDir = DATA_DIR) {
  return path.join(dataDir, 'errors');
}

/** Keeps one report; false when the gate dropped it. */
export function recordClientError(person: string | null, body: Record<string, unknown>, dataDir = DATA_DIR, now = Date.now()): boolean {
  const r = cleanReport(body);
  if (!r || !gate.allow(person, r.message, now)) return false;
  const dir = errorsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const day = new Date(now).toISOString().slice(0, 10);
  fs.appendFileSync(path.join(dir, `client-${day}.jsonl`), `${JSON.stringify({ at: now, person, ...r })}\n`, { mode: 0o640 });
  return true;
}
