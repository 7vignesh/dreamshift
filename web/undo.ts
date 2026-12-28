// One undo history for the whole app (Tim, 07.12.2026): Z (and the toast's Undo) takes back the newest action, again
// and again, newest first, up to UNDO_MAX steps. Every action a person takes puts one step here: with its inverse, or
// with the reason it cannot be taken back (an agent already has the message, a key went to the server). Z on such a
// step says so ("Can't undo: …") and the next Z goes on with the step before it, so Z never silently does nothing.
//
// Pure apart from the shared `history` instance; tested in undo.test.ts.

import { FORKED_FROM } from '../shared/items/noteitem.ts';
import { t as tr } from './i18n.ts';
import { clipDots } from '../shared/text/clip.ts';

export const UNDO_MAX = 100;

export type UndoStep = {
  /** What was done, in the person's words: "Archived “Fix login”". Shown as "Undone: …" or "Can't undo: …". */
  what: string;
  /** Takes the action back. A throw (or a rejected promise) shows as "Can't undo: what. <message>". */
  undo?: () => unknown;
  /** Set when the action cannot be taken back: why, in one short sentence. */
  cant?: string;
  at: number;
};

export type History = {
  push(step: Omit<UndoStep, "at">): UndoStep;
  /** The newest step, taken off the history. */
  pop(): UndoStep | undefined;
  peek(): UndoStep | undefined;
  size(): number;
  /** Takes one step (or every step that matches) off without running it: a failed action, a task that is gone. */
  drop(which: UndoStep | ((s: UndoStep) => boolean)): void;
  clear(): void;
  list(): readonly UndoStep[];
};

export function makeHistory(max = UNDO_MAX, now: () => number = Date.now): History {
  let steps: UndoStep[] = [];
  return {
    push(step) {
      const s = { ...step, at: now() };
      steps = [...steps, s].slice(-max);
      return s;
    },
    pop: () => steps.pop(),
    peek: () => steps[steps.length - 1],
    size: () => steps.length,
    drop(which) {
      steps = steps.filter((s) => (typeof which === "function" ? !which(s) : s !== which));
    },
    clear() {
      steps = [];
    },
    list: () => steps,
  };
}

/** The app's one history. */
export const history = makeHistory();
const pending = new WeakSet<UndoStep>();

// While an undo runs (and inside quiet()), actions record nothing: taking a step back must not add a new step.
let muted = 0;
export function isMuted() {
  return muted > 0;
}
/** Runs fn without recording steps from its synchronous part (a call whose step the caller records itself). */
export function quiet<T>(fn: () => T): T {
  muted++;
  try {
    return fn();
  } finally {
    muted--;
  }
}

/** An action that can be taken back. Returns the step (to drop it when the action fails), or null while muted. */
export function record(what: string, undo: () => unknown): UndoStep | null {
  if (muted) return null;
  return history.push({ what, undo });
}

/** An action that cannot be taken back: Z says why instead of doing nothing. */
export function recordCant(what: string, why: string): UndoStep | null {
  if (muted) return null;
  return history.push({ what, cant: why });
}

/** Runs an action and records its step; the step goes again when the action fails (nothing happened to take back). */
export async function undoable<T>(what: string, run: () => Promise<T>, inverse: (result: T) => unknown): Promise<T> {
  let result: { v: T } | null = null;
  const step = record(what, () => {
    if (!result) throw new Error(tr("It has not finished yet."));
    return inverse(result.v);
  });
  if (step) pending.add(step);
  try {
    const v = await run();
    result = { v };
    return v;
  } catch (e) {
    if (step) history.drop(step);
    throw e;
  } finally {
    if (step) pending.delete(step);
  }
}

/** Keeps `step` in the history while `run` is still going: Z says it has not finished and leaves it for a later Z
 *  (as `undoable` does). For callers that record their own step (undoapi.ts withUndo). */
export function pendingWhile<T>(step: UndoStep | null, run: Promise<T>): Promise<T> {
  if (!step) return run;
  pending.add(step);
  return run.finally(() => pending.delete(step));
}

export type UndoOutcome = { ok: true; text: string } | { ok: false; text: string } | { ok: null; text: string };

/** Z: takes the newest step off and runs it. The text is what the toast says. */
export async function undoLast(h: History = history): Promise<UndoOutcome> {
  const step = h.peek();
  if (!step) return { ok: null, text: tr("Nothing to undo.") };
  if (pending.has(step)) {
    return { ok: false, text: tr("Can't undo: {what}. {why}", { what: step.what, why: tr("It has not finished yet.") }) };
  }
  h.pop();
  if (step.cant || !step.undo) return { ok: false, text: tr("Can't undo: {what}. {why}", { what: step.what, why: step.cant ?? "" }).trim() };
  muted++;
  let p: unknown;
  try {
    p = step.undo();
  } catch (e) {
    muted--;
    return { ok: false, text: tr("Can't undo: {what}. {why}", { what: step.what, why: (e as Error).message }) };
  }
  muted--;
  try {
    await p;
  } catch (e) {
    return { ok: false, text: tr("Can't undo: {what}. {why}", { what: step.what, why: (e as Error).message }) };
  }
  return { ok: true, text: tr("Undone: {what}", { what: step.what }) };
}

/** A short quote of a title for the toast: “Fix the login page”. */
export function quote(s: string | undefined | null, max = 40): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  if (!t) return "it";
  // clip, not slice: the toast's quote never holds half an emoji.
  return `“${clipDots(t, max)}”`;
}

type ChatLike = { kind: string; hidden?: string; labelKey?: string };

/** Whether a chat already has an answer or a second message, so undoing its creation would lose work.
 *  In a forked chat, only events after its "Forked from …" line (the note item's FORKED_FROM) count: any sent message
 *  there is new work. */
export function chatWentOn(chat: readonly ChatLike[] | undefined): boolean {
  if (!chat?.length) return false;
  const fork = chat.findLastIndex((e) => !e.hidden && e.kind === "status" && e.labelKey === FORKED_FROM);
  const start = fork + 1;
  const maxUsers = fork >= 0 ? 0 : 1;
  let users = 0;
  for (let i = start; i < chat.length; i++) {
    const e = chat[i];
    if (e.hidden) continue;
    if (e.kind === "assistant" || e.kind === "fold" || e.kind === "ask" || e.kind === "done" || e.kind === "stack") return true;
    if (e.kind === "user" && ++users > maxUsers) return true;
  }
  return false;
}

/** What undoNewChat needs of the service: web/api.ts's calls (a test passes its own). */
export type NewChatCalls = {
  events(id: string): Promise<readonly ChatLike[]>;
  action(id: string, action: "stop" | "delete"): Promise<unknown>;
};

/** Z on a chat just made (New chat, a fork, a hired Bot, a to-do handed to an agent, an agent that frees up the
 *  computer): deletes it while it has no work in it yet (`chatWentOn`, on the service's copy of the chat). Stop and
 *  delete record no steps of their own: Z only mutes the synchronous part of a step, and this runs after awaits. */
export async function undoNewChat(id: string, calls: NewChatCalls): Promise<void> {
  if (chatWentOn(await calls.events(id))) throw new Error(tr("The chat has work in it now. Delete it from its menu."));
  await quiet(() => calls.action(id, "stop")).catch(() => {});
  await quiet(() => calls.action(id, "delete"));
}
