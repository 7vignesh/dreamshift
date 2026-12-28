// The screenshot button's area: a layer over the page (the preview's view or the server browser's stage) where the
// person drags a rectangle. A click without a drag takes the whole view; Esc or a right click cancels. The page gets
// none of these clicks. `onDone` gets the rectangle in window coordinates (CSS pixels).
import { useEffect, useRef, useState } from "react";
import { t as tr } from "./i18n.ts";
import { escUsed } from "./typing.ts";

export type Rect = { x: number; y: number; width: number; height: number };

/** The rectangle between two points, kept inside `bound`. */
export function areaOf(a: { x: number; y: number }, b: { x: number; y: number }, bound: Rect): Rect {
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const x0 = clamp(Math.min(a.x, b.x), bound.x, bound.x + bound.width);
  const y0 = clamp(Math.min(a.y, b.y), bound.y, bound.y + bound.height);
  const x1 = clamp(Math.max(a.x, b.x), bound.x, bound.x + bound.width);
  const y1 = clamp(Math.max(a.y, b.y), bound.y, bound.y + bound.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** A drag shorter than this is a click: the whole view. */
export const MIN_DRAG = 4;

export function AreaSelect({ target, onDone, onCancel }: { target: HTMLElement | null; onDone: (r: Rect) => void; onCancel: () => void }) {
  const [box, setBox] = useState<Rect | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const bound = target?.getBoundingClientRect();
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      escUsed(e);
      cancelRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  if (!bound || bound.width < 1 || bound.height < 1) return null;
  const b: Rect = { x: bound.left, y: bound.top, width: bound.width, height: bound.height };
  return (
    <div
      className="area-select"
      style={{ left: b.x, top: b.y, width: b.width, height: b.height }}
      role="application"
      aria-label={tr("Drag over the area for the screenshot · click: the whole view · esc: cancel")}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }}
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.button !== 0) return;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // No capture (a pointer the browser does not track): the drag still works inside the layer.
        }
        start.current = { x: e.clientX, y: e.clientY };
        setBox(null);
      }}
      onPointerMove={(e) => {
        e.stopPropagation();
        if (!start.current) return;
        setBox(areaOf(start.current, { x: e.clientX, y: e.clientY }, b));
      }}
      onPointerUp={(e) => {
        e.stopPropagation();
        const s = start.current;
        start.current = null;
        if (!s) return;
        const r = areaOf(s, { x: e.clientX, y: e.clientY }, b);
        doneRef.current(r.width < MIN_DRAG || r.height < MIN_DRAG ? b : r);
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {box ? (
        <div className="area-select-box" style={{ left: box.x - b.x, top: box.y - b.y, width: box.width, height: box.height }}>
          <span className="area-select-size">
            {Math.round(box.width)} × {Math.round(box.height)}
          </span>
        </div>
      ) : (
        <div className="area-select-hint">{tr("Drag over an area · click for the whole view · esc cancels")}</div>
      )}
    </div>
  );
}
