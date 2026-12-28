// One service renews every AI provider's login (the login rework, phase 1): each provider is an adapter that says which
// logins it has, when each is due and how to renew one; the service schedules the renewals, runs at most one per login
// at a time (every caller of the same login waits for the same renewal), never sends a refresh token again that the
// provider refused for good, waits longer after each passing failure, and writes every result to the sign-in log
// (authevents.ts). Pure apart from the clock and the timer; adapters register from their provider modules
// (server/claudelogin.ts, server/codexfresh.ts). Tests: server/auth/refresh.test.ts.
import { type AuthProviderKind, recordAuthEvent } from '../authevents.ts';

/** One login: a provider's account of a person (null: the service's own, e.g. a Claude account of the server). */
export type Login = { provider: AuthProviderKind; account: string; person: string | null };

/** A renewal that failed. `terminal`: the provider refused the refresh token for good (the person must sign in again);
 *  the service never sends it again. Otherwise it passes (a network error, a 5xx) and is tried again later. */
export class RenewError extends Error {
  terminal: boolean;
  status?: number;
  constructor(message: string, opts: { terminal?: boolean; status?: number } = {}) {
    super(message);
    this.terminal = !!opts.terminal;
    this.status = opts.status;
  }
}

/** Why a renewal runs: the schedule (due), a caller that needs it now (a 401, Codex asking, a turn's start).
 *  `refused`: the provider refused the login's access token (an auth error), so the renewal is to replace it. */
export type RenewWhy = { force: boolean; reason: string; by?: string; refused?: boolean };

export type DetailValue = string | number | boolean | null;

export type RenewAdapter<T = unknown> = {
  provider: AuthProviderKind;
  /** The logins to keep fresh on the schedule. An adapter that renews only on demand lists none. */
  list: () => Login[];
  /** When `l` is due for a renewal (ms since 1970), or null when there is nothing to renew (not signed in, an API key). */
  dueAt: (l: Login) => Promise<number | null>;
  /** Renews `l` now; resolves with what the caller needs (e.g. the new access token). Throws a RenewError. */
  renew: (l: Login, why: RenewWhy, signal?: AbortSignal) => Promise<T>;
  /** Which refresh token `l` has now (a hash, never the token): a refused one is not sent again until it changes. */
  fingerprint?: (l: Login) => string | null;
  /** Plain facts for the sign-in log (times, flags; never a token). Evaluated after `renew` settles. */
  detail?: (l: Login, why: RenewWhy) => Record<string, DetailValue>;
};

export type ServiceDeps = { now: () => number; deadlineMs: number; log: typeof recordAuthEvent };

/** After a passing failure the scheduled renewal waits FIRST_BACKOFF_MS, doubling up to MAX_BACKOFF_MS. */
export const FIRST_BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 6 * 3_600_000;

const keyOf = (l: Login) => `${l.provider}\0${l.person ?? ''}\0${l.account}`;

export function createRefreshService(deps: ServiceDeps = { now: Date.now, deadlineMs: 60_000, log: recordAuthEvent }) {
  const adapters = new Map<string, RenewAdapter>();
  const inFlight = new Map<string, Promise<unknown>>();
  /** Underlying adapter renewals still running (even after a deadline timeout): never start a second one concurrently. */
  const active = new Map<string, Promise<unknown>>();
  /** Logins whose refresh token was refused for good: the error, and the fingerprint it was refused with. */
  const refused = new Map<string, { error: RenewError; fp: string | null }>();
  /** Passing failures in a row, when the scheduled renewal may try again, and the fingerprint that failed. */
  const backoff = new Map<string, { failures: number; until: number; fp: string | null }>();
  /** Logins renewed because their access token was refused, whose new token has not worked since (`worked`): the
   *  fingerprint that renewal left. A second refusal with it is final, like a refused refresh token, so an account the
   *  provider keeps refusing never loops on renewals. */
  const renewedAfterRefusal = new Map<string, string | null>();

  const adapterOf = (l: Login) => {
    const a = adapters.get(l.provider);
    if (!a) throw new Error(`No sign-in adapter for ${l.provider}`);
    return a;
  };

  function withDeadline<T>(p: Promise<T>, what: string, onTimeout?: () => void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<T>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(new RenewError(`${what} took longer than ${Math.round(deps.deadlineMs / 1000)} s`));
      }, deps.deadlineMs);
    });
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  }

  /** Renews `l` (one renewal per login at a time: a second caller gets the same promise). A login refused for good
   *  throws its error again without asking the provider, until its refresh token changes (a new sign-in). */
  function renew<T = unknown>(l: Login, why: RenewWhy): Promise<T> {
    const key = keyOf(l);
    const running = inFlight.get(key);
    if (running) return running as Promise<T>;
    if (active.has(key)) return Promise.reject(new RenewError(`A renewal of the ${l.provider} login is still finishing`));
    let a: RenewAdapter;
    try {
      a = adapterOf(l);
    } catch (e) {
      return Promise.reject(e);
    }
    const job = (async () => {
      const fp = a.fingerprint?.(l) ?? null;
      const no = refused.get(key);
      if (no) {
        if (!a.fingerprint || fp === no.fp) throw no.error;
        refused.delete(key);
        backoff.delete(key);
      }
      if (why.refused && renewedAfterRefusal.has(key) && renewedAfterRefusal.get(key) === fp) {
        const err = new RenewError(`The ${l.provider} login was renewed, and its new token was refused too: sign in again.`, { terminal: true });
        refused.set(key, { error: err, fp });
        renewedAfterRefusal.delete(key);
        deps.log({ provider: l.provider, account: l.account, person: l.person, kind: 'renew_failed', reason: err.message, detail: { force: why.force, reason: why.reason, terminal: true } });
        throw err;
      }
      const wait = backoff.get(key);
      if (wait && a.fingerprint && fp !== wait.fp) backoff.delete(key);
      const detailOf = () => {
        let extra: Record<string, DetailValue> = {};
        try {
          extra = a.detail?.(l, why) ?? {};
        } catch {
          // best-effort logging metadata
        }
        return { ...extra, force: why.force, reason: why.reason, ...(why.by ? { by: why.by } : {}) };
      };
      const ctrl = new AbortController();
      const raw = Promise.resolve().then(() => a.renew(l, why, ctrl.signal));
      active.set(key, raw);
      void raw.catch(() => {}).finally(() => {
        if (active.get(key) === raw) active.delete(key);
      });
      try {
        const out = await withDeadline(raw, `Renewing the ${l.provider} login`, () => ctrl.abort());
        backoff.delete(key);
        // Only a working token ends it (`worked`): a due renewal in between carries it to the new fingerprint.
        if (why.refused || renewedAfterRefusal.has(key)) renewedAfterRefusal.set(key, a.fingerprint?.(l) ?? null);
        deps.log({ provider: l.provider, account: l.account, person: l.person, kind: 'renewed', detail: detailOf() });
        return out;
      } catch (e) {
        const err =
          e instanceof RenewError
            ? e
            : new RenewError(e instanceof Error ? e.message : String(e ?? 'unknown error'), {
                status: e && typeof e === 'object' && typeof (e as { status?: unknown }).status === 'number' ? (e as { status: number }).status : undefined,
              });
        if (err.terminal) {
          refused.set(key, { error: err, fp });
          backoff.delete(key);
        } else {
          const prev = backoff.get(key);
          const failures = (prev && prev.fp === fp ? prev.failures : 0) + 1;
          backoff.set(key, { failures, until: deps.now() + Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (failures - 1)), fp });
        }
        deps.log({
          provider: l.provider,
          account: l.account,
          person: l.person,
          kind: 'renew_failed',
          reason: err.message,
          detail: { ...detailOf(), terminal: err.terminal, ...(err.status !== undefined ? { status: err.status } : {}) },
        });
        throw err;
      }
    })().finally(() => {
      if (inFlight.get(key) === job) inFlight.delete(key);
    });
    inFlight.set(key, job);
    return job as Promise<T>;
  }

  /** One scheduled round: every listed login that is due, not waiting after a failure and not refused, one after the
   *  other. Returns the keys renewed. Never throws. */
  async function round(): Promise<string[]> {
    const done: string[] = [];
    for (const a of adapters.values()) {
      let logins: Login[] = [];
      try {
        logins = a.list();
      } catch (e) {
        console.warn(`[refresh] ${a.provider}: cannot list logins: ${(e as Error).message}`);
      }
      for (const l of logins) {
        const key = keyOf(l);
        try {
          const fp = a.fingerprint?.(l) ?? null;
          const no = refused.get(key);
          if (no) {
            if (!a.fingerprint || fp === no.fp) continue;
            refused.delete(key);
            backoff.delete(key);
          }
          const wait = backoff.get(key);
          if (wait) {
            if (a.fingerprint && fp !== wait.fp) backoff.delete(key);
            else if (deps.now() < wait.until) continue;
          }
          const due = await withDeadline(a.dueAt(l), `Checking the ${l.provider} login`);
          if (due === null || due > deps.now()) continue;
          await renew(l, { force: false, reason: 'scheduled' });
          done.push(key.replaceAll('\0', '/'));
        } catch {
          // Logged by renew; a failed check waits for the next round.
        }
      }
    }
    return done;
  }

  let timer: NodeJS.Timeout | undefined;
  let firstTimer: NodeJS.Timeout | undefined;
  let running = false;
  return {
    register<T>(a: RenewAdapter<T>) {
      adapters.set(a.provider, a as RenewAdapter);
    },
    renew,
    round,
    /** The renewal of `l` running now, if one does: a caller that needs a token waits for it instead of taking the old. */
    running<T = unknown>(l: Login): Promise<T> | null {
      return (inFlight.get(keyOf(l)) as Promise<T> | undefined) ?? null;
    },
    /** A token of `l` worked: a refusal after this is a new one (it may be renewed again). */
    worked(l: Login) {
      renewedAfterRefusal.delete(keyOf(l));
    },
    /** Whether `l` was refused for good with the refresh token it has now (the person must sign in again). */
    refusedNow(l: Login): RenewError | null {
      const no = refused.get(keyOf(l));
      const a = adapters.get(l.provider);
      if (!no || !a) return null;
      return !a.fingerprint || a.fingerprint(l) === no.fp ? no.error : null;
    },
    /** Runs `round` every `everyMs`, the first after `firstMs`. */
    start(everyMs: number, firstMs: number) {
      if (timer) return;
      const tick = async () => {
        if (running) return void console.warn('[refresh] the last round still runs: skipped');
        running = true;
        try {
          const done = await round();
          if (done.length) console.log(`[refresh] renewed ${done.length} login(s)`);
        } catch (e) {
          console.warn(`[refresh] round failed: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          running = false;
        }
      };
      firstTimer = setTimeout(() => {
        firstTimer = undefined;
        void tick();
      }, firstMs);
      firstTimer.unref();
      timer = setInterval(() => void tick(), everyMs);
      timer.unref();
    },
    stop() {
      clearTimeout(firstTimer);
      firstTimer = undefined;
      clearInterval(timer);
      timer = undefined;
    },
    /** Test hook. */
    reset() {
      inFlight.clear();
      active.clear();
      refused.clear();
      backoff.clear();
      renewedAfterRefusal.clear();
    },
  };
}

export type RefreshService = ReturnType<typeof createRefreshService>;

/** The service's one instance (index.ts starts it; the adapters register themselves when their module loads). */
export const refreshService = createRefreshService();
