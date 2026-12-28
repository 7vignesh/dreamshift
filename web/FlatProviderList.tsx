// Flat hybrid priority list for Settings › AI providers: every Claude account, Codex/Antigravity account, and single
// provider sits in one reorderable list. Dragging the grip handle (mouse immediately, touch after long press) slides
// rows live with FLIP; ⌥↑ / ⌥↓ reorders with the keyboard. Disabled in "Most room left" mode (`auto`).
import { escUsed } from './typing.ts';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { dropIndex, moveTo } from './suborder.ts';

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

const LONG_PRESS = 300;
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const boxOf = (el: HTMLElement): Box => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });

export type FlatRowRenderArgs = {
  id: string;
  index: number;
  dragging: boolean;
  onHandleDown: (e: PointerEvent<HTMLElement>) => void;
};

export function FlatProviderList({
  ids,
  auto,
  label,
  onOrder,
  renderRow,
  pending = 0,
  renderPending,
  pendingLabel,
}: {
  ids: string[];
  auto: boolean;
  label: string;
  onOrder: (ids: string[]) => void;
  renderRow: (args: FlatRowRenderArgs) => ReactNode;
  /** Rows still loading (a provider whose status has not come in): shimmer rows at the end of the list, so a list that
   *  will still grow never looks complete. Not part of the order: they cannot be dragged or reached with ⌥↑ ⌥↓. */
  pending?: number;
  renderPending?: (index: number) => ReactNode;
  /** Read out while rows are still loading ("Loading…"). */
  pendingLabel?: string;
}) {
  const list = useRef<HTMLOListElement>(null);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<{ id: string; order: string[] } | null>(null);
  const before = useRef(new Map<string, { x: number; y: number }>());
  const refocus = useRef<string | null>(null);
  const shown = preview?.order ?? ids;
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const unlisten = useRef<(() => void) | null>(null);
  useEffect(() => () => unlisten.current?.(), []);

  // Real rows only: the shimmer rows of providers still loading are not part of the order.
  const rows = () => (Array.from(list.current?.children ?? []) as HTMLElement[]).filter((li) => li.dataset.id);
  const remember = () => rows().forEach((li) => before.current.set(li.dataset.id!, { x: li.offsetLeft, y: li.offsetTop }));
  const follow = () => {
    const d = drag.current;
    const li = d && rows().find((x) => x.dataset.id === d.id);
    if (!d?.started || !li) return;
    const home = d.slots[d.from];
    li.style.transform = `translate(0px, ${home.y + d.py - d.sy - li.offsetTop}px) scale(1.01)`;
  };

  useLayoutEffect(() => {
    const slide = !reduced();
    for (const li of rows()) {
      const id = li.dataset.id!;
      const was = before.current.get(id);
      if (!was || (drag.current?.started && drag.current.id === id)) continue;
      const dx = was.x - li.offsetLeft;
      const dy = was.y - li.offsetTop;
      if (!slide || (!dx && !dy)) continue;
      li.style.transition = 'none';
      li.style.transform = `translate(${dx}px, ${dy}px)`;
      requestAnimationFrame(() => ((li.style.transition = ''), (li.style.transform = '')));
    }
    before.current.clear();
    follow();
    if (refocus.current) {
      rows().find((x) => x.dataset.id === refocus.current)?.focus();
      refocus.current = null;
    }
  }, [shown.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const stop = (e: TouchEvent) => drag.current?.started && e.preventDefault();
    el.addEventListener('touchmove', stop, { passive: false });
    return () => el.removeEventListener('touchmove', stop);
  }, []);

  const lift = () => {
    const d = drag.current;
    if (!d) return;
    d.started = true;
    d.slots = rows().map(boxOf);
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
    const li = rows().find((x) => x.dataset.id === d.id);
    if (!d.started) return;
    if (li) {
      li.style.transition = reduced() ? 'none' : '';
      li.style.transform = '';
    }
    const order = previewRef.current?.order ?? ids;
    if (!commit && order.join() !== ids.join()) remember();
    setPreview(null);
    if (commit && order.join() !== ids.join()) onOrder(order);
  };

  const down = (e: PointerEvent<HTMLElement>, id: string, i: number) => {
    if (auto || e.button !== 0 || drag.current) return;
    e.stopPropagation();
    const touch = e.pointerType !== 'mouse';
    const box = list.current!.getBoundingClientRect();
    drag.current = {
      id,
      from: i,
      pointer: e.pointerId,
      touch,
      started: false,
      timer: null,
      sx: e.clientX - box.left,
      sy: e.clientY - box.top,
      px: e.clientX - box.left,
      py: e.clientY - box.top,
      slots: [],
    };
    const pointer = e.pointerId;
    const onMove = (ev: globalThis.PointerEvent) => handlers.current.move(ev);
    const onUp = (ev: globalThis.PointerEvent) => ev.pointerId === pointer && handlers.current.end(true);
    const onCancel = (ev: globalThis.PointerEvent) => ev.pointerId === pointer && handlers.current.end(false);
    const onKey = (ev: globalThis.KeyboardEvent) => ev.key === 'Escape' && (escUsed(ev), handlers.current.end(false));
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    unlisten.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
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
    const back = e.key === 'ArrowUp';
    if (auto || !e.altKey || (!back && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    e.stopPropagation();
    const order = moveTo(ids, i, i + (back ? -1 : 1));
    if (order === ids) return;
    remember();
    refocus.current = id;
    onOrder(order);
  };

  return (
    <ol ref={list} className={`mflat-list ${preview ? 'dragging' : ''}`} aria-label={label} aria-busy={pending > 0 || undefined}>
      {shown.map((id, i) => (
        <li
          key={id}
          data-id={id}
          className={`mflat-item ${preview?.id === id ? 'lifted' : ''}`}
          onKeyDown={(e) => key(e, ids.indexOf(id), id)}
        >
          {renderRow({
            id,
            index: i,
            dragging: preview?.id === id,
            onHandleDown: (e) => down(e, id, ids.indexOf(id)),
          })}
        </li>
      ))}
      {pending > 0 &&
        renderPending &&
        Array.from({ length: pending }, (_, i) => (
          <li key={`pending-${i}`} className="mflat-item mflat-pending" role={i === 0 ? 'status' : undefined} aria-label={i === 0 ? pendingLabel : undefined}>
            {renderPending(shown.length + i)}
          </li>
        ))}
    </ol>
  );
}
