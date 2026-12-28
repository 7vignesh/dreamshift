import { useEffect, useRef, useState } from "react";
import { I } from "./icons.tsx";
import { useT } from "./i18n.ts";
import { useRetrySrc } from "./mediaretry.ts";
import { IconButton } from "./ui.tsx";
import { iconButtonClass } from "./ui/classes.ts";
import { Button as UiButton } from "./components/ui/button.tsx";
import { Dialog, DialogContent, DialogPortal, DialogTitle } from "./components/ui/dialog.tsx";
import { escUsed } from "./typing.ts";

// The glass face of IconButton (web/ui/parts.tsx), for the download link drawn as a button.
const GLASS = "bg-glass text-on-glass hover:bg-glass-hover hover:text-on-glass aria-pressed:bg-glass-hover aria-pressed:text-on-glass";

/** A file on the server goes through /media; a local preview (blob:, data:) is used as it is. */
export const mediaSrc = (p: string) => (/^(blob|data):/.test(p) ? p : `/media?path=${encodeURIComponent(p)}`);
export const isVideo = (p: string) => /\.(mp4|webm|mov)$/i.test(p);

const MAX = 5;

/** Full-screen view of a message's images and videos over the blurred chat: zoom (wheel, double-click, + / −), drag
 *  to pan while zoomed, ← → or the strip of previews at the bottom between them, Esc or a click on the backdrop
 *  closes. Its keys win over the app's while it is open.
 *  `from`: where the clicked preview sits; the image grows out of it. `names`: shown names when `paths` are local
 *  previews (blob: URLs, the composer's files before they are sent). */
export function Lightbox({ paths, names, start, from, onClose }: { paths: string[]; names?: string[]; start: number; from?: DOMRect | null; onClose: () => void }) {
  const tr = useT();
  const [index, setIndex] = useState(start);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; px: number; py: number; moved: boolean } | null>(null);
  const path = paths[index];
  // The open image tries again when it fails to load (mediaretry.ts).
  const img = useRetrySrc(mediaSrc(path));
  const grown = useRef(false);
  /** The first image grows from the preview to its place (only once, only without reduced motion). */
  const grow = (img: HTMLImageElement) => {
    if (grown.current || !from || index !== start || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    grown.current = true;
    const to = img.getBoundingClientRect();
    if (!to.width || !to.height) return;
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    const s = from.width / to.width;
    img.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${s})` }, { transform: "translate(0, 0) scale(1)" }], { duration: 260, easing: "cubic-bezier(.2, .8, .2, 1)" });
  };
  const many = paths.length > 1;

  const show = (i: number) => {
    setIndex(i);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };
  const go = (d: number) => show((index + d + paths.length) % paths.length);
  const zoomTo = (z: number) => {
    const next = Math.min(MAX, Math.max(1, z));
    setZoom(next);
    if (next === 1) setPan({ x: 0, y: 0 });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      if (e.key === "Escape") (escUsed(e), onClose());
      else if (e.key === "ArrowRight" && many) go(1);
      else if (e.key === "ArrowLeft" && many) go(-1);
      else if (e.key === "+" || e.key === "=") zoomTo(zoom * 1.5);
      else if (e.key === "-") zoomTo(zoom / 1.5);
      else if (e.key === "0") zoomTo(1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const nameOf = (i: number) => names?.[i] ?? paths[i].split("/").pop() ?? paths[i];
  const name = nameOf(index);
  // shadcn's Dialog (Radix): focus stays inside, the app under it is inert. Its keys (Esc too) are this component's own
  // (the window listener above runs first), and a click on the backdrop closes it.
  const keep = (e: Event) => e.preventDefault();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
    <DialogPortal>
    <DialogContent className="lightbox" aria-describedby={undefined} onClick={onClose} onEscapeKeyDown={keep} onPointerDownOutside={keep} onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement).focus({ preventScroll: true }); }}>
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <DialogTitle asChild>
        <span className="lightbox-name" title={names?.[index] ?? path}>
          {name}
          {many && <span className="lightbox-count">{index + 1} / {paths.length}</span>}
        </span>
        </DialogTitle>
        {!isVideo(path) && (
          <>
            <IconButton glass className="lightbox-btn" onClick={() => zoomTo(zoom / 1.5)} tip={tr("Zoom out · −")} label={tr("Zoom out")}>−</IconButton>
            <IconButton glass className="lightbox-btn" onClick={() => zoomTo(1)} tip={tr("Fit · 0")} label={tr("Fit")}>{Math.round(zoom * 100)}%</IconButton>
            <IconButton glass className="lightbox-btn" onClick={() => zoomTo(zoom * 1.5)} tip={tr("Zoom in · +")} label={tr("Zoom in")}>+</IconButton>
          </>
        )}
        <UiButton asChild variant="ghost" size="icon" className={`${iconButtonClass("md", { glass: true }, "lightbox-btn")} ${GLASS}`}>
          <a href={mediaSrc(path)} download={name} data-tip={tr("Download")} aria-label={tr("Download")}>
            <I.download />
          </a>
        </UiButton>
        <IconButton glass className="lightbox-btn" onClick={onClose} tip={tr("Close · esc")} label={tr("Close")}>
          <I.close />
        </IconButton>
      </div>
      {many && (
        <>
          <IconButton glass className="lightbox-nav prev" onClick={(e) => (e.stopPropagation(), go(-1))} tip={tr("Previous · ←")} label={tr("Previous")}>
            <I.back />
          </IconButton>
          <IconButton glass className="lightbox-nav next" onClick={(e) => (e.stopPropagation(), go(1))} tip={tr("Next · →")} label={tr("Next##step")}>
            <I.back />
          </IconButton>
        </>
      )}
      <div
        className="lightbox-stage"
        onWheel={(e) => {
          if (isVideo(path)) return;
          zoomTo(zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
        }}
      >
        {isVideo(path) ? (
          <video key={path} src={mediaSrc(path)} controls autoPlay playsInline onClick={(e) => e.stopPropagation()} />
        ) : (
          <img
            key={path}
            src={img.src}
            onError={img.onError}
            alt={name}
            draggable={false}
            onLoad={(e) => grow(e.currentTarget)}
            className={zoom > 1 ? "zoomed" : ""}
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={() => zoomTo(zoom > 1 ? 1 : 2.5)}
            onPointerDown={(e) => {
              if (zoom === 1) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y, moved: false };
            }}
            onPointerMove={(e) => {
              const d = drag.current;
              if (!d) return;
              d.moved = true;
              setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y });
            }}
            onPointerUp={() => (drag.current = null)}
          />
        )}
      </div>
      {many && (
        <div className="lightbox-strip" onClick={(e) => e.stopPropagation()}>
          {paths.map((p, i) => (
            <button
              type="button"
              key={p}
              className={`lightbox-strip-item${i === index ? " on" : ""}`}
              onClick={() => show(i)}
              aria-label={tr("Show {name}", { name: nameOf(i) })}
              aria-current={i === index}
            >
              {isVideo(p) ? <video src={mediaSrc(p)} preload="metadata" muted playsInline /> : <img src={mediaSrc(p)} alt="" draggable={false} />}
            </button>
          ))}
        </div>
      )}
    </DialogContent>
    </DialogPortal>
    </Dialog>
  );
}
