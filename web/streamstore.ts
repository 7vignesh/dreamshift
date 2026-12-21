// The agents' streamed text per task, outside React state. Each delta used to set state in App, so the whole app (the
// sidebar, every memo, the open chat) rendered once a frame while an agent wrote, right after every Send. Now only the
// stream bubble of the open chat subscribes (`useStream`), and the chat itself only learns whether there is a stream
// (`useHasStream`, which changes twice per turn). Notified at most once a frame per task.
import { useSyncExternalStore } from "react";

const texts = new Map<string, string>();
const subs = new Map<string, Set<() => void>>();
const pending = new Set<string>();
let frame = 0;

function flush() {
  frame = 0;
  const ids = [...pending];
  pending.clear();
  for (const id of ids) for (const fn of subs.get(id) ?? []) fn();
}

function notify(taskId: string) {
  pending.add(taskId);
  if (frame) return;
  frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(flush) : (setTimeout(flush, 16) as unknown as number);
}

export const streamOf = (taskId: string): string => texts.get(taskId) ?? "";

export function appendStream(taskId: string, text: string) {
  texts.set(taskId, streamOf(taskId) + text);
  notify(taskId);
}

export function clearStream(taskId: string) {
  if (!texts.get(taskId)) return;
  texts.delete(taskId);
  notify(taskId);
}

/** The service's `streams` message, first after each (re)connect (server/index.ts): every chat's text as it is now. A
 *  chat it leaves out writes nothing now, so text left from an answer that ended while the window was away goes. */
export function replaceStreams(next: Record<string, unknown>) {
  for (const id of new Set([...texts.keys(), ...Object.keys(next)])) {
    const text = typeof next[id] === "string" ? next[id] : "";
    if (streamOf(id) === text) continue;
    if (text) texts.set(id, text);
    else texts.delete(id);
    notify(id);
  }
}

export function subscribe(taskId: string, fn: () => void) {
  let set = subs.get(taskId);
  if (!set) subs.set(taskId, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (!set.size) subs.delete(taskId);
  };
}

/** The task's streamed text; the component re-renders at most once a frame while it grows. */
export const useStream = (taskId: string): string => useSyncExternalStore((fn) => subscribe(taskId, fn), () => streamOf(taskId));

/** Whether the task has streamed text now: re-renders only when that flips. */
export const useHasStream = (taskId: string): boolean => useSyncExternalStore((fn) => subscribe(taskId, fn), () => streamOf(taskId).length > 0);
