// One sidebar row (the main list, the Bots view and the folded sections: Later, Scheduled, Archived). A memo component:
// it draws again only when one of its props changed. The task comes from web/taskstore.ts, where a task that did not
// change keeps its object, everything else the row shows is a plain value, and what it does goes through one `on`
// object that stays the same for the app's whole life (App.tsx `rowOn`). So a live update of chat A draws A's row and
// no other (desktop-smooth.md, "Task list and sidebar rows"; scripts/render-count.mjs counts it).
import { Fragment, memo, useEffect, useState, type DragEvent, type MouseEvent } from "react";
import { nowLine, type Task } from "./api.ts";
import { agoShort, dayMonth } from "./ago.ts";
import { expression } from "./botface.ts";
import { BotFace, followBotPointer, startBotRowHover, stopBotRowHover, type BotAlert } from "./BotFace.tsx";
import { I } from "./icons.tsx";
import { serverText, t as tr, uiLocale, useT, whenAt } from "./i18n.ts";
import { Badge as InboxBadge } from "./InboxPage.tsx";
import { splitIssueKey } from "./issuekey.ts";
import { ariaKeys } from "./keys.ts";
import { duration } from "./md.tsx";
import { nextRunText } from "./Panel.tsx";
import { isPinned, PINNED_HEAD, REST_HEAD } from "./pins.ts";
import { isPriority, priorityLeft } from "./priority.ts";
import { nextRunOf, ROW_WORD_TEXT, rowKind, rowMark, rowMarkText, rowWord } from "./rowstatus.ts";
import { jumpLabel } from "./sidejump.ts";
import { NO_FOLDER } from "./sidesort.ts";
import { OFFER_HEAD, offeredToMe } from "./takeover.ts";
import { isMine, myId, personName, showRowOwner, useMe, type Who } from "./team.ts";
import { Avatar } from "./Team.tsx";
import { Highlight, Kbd, StatusMark } from "./ui.tsx";
import { boldRow } from "./unread.ts";
import { needsYou, viewOf, type View } from "./view.ts";
import { whenText } from "./when.ts";

/** The head above the first Working task in the one Active tab. */
export const WORKING_HEAD = "\u0000working";

/** The pin owner of this device's person (pins.ts). */
const pinWho = () => myId() ?? "";

/** An Ended Bot: archived, and no schedule keeps it. */
export const isEndedBot = (t: Task) => !!t.bot && t.status === "archived" && !t.workflow?.jobs.length;

/** Draft: how long until a time, in one short unit (45m, 5h, 4d, 3w). */
const shortIn = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  return d < 7 ? `${d}d` : `${Math.round(d / 7)}w`;
};

/** A Scheduled row's next run, short: "in 25 min", "14:30" today, "Tue 09:00" this week, else "Dec 22". */
function runAtShort(at: number, now: number) {
  const left = at - now;
  if (left <= 60_000) return tr("now");
  if (left < 3600_000) return tr("in {n} min", { n: Math.floor(left / 60_000) });
  const d = new Date(at);
  const time = d.toLocaleTimeString(uiLocale() ?? [], { hour: "2-digit", minute: "2-digit", hour12: false });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  if (left < 6 * 86400_000) return `${d.toLocaleDateString(uiLocale() ?? [], { weekday: "short" })} ${time}`;
  // Another year's run names its year: a yearly job's next run is "17 Dec 2027", never "17 Dec" (yesterday).
  return dayMonth(at, now);
}

/** How long a working task's turn has run (like T3 Code's timer): ticks once a second, only on rows that work. */
function RowTimer({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [since]);
  return <span className="srow-run" title={tr("Working for this long")}>{duration(Math.max(0, now - since))}</span>;
}

/** A sidebar row's status line under the title (the rule is web/rowstatus.ts, shared with the phone apps). */
function rowStatus(t: Task, v: View, run: number | null | undefined): string {
  const word = rowWord(t, v, needsYou(t), !!run);
  if (word === "now") return nowLine(t)?.text ?? tr("Working");
  if (word === "back") return tr("Back {when}", { when: whenAt(t.remindAt!) });
  if (word === "nextRun") return tr("Next run {when}", { when: whenAt(run!) });
  return word ? tr(ROW_WORD_TEXT[word]) : "";
}

type Job = NonNullable<Task["workflow"]>["jobs"][number];

/** What a row does. App.tsx makes it once; each call runs the app's newest code (a ref), so it never changes. */
export type RowActions = {
  /** A click on the row: opens its chat. */
  open: (t: Task) => void;
  /** The row's menu (right click, ⋯). */
  menu: (taskId: string, x: number, y: number) => void;
  archive: (t: Task) => void;
  /** Later (H) on the row: the remind picker for it. */
  remind: (t: Task) => void;
  /** A folder head a dragged chat is over (null: none). */
  dropOnHead: (head: string | null) => void;
  /** A chat dropped on a folder head (null: no folder). */
  moveChat: (id: string, folder: string | null) => void;
  botDragStart: (id: string) => void;
  botDragEnd: () => void;
  /** Where a dragged Bot would go: before or after this row (null: off this row). */
  botDropOver: (id: string, pos: "before" | "after" | null) => void;
  reorderBot: (dragId: string, targetId: string, pos: "before" | "after", project: string) => void;
  /** A Scheduled row's hover actions. */
  runJob: (t: Task, j: Job) => void;
  pauseJob: (t: Task, j: Job) => void;
  /** First click arms, the second deletes. */
  deleteJob: (t: Task, j: Job, armed: boolean) => void;
};

export type TaskRowProps = {
  t: Task;
  /** The group head above this row (pinned, Working, a folder …), or none. */
  head: string | null;
  /** A row of a folded section (Later, Scheduled, Archived …): the section's actions. */
  drawer: boolean;
  drawerId?: string;
  /** The Bots view: the folder (project) this Bot row is in. */
  botProject?: string;
  /** The row of the chat that is open (bold "sel"). */
  current: boolean;
  /** The row's task is the selected one (also while a page shows over it: unread stays off). */
  selected: boolean;
  /** A dragged chat is over this row's folder head. */
  headDrop: boolean;
  /** A dragged Bot would land before or after this row. */
  botDrop: "before" | "after" | null;
  /** ⌘1–⌘9 on this row. */
  jumpN?: number;
  /** The armed delete of this row's schedule ("<task>:<job>"), or null. */
  armed: string | null;
  /** The source of an Inbox session's message (its channel badge). */
  inbox?: { channel: string; connector?: string; account?: string };
  /** How many side chats the row stands for. */
  sides: number;
  now: number;
  mp: boolean;
  botsMode: boolean;
  /** The list's tab, and whether Working is a tab of its own: a row that left the tab fades ("moved"). */
  listTab: View;
  workingTab: boolean;
  folderSort: boolean;
  query: string;
  who: Who;
  /** Some row has a turn timer: Bot rows keep its column (App.tsx gives it to Bot rows only, so it draws no other row). */
  anyTimerRow: boolean;
  /** ⌘ held: the rows show their jump keys. */
  modHold: boolean;
  on: RowActions;
};

const dropPos = (e: DragEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientY < r.top + r.height / 2 ? ("before" as const) : ("after" as const);
};

export const TaskRow = memo(function TaskRow(p: TaskRowProps) {
  const tr = useT();
  // Owner names and "mine" come from team.ts: draw again when they change.
  useMe();
  const { t, head, drawer, drawerId, botProject, now, mp, botsMode, on } = p;
  const v = viewOf(t, now);
  const mark = rowMark(t, v, needsYou(t));
  const markText = tr(rowMarkText(t, mark));
  const run = nextRunOf(t);
  const theirs = mp && !isMine(t);
  const shown = splitIssueKey(serverText(t.title));
  const face = t.bot?.face?.trim();
  // A Bot's row always carries the Bot's name (its tasks' own titles change with each wake-up).
  const title = t.bot?.name?.trim() || (face && shown.title.startsWith(face) ? shown.title.slice(face.length).trim() : shown.title);
  const botDrag = !drawer && botsMode && !!t.bot && !t.channel && !isEndedBot(t);
  // An Ended Bot drags out of its drawer onto a folder or a Bot: that restores it there.
  const endedDrag = drawerId === "archived-bots" && !!t.bot && !t.channel && isEndedBot(t);
  const rowDrop = botDrag && p.botDrop ? ` drop-${p.botDrop}` : "";
  const jumpN = p.jumpN;
  const offered = offeredToMe(t, myId());
  const prio = isPriority(t, now);
  const prioLeft = prio ? priorityLeft(t, now) : null;
  const moreMenu = (e: MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    on.menu(t.id, r.left, r.bottom + 2);
  };
  return (
    <Fragment>
      {head === OFFER_HEAD && <div className="side-group side-offer"><I.handover />{tr("Waiting for you to take over")}</div>}
      {head && (head === PINNED_HEAD || head === REST_HEAD || head === WORKING_HEAD) && <div className="side-group">{tr(head === PINNED_HEAD ? "Pinned" : head === WORKING_HEAD ? "Working" : "Chats")}</div>}
      {head && head !== OFFER_HEAD && head !== PINNED_HEAD && head !== REST_HEAD && head !== WORKING_HEAD && (
        <div
          className={`side-group ${p.headDrop ? "drop" : ""}`}
          onDragOver={p.folderSort ? (e) => (e.preventDefault(), on.dropOnHead(head)) : undefined}
          onDragLeave={p.folderSort ? () => on.dropOnHead(null) : undefined}
          onDrop={
            p.folderSort
              ? (e) => {
                  e.preventDefault();
                  on.dropOnHead(null);
                  const id = e.dataTransfer.getData("text/x-taskdesk-task");
                  if (id) on.moveChat(id, head === NO_FOLDER ? null : head);
                }
              : undefined
          }
        >
          {head}
        </div>
      )}
      <button
        type="button"
        draggable={botDrag || endedDrag || p.folderSort || undefined}
        onDragStart={
          botDrag || endedDrag
            ? (e) => {
                e.dataTransfer.setData("text/x-taskdesk-bot", t.id);
                e.dataTransfer.effectAllowed = "move";
                on.botDragStart(t.id);
              }
            : p.folderSort
              ? (e) => e.dataTransfer.setData("text/x-taskdesk-task", t.id)
              : undefined
        }
        onDragEnd={botDrag || endedDrag ? () => on.botDragEnd() : undefined}
        onDragOver={
          botDrag
            ? (e) => {
                if (!e.dataTransfer.types.includes("text/x-taskdesk-bot")) return;
                e.preventDefault();
                on.botDropOver(t.id, dropPos(e));
              }
            : undefined
        }
        onDragLeave={botDrag ? () => on.botDropOver(t.id, null) : undefined}
        onDrop={
          botDrag
            ? (e) => {
                const id = e.dataTransfer.getData("text/x-taskdesk-bot");
                if (!id) return;
                e.preventDefault();
                on.reorderBot(id, t.id, dropPos(e), botProject ?? NO_FOLDER);
              }
            : undefined
        }
        onContextMenu={(e) => {
          e.preventDefault();
          on.menu(t.id, e.clientX, e.clientY);
        }}
        onPointerEnter={t.bot ? startBotRowHover : undefined}
        onPointerMove={t.bot ? followBotPointer : undefined}
        onPointerLeave={t.bot ? stopBotRowHover : undefined}
        onPointerCancel={t.bot ? stopBotRowHover : undefined}
        className={`srow ${boldRow(t, pinWho(), p.selected) ? "unread" : ""} ${t.bot ? "bot" : ""} ${prio ? "prio" : ""} ${offered ? "offer" : ""} ${p.current ? "sel" : ""} ${!drawer && !botsMode && v !== p.listTab && !(p.listTab === "input" && v === "working" && !p.workingTab) && !isPinned(t, pinWho()) ? "moved" : ""}${rowDrop}`}
        aria-current={p.current ? "true" : undefined}
        aria-keyshortcuts={jumpN ? ariaKeys(`⌘${jumpN}`) : undefined}
        data-k={rowKind(t, v, needsYou(t))}
        title={`${theirs ? personName(t.owner) + " · " : ""}${rowStatus(t, v, run) || tr("Done")}`}
        onClick={() => on.open(t)}
      >
        {t.bot ? (
          <span className="srow-face" aria-hidden="true">
            <BotFace
              state={expression(t)}
              alert={(mark === "question" || mark === "error" || mark === "limit" || mark === "passkey" ? mark : null) as BotAlert}
              face={face || "🤖"}
              size={28}
              rowHover
            />
          </span>
        ) : offered ? <span className="srow-offer-mark" aria-hidden="true"><I.handover /></span> : <StatusMark className="row-mark" state={mark} label={markText} title={markText} />}
        <span className="srow-text">
          <span className="srow-title fade-text">
            {prio && (
              <span className="srow-prio" title={prioLeft ? tr("Priority, {time} left · ⇧X to change", { time: prioLeft }) : tr("Priority · ⇧X to change")} aria-label={tr("Priority")}>
                <I.zap />
              </span>
            )}
            <Highlight text={title} query={p.query} />
            {prioLeft && <span className="srow-prio-left">{prioLeft}</span>}
          </span>
          {(() => {
            // Every row has a second line: one status word (web/rowstatus.ts), never empty. The coloured dot sits left of both lines.
            const st = offered ? tr("From {name} · take it over?", { name: personName(t.ownerOffer?.from) }) : rowStatus(t, v, run) || tr("Done");
            return (
              <span className={`srow-st ${offered ? "srow-st-offer" : ""}`} title={st}>
                {theirs && !offered && <span className="srow-owner">{personName(t.owner)} · </span>}
                <span className="srow-st-text">{st}</span>
              </span>
            );
          })()}
        </span>
        {showRowOwner(t, p.who, botsMode) && (
          <span className="srow-col srow-own">
            <Avatar person={t.owner!} size={18} title={theirs ? personName(t.owner) : tr("You")} />
          </span>
        )}
        {((t.bot && p.anyTimerRow) || (t.busy && t.turnStartedAt && !t.placeWait)) && <span className="srow-col srow-tm">{t.busy && t.turnStartedAt && !t.placeWait && <RowTimer since={t.turnStartedAt} />}</span>}
        {t.channel === "inbox" && p.inbox && (
          <span className="srow-col srow-chan">
            <InboxBadge channel={p.inbox.channel} connector={p.inbox.connector} account={p.inbox.account} small />
          </span>
        )}
        {p.sides > 0 && <span className="srow-sides" title={tr("{n} chats: open one with ⇧← / ⇧→", { n: p.sides + 1 })}>{tr("{n} chats", { n: p.sides + 1 })}</span>}
        {drawer && v === "reminders" && t.remindAt && (
          // Draft: a Later row shows when it comes back; a click changes the time (the remind picker, H).
          <span
            role="button"
            tabIndex={-1}
            className="srow-when"
            data-tip={`${tr("Back {when}", { when: whenText(t.remindAt, now, tr) })} · ${tr("Click to change")} · H`}
            onClick={(e) => {
              e.stopPropagation();
              on.remind(t);
            }}
          >
            <I.clock />
            {shortIn(t.remindAt - now)}
          </span>
        )}
        {drawer && drawerId === "workflows" && run !== null && Number.isFinite(run) && (
          // A Scheduled row shows when it runs next (the soonest of its jobs).
          <span className="srow-when srow-when-run" data-tip={tr("Next run {when}", { when: nextRunText(run!, now) })}>
            <I.clock />
            {runAtShort(run!, now)}
          </span>
        )}
        {t.status === "archived" && <span className="srow-col srow-tm"><span className="srow-run" title={tr("Archived")}>{agoShort(t.archivedAt ?? t.updatedAt, now)}</span></span>}
        {((!t.bot && t.status === "archived") || isEndedBot(t)) && !t.channel && !(drawer && !t.bot && t.workflow?.jobs.length) && (
          // Archived chat or Ended Bot row: Restore / Unarchive + More on hover.
          <span className="srow-acts">
            <span
              role="button"
              tabIndex={-1}
              className="srow-pin"
              aria-label={t.bot ? tr("Restore Bot") : tr("Unarchive")}
              data-tip={t.bot ? tr("Restore Bot") : `${tr("Unarchive")} · E`}
              onClick={(e) => {
                e.stopPropagation();
                on.archive(t);
              }}
            >
              <I.reply />
            </span>
            {t.bot && (
              <span role="button" tabIndex={-1} className="srow-pin srow-more" aria-label={tr("More")} data-tip={tr("More")} onClick={moreMenu}>
                <I.more />
              </span>
            )}
          </span>
        )}
        {botsMode && t.bot && !isEndedBot(t) && !t.channel && (
          <span className="srow-acts">
            <span role="button" tabIndex={-1} className="srow-pin srow-more" aria-label={tr("More")} data-tip={tr("More")} onClick={moreMenu}>
              <I.more />
            </span>
          </span>
        )}
        {drawer && !t.bot && !!t.workflow?.jobs.length && (() => {
          // Draft: a Scheduled row has the Scheduled page's actions on hover: run now, pause/resume, delete (twice).
          const j = t.workflow!.jobs[0];
          const armed = p.armed === `${t.id}:${j.id}`;
          return (
            <span className={`srow-acts${armed ? " armed" : ""}`}>
              <span role="button" tabIndex={-1} className="srow-pin" aria-label={tr("Run now")} data-tip={`${tr("Run now")} · R`} onClick={(e) => { e.stopPropagation(); on.runJob(t, j); }}>
                <I.play />
              </span>
              <span role="button" tabIndex={-1} className="srow-pin" aria-label={tr(j.paused ? "Resume" : "Pause")} data-tip={`${tr(j.paused ? "Resume" : "Pause")} · P`} onClick={(e) => { e.stopPropagation(); on.pauseJob(t, j); }}>
                {j.paused ? <I.repeat /> : <I.pause />}
              </span>
              <span role="button" tabIndex={-1} className={`srow-pin${armed ? " danger" : ""}`} aria-label={tr("Delete schedule")} data-tip={armed ? tr("Click again to delete the schedule") : `${tr("Delete schedule")} · ⌫`} onClick={(e) => { e.stopPropagation(); on.deleteJob(t, j, armed); }}>
                <I.trash />
              </span>
            </span>
          );
        })()}
        {((!t.bot && t.status !== "archived") || (!botsMode && t.bot && !isEndedBot(t))) && !t.channel && !(drawer && !t.bot && t.workflow?.jobs.length) && (
          // On hover in Chats: active chats show Archive (E), Later (H), More (⋯); active Bots in Chats show Back to Bots (E), Later (H), More (⋯).
          <span className="srow-acts">
            <span
              role="button"
              tabIndex={-1}
              className="srow-pin"
              aria-label={t.bot ? tr("Back to Bots") : tr("Archive##verb")}
              data-tip={`${t.bot ? tr("Back to Bots") : tr("Archive##verb")} · E`}
              onClick={(e) => {
                e.stopPropagation();
                on.archive(t);
              }}
            >
              <I.archive />
            </span>
            <span
              role="button"
              tabIndex={-1}
              className="srow-pin"
              aria-label={tr("Remind me later…")}
              data-tip={`${tr("Remind me later…")} · H`}
              onClick={(e) => {
                e.stopPropagation();
                on.remind(t);
              }}
            >
              <I.clock />
            </span>
            <span role="button" tabIndex={-1} className="srow-pin srow-more" aria-label={tr("More")} data-tip={tr("More")} onClick={moreMenu}>
              <I.more />
            </span>
          </span>
        )}
        {p.modHold && jumpN !== undefined && (() => {
          const label = jumpLabel(jumpN - 1);
          return (
            <Kbd className={`srow-kbd${label.length > 3 ? " wide" : ""}`} hint>
              {label}
            </Kbd>
          );
        })()}
      </button>
    </Fragment>
  );
});
