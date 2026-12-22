// The decision stack's effects (pure rules in stack.ts): the stack event in a task's chat, the person's picks, and the
// answers that go to the agent a few seconds after a pick (Undo in that time takes one back without a word). A pick
// never waits for the agent: the next card shows at once, and the agent gets the answers while the person goes on.
import { addEvent, getEvents, getTask, listTasks, onLeaveArchive, patchEvent, setStackDue, type ChatEvent } from './store.ts';
import { applyChange, stackWaits, decisionsLine, decisionsText, decisionsTextMany, flushAt, pick, undo, unsent, type Change, type PickInput, type Stack, type StackCard } from './stack.ts';
import { clip } from '../web/imagerefs.ts';

export type StackEv = Extract<ChatEvent, { kind: 'stack' }>;

/** How the answers reach the agent: runner.ts `send` (set at startup, so this file imports nothing of runner.ts). */
type Sender = (taskId: string, text: string) => Promise<unknown> | unknown;
let sender: Sender | null = null;
export function setStackSender(fn: Sender) {
  sender = fn;
}

const asStack = (e: StackEv): Stack => ({ title: e.title, cards: e.cards, ...(e.closed ? { closed: e.closed } : {}) });

export const stacksOf = (taskId: string): StackEv[] => getEvents(taskId).filter((e): e is StackEv => e.kind === 'stack' && !e.hidden);
/** Whether a stack still has active work (cards waiting, decided, or running): a finished stack is left intact in history. */
const stackActive = (e: StackEv) => !e.closed && e.cards.some((c) => c.state === 'open' || c.state === 'back' || c.state === 'decided' || c.state === 'running');
/** The stack the agent works on: its newest one that is not closed. */
export const currentStack = (taskId: string): StackEv | undefined => stacksOf(taskId).findLast((e) => !e.closed);
const stackById = (taskId: string, id: string) => stacksOf(taskId).find((e) => e.id === id);

/** The agent's `decisions` tool: start a stack (`title`, or the first cards when none is open) or change the current one. */
export function changeStack(taskId: string, ch: Change & { title?: string; fresh?: boolean }): { text: string; error?: boolean } {
  let ev = ch.fresh ? undefined : currentStack(taskId);
  // Cards of an older stack that is still open (a newer one was started with `fresh`) are changed there.
  const named = [...(ch.update ?? []), ...(ch.withdraw ?? []), ...(ch.status ?? [])].map((c) => c.id);
  if (ev && named.length && !ch.add?.length && !ch.order?.length) ev = stacksOf(taskId).findLast((e) => !e.closed && named.every((id) => e.cards.some((c) => c.id === id))) ?? ev;
  // Adding new cards after the previous stack has finished (every card done, failed or withdrawn) starts a new stack at
  // the current point in the chat instead of mutating an old finished stack far above.
  const addedIds = new Set((ch.add ?? []).map((c) => c.id));
  const orderOnlyAdded = !ch.order?.length || ch.order.every((id) => addedIds.has(id));
  if (ev && ch.add?.length && !named.length && orderOnlyAdded && !stackActive(ev)) ev = undefined;
  const any = ch.add?.length || ch.update?.length || ch.withdraw?.length || ch.order?.length || ch.status?.length;
  if (!ev && !ch.add?.length) return any ? { text: 'No open stack. Start one with `add` (and a `title`).', error: true } : { text: 'No decision stack in this chat yet. Start one with `add` and a `title`.' };
  const base: Stack = ev ? asStack(ev) : { title: clip((ch.title ?? '').trim(), 80) || 'Decisions', cards: [] };
  if (ev && ch.title?.trim()) base.title = clip(ch.title.trim(), 80);
  const r = applyChange(base, ch);
  if (r.error !== undefined) return { text: `${r.error} Nothing changed; call decisions again.`, error: true };
  if (ev) patchEvent(taskId, ev.id, { title: r.stack.title, cards: r.stack.cards });
  else ev = addEvent(taskId, { kind: 'stack', title: r.stack.title, cards: r.stack.cards }) as StackEv;
  scheduleFlush(taskId);
  return { text: [...r.notes, summaryLine(r.stack)].join('\n') };
}

function summaryLine(s: Stack): string {
  const open = s.cards.filter((c) => c.state === 'open' || c.state === 'back').length;
  return `Stack "${s.title}": ${s.cards.length} cards, ${open} wait for the person. Do not end your turn to wait for them: their answers come as messages ("[Decision stack …]") a few seconds after each pick, while you keep working. Report progress per card with status (running, done, failed; back with a note when it needs the person again).`;
}

export type StackSnapshot = Stack & { id: string };
const snapshot = (e: StackEv): StackSnapshot => ({ id: e.id, title: e.title, cards: e.cards, ...(e.closed ? { closed: e.closed } : {}) });
export const stackSnapshotOf = (taskId: string, stackId: string): StackSnapshot | undefined => {
  const ev = stackById(taskId, stackId);
  return ev ? snapshot(ev) : undefined;
};

export type PickOutcome =
  | { ok: true; card: StackCard; stack: StackSnapshot }
  | { ok: false; status: number; error: string; card?: StackCard; stack?: StackSnapshot };

/** The person's pick of an option on a card. Always returns the authoritative stack snapshot so desynced clients
 *  reconcile immediately on both 200 and 409 without waiting for a live push or poll. */
export function pickCard(taskId: string, stackId: string, p: PickInput, now = Date.now()): PickOutcome {
  const ev = stackById(taskId, stackId);
  if (!ev) return { ok: false, status: 404, error: 'No such stack in this chat.' };
  const r = pick(asStack(ev), p, now, (x) => nameOf(x));
  if ('error' in r) return { ok: false, status: r.status, error: r.error, ...(r.card ? { card: r.card } : {}), stack: snapshot(ev) };
  patchEvent(taskId, ev.id, { cards: r.stack.cards });
  scheduleFlush(taskId);
  const updated = stackById(taskId, ev.id) ?? { ...ev, cards: r.stack.cards };
  return { ok: true, card: r.card, stack: snapshot(updated) };
}

export type UndoOutcome =
  | { ok: true; kind: string; card?: StackCard; stack: StackSnapshot }
  | { ok: false; status: number; error: string; stack?: StackSnapshot };

/** Undo (or change) a pick. Not sent yet: it is gone. Sent: the agent hears it was taken back without blocking HTTP. */
export async function undoCard(taskId: string, stackId: string, cardId: string, who: string): Promise<UndoOutcome> {
  const ev = stackById(taskId, stackId);
  if (!ev) return { ok: false, status: 404, error: 'No such stack in this chat.' };
  const before = ev.cards.find((c) => c.id === cardId);
  const r = undo(asStack(ev), cardId);
  if ('error' in r) return { ok: false, status: r.status, error: r.error, stack: snapshot(ev) };
  if (r.kind !== 'ask') patchEvent(taskId, ev.id, { cards: r.stack.cards });
  scheduleFlush(taskId);
  const updated = stackById(taskId, ev.id) ?? { ...ev, cards: r.stack.cards };
  const card = before ?? updated.cards.find((c) => c.id === cardId)!;
  const dispatch = (msg: string) => {
    void Promise.resolve(sender?.(taskId, msg)).catch((e) => console.error('stack undo send failed:', e));
  };
  if (r.kind === 'reopened') dispatch(`[Decision stack "${ev.title}"] ${who} took back the decision on [${card.id}] ${card.question} (was: ${r.was.reply}). The card waits for ${who} again; do not act on the old answer, and stop work you already started for it if you can.`);
  if (r.kind === 'ask') dispatch(`[Decision stack "${ev.title}"] ${who} wants to take back the decision on [${card.id}] ${card.question} (was: ${r.was.reply}), which is ${card.state} already. Undo it if you still can, then set the card back (status back, with a note); else tell ${who} in its note why it stays.`);
  return { ok: true, kind: r.kind, card: updated.cards.find((c) => c.id === cardId), stack: snapshot(updated) };
}

const timers = new Map<string, NodeJS.Timeout>();

/** How long after a failed send the picks are tried again. */
export const SEND_RETRY_MS = 60_000;

/** Sets the timer for the task's waiting picks (and Task.stackDue, so a restart sends them too). `wait`: at least
 *  this long (a retry after a failed send), even when the picks' time has passed already. */
export function scheduleFlush(taskId: string, now = Date.now(), wait = 0) {
  const due = stacksOf(taskId)
    .map((e) => flushAt(asStack(e)))
    .filter((t): t is number => t !== null);
  const at = due.length ? Math.min(...due) : null;
  clearTimeout(timers.get(taskId));
  timers.delete(taskId);
  setStackDue(taskId, at);
  if (at === null) return;
  const t = setTimeout(() => void flushStacks(taskId), Math.max(wait, at - now));
  t.unref?.();
  timers.set(taskId, t);
}

/** Hands the picks that are due to the agent in one message, its first line shown in the chat. */
export async function flushStacks(taskId: string, now = Date.now()) {
  timers.delete(taskId);
  const task = getTask(taskId);
  if (!task || task.status === 'archived') {
    setStackDue(taskId, null);
    return;
  }
  const parts: string[] = [];
  const marked = new Map<string, Set<string>>();
  for (const ev of stacksOf(taskId)) {
    if (ev.closed) continue;
    const s = asStack(ev);
    const at = flushAt(s);
    if (at === null || at > now) continue;
    const cards = unsent(s);
    const sent = new Set(cards.map((c) => c.id));
    marked.set(ev.id, sent);
    patchEvent(taskId, ev.id, { cards: ev.cards.map((c) => (sent.has(c.id) && c.decision ? { ...c, decision: { ...c.decision, sent: true } } : c)) });
    parts.push(bundleText(task, s, cards));
  }
  // The timer for the picks that are not due yet is set before the send, while `now` is still the time: `send` can
  // take the agent's whole turn, and a pick made in it sets its own timer, which a call after it would push back (#2817).
  scheduleFlush(taskId, now);
  if (!parts.length) return;
  await sendStack(taskId, parts.join('\n\n'), marked, now);
}

/** Hands a bundle to the agent. When that fails the agent never got it: the picks it had marked sent are marked unsent
 *  again (they stay decided, Undo still works) and tried again `SEND_RETRY_MS` later, instead of losing the person's
 *  answers as "sent". */
async function sendStack(taskId: string, text: string, marked: Map<string, Set<string>>, now: number) {
  try {
    await sender?.(taskId, text);
  } catch (e) {
    for (const ev of stacksOf(taskId)) {
      const ids = marked.get(ev.id);
      if (!ids?.size) continue;
      patchEvent(taskId, ev.id, { cards: ev.cards.map((c) => (ids.has(c.id) && c.decision?.sent ? { ...c, decision: { ...c.decision, sent: undefined } } : c)) });
    }
    scheduleFlush(taskId, now, SEND_RETRY_MS);
    console.error('stack flush send failed:', (e as Error).message);
  }
}

export type FlushNowOutcome =
  | { ok: true; flushed: number; stack: StackSnapshot }
  | { ok: false; status: number; error: string; stack?: StackSnapshot };

/** Immediately sends a stack's queued picks (during the 5 s grace window) without waiting for the timer or blocking HTTP. */
export function flushStackNow(taskId: string, stackId: string, now = Date.now()): FlushNowOutcome {
  const ev = stackById(taskId, stackId);
  if (!ev) return { ok: false, status: 404, error: 'No such stack in this chat.' };
  if (ev.closed) return { ok: false, status: 409, error: 'This stack is closed.', stack: snapshot(ev) };
  const task = getTask(taskId);
  if (!task || task.status === 'archived') return { ok: false, status: 409, error: 'This chat is archived.', stack: snapshot(ev) };
  const s = asStack(ev);
  const cards = unsent(s);
  if (!cards.length) return { ok: true, flushed: 0, stack: snapshot(ev) };
  const sent = new Set(cards.map((c) => c.id));
  patchEvent(taskId, ev.id, { cards: ev.cards.map((c) => (sent.has(c.id) && c.decision ? { ...c, decision: { ...c.decision, sent: true } } : c)) });
  scheduleFlush(taskId, now);
  const updated = stackById(taskId, ev.id) ?? ev;
  const text = bundleText(task, s, cards);
  void sendStack(taskId, text, new Map([[ev.id, sent]]), now);
  return { ok: true, flushed: cards.length, stack: snapshot(updated) };
}

/** A bundle's words: one person's picks keep the format the agent and the chat already read; picks by several people
 *  get a section each under their own name, and the closing line stays once. */
function bundleText(task: { owner?: string }, s: Stack, cards: StackCard[]): string {
  const groups = new Map<string, StackCard[]>();
  for (const c of cards) {
    const key = c.decision?.by ?? task.owner ?? '';
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  if (groups.size === 1) return `${decisionsLine(cards)}\n${decisionsText(s, cards, whoOf(task, cards))}`;
  return `${decisionsLine(cards)}\n${decisionsTextMany(s, [...groups.values()].map((group) => ({ cards: group, who: whoOf(task, group) })))}`;
}

let nameOf: (person?: string) => string = () => 'The person';
export function setStackNames(fn: (person?: string) => string) {
  nameOf = fn;
}
const whoOf = (task: { owner?: string }, cards: StackCard[]) => nameOf(cards.find((c) => c.decision?.by)?.decision?.by ?? task.owner);

/** After a restart: picks that waited for their timer go out (at once when their time passed). */
export function resumeStackFlushes() {
  for (const t of listTasks()) if (t.stackDue) scheduleFlush(t.id);
}

// Picks that waited while a task was archived (flushStacks dropped their timer) go out when the task comes back.
onLeaveArchive((taskId) => scheduleFlush(taskId));

/** A stack of the task still has cards that wait for the person. */
export const stackWaitsIn = (taskId: string) => stacksOf(taskId).some((e) => stackWaits(asStack(e)));

/** What keeps the agent from reporting done (report_done refuses while any is left). */
export function stackUnfinished(taskId: string): string[] {
  const out: string[] = [];
  for (const ev of stacksOf(taskId)) {
    if (ev.closed) continue;
    for (const c of ev.cards) {
      if (c.state === 'open' || c.state === 'back') out.push(`[${c.id}] waits for the person`);
      else if (c.state === 'running') out.push(`[${c.id}] is still running`);
      else if (c.state === 'decided' && !c.decision?.sent) out.push(`[${c.id}] decided, not sent to you yet`);
    }
  }
  return out;
}

/** A stack closes when the agent is done with it (or the person archived a workflow task). */
export function closeStacks(taskId: string, why: string) {
  for (const ev of stacksOf(taskId)) if (!ev.closed) patchEvent(taskId, ev.id, { closed: clip(why, 200) });
}

/** The person closes one open stack without deciding the rest (or reopens it on Undo). */
export function closeStack(taskId: string, stackId: string, who: string, reopen = false): { ok: true; already?: boolean; reopened?: boolean; stack: StackSnapshot } | { ok: false; status: number; error: string } {
  const ev = stackById(taskId, stackId);
  if (!ev) return { ok: false, status: 404, error: 'No such stack in this chat.' };
  if (reopen) {
    if (!ev.closed) return { ok: true, already: true, stack: snapshot(ev) };
    patchEvent(taskId, ev.id, { closed: undefined });
    scheduleFlush(taskId);
    return { ok: true, reopened: true, stack: snapshot(stackById(taskId, ev.id) ?? { ...ev, closed: undefined }) };
  }
  if (ev.closed) return { ok: true, already: true, stack: snapshot(ev) };
  // A pick decided in the grace window is still waiting in `unsent`. Send it before the close makes
  // `unsent` drop it, so the person's answer reaches the agent and no grace timer fires later (#4512).
  flushStackNow(taskId, stackId);
  patchEvent(taskId, ev.id, { closed: `Closed by ${who}`.slice(0, 200) });
  scheduleFlush(taskId);
  return { ok: true, stack: snapshot(stackById(taskId, ev.id) ?? ev) };
}
