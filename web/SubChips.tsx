// The subscription order on the Models page (SubscriptionOrder.tsx, compact): one chip per subscription, in the order
// Automatic tries them. "Your order": drag a chip (a mouse at once, a finger after a long press) and the others slide
// aside, the numbers follow live (the grip shows on every chip); or focus a chip and move it with ⌥↑ ⌥↓ (or ⌥← ⌥→). The chips stand in a vertical list, all as wide as the widest. "Most room left": the live order, not
// draggable. Plain pointer events; prefers-reduced-motion turns the sliding off. Rules in suborder.ts (tested).
import { escUsed } from "./typing.ts";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { logoKey, type ProviderStatus, type SwitchMode } from "./api.ts";
import { I } from "./icons.tsx";
import { Logo } from "./Logo.tsx";
import { Button } from "./ui.tsx";
import { useT } from "./i18n.ts";
import { dropIndex, moveTo } from "./suborder.ts";

type Box = { x: number; y: number; w: number; h: number };
type Drag = {
  id: string;
  from: number;
  pointer: number;
  touch: boolean;
  started: boolean;
  timer: number | null;
  sx: number;
  sy: number;
  px: number;
  py: number;
  slots: Box[];
};

const LONG_PRESS = 350;
const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const boxOf = (el: HTMLElement): Box => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });

export function SubChips({ ids, names, auto, providers, room, modeOf, onMode, onOrder }: { ids: string[]; /** A chip's name instead of its provider's (one chip per vendor). */ names?: Record<string, string>; auto: boolean; providers: ProviderStatus[]; room?: (id: string) => number | null; /** Each provider's switch mode: "auto" (Dreamshift moves a task there by itself) or "ask" (only after you approve). */ modeOf?: (id: string) => SwitchMode; onMode?: (id: string, mode: SwitchMode) => void; onOrder: (ids: string[]) => void }) {
  const tr = useT();
  const list = useRef<HTMLOListElement>(null);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<{ id: string; order: string[] } | null>(null);
  const before = useRef(new Map<string, { x: number; y: number }>());
  const refocus = useRef<string | null>(null);
  const shown = preview?.order ?? ids;
  // The latest order while dragging, for the window's listeners (a render's closure would be stale).
  const previewRef = useRef(preview);
  previewRef.current = preview;
  // The window's listeners of the drag in progress. Not pointer capture: React moves the chip in the DOM as the order
  // changes, and the browser drops the capture of a moved element, which ended the drag in the middle of it.
  const unlisten = useRef<(() => void) | null>(null);
  useEffect(() => () => unlisten.current?.(), []);

  const chips = () => Array.from(list.current?.children ?? []) as HTMLElement[];
  /** FLIP, first step: where every chip is before the order changes. */
  const remember = () => chips().forEach((li) => before.current.set(li.dataset.id!, { x: li.offsetLeft, y: li.offsetTop }));
  /** The dragged chip follows the pointer from wherever its slot is now. */
  const follow = () => {
    const d = drag.current;
    const li = d && chips().find((x) => x.dataset.id === d.id);
    if (!d?.started || !li) return;
    const home = d.slots[d.from];
    li.style.transform = `translate(${home.x + d.px - d.sx - li.offsetLeft}px, ${home.y + d.py - d.sy - li.offsetTop}px) scale(1.04)`;
  };

  // FLIP, last step: each chip that moved starts where it was and slides to its new place.
  useLayoutEffect(() => {
    const slide = !reduced();
    for (const li of chips()) {
      const id = li.dataset.id!;
      const was = before.current.get(id);
      if (!was || (drag.current?.started && drag.current.id === id)) continue;
      const dx = was.x - li.offsetLeft;
      const dy = was.y - li.offsetTop;
      if (!slide || (!dx && !dy)) continue;
      li.style.transition = "none";
      li.style.transform = `translate(${dx}px, ${dy}px)`;
      requestAnimationFrame(() => ((li.style.transition = ""), (li.style.transform = "")));
    }
    before.current.clear();
    follow();
    if (refocus.current) {
      chips().find((x) => x.dataset.id === refocus.current)?.focus();
      refocus.current = null;
    }
  }, [shown.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  // A finger that dragged must not scroll the page: touchmove is cancelled while a chip is lifted.
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const stop = (e: TouchEvent) => drag.current?.started && e.preventDefault();
    el.addEventListener("touchmove", stop, { passive: false });
    return () => el.removeEventListener("touchmove", stop);
  }, []);

  const lift = () => {
    const d = drag.current;
    if (!d) return;
    d.started = true;
    d.slots = chips().map(boxOf);
    if (d.touch) navigator.vibrate?.(8);
    previewRef.current = { id: d.id, order: ids };
    setPreview(previewRef.current);
    follow();
  };
  const end = (commit: boolean) => {
    const d = drag.current;
    if (!d) return;
    if (d.timer) clearTimeout(d.timer);
    drag.current = null;
    unlisten.current?.();
    unlisten.current = null;
    const li = chips().find((x) => x.dataset.id === d.id);
    if (!d.started) return;
    if (li) {
      // Settle into its slot: from where the pointer left it to its place.
      li.style.transition = reduced() ? "none" : "";
      li.style.transform = "";
    }
    const order = previewRef.current?.order ?? ids;
    if (!commit && order.join() !== ids.join()) remember();
    setPreview(null);
    if (commit && order.join() !== ids.join()) onOrder(order);
  };

  const down = (e: PointerEvent<HTMLLIElement>, id: string, i: number) => {
    if (auto || e.button !== 0 || drag.current) return;
    const touch = e.pointerType !== "mouse";
    const box = list.current!.getBoundingClientRect();
    drag.current = { id, from: i, pointer: e.pointerId, touch, started: false, timer: null, sx: e.clientX - box.left, sy: e.clientY - box.top, px: e.clientX - box.left, py: e.clientY - box.top, slots: [] };
    const pointer = e.pointerId;
    const onMove = (ev: globalThis.PointerEvent) => handlers.current.move(ev);
    const onUp = (ev: globalThis.PointerEvent) => ev.pointerId === pointer && handlers.current.end(true);
    const onCancel = (ev: globalThis.PointerEvent) => ev.pointerId === pointer && handlers.current.end(false);
    const onKey = (ev: globalThis.KeyboardEvent) => ev.key === "Escape" && (escUsed(ev), handlers.current.end(false));
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    unlisten.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
    };
    if (touch) drag.current.timer = window.setTimeout(lift, LONG_PRESS);
  };
  const move = (e: globalThis.PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    const box = list.current!.getBoundingClientRect();
    d.px = e.clientX - box.left;
    d.py = e.clientY - box.top;
    const far = Math.hypot(d.px - d.sx, d.py - d.sy);
    if (!d.started) {
      // A finger that moves before the long press scrolls instead; a mouse lifts the chip after a few pixels.
      if (d.touch) return far > 8 && end(false);
      if (far < 4) return;
      lift();
    }
    e.preventDefault();
    const order = moveTo(ids, d.from, dropIndex(d.slots, d.px, d.py));
    if (order.join() !== (previewRef.current?.order ?? ids).join()) {
      remember();
      previewRef.current = { id: d.id, order };
      setPreview(previewRef.current);
    } else follow();
  };
  const handlers = useRef({ move, end });
  handlers.current = { move, end };
  const key = (e: KeyboardEvent<HTMLLIElement>, i: number, id: string) => {
    const back = e.key === "ArrowLeft" || e.key === "ArrowUp";
    if (auto || !e.altKey || (!back && e.key !== "ArrowRight" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    e.stopPropagation();
    const order = moveTo(ids, i, i + (back ? -1 : 1));
    if (order === ids) return;
    remember();
    refocus.current = id;
    onOrder(order);
  };

  const tip = auto ? tr("Automatic order: the one with the most usage left goes first") : tr("Drag to reorder · ⌥↑ ⌥↓");
  return (
    <ol ref={list} className={`msubs ${auto ? "auto" : ""} ${preview ? "dragging" : ""}`} aria-label={tr("Your providers")}>
      {shown.map((id, i) => {
        const p = providers.find((x) => x.id === id);
        const name = names?.[id] ?? (id === "claude" ? "Claude" : (p?.name ?? id));
        const left = auto ? room?.(id) : null;
        return (
          <li
            key={id}
            data-id={id}
            className={`msub ${preview?.id === id ? "lifted" : ""}`}
            tabIndex={auto ? -1 : 0}
            aria-label={`${i + 1}. ${name}${auto ? "" : ` · ${tr("Drag to reorder · ⌥↑ ⌥↓")}`}`}
            data-tip={left != null ? `${tip} · ${tr("{n} % left", { n: left })}` : tip}
            onPointerDown={(e) => down(e, id, ids.indexOf(id))}
            onContextMenu={(e) => drag.current?.touch && e.preventDefault()}
            onKeyDown={(e) => key(e, ids.indexOf(id), id)}
          >
            <span className="msub-n">
              {!auto && (
                <span className="msub-grip">
                  <I.grip />
                </span>
              )}
              <span className="msub-num">{i + 1}</span>
            </span>
            <Logo kind={p ? logoKey(p) : "claude"} size={14} />
            <span className="msub-name">{name}</span>
            {modeOf && onMode && (
              <Button
                size="sm"
                variant={modeOf(id) === "ask" ? "outline" : "ghost"}
                className="msub-mode"
                aria-pressed={modeOf(id) === "ask"}
                tip={modeOf(id) === "ask" ? tr("Asks first before it is used. Click to let Dreamshift switch to it automatically.") : tr("Dreamshift switches to it automatically. Click to ask first instead.")}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => onMode(id, modeOf(id) === "ask" ? "auto" : "ask")}
              >
                {modeOf(id) === "ask" ? tr("Ask first") : tr("Auto")}
              </Button>
            )}
          </li>
        );
      })}
    </ol>
  );
}
