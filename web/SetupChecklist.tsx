// The setup checklist: the coded setup items (server/setupitems.ts) with their states, on the right of the setup
// session (SetupRail, in the details panel's column). The sidebar entry, ⇧S and ⌘K open that session. Each item opens
// to its manual path (the Settings section that does it, and short steps), I did it, Later and No; the setup agent
// in the session ticks items with the API, so the list updates live (WebSocket + a short poll).
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type SetupAction, type SetupChecklist as Checklist, type SetupItemView } from "./api.ts";
import { StarTick } from "./StarPrompt.tsx";
import { I } from "./icons.tsx";
import { Button, Dialog, IconButton, Progress, Skeleton, SkeletonRows, StatusMark } from "./ui.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./components/ui/collapsible.tsx";
import { SETUP_ITEMS_EVENT, cuaFailedLine, forDevice, progress, progressLine, railGroups, stateLine, withBrowser } from "./setupItems.ts";
import { clientOs } from "./device.ts";
import { useT } from "./i18n.ts";

const permission = () => (typeof Notification === "undefined" ? null : Notification.permission);

/** The checklist, kept fresh: on the server's "setup-items" message, and every `pollMs`. */
export function useSetupChecklist(pollMs: number): [Checklist | null, (c: Checklist) => void, () => void] {
  const [data, setDataRaw] = useState<Checklist | null>(null);
  const seqRef = useRef(0);
  const inFlight = useRef(false);
  // Any direct update (e.g. clicking Later / No / I did it) advances the sequence so an earlier poll cannot revert it.
  const setData = useCallback((c: Checklist) => {
    seqRef.current++;
    setDataRaw(c);
  }, []);
  const fetchItems = useCallback((force: boolean) => {
    if (!force && inFlight.current) return;
    const seq = ++seqRef.current;
    inFlight.current = true;
    api
      .setupItems()
      .then((c) => {
        if (seq === seqRef.current) setDataRaw(c);
      })
      .catch(() => {})
      .finally(() => {
        if (seq === seqRef.current) inFlight.current = false;
      });
  }, []);
  const load = useCallback(() => fetchItems(true), [fetchItems]);
  useEffect(() => {
    fetchItems(true);
    const t = setInterval(() => fetchItems(false), pollMs);
    window.addEventListener(SETUP_ITEMS_EVENT, load);
    return () => {
      clearInterval(t);
      window.removeEventListener(SETUP_ITEMS_EVENT, load);
    };
  }, [fetchItems, load, pollMs]);
  // Notifications allowed here: tell the server once, so the setup agent (which reads GET /api/setup-items, not this
  // browser) no longer names it as open, e.g. on its done card's "Set up the rest".
  const notifyOpen = !!data?.items.some((i) => i.id === "notify" && (i.state === "todo" || i.state === "skipped"));
  const toldNotify = useRef(false);
  useEffect(() => {
    if (!notifyOpen || toldNotify.current || permission() !== "granted") return;
    toldNotify.current = true;
    api.setupItem("notify", "done").then(setData).catch(() => {});
  }, [notifyOpen]);
  const items = data ? forDevice(withBrowser(data.items, permission()), clientOs()) : [];
  return [data ? { ...data, items } : null, setData, load];
}

function Mark({ i }: { i: SetupItemView }) {
  const tr = useT();
  // One look for every done item, whoever ticked it: the line under the item says who did it.
  if (i.state === "running") return <StatusMark state="working" label={tr("Running in background")} />;
  return <StatusMark state={i.state === "done" ? "done" : i.state === "skipped" ? "skipped" : i.state === "declined" ? "canceled" : "todo"} />;
}

/**
 * The checklist next to the setup task (in the details panel's place): what the setup agent did and what is still
 * open, ticking live. Open items on top; done, later and not wanted ones below a divider, as their own list
 * (`railGroups`). Later and No leave an item out (the agent reads the list again before each item); an open item
 * shows its manual path.
 */
/** How far the setup is, as a small ring (the setup chat's top bar button, SetupButton in Chat.tsx). */
export function SetupRing({ done, total, size = 16 }: { done: number; total: number; size?: number }) {
  const r = size / 2 - 2;
  const c = 2 * Math.PI * r;
  const part = total ? Math.min(1, done / total) : 0;
  return (
    <svg /* design-lint: allow a drawn progress ring (its arc is data), not an icon */ className="setup-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} className="setup-ring-track" />
      <circle cx={size / 2} cy={size / 2} r={r} className="setup-ring-done" strokeDasharray={`${c * part} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
    </svg>
  );
}

export function SetupRail({ onOpenSection, onTerminal, flash, onHide, sheet = false }: {
  /** Opens a Settings section; false when this app has no such section (then the steps stay the manual path). */
  onOpenSection: (id: string) => boolean;
  /** Starts an item's sign-in in a terminal of the app (`manual.terminal`). */
  onTerminal: (what: "github", star: boolean) => void;
  flash: (text: string) => void;
  /** Hides the checklist (its X, ⇧S): the setup chat's top bar then shows SetupButton to bring it back. */
  onHide: () => void;
  /** The narrow layout (phone width): the checklist as a sheet over the chat instead of a column. */
  sheet?: boolean;
}) {
  const tr = useT();
  const [data, setData] = useSetupChecklist(4000);
  const [open, setOpen] = useState<string | null>(null);
  const [star, setStar] = useState(true);
  const items = (data?.items ?? []).filter((i) => i.state !== "na");
  const p = progress(items);
  const groups = railGroups(items);
  const act = (i: SetupItemView, action: SetupAction) =>
    api
      .setupItem(i.id, action)
      .then(setData)
      .catch((e) => flash(String((e as Error).message ?? e)));
  const row = (i: SetupItemView) => {
    const shown = open === i.id;
    return (
      <Collapsible key={i.id} asChild open={shown} onOpenChange={(o) => setOpen(o ? i.id : null)}>
        <li className={`sr-item st-${i.state}${shown ? " open" : ""}`}>
          <div className="sr-row">
            <CollapsibleTrigger className="sr-head">
              <span className="sc-sm">
                <Mark i={i} />
              </span>
              <b>{tr(i.title)}</b>
              {i.optional && i.state === "todo" && <span className={`sr-opt ${i.recommended ? "rec" : ""}`}>{i.recommended ? tr("recommended") : tr("optional")}</span>}
              {i.state === "running" && <span className="sr-opt">{tr("running")}</span>}
              {i.state === "skipped" && <span className="sr-opt">{tr("later")}</span>}
              {i.state === "declined" && <span className="sr-opt">{tr("not wanted")}</span>}
            </CollapsibleTrigger>
            {i.state === "todo" ? (
              <span className="sr-quick">
                <Button size="sm" onClick={() => void act(i, "skip")} tip={tr("Later: skip for now")}>
                  {tr("Later")}
                </Button>
                <Button size="sm" onClick={() => void act(i, "decline")} tip={tr("No: I don't need it")}>
                  {tr("No")}
                </Button>
              </span>
            ) : (
              (i.state === "skipped" || i.state === "declined") && (
                <span className="sr-quick">
                  <Button size="sm" onClick={() => void act(i, "unskip")} tip={tr("Put it back on the list")}>
                    {tr("Undo")}
                  </Button>
                </span>
              )
            )}
          </div>
          <CollapsibleContent className="sr-more">
            <p>{tr(i.about)}</p>
            {i.state !== "todo" && <p className={i.by === "agent" ? "agent" : ""}>{stateLine(i)}</p>}
            {i.state === "todo" && (
              <>
                {i.retryAt && i.detail && <p role="status">{cuaFailedLine(i.detail, i.retryAt)}</p>}
                {i.manual.steps.length > 0 && (
                  <ol className="sc-steps">
                    {i.manual.steps.map((st) => (
                      <li key={st}>{tr(st)}</li>
                    ))}
                  </ol>
                )}
                <div className="sc-actions">
                  {i.manual.terminal && (
                    <Button variant="primary" size="sm" onClick={() => {
                        // The sheet gives way to the terminal (and to a Settings page below) on a phone-width window.
                        if (sheet) onHide();
                        onTerminal(i.manual.terminal as "github", star);
                      }}>
                      {tr(i.manual.label)}
                    </Button>
                  )}
                  {i.manual.terminal === "github" && <StarTick on={star} onChange={setStar} />}
                  {i.manual.open && !i.manual.terminal && (
                    // An item without steps (the phone app) is walked through on the page its button opens: the main action.
                    <Button
                      size="sm"
                      variant={i.manual.steps.length ? undefined : "primary"}
                      tip={i.manual.open === "add-phone" ? tr("Opens Settings › Environments › Add phone: get the app, then scan the code") : undefined}
                      onClick={() => {
                        if (onOpenSection(i.manual.open!)) return sheet && onHide();
                        flash(i.manual.steps.length ? tr("{title}: follow the steps above.", { title: tr(i.title) }) : tr("{title}: ask the agent in this chat.", { title: tr(i.title) }));
                      }}
                    >
                      {tr(i.manual.label)}
                    </Button>
                  )}
                  <Button size="sm" onClick={() => void act(i, "done")} tip={tr("Mark it done")}>
                    {tr("I did it")}
                  </Button>
                </div>
              </>
            )}
            {i.state === "done" && i.by !== "detected" && (
              <div className="sc-actions">
                <Button variant="ghost" size="sm" onClick={() => void act(i, "undone")} tip={tr("Back to To do")}>
                  {tr("Not done")}
                </Button>
              </div>
            )}
          </CollapsibleContent>
        </li>
      </Collapsible>
    );
  };
  const rail = (
    <aside className={`panel setup-rail${sheet ? " setup-rail-sheet" : ""}`} aria-label={tr("Setup checklist")}>
      <div>
        <h3>
          {tr("Setup")}
          <span className="sr-info" data-tip={tr("The agent goes through these with you, one by one. Click an item for more.")}>
            <I.info />
          </span>
          <IconButton size="sm" className="sr-hide" label={tr("Hide setup checklist")} tip={tr("Hide setup checklist · ⇧S")} onClick={onHide}>
            <I.close />
          </IconButton>
        </h3>
        <div className="sc-count">
          {/* No "0 of 0 done" before the checklist is known: the count shimmers with the list below. */}
          {data === null ? <Skeleton className="sk-meta sk-w-3" /> : progressLine(p)}
        </div>
        <Progress className="sc-bar" tone="ok" size="sm" value={p.total ? (100 * p.done) / p.total : 0} label={tr("Setup progress")} />
      </div>
      {data === null ? (
        <SkeletonRows variant="settings" rows={5} meta={false} leading="check" trailing="button" label={tr("Loading…")} />
      ) : (
        <>
          <ul className="sr-list td-enter">{groups.open.map(row)}</ul>
          {groups.finished.length > 0 && (
            <>
              {groups.open.length > 0 && <hr className="sr-divider" />}
              <ul className="sr-list sr-finished td-enter" aria-label={tr("Done or skipped")}>
                {groups.finished.map(row)}
              </ul>
            </>
          )}
        </>
      )}
    </aside>
  );
  return sheet ? (
    <Dialog className="setup-sheet bento-sheet" aria-label={tr("Setup checklist")} onClose={onHide}>
      {rail}
    </Dialog>
  ) : rail;
}
