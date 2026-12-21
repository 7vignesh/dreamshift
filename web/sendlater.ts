// Undo send, Send later and "Remind me if no reply" in the Inbox (docs/inbox.md "Send timing"). The
// rules shared by the service (server/inboxsend.ts holds every send and runs the clock) and the page (web/SendTiming.tsx).
// Pure, with the clock passed in: tested in sendlater.test.ts with a fake clock.
//
// One send that waits is an OutItem: the person's exact send (the text, recipients, mode), when it goes out (`sendAt`)
// and where it is (waiting → sending → sent | failed; waiting → cancelled). It never goes from `sending` back to
// `waiting`: a send that was in the middle when the service stopped is failed "Not sure it went out", never sent again.

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** The undo window after Send, per person: off, 5, 10 (default) or 20 seconds. */
export const UNDO_CHOICES = [0, 5, 10, 20] as const;
export type UndoSeconds = (typeof UNDO_CHOICES)[number];
export const UNDO_DEFAULT: UndoSeconds = 10;
export const undoSecondsOf = (v: unknown): UndoSeconds => ((UNDO_CHOICES as readonly number[]).includes(Number(v)) && v !== null && v !== "" ? (Number(v) as UndoSeconds) : UNDO_DEFAULT);

/** A send later goes at most a year ahead. */
export const SCHEDULE_MAX = 366 * DAY;
/** A send that is due while the service was off goes out when it starts again, if it is at most this late; later than
 *  that it fails clearly (a mail meant for Monday 8:00 does not go out on Thursday unasked). */
export const LATE_MAX = 24 * HOUR;
/** A "remind me" after the send: at least an hour, at most 60 days. */
export const REMIND_MIN = HOUR;
export const REMIND_MAX = 60 * DAY;

export type OutKind = "reply" | "compose";
export type OutState = "waiting" | "sending" | "sent" | "failed" | "cancelled";
/** The person's own send: a reply in a thread ({text, mode, msg, to, cc, files, broadcast}) or a new mail
 *  ({to, cc, bcc, subject, text}). Exactly as the person sent it; Undo puts it back into the compose. */
export type OutBody = { text?: string; mode?: "reply" | "all" | "forward"; msg?: string; to?: string; cc?: string; bcc?: string; subject?: string; files?: number[]; broadcast?: boolean };
/** Remind me if no reply: `after` the send (1 day, 3 days, 1 week), or at a time the person typed. */
export type Remind = { after?: number; at?: number };
export type OutItem = {
  id: string;
  kind: OutKind;
  /** The reply's conversation (reply), or the new mail's once it went out (compose). */
  thread?: string;
  source: string;
  body: OutBody;
  createdAt: number;
  sendAt: number;
  /** true: held for the undo window after Send; false: a send later the person picked. */
  undo: boolean;
  /** The person's time zone when they picked it (shown; the time itself is an instant). */
  tz?: string;
  state: OutState;
  error?: string;
  /** Failed in the middle: it may have gone out. */
  unsure?: boolean;
  sentAt?: number;
  cancelledAt?: number;
  remind?: Remind;
  /** The conversation as it was before the send held it (a reply or send later puts it in Done): Cancel puts it back. */
  before?: { state: string; unread?: boolean; snoozeUntil?: number | null; draft?: string | null };
  /** The result of the send (its message, the new mail's thread). */
  result?: { messageId?: string; url?: string };
};
/** Remind me if no reply: waits from the send (`since`) until `at`; `due` once it brought the conversation back. */
export type FollowUp = { id: string; thread: string; source: string; since: number; at: number; state: "waiting" | "due"; dueAt?: number; createdAt: number };
export type OutData = { undoSeconds?: UndoSeconds; items: OutItem[]; followups: FollowUp[] };

/** The sends whose time has come (oldest first). */
export const dueSends = (items: OutItem[], now: number): OutItem[] => items.filter((i) => i.state === "waiting" && i.sendAt <= now).sort((a, b) => a.sendAt - b.sendAt);
/** A due send that is too late to go out unasked (LATE_MAX): the service was off at that time. */
export const tooLate = (i: Pick<OutItem, "sendAt" | "undo">, now: number) => now - i.sendAt > LATE_MAX;

/** The next waiting send of a conversation (its "Scheduled for …" line), else null. */
export const scheduledOf = (items: OutItem[], thread: string): OutItem | null =>
  items.filter((i) => i.thread === thread && i.kind === "reply" && i.state === "waiting" && !i.undo).sort((a, b) => a.sendAt - b.sendAt)[0] ?? null;
/** Every send later still to go, soonest first (the Scheduled view). Undo-window holds are the toast's, not listed. */
export const scheduledList = (items: OutItem[]): OutItem[] => items.filter((i) => i.state === "waiting" && !i.undo).sort((a, b) => a.sendAt - b.sendAt);
/** Send laters that failed and still need the person (shown under Scheduled until they act or 7 days pass). */
export const failedList = (items: OutItem[], now: number): OutItem[] => items.filter((i) => i.state === "failed" && !i.undo && now - (i.sentAt ?? i.sendAt) < 7 * DAY);

/** Old sends leave the file: done ones after 7 days, at most 500 kept. */
export function pruneItems(items: OutItem[], now: number): OutItem[] {
  // Waiting and sending ones always stay (dropping one would lose a send, or let a retry with its key send it twice);
  // the cap of 500 counts only finished ones, the newest kept.
  const open = (i: OutItem) => i.state === "waiting" || i.state === "sending";
  // Queue order and send time can differ, especially for sends scheduled well in advance.
  const finishedAt = (i: OutItem) => i.cancelledAt ?? i.sentAt ?? Math.max(i.sendAt, i.createdAt);
  const done = items.filter((i) => !open(i) && now - finishedAt(i) < 7 * DAY);
  done.sort((a, b) => finishedAt(a) - finishedAt(b));
  const kept = new Set(done.slice(-500));
  return items.filter((i) => open(i) || kept.has(i));
}

/** The time a "remind me" comes due, counted from the real send. Null: none. */
export function remindAt(r: Remind | undefined, sentAt: number): number | null {
  if (!r) return null;
  if (typeof r.at === "number") return r.at > sentAt ? r.at : sentAt + REMIND_MIN;
  if (typeof r.after === "number") return sentAt + Math.min(REMIND_MAX, Math.max(REMIND_MIN, r.after));
  return null;
}

/** A clean "remind me" from a request: `after` (ms, 1 h – 60 days) or `at` (a future time); else null. */
export function cleanRemind(v: unknown, now: number): Remind | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  if (typeof r.at === "number" && Number.isFinite(r.at) && r.at > now && r.at - now <= SCHEDULE_MAX + REMIND_MAX) return { at: Math.round(r.at) };
  if (typeof r.after === "number" && Number.isFinite(r.after) && r.after >= REMIND_MIN && r.after <= REMIND_MAX) return { after: Math.round(r.after) };
  return null;
}

type Msg = { fromMe?: boolean; at: number };
/** Someone else wrote in the conversation after `since` (the person's send): no reminder needed. */
export const repliedSince = (messages: Msg[], since: number) => messages.some((m) => !m.fromMe && m.at > since);

/** What one reminder does now: `drop` (answered, or the person dealt with it), `due` (bring the conversation back),
 *  `keep` (wait). `thread` is null when the conversation is gone. */
export function followUpStep(f: FollowUp, thread: { messages: Msg[]; state: string; snoozeUntil?: number } | null, now: number): "drop" | "due" | "keep" {
  if (!thread) return "drop";
  if (repliedSince(thread.messages, f.since)) return "drop";
  if (f.state === "waiting") return now >= f.at ? "due" : "keep";
  // Due: it stays marked until the person archives it, snoozes it or writes again.
  if (thread.state === "done" || (thread.snoozeUntil && thread.snoozeUntil > now)) return "drop";
  if (thread.messages.some((m) => m.fromMe && m.at > (f.dueAt ?? f.at))) return "drop";
  return "keep";
}

/** The conversations marked "No reply yet" (a reminder came due). */
export const noReplyIds = (followups: FollowUp[]): Set<string> => new Set(followups.filter((f) => f.state === "due").map((f) => f.thread));
/** The waiting reminder of a conversation (its "Reminds you …" line). */
export const waitingFollowUp = (followups: FollowUp[], thread: string): FollowUp | null => followups.find((f) => f.thread === thread && f.state === "waiting") ?? null;

/** "No reply yet" conversations come first in the Inbox, newest reminder first; the rest keeps its order. */
export function noReplyFirst<T extends { id: string }>(list: T[], followups: FollowUp[]): T[] {
  const due = new Map(followups.filter((f) => f.state === "due").map((f) => [f.thread, f.dueAt ?? f.at]));
  if (!due.size) return list;
  const top = list.filter((t) => due.has(t.id)).sort((a, b) => (due.get(b.id) ?? 0) - (due.get(a.id) ?? 0));
  return [...top, ...list.filter((t) => !due.has(t.id))];
}

// ---- Time zones: the presets are wall-clock times in the person's own zone ----

/** The wall clock of an instant in a time zone. */
export function partsIn(ms: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; wd: number } {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(String(p.weekday));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), wd };
}

/** The instant of a wall-clock time in a time zone (month 1–12; a day past the month's end rolls over). Exact for every
 *  time that exists there; a time the clocks skip (spring forward) lands within the hour around the jump. */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let guess = want;
  // Two rounds of "how far off is this zone here" settle every real zone (offsets change at most once per night).
  for (let i = 0; i < 3; i++) {
    const p = partsIn(guess, tz);
    const shown = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    const diff = want - shown;
    if (!diff) break;
    guess += diff;
  }
  return guess;
}

/** A valid IANA zone name, else the given fallback (UTC by default; the zone is only ever shown). */
export function cleanZone(tz: unknown, fallback = "UTC"): string {
  if (typeof tz !== "string" || !tz || tz.length > 64) return fallback;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return fallback;
  }
}

/** This device's time zone. */
export const localZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/** Send later's presets: tomorrow 8:00 and Monday 8:00 in the person's zone, and in 1 hour. The labels
 *  are English keys, translated where shown. */
export function sendLaterPresets(nowMs: number, tz: string): { id: string; label: string; at: number }[] {
  const p = partsIn(nowMs, tz);
  const tomorrow = zonedTime(p.y, p.mo, p.d + 1, 8, 0, tz);
  // The next Monday, never today (a Monday before 8:00 still means next week's: "Tomorrow 8:00" is the near one).
  const toMonday = ((1 - p.wd + 7) % 7) || 7;
  const monday = zonedTime(p.y, p.mo, p.d + toMonday, 8, 0, tz);
  return [
    { id: "tomorrow", label: "Tomorrow 8:00", at: tomorrow }, // i18n-ignore: translated where shown
    { id: "monday", label: "Monday 8:00", at: monday }, // i18n-ignore: translated where shown
    { id: "hour", label: "In 1 hour", at: nowMs + HOUR }, // i18n-ignore: translated where shown
  ];
}

/** "Remind me if no reply" presets. */
export const REMIND_PRESETS: { id: string; label: string; after: number }[] = [
  { id: "1d", label: "1 day", after: DAY }, // i18n-ignore: translated where shown
  { id: "3d", label: "3 days", after: 3 * DAY }, // i18n-ignore: translated where shown
  { id: "1w", label: "1 week", after: 7 * DAY }, // i18n-ignore: translated where shown
];

/** A send later's time from a request: a future instant within a year (a few seconds in the past count as now). */
export function cleanSendAt(v: unknown, now: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (v < now - 60_000 || v > now + SCHEDULE_MAX) return null;
  return Math.max(now, Math.round(v));
}

/** Seconds left of an undo window (for the toast's countdown), never below 0. */
export const secondsLeft = (sendAt: number, now: number) => Math.max(0, Math.ceil((sendAt - now) / 1000));

/** A fetch that got no answer (the network, a timeout), a proxy's bare 502/503/504 (no error of the service's own) or
 *  api.ts's LostError (every try of the request rule got no answer): the service may have the send or not. */
export const isNetworkError = (e: unknown): boolean =>
  e instanceof TypeError || (e instanceof Error && e.name === "LostError") || (typeof DOMException !== "undefined" && e instanceof DOMException && (e.name === "AbortError" || e.name === "TimeoutError")) || (e instanceof Error && /^HTTP 50[234]$/.test(e.message));

const newAttempt = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^\w-]/g, "");

// One key per send attempt and conversation (`scope`), kept until the service answered: a retry after a lost answer
// sends the same key, and the service returns the send it already has instead of making a second one. Any answer
// (the send, or an error the service gave) ends the attempt (`endAttempt`); the next Send is a new one.
// Changing the text or sending options also starts a new attempt.
const attempts = new Map<string, { key: string; what: string }>();
export function attemptKey(
  scope: string,
  request: { kind: OutKind; thread?: string; source?: string; body: OutBody; sendAt?: number; remind?: Remind },
): string {
  const what = JSON.stringify(request);
  const a = attempts.get(scope);
  if (a && a.what === what) return a.key;
  const key = newAttempt();
  attempts.set(scope, { key, what });
  return key;
}
// A later send in the same compose may already own the retry key when this answer arrives.
export function endAttempt(scope: string, key?: string): void {
  if (key === undefined || attempts.get(scope)?.key === key) attempts.delete(scope);
}

/** Replies get their draft back on the server. New mail has one local draft slot, which may
 *  have been filled while the cancellation was in flight. */
export function restoreOnScheduleUndo(item: OutItem, read: () => string | null): boolean {
  if (item.kind !== "compose") return false;
  try {
    return !read();
  } catch {
    return false;
  }
}

/** The reply box when a send's text comes back (Undo, Edit of a send later, a failure): what is in the box now (a newer
 *  draft, or text typed since) stays under it, so neither is lost. The service keeps a newer draft too (inboxsend.ts). */
export function givenBackText(back: string, now: string): string {
  if (!now.trim() || now.trim() === back.trim()) return back;
  if (!back.trim() || now.includes(back.trim())) return now;
  return `${back.trimEnd()}\n\n${now.trimStart()}`;
}

/**
 * Undo of a send whose POST has not answered yet: cancel it on the service by its send key at once, so a slow answer
 * cannot let it go out after the undo window. A cancel that fails (the service may not have the send yet) is tried once
 * more after the send settles. A lost response can still mean the service queued the mail, so only a definite
 * rejection of the send lets us skip that second cancel.
 */
export async function cancelInFlight(cancel: () => Promise<unknown>, pending: Promise<unknown>): Promise<void> {
  try {
    await cancel();
    return;
  } catch {}
  const mayBeQueued = await pending.then(() => true, isNetworkError);
  if (!mayBeQueued) return;
  await cancel();
}
