// When a chat that waits goes on by itself (runner.ts). A failed or limited turn leaves the chat waiting: for the next
// try on the crash-retry ladder, for a provider's short "in-flight credits" pause, for its provider's usage limit to
// reset, or for the cooldown after which it may go back to the provider it left. Each such wait is a wake-up in the
// chat's own record (`Task.wakeups`, written through the store, so it survives a restart), and one scheduler here owns
// all of them: one timer for the earliest, armed again at start from the records (`recover`). A wake for a chat that
// no longer waits for it does nothing (the runner checks). The same record keeps the tries in a row of each retry
// ladder, which lived only in memory before and started again at 0 after every deploy. Pure, tested in wakeups.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setAside } from './setaside.ts';

/** What a waiting chat wakes up for: `retry` the next try on the crash-retry ladder (settleTurn), `credits` a
 *  provider's short in-flight-credits pause, `reset` its provider's usage limit resets (limitResetsAt), `return` the
 *  provider it left may have room again (limitFrom: its cooldown or limit is over, returnFromLimit). */
export type WakeReason = 'retry' | 'credits' | 'reset' | 'return';
/** The retry ladders whose tries in a row a chat keeps: the crash retry, Antigravity's start retry, in-flight credits, and
 *  `limit`, a usage limit hit again without a step done in between (limitWaitUntil). */
export type Ladder = 'crash' | 'agyStart' | 'credits' | 'limit';

export type Wake = {
  reason: WakeReason;
  /** When (ms). */
  at: number;
  /** The provider the chat waits on: a wake after the chat moved does nothing. */
  provider?: string;
  /** What the agent is told when the chat goes on (the crash retry's note). */
  note?: string;
};

/** A chat's wake-ups and the tries that led to them (Task.wakeups). Internal: the apps read the limit fields as before. */
export type WakeRecord = { due?: Wake[]; tries?: Partial<Record<Ladder, number>> };

export type Due = Wake & { taskId: string };

/** The record with `wake` in place of an earlier one for the same reason. */
export function withWake(rec: WakeRecord | null | undefined, wake: Wake): WakeRecord {
  return { ...rec, due: [...(rec?.due ?? []).filter((w) => w.reason !== wake.reason), wake] };
}

/** The record without the wakes of these reasons (all when none are named); null when nothing is left. */
export function withoutWakes(rec: WakeRecord | null | undefined, reasons?: readonly WakeReason[]): WakeRecord | null {
  const due = (rec?.due ?? []).filter((w) => reasons && !reasons.includes(w.reason));
  return tidy({ ...rec, due });
}

/** Tries in a row on a ladder. */
export const triesOf = (rec: WakeRecord | null | undefined, ladder: Ladder): number => rec?.tries?.[ladder] ?? 0;

/** The record with `n` tries on a ladder (null or 0: none); null when nothing is left. */
export function withTries(rec: WakeRecord | null | undefined, ladder: Ladder, n: number | null): WakeRecord | null {
  const tries = { ...rec?.tries };
  if (n) tries[ladder] = n;
  else delete tries[ladder];
  return tidy({ ...rec, tries });
}

/** When a chat goes on after its `hits`-th usage limit in a row. The first time at the reset the provider names. That
 *  time can be wrong: Google's API says "Please retry in 34s" also when the whole day's quota is gone, and a clock that
 *  runs ahead sees a reset in the past. So a chat that is refused again waits at least 1, 2, 4, … minutes, at most an
 *  hour, instead of starting turn after turn until the quota is really back. */
export const limitWaitUntil = (resetsAt: number, hits: number, now = Date.now()): number =>
  hits < 2 ? resetsAt : Math.max(resetsAt, now + Math.min(60, 2 ** (hits - 2)) * 60_000);

function tidy(rec: WakeRecord): WakeRecord | null {
  const out: WakeRecord = {};
  if (rec.due?.length) out.due = rec.due;
  if (rec.tries && Object.keys(rec.tries).length) out.tries = rec.tries;
  return out.due || out.tries ? out : null;
}

export type Clock = { now: () => number; set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
const realClock: Clock = {
  now: () => Date.now(),
  set: (fn, ms) => setTimeout(fn, ms).unref(),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
/** The longest the one timer waits at once: Node's timers overflow past about 24.8 days. A later wake is armed again. */
const MAX_WAIT = 24 * 3_600_000;

/**
 * The scheduler: at most one wake per chat and reason, one timer for the earliest. A wake that is due fires once and
 * leaves the list; one set again for the same chat and reason replaces the old one.
 */
export class Wakeups {
  private entries = new Map<string, Due>();
  private timer: unknown = null;
  private timerAt = Infinity;
  private fire: (d: Due) => void;
  private clock: Clock;
  constructor(fire: (d: Due) => void, clock: Clock = realClock) {
    this.fire = fire;
    this.clock = clock;
  }

  private key = (taskId: string, reason: WakeReason) => `${taskId}\u0000${reason}`;

  set(taskId: string, wake: Wake) {
    this.entries.set(this.key(taskId, wake.reason), { ...wake, taskId });
    this.arm();
  }

  /** Drops the chat's wakes of these reasons (all when none are named). */
  cancel(taskId: string, reasons?: readonly WakeReason[]) {
    for (const [k, d] of this.entries) if (d.taskId === taskId && (!reasons || reasons.includes(d.reason))) this.entries.delete(k);
    this.arm();
  }

  /** Every wake, earliest first. */
  list(): Due[] {
    return [...this.entries.values()].sort((a, b) => a.at - b.at);
  }

  /** When the one timer goes off (ms), or null when none is armed. */
  armedAt(): number | null {
    return this.timer === null ? null : this.timerAt;
  }

  /** Ends the timer (the service stops; the records stay for the next start). */
  stop() {
    if (this.timer !== null) this.clock.clear(this.timer);
    this.timer = null;
    this.timerAt = Infinity;
  }

  private arm() {
    const next = this.list()[0];
    const at = next ? Math.min(next.at, this.clock.now() + MAX_WAIT) : Infinity;
    if (this.timer !== null && at === this.timerAt) return;
    this.stop();
    if (!next) return;
    this.timerAt = at;
    this.timer = this.clock.set(() => this.run(), Math.max(0, at - this.clock.now()));
  }

  private run() {
    this.timer = null;
    this.timerAt = Infinity;
    const now = this.clock.now();
    const due = this.list().filter((d) => d.at <= now);
    for (const d of due) this.entries.delete(this.key(d.taskId, d.reason));
    for (const d of due) {
      try {
        this.fire(d);
      } catch (e) {
        console.error(`[${d.taskId}] wake-up (${d.reason}): ${String(e)}`);
      }
    }
    this.arm();
  }
}

/**
 * A small state file of the service in DATA_DIR: read once, written whole and atomically (a temporary file, then a
 * rename). A missing file is empty; one that does not read is set aside with one line in the log, and the service starts
 * with nothing (setaside.ts), never stops.
 */
export function stateFile<T>(file: string, empty: () => T): { read: () => T; write: (v: T) => void } {
  return {
    read() {
      let text: string;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return empty();
        try {
          setAside(file, e);
        } catch {}
        return empty();
      }
      try {
        return JSON.parse(text) as T;
      } catch (e) {
        try {
          setAside(file, e);
        } catch {}
        return empty();
      }
    },
    write(v) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch (e) {
        console.error(`[taskdesk] ${path.basename(file)} could not be written: ${(e as Error).message}`);
      }
    },
  };
}
