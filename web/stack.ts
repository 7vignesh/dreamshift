// The decision stack on every client (docs/cards.md "Decision stack"): which card shows, in which order, what it waits
// for, the counts. Pure. The iPhone (ios/Dreamshift/Stack.swift) and Android (Stack.kt) port these rules and run the
// cases of stack.cases.json, like web/stack.test.ts: change them together.
import type { ChatEvent, StackCard, StackData } from './api.ts';

export type StackEv = Extract<ChatEvent, { kind: 'stack' }>;

/** The option of a pick without an option (server/stack.ts SKIP): Skip, or the person's instructions alone. */
export const SKIP = -1;
/** Grace window before queued picks go to the agent (matches server/stack.ts GRACE_MS / BUNDLE_MAX_MS). */
export const GRACE_MS = 5_000;
export const BUNDLE_MAX_MS = 15_000;

/** The card on screen and its revision (id null: none, the monitor view). */
export type Shown = { id: string | null; rev: number };
/** What a change of the card on screen clears: another card starts clean (`all`: every item ticked, no error), a newer
 *  revision of the same card ticks every item again (`items`). A failed pick hands its own card as `seen` before it
 *  returns there, so the way back is a retry that keeps both (`none`). */
export function shownReset(seen: Shown, now: Shown): 'none' | 'items' | 'all' {
  return seen.id !== now.id ? 'all' : seen.rev !== now.rev ? 'items' : 'none';
}

/** A card that waits for the person: open, or brought back by the agent. */
export const waitingCard = (c: Pick<StackCard, 'state'>) => c.state === 'open' || c.state === 'back';
/** Every card the person sees in the order (not the withdrawn ones). */
export const shownCards = (s: StackData) => s.cards.filter((c) => c.state !== 'withdrawn');

/** The stack that waits for the person: the newest one not closed, not rewound, with a card that waits. */
export function openStackOf(events: ChatEvent[]): StackEv | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'stack' && !e.hidden && !e.closed && e.cards.some(waitingCard)) return e;
  }
  return null;
}

/** A stack whose cards are all decided yet still in flight (queued in grace, sent, or running) and not superseded by a
 *  newer done card: stays in the dock as a live progress monitor until every card finishes or the person closes it. */
export function monitorStackOf(events: ChatEvent[]): StackEv | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.hidden) continue;
    if (e.kind === 'done') return null;
    if (e.kind === 'stack' && !e.closed) {
      if (e.cards.some(waitingCard)) return null;
      if (e.cards.some((c) => c.state === 'decided' || c.state === 'running')) return e;
    }
  }
  return null;
}

/** Decided cards still inside the 5 s grace window (not yet handed to the agent). */
export const unsentCards = (cards: StackCard[]): StackCard[] =>
  cards.filter((c) => c.state === 'decided' && !!c.decision && !c.decision.sent);

/** When queued picks flush to the agent (matches server/stack.ts `flushAt`), or null when none wait in grace. */
export function graceDueAt(cards: StackCard[]): number | null {
  const times = unsentCards(cards)
    .map((c) => c.decision?.at)
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
  if (!times.length) return null;
  return Math.min(Math.max(...times) + GRACE_MS, Math.min(...times) + BUNDLE_MAX_MS);
}

/** Remaining whole seconds for the grace countdown bar (clamped to 0..BUNDLE_MAX_MS/1000). */
export function graceCountdownSec(dueAt: number | null, now: number): number {
  if (dueAt === null) return 0;
  const rem = Math.min(BUNDLE_MAX_MS, Math.max(0, dueAt - now));
  return Math.ceil(rem / 1000);
}

/** Overview & live-monitor filter buckets. */
export type StackFilter = 'all' | 'open' | 'active' | 'done';

export function filterStackCards(cards: StackCard[], filter: StackFilter, allowWithdrawn = false): StackCard[] {
  const base = allowWithdrawn ? cards : cards.filter((c) => c.state !== 'withdrawn');
  if (filter === 'all') return base;
  if (filter === 'open') return base.filter(waitingCard);
  if (filter === 'active') return base.filter((c) => c.state === 'decided' || c.state === 'running');
  return base.filter((c) => c.state === 'done' || c.state === 'failed');
}

export type FilterCounts = { all: number; open: number; active: number; done: number };
export function filterCountsOf(cards: StackCard[], allowWithdrawn = false): FilterCounts {
  const base = allowWithdrawn ? cards : cards.filter((c) => c.state !== 'withdrawn');
  return {
    all: base.length,
    open: base.filter(waitingCard).length,
    active: base.filter((c) => c.state === 'decided' || c.state === 'running').length,
    done: base.filter((c) => c.state === 'done' || c.state === 'failed').length,
  };
}

/** A card with a question of the person the agent has not answered yet (server/cardqa.ts): it waits at the end of the
 *  queue and comes back with the answer. */
export const askingCard = (c: Pick<StackCard, 'qa'>) => !!c.qa?.some((q) => !q.a);

/** The waiting cards in the order the person goes through them: the stack's order, the skipped ones after them (in the
 *  order they were skipped), and last the ones with an open question (in the stack's order). */
export function queueOf(s: StackData, skipped: string[] = []): string[] {
  const waitCards = s.cards.filter(waitingCard);
  const asking = waitCards.filter(askingCard).map((c) => c.id);
  const wait = waitCards.map((c) => c.id).filter((id) => !asking.includes(id));
  const later = skipped.filter((id) => wait.includes(id));
  return [...wait.filter((id) => !later.includes(id)), ...later, ...asking];
}

/** The card on screen: `at` when the person moved to it (also a decided one, to see or change it), else the first that
 *  waits. null: nothing waits and nothing was picked. */
export function currentOf(s: StackData, skipped: string[] = [], at?: string | null): StackCard | null {
  const shown = shownCards(s);
  if (at) {
    const c = shown.find((x) => x.id === at);
    if (c) return c;
  }
  const first = queueOf(s, skipped)[0];
  return first ? (shown.find((c) => c.id === first) ?? null) : null;
}

/** After a pick or a skip: the next waiting card after `from` in the queue (wrapping), else the first one, else null. */
export function nextAfter(s: StackData, skipped: string[], from: string | null): string | null {
  const q = queueOf(s, skipped).filter((id) => id !== from);
  if (!q.length) return null;
  const order = shownCards(s).map((c) => c.id);
  const at = from ? order.indexOf(from) : -1;
  return q.find((id) => order.indexOf(id) > at && !skipped.includes(id) && !s.cards.some((c) => c.id === id && askingCard(c))) ?? q[0];
}

/** ←: the card before `from` in the stack's order (decided ones too), or null at the start. */
export function previousOf(s: StackData, from: string | null): string | null {
  const order = shownCards(s).map((c) => c.id);
  const i = from ? order.indexOf(from) : order.length;
  return i > 0 ? order[i - 1] : null;
}

/** The cards this one waits for (its `after`) that are not decided yet. It can still be decided. */
export function waitsFor(s: StackData, c: StackCard): string[] {
  return (c.after ?? []).filter((id) => {
    const o = s.cards.find((x) => x.id === id);
    return !!o && waitingCard(o);
  });
}

export type StackCounts = { total: number; waiting: number; decided: number; running: number; done: number; failed: number; withdrawn: number };

export function countsOf(s: StackData): StackCounts {
  const n = (f: (c: StackCard) => boolean) => s.cards.filter(f).length;
  return {
    total: shownCards(s).length,
    waiting: n(waitingCard),
    // decided in the wide sense: the person's part is done (it may run, be done or have failed since)
    decided: n((c) => c.state === 'decided' || c.state === 'running' || c.state === 'done' || c.state === 'failed'),
    running: n((c) => c.state === 'running'),
    done: n((c) => c.state === 'done'),
    failed: n((c) => c.state === 'failed'),
    withdrawn: n((c) => c.state === 'withdrawn'),
  };
}

/** "10 of 31": the card's place among the shown cards. */
export function positionOf(s: StackData, id: string): { n: number; of: number } {
  const order = shownCards(s);
  return { n: order.findIndex((c) => c.id === id) + 1, of: order.length };
}

/** The word for a card's state in the overview (the clients translate it). */
export const STATE_WORD: Record<StackCard['state'], string> = {
  open: 'open',
  back: 'came back',
  decided: 'decided',
  running: 'running',
  done: 'done',
  failed: 'failed',
  withdrawn: 'withdrawn',
};

/** The stack's one line when folded in the chat: "18 done · 3 running · 2 wait". Zero counts are left out. */
export function stackLine(s: StackData): string {
  const c = countsOf(s);
  const decidedOnly = c.decided - c.running - c.done - c.failed;
  const parts: string[] = [];
  if (c.done) parts.push(`${c.done} done`);
  if (c.running) parts.push(`${c.running} running`);
  if (decidedOnly) parts.push(`${decidedOnly} decided`);
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.waiting) parts.push(`${c.waiting} wait${c.waiting === 1 ? 's' : ''}`);
  if (c.withdrawn) parts.push(`${c.withdrawn} withdrawn`);
  return parts.join(' · ') || 'empty';
}

/** Whether Undo (or "Change") is offered on a decided card: while the agent has not started it. Running or done ones
 *  ask the agent instead (the server decides; the button says "Ask to undo"). */
export const undoKind = (c: StackCard): 'undo' | 'ask' | null => (!c.decision ? null : c.state === 'decided' ? 'undo' : c.state === 'withdrawn' ? null : 'ask');

/** An optimistic local pick held while `stack-pick` is in flight or before the server's update arrives. */
export type PendingPick = {
  option: number;
  label: string;
  note?: string;
  skip?: number[];
  rev: number;
  at: number;
};

/** Applies pending local picks onto a stack's cards so a quick next pick or stale poll never bounces back to a card
 *  whose pick is already in flight. A card the server already decided or whose `rev` moved keeps the server's state. */
export function applyPendingPicks(cards: StackCard[], pending: Record<string, PendingPick>): StackCard[] {
  if (!Object.keys(pending).length) return cards;
  let changed = false;
  const out = cards.map((c) => {
    const p = pending[c.id];
    if (!p || !waitingCard(c) || c.rev !== p.rev) return c;
    changed = true;
    return {
      ...c,
      state: 'decided' as const,
      decision: {
        option: p.option,
        label: p.label,
        reply: p.label,
        ...(p.note ? { note: p.note } : {}),
        ...(p.skip?.length ? { skip: p.skip } : {}),
        at: p.at,
        sent: false,
      },
    };
  });
  return changed ? out : cards;
}

/** Drops pending local picks that the server has caught up with (card left waiting, disappeared, or rev changed). */
export function prunePendingPicks(cards: StackCard[], pending: Record<string, PendingPick>): Record<string, PendingPick> {
  const keys = Object.keys(pending);
  if (!keys.length) return pending;
  const byId = new Map(cards.map((c) => [c.id, c]));
  let changed = false;
  const out: Record<string, PendingPick> = {};
  for (const id of keys) {
    const p = pending[id];
    const c = byId.get(id);
    if (c && waitingCard(c) && c.rev === p.rev) out[id] = p;
    else changed = true;
  }
  return changed ? out : pending;
}

/** Processing phase of a card for user-facing status: saving (HTTP in flight), queued (grace window, silent undo),
 *  sent (handed to the agent / processing), running, done, failed, or null (waiting / withdrawn). */
export type DecisionPhase = 'saving' | 'queued' | 'sent' | 'running' | 'done' | 'failed';
export function decisionPhase(c: Pick<StackCard, 'id' | 'state' | 'decision'>, inFlight: ReadonlySet<string> = new Set()): DecisionPhase | null {
  if (inFlight.has(c.id)) return 'saving';
  if (c.state === 'running' || c.state === 'done' || c.state === 'failed') return c.state;
  if (c.state === 'decided') return c.decision?.sent ? 'sent' : 'queued';
  return null;
}

/** How a client reconciles an HTTP 409 conflict on `stack-pick` given the authoritative server card:
 *  - 'changed': still waiting (rev bumped by the agent) -> stay on updated card so the person re-reads it
 *  - 'withdrawn': withdrawn by the agent -> advance calmly
 *  - 'same': already decided by the same person with the same option -> reconcile silently and advance
 *  - 'other': decided by someone else or with a different option -> show the decided card calmly */
export type ConflictKind = 'changed' | 'withdrawn' | 'same' | 'other';
export function resolvePickConflict(serverCard: Pick<StackCard, 'state' | 'decision'>, attemptedOption: number, actorId?: string | null): ConflictKind {
  if (serverCard.state === 'withdrawn') return 'withdrawn';
  if (waitingCard(serverCard)) return 'changed';
  const d = serverCard.decision;
  const sameActor = !d?.by || !actorId || d.by === actorId;
  if (d && sameActor && d.option === attemptedOption) return 'same';
  return 'other';
}
