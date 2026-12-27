// The request rule of every app (docs/mesh.md, "Requests and the connection"): after a request got no answer, whether
// it goes out again, after how long, and (phone apps only) whether the Dreamshift network's node starts again first.
// A request waits for its answer up to its budget (a read 20 s, a send 30 s) before the app says it did not get
// through. The iPhone (ios/Dreamshift/Connection.swift) and Android (api/ConnectionRules.kt) have the same rule; all
// three run every case of web/connection.cases.json. Pure, tested in connection.test.ts.

/** refused: nothing took the connection. unreachable: the Dreamshift network's proxy found no path to the server (502 +
 *  `X-Taskdesk-Net-Error: unreachable`). noNetwork: this device has no network. start: the phone's node did not start.
 *  noAnswer: it may have gone out, but no answer came (a timeout, a lost connection, a proxy's 502/503/504). Only
 *  noAnswer can mean the server already has the request. */
export type Failure = 'refused' | 'unreachable' | 'noNetwork' | 'start' | 'noAnswer';
export type Restart = 'now' | 'ifDue' | 'no';
export type Plan = { retry: boolean; wait: number; restart: Restart };

export const READ_BUDGET_MS = 20_000;
export const SEND_BUDGET_MS = 30_000;
/** One try of a keyed send. The service answers a send at once, and a repeat with the same key gets the first answer
 *  (server/idempotency.ts), so a try that hangs on a dead connection gives way to a fresh one instead of using the
 *  whole budget. */
export const SEND_TRY_MS = 10_000;

export const isRead = (method: string) => method === 'GET' || method === 'HEAD';
export const budget = (method: string) => (isRead(method) ? READ_BUDGET_MS : SEND_BUDGET_MS);

/** The wait before try `attempt + 1`: 0, 0.5, 1, 2, then 3 s. */
export function backoff(attempt: number): number {
  return [0, 500, 1000, 2000, 3000][Math.min(Math.max(attempt - 1, 0), 4)];
}

/**
 * `keyed`: the send carries an Idempotency-Key the server honours: a repeat does nothing twice. `attempt`: tries made
 * so far; `elapsed`: ms since the first; `settling`: the network changed a moment ago (phone apps).
 */
export function plan(o: { method: string; keyed: boolean; failure: Failure; attempt: number; elapsed: number; settling: boolean; budget?: number }): Plan {
  // A read, a keyed send, and anything that never left the device may go out again; a send without a key that may
  // have reached the server never does (it could happen twice).
  const allowed = o.failure !== 'noAnswer' || isRead(o.method) || o.keyed;
  const b = backoff(o.attempt);
  let wait: number;
  let restart: Restart;
  if (o.failure === 'refused') [wait, restart] = [b, 'now'];
  else if (o.failure === 'unreachable' || o.failure === 'noAnswer') [wait, restart] = o.settling ? [Math.max(1500, b), 'no'] : [b, 'ifDue'];
  else [wait, restart] = [Math.max(1000, b), 'no'];
  return { retry: allowed && o.elapsed + wait < (o.budget ?? budget(o.method)), wait, restart };
}

/** What kind of failure a thrown fetch error is, or null: not a failure of the connection (the caller's own abort). A
 *  browser tells "refused" and "no answer" apart nowhere, so a failed fetch counts as no answer (it may have gone out),
 *  unless the browser knows it has no network at all. */
export function failureOfError(e: unknown, online = true): Failure | null {
  if (!(e instanceof Error)) return null;
  if (e.name === 'TypeError' || e.name === 'NetworkError') return online ? 'noAnswer' : 'noNetwork';
  if (e.name === 'TimeoutError') return 'noAnswer';
  return null;
}

/** The Dreamshift network's proxy answered "removed": this device was removed from the server on another device. The
 *  page says so once (`noteRemoved`); the desktop app checks it and signs out of that server (ServerSwitch.tsx). */
export const REMOVED_EVENT = 'dreamshift:device-removed';
/** Whether an answer is the network proxy's "removed" (meshclient's ErrorHeader). */
export const removedAnswer = (status: number, netError: string | null) => status === 502 && netError === 'removed';
/** Tell the page once per a few seconds that the network said "removed" (many reads at once see it together). */
let removedSaid = 0;
export function noteRemoved(now = Date.now()) {
  if (typeof window === 'undefined' || now - removedSaid < 5000) return;
  removedSaid = now;
  window.dispatchEvent(new Event(REMOVED_EVENT));
}

/** What kind of failure an answer is, or null: a real answer of the service (any status). `netError`: the answer's
 *  `X-Taskdesk-Net-Error` (the Dreamshift network's own proxy). `serviceError`: the body carries the service's own error
 *  text (`{error}`): the service answered, so it is its answer, not a proxy's. */
export function failureOfAnswer(status: number, netError: string | null, serviceError: boolean): Failure | 'removed' | null {
  if (status === 502 && netError) return netError === 'removed' ? 'removed' : netError === 'unreachable' ? 'unreachable' : 'noAnswer';
  if ((status === 502 || status === 503 || status === 504) && !serviceError) return 'noAnswer';
  return null;
}

/** A request that did not get through within its budget (the network, a proxy, the service restarting). Nothing says
 *  the service refused it: a send of it may go out again with the same key (Retry). */
export class LostError extends Error {
  failure: Failure;
  status?: number;
  constructor(message: string, failure: Failure, status?: number) {
    super(message);
    this.name = 'LostError';
    this.failure = failure;
    this.status = status;
  }
}
