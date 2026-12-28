// The reply box's folder picker (folderrefs.ts): the task folder's subfolders, then the other folders; a pick puts
// "@<path>/" into the text. Opens from the folder button or an "@" typed at the start of a word.
import { escUsed } from "./typing.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import { I } from "./icons.tsx";
import { useT } from "./i18n.ts";
import { Empty, SkeletonRows } from "./ui.tsx";
import { Input } from "./components/ui/input.tsx";
import { Popover, PopoverAnchor, PopoverContent } from "./components/ui/popover.tsx";
import { folderLabel, homePath, matchFolders } from "./folderrefs.ts";

type Row = { label: string; name: string; where: string; section: string };

export function FolderRefPicker({ base, onPick, onClose }: { base: string; onPick: (label: string) => void; onClose: () => void }) {
  const tr = useT();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [subs, setSubs] = useState<string[] | null>(null);
  // null: still on its way (the folder scan can take a moment); the list shows a shimmer where more will come.
  const [others, setOthers] = useState<string[] | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const spotRef = useRef<HTMLSpanElement>(null);
  // The popover sits on the text box that holds this picker (its parent), a virtual anchor on that box.
  const anchor = useRef({ getBoundingClientRect: () => spotRef.current?.parentElement?.getBoundingClientRect() ?? new DOMRect() });
  const inputRef = useRef<HTMLInputElement>(null);
  // Open on the side of the text box with more room (the reply box sits at the bottom, the new-task box in the
  // middle), and keep the list inside the window.
  const [place, setPlace] = useState<{ up: boolean; max: number } | null>(null);
  useLayoutEffect(() => {
    const host = spotRef.current?.parentElement?.getBoundingClientRect();
    if (!host) return;
    const above = host.top - 14;
    const below = window.innerHeight - host.bottom - 14;
    const up = above >= below;
    inputRef.current?.focus();
    setPlace({ up, max: Math.max(120, Math.min(320, (up ? above : below) - 64)) });
  }, []);
  useEffect(() => {
    let live = true;
    // No folder yet (a new task on Automatic): only the other folders, as full paths.
    if (base) api.subfolders(base).then((r) => live && setSubs(r.folders), () => live && setSubs([]));
    else setSubs([]);
    api.folders().then((f) => live && setOthers(f.map((x) => x.path).filter((p) => p !== base)), () => live && setOthers([]));
    return () => {
      live = false;
    };
  }, [base]);
  const baseName = base.split("/").filter(Boolean).pop() ?? base;
  const rows = useMemo<Row[]>(() => {
    const inside = matchFolders(subs ?? [], q).map((p) => {
      const parts = p.split("/");
      return { label: folderLabel(p), name: parts[parts.length - 1], where: parts.slice(0, -1).join("/"), section: tr("In {folder}", { folder: baseName }) };
    });
    const out = matchFolders((others ?? []).map(homePath), q, 20).map((p) => {
      const parts = p.split("/");
      return { label: folderLabel(p), name: parts[parts.length - 1], where: parts.slice(0, -1).join("/"), section: tr("Other folders") };
    });
    return [...inside, ...out];
  }, [subs, others, q, baseName, tr]);
  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(".pick-row.on")?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const loading = subs === null || others === null;
  let lastSection = "";
  return (
    <Popover open onOpenChange={(o) => !o && onClose()}>
      <span ref={spotRef} hidden />
      <PopoverAnchor virtualRef={anchor} />
      {place && (
      <PopoverContent className="pick folder-pick" side={place.up ? "top" : "bottom"} align="start" sideOffset={6} aria-label={tr("Reference a folder")} onEscapeKeyDown={(e) => e.preventDefault()} onOpenAutoFocus={(e) => (e.preventDefault(), inputRef.current?.focus())}>
        <Input
          bare
          ref={inputRef}
          aria-label={tr("Reference a folder: type to search")}
          autoFocus
          className="pick-search"
          placeholder={tr("Reference a folder: type to search")}
          value={q}
          spellCheck={false}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            // The picker owns its keys: none reaches the app's own keys (Enter there starts a new task or sends).
            e.stopPropagation();
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(rows.length - 1, a + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === "Enter" || e.key === "Tab") {
              const r = rows[active];
              if (!r) return;
              e.preventDefault();
              onPick(r.label);
            } else if (e.key === "Escape") {
              escUsed(e);
              onClose();
            }
          }}
        />
        <div className="pick-list" ref={listRef} style={place ? { maxHeight: place.max } : undefined}>
          {loading && rows.length === 0 && <SkeletonRows rows={4} meta={false} leading="icon" label={tr("Loading folders…")} />}
          {!loading && rows.length === 0 && <Empty>{q ? tr("No folder matches.") : tr("No folders here.")}</Empty>}
          {rows.map((r, i) => {
            const head = r.section !== lastSection ? r.section : null;
            lastSection = r.section;
            return (
              <div key={r.label}>
                {head && <div className="pick-section">{head}</div>}
                <button
                  type="button"
                  className={`pick-row ${i === active ? "on" : ""}`}
                  onMouseEnter={() => setActive(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onPick(r.label)}
                >
                  <I.folder />
                  <span className="pick-name">{r.name}</span>
                  {r.where && <span className="pick-path">{r.where}</span>}
                </button>
              </div>
            );
          })}
          {loading && rows.length > 0 && <SkeletonRows rows={2} meta={false} leading="icon" label={tr("Loading more…")} />}
        </div>
      </PopoverContent>
      )}
    </Popover>
  );
}
