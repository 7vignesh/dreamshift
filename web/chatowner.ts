// Two chats can be on screen at once on a wide screen: the main chat and a side chat in the side panel's Side chat tab
// (App.tsx, web/sidechats.ts). The app's chat keys and events (1–9, ⇧1–9, ⌥1–9, Q, A, ⇧R, ⌘F, ⌘↓, ⌃⌥R, quotes, …)
// reach only one of them, decided when the key or event comes: the side chat while the person works in it (their last
// click or focus was inside it), else the main chat. Every chat listener asks `owns(embedded)`.
import { createContext, useContext, useSyncExternalStore } from "react";

/** The rule: the side chat owns the input while it is on screen and the person's last click or focus was in it. */
export function sideHasInput(s: { mounted: boolean; lastInside: boolean }): boolean {
  return s.mounted && s.lastInside;
}
/** Whether a chat gets the app's chat keys and events now. `embedded`: the side chat in the side panel. */
export function ownsInput(embedded: boolean, sideInput: boolean): boolean {
  return embedded ? sideInput : !sideInput;
}

let root: HTMLElement | null = null;
let lastInside = false;
/** N asked for the input before the side chat was on screen: it gets it as soon as it mounts. */
let wanted = false;

/** Parts that open over the page (menus, pickers, dialogs) keep the owner as it was: a menu of the side chat's reply
 *  box is in a portal outside its root. */
const OVERLAY = "[data-radix-popper-content-wrapper], [role='menu'], [role='listbox'], [role='dialog'], dialog, .scrim";

function track(e: Event) {
  const t = e.target;
  if (!(t instanceof Element)) return;
  if (t.closest(OVERLAY)) return;
  lastInside = !!root && root.contains(t);
  changed();
}

/** Who listens for a change of the owner (`useSideOwns`): the app marks the chat that has the input. */
const listeners = new Set<() => void>();
let shown = false;
function changed() {
  const now = sideOwns();
  if (now === shown) return;
  shown = now;
  for (const f of listeners) f();
}

let tracking = false;
/** The Side chat tab's root (its tabs and the chat; null when it is gone). */
export function setSideRoot(el: HTMLElement | null) {
  root = el;
  // Mounted with the focus already inside (its reply box focuses itself before the root's ref is set) or asked for.
  if (el && (wanted || (typeof document !== "undefined" && el.contains(document.activeElement)))) lastInside = true;
  if (el) wanted = false;
  if (!el) lastInside = false;
  if (!tracking && typeof document !== "undefined") {
    tracking = true;
    document.addEventListener("pointerdown", track, true);
    document.addEventListener("focusin", track, true);
  }
  changed();
}
/** The side chat takes the input now (N opened it and put the cursor in its reply box). */
export function giveSideInput() {
  if (root) lastInside = true;
  else wanted = true;
  changed();
}

/** Whether the side chat in the side panel has the input now. */
export function sideOwns(): boolean {
  return sideHasInput({ mounted: !!root && root.isConnected, lastInside });
}
/** Whether this chat (`embedded`: the side chat) gets the app's chat keys and events now. */
export const owns = (embedded: boolean): boolean => ownsInput(embedded, sideOwns());

/** The owner as React state: true while the side chat in the side panel has the input (redraws when it moves). */
export function useSideOwns(): boolean {
  return useSyncExternalStore(
    (f) => (listeners.add(f), () => void listeners.delete(f)),
    sideOwns,
    () => false,
  );
}

/** True inside the side chat of the side panel (Chat.tsx sets it): its parts' listeners ask `owns(true)`. */
export const EmbeddedChat = createContext(false);
/** For a chat part's listener: call the result when the event comes (the owner can change between renders). */
export function useOwns(): () => boolean {
  const embedded = useContext(EmbeddedChat);
  return () => owns(embedded);
}
