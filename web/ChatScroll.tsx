// The chat holds still while the person reads (rules and why: chatscroll.ts). This hook owns the chat's scroll state:
// whether it follows the bottom, the row it keeps in place while it does not, the new-messages pill and a tall card's
// first view. Chat.tsx calls `follow()` where the person sends or picks something, so their own action brings them down.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { atBottom, cardTop, firstBelow, leavesBottom, lastSeen, newSince, seenUpTo, showsJumpDown, followsAgainAfterResize, pillCount } from "./chatscroll.ts";
import { isTyping } from "./typing.ts";
import { isMacLike } from "./keys.ts";
import { useOwns } from "./chatowner.ts";
import { CHECKS, byPerson, input, newTrace, note, traceText, verdict } from "./scrolldiag.ts";
import { reportError } from "./errors.ts";

/** ⌘K "Go to the newest message" sends this; the open chat goes to its bottom. */
export const TO_NEWEST = "taskdesk:to-newest";
import { useT } from "./i18n.ts";
import { Button, IconButton } from "./ui.tsx";
import { I } from "./icons.tsx";

type Ev = { id: string; kind: string; hidden?: unknown; local?: unknown };
type Anchor = { el: Element; top: number };

/** The bottom of a row in the window, looking into a row without a box of its own (display: contents); null: no box. */
function bottomOf(row: Element, depth = 0): number | null {
  const r = row.getBoundingClientRect();
  if (r.height || r.width) return r.bottom;
  if (depth >= 3) return null;
  for (let i = row.children.length - 1; i >= 0; i--) {
    const b = bottomOf(row.children[i], depth + 1);
    if (b != null) return b;
  }
  return null;
}

/** The rows from `at` on, as a list `find` can walk. */
function sliceFrom(rows: HTMLCollection, at: number): HTMLCollection {
  return (at === 0 ? rows : Array.prototype.slice.call(rows, at)) as unknown as HTMLCollection;
}

export function useChatScroll(scrollRef: RefObject<HTMLDivElement | null>, events: readonly Ev[] | undefined, cardId: string | null) {
  const stick = useRef(true);
  // The scroll position at the last scroll event or own jump: only a move up leaves the bottom (`leavesBottom`).
  const lastTop = useRef(0);
  const anchor = useRef<Anchor | null>(null);
  // The newest event when the person left the bottom (null: at the bottom). Counts the pill. Not one still on its way
  // (`local`): the service's copy replaces it under another id.
  const [seen, setSeen] = useState<string | null | undefined>(null);
  const evRef = useRef(events);
  evRef.current = events;
  // What the chat did in its first seconds, for the error log when it opened away from its bottom (scrolldiag.ts).
  const trace = useRef(newTrace(performance.now()));
  const mine = useOwns();
  // Sends the trace to the error log, once per chat open (scrolldiag.ts).
  const sendTrace = useCallback((why: string) => {
    const box = scrollRef.current;
    if (!box || trace.current.sent) return;
    trace.current.sent = true;
    const err = new Error(why);
    err.stack = traceText(trace.current, {
      at: Math.round(performance.now() - trace.current.start),
      gap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
      ...sizes(box),
      sh: box.scrollHeight,
      events: evRef.current?.length ?? -1,
      win: `${window.innerWidth}x${window.innerHeight}`,
      dpr: window.devicePixelRatio,
      vis: document.visibilityState,
      app: /Electron/.test(navigator.userAgent),
    });
    reportError("error", err);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollRef]);
  const sizes = (el: HTMLElement) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight, ch: el.clientHeight });

  const body = () => scrollRef.current?.querySelector(".chat-body") ?? null;

  // The first row in view and where it is now: kept there while rows come and change size.
  const remember = useCallback(() => {
    const box = scrollRef.current;
    const rows = body()?.children;
    anchor.current = null;
    if (!box || !rows) return;
    const top = box.getBoundingClientRect().top;
    // A row without a box of its own (display: contents, like the agent's message wrapper) is looked into.
    const find = (list: HTMLCollection, depth: number): boolean => {
      for (const row of list) {
        const r = row.getBoundingClientRect();
        if (r.height === 0 && r.width === 0) {
          if (depth < 3 && find(row.children, depth + 1)) return true;
          continue;
        }
        if (r.bottom > top + 1) {
          anchor.current = { el: row, top: r.top - top };
          return true;
        }
      }
      return false;
    };
    // The rows are in page order: a binary search finds the first one that reaches into view, so a scroll costs a few
    // boxes instead of one per row above it (~1,000 rows drawn: 4.5 ms per scroll event).
    const at = firstBelow(rows.length, (i) => bottomOf(rows[i]), top + 1);
    find(sliceFrom(rows, Math.max(0, at - 1)), 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollRef]);

  const setStuck = useCallback((on: boolean) => {
    if (stick.current === on) return;
    stick.current = on;
    setSeen(on ? null : lastSeen(evRef.current));
  }, []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prev = lastTop.current;
    lastTop.current = el.scrollTop;
    const leaves = leavesBottom(prev, el.scrollTop, el.scrollHeight - el.clientHeight);
    if (!leaves && atBottom(el.scrollHeight, el.scrollTop, el.clientHeight)) return setStuck(true);
    if (!leaves && stick.current) {
      // Content grew below while following: back to the bottom, still following.
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
      return;
    }
    if (stick.current) {
      const now = performance.now();
      const person = byPerson(trace.current, now);
      note(trace.current, now, "leave", { prev, ...sizes(el), up: leaves, person });
      // Let go of the bottom without the person scrolling: the trace goes out a moment later, with what came next.
      if (!person) window.setTimeout(() => sendTrace("Chat let go of its bottom by itself"), 600);
    }
    setStuck(false);
    remember();
  }, [scrollRef, setStuck, remember, sendTrace]);

  /** The person's own action (a send, a pick): the chat follows the bottom again. */
  const follow = useCallback(() => {
    setStuck(true);
    anchor.current = null;
  }, [setStuck]);

  /** The pill (or ⌘↓): straight to the newest message. */
  const toBottom = useCallback(() => {
    follow();
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
  }, [follow, scrollRef]);

  // Sizes change after React wrote the page too (images, fonts, a growing reply box): at the bottom it stays at the
  // bottom, else the remembered row stays where it was. A ResizeObserver runs after layout and before paint, so
  // neither shows as a jump. The browser's own scroll anchoring is off for the chat (styles.css), so it never adds to it.
  useEffect(() => {
    const box = scrollRef.current;
    const inner = body();
    if (!box || !inner || typeof ResizeObserver === "undefined") return;
    let seen = 0;
    const ro = new ResizeObserver(() => {
      if (seen++ < 25) note(trace.current, performance.now(), "size", { ...sizes(box), stick: stick.current });
      if (stick.current) {
        if (box.scrollTop !== box.scrollHeight) box.scrollTop = box.scrollHeight;
        lastTop.current = box.scrollTop;
        return;
      }
      // Physically at the bottom again (the reply box, step list or a card changed size, no scroll event came): following again.
      if (followsAgainAfterResize(false, atBottom(box.scrollHeight, box.scrollTop, box.clientHeight))) return setStuck(true);
      const a = anchor.current;
      if (!a || !a.el.isConnected) return remember();
      const now = a.el.getBoundingClientRect().top - box.getBoundingClientRect().top;
      const d = now - a.top;
      if (Math.abs(d) >= 1) box.scrollTop += d;
    });
    ro.observe(box);
    ro.observe(inner);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollRef, remember]);

  // A card that opens while the chat is open and follows the bottom, and is taller than the chat: it shows from its
  // top, so it reads from the start; one that fits shows whole at the bottom. Opening the chat always shows its very
  // bottom, also under a tall card (the card already there when the chat loads counts as seen): a chat opened higher up
  // counted as scrolled up, so every new message showed the pill.
  const shownCard = useRef<string | null | undefined>(undefined);
  const loaded = events != null;
  useLayoutEffect(() => {
    if (!loaded) return;
    if (shownCard.current === undefined) {
      shownCard.current = cardId;
      return;
    }
    if (!cardId || shownCard.current === cardId) return;
    shownCard.current = cardId;
    const box = scrollRef.current;
    const card = body()?.querySelector<HTMLElement>(":scope > .dock");
    if (!box || !card || !stick.current) return;
    const boxTop = box.getBoundingClientRect().top;
    const r = card.getBoundingClientRect();
    const to = cardTop(r.top - boxTop + box.scrollTop, r.height, box.clientHeight);
    if (to == null) return;
    note(trace.current, performance.now(), "card", { to, cardH: r.height, ch: box.clientHeight });
    setStuck(false);
    box.scrollTop = to;
    lastTop.current = to;
    remember();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardId, loaded]);

  // The diagnosis (scrolldiag.ts): the person's input just before a move makes it theirs; a few seconds after the chat
  // loaded it checks that it is at its bottom, else the trace goes to the error log once.
  const evCount = events?.length ?? -1;
  useEffect(() => {
    if (evCount >= 0 && trace.current.entries.filter((e) => e.ev === "events").length < 8) note(trace.current, performance.now(), "events", { n: evCount });
  }, [evCount]);
  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    const on = (e: Event) => input(trace.current, performance.now(), e.type);
    const key = (e: KeyboardEvent) => ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key) && mine() && input(trace.current, performance.now(), e.key);
    box.addEventListener("wheel", on, { passive: true });
    box.addEventListener("touchstart", on, { passive: true });
    box.addEventListener("pointerdown", on);
    window.addEventListener("keydown", key);
    return () => {
      box.removeEventListener("wheel", on);
      box.removeEventListener("touchstart", on);
      box.removeEventListener("pointerdown", on);
      window.removeEventListener("keydown", key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollRef]);
  useEffect(() => {
    if (!loaded) return;
    const check = () => {
      const box = scrollRef.current;
      if (!box || document.visibilityState !== "visible") return;
      const why = verdict(trace.current, stick.current, box.scrollHeight - box.scrollTop - box.clientHeight, performance.now());
      if (why) sendTrace(why);
    };
    const timers = CHECKS.map((ms) => window.setTimeout(check, ms));
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  // ⌘↓ (Ctrl+↓ outside the Mac; keymap.data.ts task.newest, also ⌘K): to the newest message. In a text field only
  // when the cursor is already at its end, so ⌘↓ still moves the cursor down a longer text first.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key !== "ArrowDown" || !(isMacLike() ? e.metaKey : e.ctrlKey) || e.altKey || e.shiftKey || !mine()) return;
      const t = e.target as HTMLTextAreaElement | HTMLInputElement | null;
      if (isTyping(e) && !(t && typeof t.value === "string" && t.selectionStart === t.value.length)) return;
      e.preventDefault();
      toBottom();
    };
    window.addEventListener("keydown", on);
    const newest = () => mine() && toBottom();
    window.addEventListener(TO_NEWEST, newest);
    return () => {
      window.removeEventListener("keydown", on);
      window.removeEventListener(TO_NEWEST, newest);
    };
  }, [toBottom]);

  // `seen` is null while the chat follows the bottom, undefined while its events are still loading.
  // Never the pill or the ↓ while the chat is physically at its bottom, whatever a stale "left the bottom" mark says.
  const box = scrollRef.current;
  const here = !!box && atBottom(box.scrollHeight, box.scrollTop, box.clientHeight);
  return { stick, onScroll, follow, toBottom, atEnd: seen === null || here, newCount: pillCount(here, newSince(events ?? [], seenUpTo(events ?? [], seen))) };
}

/** "2 new messages" in the middle above the reply box while the chat is scrolled up; a click goes to the newest. */
export function NewMessagesPill({ count, onClick }: { count: number; onClick: () => void }) {
  const tr = useT();
  if (count <= 0) return null;
  return (
    <div className="chat-new-pill-wrap">
      <Button variant="primary" size="sm" className="chat-new-pill" icon={<I.chevronDown />} tip={tr("Go to the newest message · ⌘↓")} aria-keyshortcuts={isMacLike() ? "Meta+ArrowDown" : "Control+ArrowDown"} onClick={onClick}>
        {count === 1 ? tr("1 new message") : tr("{n} new messages", { n: count })}
      </Button>
    </div>
  );
}

/** The small round ↓ at the right above the reply box while the chat is scrolled up and no pill shows (showsJumpDown):
 *  a click goes to the end, where the open card waits, like the button on long web pages. ⌘↓ does the same. */
export function JumpDownButton({ atEnd, newCount, onClick }: { atEnd: boolean; newCount: number; onClick: () => void }) {
  const tr = useT();
  if (!showsJumpDown(atEnd, newCount)) return null;
  return (
    <div className="chat-jump-down-wrap">
      <IconButton className="chat-jump-down" label={tr("Go to the newest message")} tip={tr("Go to the newest message · ⌘↓")} aria-keyshortcuts={isMacLike() ? "Meta+ArrowDown" : "Control+ArrowDown"} onClick={onClick}>
        <I.arrowDown />
      </IconButton>
    </div>
  );
}
