// A chat whose finished turns the server folds into one row each (`?folded=1`, shared/items/chatitem.ts): a page of it, and
// the steps of one fold (`?fold=<id>`). Both build only the turns they need, never the whole chat.
import { CHAT_PAGE } from '../web/chattail.ts';
import { startsTurn, type FoldRow } from '../shared/feed/turnfold.ts';
import { foldEventsForWire, foldSliceForWire, itemOptsOf, withItems, type WithItemsOptions } from '../shared/items/chatitem.ts';
import type { ChatItem } from '../shared/contracts/chatitem.gen.ts';
import { hiddenRow } from '../shared/items/hiddenrows.ts';
import { eventsPage, normalizeEvent, rawEvents, type ChatEvent, type Task } from './store.ts';

/** Whether a turn starts at `list[k]`, as the fold sees it: a row the chat leaves out (hiddenrows.ts) starts none. */
function turnStart(list: readonly ChatEvent[], k: number): boolean {
  if (list[k].hidden || !startsTurn(list[k] as FoldRow)) return false;
  let prev = k - 1;
  while (list[prev]?.hidden) prev--;
  return !hiddenRow(list[k], list[prev]);
}

/**
 * A page like `eventsPage`: `limit` counts events, not rows. It starts where a turn starts, so no turn folds in two
 * parts, and one with fewer rows than `limit` reads on, up to CHAT_PAGE events. A turn that runs does not fold, nor does
 * the last one of an older page when it goes on below it (the web has those rows and folds it whole): such a turn can be
 * long, so a page may start anywhere inside it. `shape`: what a client gets of each event (the phones less, slimEvents).
 */
export function foldedPage<E extends { id: string; item?: ChatItem } = ChatEvent & { item?: ChatItem }>(task: Task, { limit, before }: { limit: number; before?: string }, shape: (list: ChatEvent[], o: WithItemsOptions) => E[] = withItems as (list: ChatEvent[], o: WithItemsOptions) => E[]) {
  const list = rawEvents(task.id);
  const opts = itemOptsOf(task);
  const end = before ? list.findIndex((e) => e.id === before) : list.length;
  const last = list.findLastIndex((e, k) => k < end && !e.hidden);
  if (last < 0) return eventsPage(task.id, { limit, before });
  const runs = (k: number) => !!opts.live && list[k].at >= (opts.liveSince ?? Infinity);
  const live = before ? !turnStart(list, end) || runs(last) : opts.live;
  for (let n = limit; ; ) {
    let start = end;
    let count = 0;
    const back = () => {
      if (!list[--start].hidden) count++;
    };
    while (start > 0 && count < n) back();
    let turnEnd = start; // the last event of the turn the page starts in
    while (turnEnd + 1 < end && !turnStart(list, turnEnd + 1)) turnEnd++;
    const inside = runs(turnEnd) || (!!live && turnEnd + 1 >= end); // that turn does not fold
    while (!inside && start > 0 && !turnStart(list, start)) back();
    const page = eventsPage(task.id, { limit: count, before });
    const o = { ...opts, live };
    const events = foldEventsForWire(shape(page.events, o), o);
    if (!inside && events.length < limit && page.older && count < CHAT_PAGE) {
      n = Math.min(CHAT_PAGE, count * 4);
      continue;
    }
    // The next older page goes on from a row the web has: the fold leaves some events out (a plan step).
    const sent = new Set(events.map((e) => e.id));
    const run = page.events.slice(page.events.findIndex((e) => e.id === page.from));
    return { ...page, events, from: run.find((e) => sent.has(e.id))?.id ?? page.from };
  }
}

/** The steps of one fold, for when it opens. `shape`: what a client gets of each event (the phones less). */
export function foldSteps(task: Task, id: string, shape: (list: ChatEvent[], o: WithItemsOptions) => Parameters<typeof foldSliceForWire>[0] = withItems) {
  const list = rawEvents(task.id);
  const from = list.findIndex((e) => e.id === id.replace(/^fold-/, ''));
  if (from < 0) return [];
  let end = from + 1;
  while (end < list.length && !turnStart(list, end)) end++;
  const turn = list.slice(from, end).filter((e) => !e.hidden).map((e) => normalizeEvent(e, task.owner));
  const o = { ...itemOptsOf(task), live: false }; // a turn that runs has no fold to open
  return foldSliceForWire(shape(turn, o), id, o);
}
