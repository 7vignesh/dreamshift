// The Repeat picker (web/repeat.ts has the rules): New task's Repeat chip (⇧⌘E) and the Scheduled page's Edit
// schedule (S) use it. A small popover: how often (↑/↓ or 1-6), then the time, the weekday or the day of the month,
// or a cron of the person's own. ↵ or Done takes it, esc closes.
import { escUsed } from "./typing.ts";
import { ariaKeys } from "./keys.ts";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { I } from "./icons.tsx";
import { Button, Select, Kbd } from "./ui.tsx";
import { Input } from "./components/ui/input.tsx";
import { Label } from "./components/ui/label.tsx";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./components/ui/popover.tsx";
import { TimePick } from "./DatePick.tsx";
import { useT } from "./i18n.ts";
import { KIND_LABEL, WEEKDAYS, cronProblem, repeatWords, toCron, type Repeat, type RepeatKind } from "./repeat.ts";

/** A picker of New task or the Scheduled page (Repeat, folder, place, model) in shadcn's Popover: `trigger` is its
 *  button (it opens and closes it), `frame` a box to open at instead of the button (the composer). The picker inside
 *  keeps its own keys and focus; Radix closes it on Esc or a click outside. `returnFocus` false: the caller puts the
 *  focus back itself (New task: into the text). */
/** `below`: always open under the trigger (New task's pickers), never flipped above it when the space below is short;
 *  the content then gets shorter and scrolls (its max height is the space below, --radix-popover-content-available-height). */
export function PickPopover({ open, onOpenChange, trigger, frame, label, align = "start", className = "", returnFocus = true, below = false, children }: { open: boolean; onOpenChange: (open: boolean) => void; trigger: ReactNode; frame?: { current: { getBoundingClientRect: () => DOMRect } }; label: string; align?: "start" | "center" | "end"; className?: string; returnFocus?: boolean; below?: boolean; children: ReactNode }) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {frame && <PopoverAnchor virtualRef={frame} />}
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent side="bottom" align={align} sideOffset={6} avoidCollisions={!below} className={`pick-pop ${className}`} aria-label={label} onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={returnFocus ? undefined : (e) => e.preventDefault()}>
        {children}
      </PopoverContent>
    </Popover>
  );
}

const KINDS: RepeatKind[] = ["off", "day", "weekday", "week", "month", "cron"];

export function RepeatPicker({ value, onDone, onClose, edit = false, className = "" }: { value: Repeat; onDone: (r: Repeat) => void; onClose: () => void; /** Edit schedule: no Off (Pause or Delete do that) */ edit?: boolean; className?: string }) {
  const tr = useT();
  const kinds = edit ? KINDS.filter((k) => k !== "off") : KINDS;
  const [r, setR] = useState<Repeat>(value.kind === "off" && edit ? { ...value, kind: "weekday" } : value);
  const listRef = useRef<HTMLDivElement>(null);
  const cronId = useId();
  const problem = r.kind === "cron" ? cronProblem(r.cron) : r.kind !== "off" && !toCron(r) ? "Pick a time." : null;
  const done = () => {
    if (!problem) onDone(r);
  };
  const set = (p: Partial<Repeat>) => setR((x) => ({ ...x, ...p }));
  useEffect(() => {
    listRef.current?.querySelector<HTMLButtonElement>(".pick-row.on")?.focus();
  }, []);
  return (
    // Its frame is a PickPopover (the caller's): this is the content, with the keys of the list.
    <div
      className={`rp ${className}`}
      onKeyDown={(e) => {
        // An open dropdown (ui.tsx Select, in a portal: outside this list's DOM) or its focused trigger handles its
        // own keys. (inOverlay() does not fit here: the picker itself sits in a Popover.)
        const t = e.target as Element;
        if (!e.currentTarget.contains(t) || (t.closest?.("[role=combobox]") && ["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key))) return void e.stopPropagation();
        const typing = e.target instanceof HTMLInputElement;
        if (e.key === "Escape") {
          escUsed(e);
          onClose();
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          done();
        } else if (!typing && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          e.stopPropagation();
          const i = Math.max(0, kinds.indexOf(r.kind) + (e.key === "ArrowDown" ? 1 : -1));
          const k = kinds[Math.min(kinds.length - 1, i)];
          set({ kind: k });
          requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-kind="${k}"]`)?.focus());
        } else if (!typing && /^[1-6]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
          const k = kinds[Number(e.key) - 1];
          if (!k) return;
          e.preventDefault();
          e.stopPropagation();
          set({ kind: k });
          requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-kind="${k}"]`)?.focus());
        } else e.stopPropagation();
      }}
    >
      <div className="pick-list rp-kinds" ref={listRef} role="radiogroup">
        {kinds.map((k, i) => (
          <button key={k} type="button" role="radio" aria-checked={r.kind === k} data-kind={k} className={`pick-row ${r.kind === k ? "on" : ""}`} onClick={() => set({ kind: k })} aria-keyshortcuts={ariaKeys(i + 1)}>
            {k === "off" ? <I.close /> : k === "cron" ? <I.terminal /> : <I.repeat />}
            <span className="pick-name">{tr(KIND_LABEL[k])}</span>
            <Kbd hint className="rp-key">{i + 1}</Kbd>
            {r.kind === k && (
              <span className="pick-check">
                <I.check />
              </span>
            )}
          </button>
        ))}
      </div>
      {r.kind !== "off" && (
        <div className="rp-when">
          {r.kind === "cron" ? (
            <div className="rp-field rp-wide">
              <Label htmlFor={cronId}>{tr("Cron, local time")}</Label>
              <Input id={cronId} className="plain mono" value={r.cron} spellCheck={false} placeholder="0 9 * * 1-5" onChange={(e) => set({ cron: e.target.value })} />
            </div>
          ) : (
            <>
              {r.kind === "week" && (
                <div className="rp-field">
                  <span>{tr("Day")}</span>
                  <Select value={String(r.weekday)} options={[1, 2, 3, 4, 5, 6, 0].map((d) => ({ value: String(d), label: tr(WEEKDAYS[d]) }))} onChange={(v) => set({ weekday: Number(v) })} ariaLabel={tr("Day")} />
                </div>
              )}
              {r.kind === "month" && (
                <div className="rp-field">
                  <span>{tr("Day of the month")}</span>
                  <Select value={String(r.date)} options={Array.from({ length: 28 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))} onChange={(v) => set({ date: Number(v) })} ariaLabel={tr("Day of the month")} />
                </div>
              )}
              <div className="rp-field">
                <span>{tr("Time")}</span>
                <TimePick value={r.time} empty="9:00" onChange={(v) => set({ time: v || "09:00" })} ariaLabel={tr("Time")} />
              </div>
            </>
          )}
        </div>
      )}
      <div className="rp-foot">
        <span className={`rp-sum ${problem ? "bad" : ""}`}>{problem ? tr(problem) : r.kind === "off" ? tr("Runs once, now") : edit ? repeatWords(r, tr) : `${repeatWords(r, tr)} · ${tr("first run now")}`}</span>
        <Button variant="primary" size="sm" disabled={!!problem} onClick={done} tip="↵">
          {tr("Done")}
        </Button>
      </div>
    </div>
  );
}
