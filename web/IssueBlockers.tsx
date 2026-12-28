// Waits for (docs/todos.md "Waits for"): the "Waits for TAS-9" chip on a to-do's row and card, and the Waits for row
// of its details with the picker. The rules are in web/issues.ts (`blockState`, `waitsFor`, `blockerChoices`), shared with
// the phone apps through web/issues.cases.json.
import { escUsed } from "./typing.ts";
import { useId, useRef, useState } from "react";
import type { Issue } from "./api.ts";
import { I } from "./icons.tsx";
import { Highlight, IconButton } from "./ui.tsx";
import { Input } from "./components/ui/input.tsx";
import { Popover, PopoverAnchor, PopoverContent } from "./components/ui/popover.tsx";
import { menuItem } from "./components/ui/dropdown-menu.tsx";
import { blockState, blockerChoices, canceledBlockers, matches, waitsFor, type Blocking } from "./issues.ts";
import { useT } from "./i18n.ts";

const open = (s: string) => s !== "done" && s !== "canceled";

/** "Waits for TAS-9" while a blocker is open; "TAS-9 won't be done" once none is open and one is Won't do. */
export function WaitChip({ issue: i, by }: { issue: Issue; by: Map<string, Blocking> }) {
  const tr = useT();
  if (!open(i.status) || !i.blockedBy?.length) return null;
  const s = blockState(i, by);
  const agent = !i.agentTask && !!i.agentWhenReady;
  if (s === "waiting") {
    const keys = waitsFor(i, by).join(", ");
    return (
      <span className="is-wait" data-tip={agent ? tr("An agent starts it when {keys} is done", { keys }) : tr("Start it when {keys} is done", { keys })}>
        {agent ? <I.play /> : <I.clock />}
        {tr("Waits for {keys}", { keys })}
      </span>
    );
  }
  if (s === "canceled") {
    const keys = canceledBlockers(i, by).join(", ");
    return (
      <span className="is-wait off" data-tip={tr("It waited for {keys}, which won't be done, so it does not start", { keys })}>
        <I.clock />
        {tr("{keys} won't be done", { keys })}
      </span>
    );
  }
  return null;
}

/** The Waits for row's content: one chip per blocker (× takes it off) and the picker. */
export function BlockedBy({ issue: i, all, by, onChange }: { issue: Issue; all: Issue[]; by: Map<string, Blocking>; onChange: (ids: string[]) => void }) {
  const tr = useT();
  const ids = i.blockedBy ?? [];
  return (
    <>
      {ids.map((id) => {
        const b = by.get(id) as Issue | undefined;
        return (
          <span key={id} className={`is-lbl removable is-blocker ${b && !open(b.status) ? "closed" : ""}`} data-tip={b ? b.text : tr("A to-do you don't see")}>
            <b>{b?.key ?? "…"}</b>
            {b && <span className="is-blocker-text">{b.text}</span>}
            <IconButton size="sm" className="close-x" label={tr("Stop waiting for {key}", { key: b?.key ?? "" })} onClick={() => onChange(ids.filter((x) => x !== id))}>
              <I.close />
            </IconButton>
          </span>
        );
      })}
      <BlockerPick choices={blockerChoices(i, all, by)} onPick={(b) => onChange([...ids, b.id])} />
    </>
  );
}

/** "+ waits for": type to search the open to-dos (key, title, notes; web/search.ts), ↑ ↓ and Enter or a click pick one. Only
 *  to-dos that make no loop show. */
function BlockerPick({ choices, onPick }: { choices: Issue[]; onPick: (i: Issue) => void }) {
  const tr = useT();
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  const [hi, setHi] = useState(0);
  const rows = choices.filter((c) => matches(c, value)).slice(0, 12);
  const field = useRef<HTMLInputElement>(null);
  const listId = useId();
  const listOpen = shown && rows.length > 0;
  const pick = (b: Issue) => {
    onPick(b);
    setValue("");
    setHi(0);
  };
  return (
    <Popover open={listOpen} onOpenChange={(o) => o || setShown(false)}>
      <PopoverAnchor asChild>
        <span className="tag-pick">
          <Input
            ref={field}
            className="is-inline-input small"
            value={value}
            placeholder={tr("+ waits for")}
            role="combobox"
            aria-expanded={listOpen}
            aria-controls={listOpen ? listId : undefined}
            aria-activedescendant={listOpen && rows[hi] ? `${listId}-${hi}` : undefined}
            aria-autocomplete="list"
            aria-label={tr("Add a to-do it waits for")}
            data-tip={tr("Add a to-do it waits for")}
            onFocus={() => setShown(true)}
            onBlur={() => setShown(false)}
            onChange={(e) => (setValue(e.target.value), setHi(0), setShown(true))}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") (e.preventDefault(), setHi((h) => Math.min(rows.length - 1, h + 1)));
              else if (e.key === "ArrowUp") (e.preventDefault(), setHi((h) => Math.max(0, h - 1)));
              else if (e.key === "Enter") (e.preventDefault(), rows[hi] && pick(rows[hi]));
              else if (e.key === "Escape") { escUsed(e); setValue(""); (e.target as HTMLInputElement).blur(); }
            }}
          />
        </span>
      </PopoverAnchor>
      <PopoverContent className="tag-pick-list is-blocker-list" role="listbox" id={listId} aria-label={tr("To-dos it can wait for")} onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()} onInteractOutside={(e) => e.target === field.current && e.preventDefault()}>
        {rows.map((r, k) => (
          <div key={r.id} id={`${listId}-${k}`} role="option" aria-selected={k === hi} className={menuItem} data-highlighted={k === hi ? "" : undefined} onMouseEnter={() => setHi(k)} onMouseDown={(e) => (e.preventDefault(), pick(r))}>
            <b className="is-blocker-key">{r.key}</b>
            <Highlight text={r.text} query={value} />
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
