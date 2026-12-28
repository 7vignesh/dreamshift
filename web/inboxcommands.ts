// ⌘K in the Inbox (docs/inbox.md "Keys and ⌘K"): while the Inbox shows, the app's one palette (App.tsx) lists the
// Inbox's commands for the selected conversation first, each with its key. The list or the open thread (InboxPage.tsx)
// says what is selected (`setInboxSel`); a picked command goes to them as an INBOX_ACT event. A command the list cannot
// do itself (Reply, Star, Label, Trash, …) opens the conversation and runs there (`queueAct` / `takeAct`).
// The command list is pure and tested (inboxcommands.test.ts).
import { t } from "./i18n.ts";
import { clip } from "./imagerefs.ts";
import { channelName, type InboxSource, type InboxThread } from "./inbox-rules.ts";

/** Runs one Inbox command in the list or the open thread: `detail` is the command's `act`. */
export const INBOX_ACT = "taskdesk:inbox-act";
/** Opens New mail (MailCompose.tsx). */
export const INBOX_COMPOSE = "taskdesk:inbox-compose";

export type InboxAct =
  | "done"
  | "snooze"
  | "reply"
  | "all"
  | "forward"
  | "star"
  | "label"
  | "trash"
  | "read"
  | "unread"
  | "open"
  | "ask"
  | "compose"
  | "search"
  | "view:inbox"
  | "view:done"
  | "view:snoozed"
  | "view:scheduled"
  | "sendlater"
  | "remind"
  | "view:channels"
  | "source:all"
  | `source:${string}`
  | "snippet:insert"
  | "snippet:save"
  | "snippet:new"
  | "snippet:manage"
  // The calendar pane (InboxCalendar.tsx, 0): show or hide it, and its day (← →, T).
  | "calendar"
  | "calendar:prev"
  | "calendar:next"
  | "calendar:today";

/** What the Inbox has selected now: the conversation (list cursor or open thread) and what it knows of it. */
export type InboxSel = {
  thread: InboxThread | null;
  /** The thread pane is open (not the list). */
  open: boolean;
  /** Its Gmail labels are known (the open thread read them): star and labels work; null in the list. */
  starred?: boolean | null;
  sources: InboxSource[];
  /** The search typed in the list. */
  query?: string;
  /** The calendar pane shows (the list only). */
  calendar?: boolean;
};

/** The channel the Inbox list is filtered to (its kept `inbox:source`), New mail's default sender. */
export function keptInboxSource(): string | null {
  try {
    const v = JSON.parse(localStorage.getItem("inbox:source") ?? "null");
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

let sel: InboxSel | null = null;
export const setInboxSel = (s: InboxSel | null) => void (sel = s);
export const inboxSel = () => sel;

/** A command picked in the list for a conversation the thread pane must run: it waits until that thread opens. */
let pending: { id: string; act: InboxAct; at: number } | null = null;
export const queueAct = (id: string, act: InboxAct) => void (pending = { id, act, at: Date.now() });
export function takeAct(id: string, ready: (a: InboxAct) => boolean = () => true): InboxAct | null {
  if (!pending || pending.id !== id || Date.now() - pending.at > 10_000) return null;
  if (!ready(pending.act)) return null;
  const a = pending.act;
  pending = null;
  return a;
}
/** Acts only the open thread can run (the list opens the conversation first). */
export const THREAD_ACTS: ReadonlySet<InboxAct> = new Set(["reply", "all", "forward", "star", "label", "trash", "ask", "sendlater", "remind"]);

export type InboxCommand = { act: InboxAct; label: string; keys?: string; hint?: string };

/** The Inbox's commands for what is selected, in the person's language. */
export function inboxCommands(s: InboxSel | null): InboxCommand[] {
  if (!s) return [];
  const th = s.thread;
  const src = th ? s.sources.find((x) => x.id === th.source) : undefined;
  const mail = src?.channel === "email" && !!src.connector;
  const via = src ? channelName(src.channel) : "";
  const out: InboxCommand[] = [];
  if (th) {
    const name = th.subject || th.people.join(", ");
    const hint = name ? t("The selected conversation: {name}", { name: clip(name, 60) }) : undefined;
    const c = (act: InboxAct, label: string, keys?: string) => out.push({ act, label, keys, hint });
    c("done", th.state === "done" ? t("Back to the Inbox") : t("Done: archive"), "E");
    c("snooze", t("Remind me later…"), "H");
    c("reply", mail ? t("Reply to the sender") : t("Reply"), "R");
    if (mail) c("all", t("Reply all"), "↵");
    if (mail) c("forward", t("Forward the mail"), "F");
    if (mail) c("star", s.starred ? t("Unstar") : t("Star"), "S");
    if (mail) c("label", t("Label"), "L");
    if (mail) c("trash", t("Move to the trash"), "#");
    c("ask", t("Ask its agent"), "A");
    c(th.unread ? "read" : "unread", th.unread ? t("Mark read") : t("Mark unread"), "U");
    c("sendlater", t("Send later: pick a time"), "⌘⇧↵");
    c("remind", t("Remind me if no reply"), "⇧H");
    if (th.url) c("open", src?.channel === "email" ? t("Open in Gmail") : t("Open in {channel}", { channel: via }), "⇧O");
  }
  if (s.sources.some((x) => x.channel === "email" && !!x.connector)) out.push({ act: "compose", label: t("New mail"), keys: "C" });
  if (!s.open) out.push({ act: "search", label: t("Search the Inbox"), keys: "/" });
  if (!s.open) out.push({ act: "calendar", label: s.calendar ? t("Hide the calendar") : t("Show the calendar"), keys: "0" });
  if (!s.open && s.calendar) out.push({ act: "calendar:prev", label: t("Calendar: previous day"), keys: "←" }, { act: "calendar:next", label: t("Calendar: next day"), keys: "→" }, { act: "calendar:today", label: t("Calendar: today"), keys: "T" });
  // Snippets (Snippets.tsx): App runs these itself (insert and save go to the compose typed in last).
  out.push({ act: "snippet:insert", label: t("Insert snippet"), keys: "⌘;" }, { act: "snippet:save", label: t("Save as snippet") }, { act: "snippet:new", label: t("New snippet") }, { act: "snippet:manage", label: t("Manage snippets") });
  out.push({ act: "view:inbox", label: t("Go to the Inbox") }, { act: "view:done", label: t("Go to Archived") }, { act: "view:snoozed", label: t("Go to Later") }, { act: "view:scheduled", label: t("Go to Scheduled sends") }, { act: "view:channels", label: t("Go to Channels and style") });
  if (s.sources.length > 1) {
    out.push({ act: "source:all", label: t("Go to all channels") });
    for (const x of s.sources) out.push({ act: `source:${x.id}`, label: t("Go to the channel {name}", { name: x.label || x.account }), hint: channelName(x.channel) });
  }
  return out;
}
