// One rule for every key handler of the app: a key typed into a field is text, never a Dreamshift shortcut.
// A field is a text input, a text area, a select, anything editable, the terminal, and an embedded page (the preview's
// iframe or the desktop app's <webview>, a widget's frame): its keys are its own. The desktop app passes keys the
// preview's page did not handle on to Dreamshift's page with `document.body` as the target and the <webview> as the
// focused element, so the check looks at the focus too, not only at the event's target.

const FIELD = "input, textarea, select, [contenteditable]:not([contenteditable='false']), .term, .xterm, iframe, webview";

// An open overlay part (web/components/ui/: Select, DropdownMenu, ContextMenu, Popover; Radix puts them in a portal
// at the end of <body>) and the older pickers (DatePick's `.select.open`) handle their own keys: arrows, Enter, typing
// a letter, Esc closes only them. A page's key handler (most listen on the window in the capture phase, so they run
// before Radix) leaves such a key alone: isTyping() says yes, and inOverlay() says so for Esc and the like.
export const OVERLAY = ".select.open, [data-radix-popper-content-wrapper], [data-slot=select-content], [data-slot=dropdown-menu-content], [data-slot=context-menu-content], [data-slot=popover-content], [data-slot=alert-dialog-content]";

/** Whether `el` is (or is inside) a field or an embedded page. */
export function inField(el: EventTarget | null | undefined): boolean {
  return typeof Element !== "undefined" && el instanceof Element && !!el.closest(FIELD);
}

// A focused button that opens a list (a Select's trigger, a menu button) takes the keys that open it.
const OPENER = "[role=combobox], [aria-haspopup]:not([aria-haspopup=false])";
const OPEN_KEYS = new Set(["Enter", " ", "ArrowDown", "ArrowUp"]);

/** Whether a key belongs to an overlay part: it comes from inside an open one (a dropdown, a menu, a popover), or it
 *  is Enter, Space, ↑ or ↓ on the focused button that opens one. Letters (J/K) still reach the page then. */
export function inOverlay(e?: Event | null): boolean {
  const inside = (el: EventTarget | null | undefined, sel: string) => typeof Element !== "undefined" && el instanceof Element && !!el.closest(sel);
  if (inside(e?.target, OVERLAY) || (typeof document !== "undefined" && inside(document.activeElement, OVERLAY))) return true;
  const key = (e as KeyboardEvent | null | undefined)?.key;
  return !!key && OPEN_KEYS.has(key) && (inside(e?.target, OPENER) || (typeof document !== "undefined" && inside(document.activeElement, OPENER)));
}

/** Esc in a field that cancels by itself (`data-own-esc`: a new group or a tag, which save when they lose the focus).
 *  A handler in the capture phase runs before the field, so it leaves this key alone. */
export function ownEsc(e: KeyboardEvent): boolean {
  return e.key === "Escape" && e.target instanceof Element && !!e.target.closest("[data-own-esc]");
}

/** An Escape a handler acted on (closed, cancelled, cleared, went back) is used up: preventDefault, so Safari does not
 *  also leave full screen, and no handler further up (App's Escape chain, a page under a sheet) closes a second thing.
 *  A window or document listener also stops the others on the same target; a React handler stops the bubbling. */
export function escUsed(e: Event | { preventDefault(): void; stopPropagation(): void }): void {
  e.preventDefault();
  if (typeof Event !== "undefined" && e instanceof Event) e.stopImmediatePropagation();
  else e.stopPropagation();
}

/** Whether a key now is typing: the event's target or the focused element is a field or an embedded page. */
export function isTyping(e?: Event | null): boolean {
  return inField(e?.target) || (typeof document !== "undefined" && inField(document.activeElement)) || inOverlay(e);
}

/** Whether a page's shortcut leaves this key to the field being typed in: every key but Esc while typing. Esc still
 *  reaches the page, which then leaves the field (blur) or closes. `useKeys` (web/Team.tsx) asks this for every page. */
export function fieldKey(e: KeyboardEvent): boolean {
  return e.key !== "Escape" && isTyping(e);
}

// The terminal reads the keys of a composition itself (xterm.js).
const OWN_COMPOSING = ".term, .xterm";

// Safari (desktop and iOS WebKit) sends the Enter that confirms a composition right after compositionend, with
// isComposing already false. A key that close behind compositionend still belongs to the input method. Only for
// WebKit: Chrome on Android also ends a composition right before a real Enter (Gboard commits the word), which must send.
const SAFARI_AFTER_END_MS = 100;

/** Whether this browser is WebKit without Blink (Safari, and every browser on iOS); never Chrome, Electron or Android. */
export function isWebKit(ua: string = typeof navigator !== "undefined" ? navigator.userAgent : ""): boolean {
  return /AppleWebKit/.test(ua) && !/Chrome|Chromium|Android/.test(ua);
}

type GuardWindow = { addEventListener: (type: "keydown" | "compositionend", on: (e: KeyboardEvent & CompositionEvent) => void, capture: boolean) => void };

/** One guard for every key handler of the app (main.tsx starts it before anything else listens): a key the input method
 *  (Japanese, Korean, Chinese, a dead key) is composing with reaches the input method and nothing else, so Esc, Enter,
 *  Tab and the arrows pick a candidate without also closing a page, sending a text or moving in a list. No handler needs
 *  its own isComposing check. Only isComposing counts, never key code 229: the on-screen keyboards of Android send 229
 *  for nearly every key, also outside a composition. */
export function guardComposing(win: GuardWindow, webkit: boolean = isWebKit()): void {
  let endedAt = -Infinity;
  if (webkit) win.addEventListener("compositionend", (e) => void (endedAt = e.timeStamp), true);
  win.addEventListener(
    "keydown",
    (e) => {
      const own = typeof Element !== "undefined" && e.target instanceof Element && !!e.target.closest(OWN_COMPOSING);
      const justEnded = webkit && e.timeStamp - endedAt < SAFARI_AFTER_END_MS;
      if ((e.isComposing || justEnded) && !own) e.stopImmediatePropagation();
    },
    true,
  );
}
