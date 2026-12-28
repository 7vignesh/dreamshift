// Send timing in the Inbox (docs/inbox.md "Send timing"): Undo send, Send later and "Remind me if no reply". The
// service holds every send (server/inboxsend.ts); this file is the page's side: one call to send (`sendTimed`), the
// "Sending… Undo (Z)" toast with its countdown, the Send later picker (⌘⇧↵), the "Remind me" control (⇧H, ⌘⇧H while
// typing), a conversation's "Scheduled for …" line, the Scheduled view and the undo window's row in Settings.
// The rules are pure in sendlater.ts. Styles: css/inbox-send.css.
import { escUsed } from "./typing.ts";
import { ariaKeys } from "./keys.ts";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "./api.ts";
import { Badge, Button, IconButton, Kbd, Menu, Segmented } from "./ui.tsx";
import { I } from "./icons.tsx";
import { t, uiLocale, useT, whenAt } from "./i18n.ts";
import { history, record, recordCant, undoable, type UndoStep } from "./undo.ts";
import { INBOX_COMPOSE } from "./inboxcommands.ts";
import { remindAtOf, suggestWhen } from "./when.ts";
import { attemptKey, cancelInFlight, endAttempt, isNetworkError, restoreOnScheduleUndo, UNDO_DEFAULT } from "./sendlater.ts";
import { SetRow } from "./Settings.tsx";
import { failedList, localZone, REMIND_PRESETS, scheduledList, scheduledOf, secondsLeft, sendLaterPresets, waitingFollowUp, type FollowUp, type OutBody, type OutItem, type OutKind, type Remind, type UndoSeconds } from "./sendlater.ts";
import { channelName, type InboxSource, type InboxThread } from "./inbox-rules.ts";
import { InboxListSkeleton } from "./skeletons.tsx";

/** The Inbox's live message (InboxPage.tsx INBOX_EVENT; the same name, kept here so the two files do not import each other). */
const INBOX_EVENT = "taskdesk:inbox";
/** A cancelled send's text goes back into its conversation's compose (InboxPage.tsx listens; `detail` is the thread). */
export const INBOX_RESTORE = "taskdesk:inbox-restore";

export type Outbox = { undoSeconds: UndoSeconds; items: OutItem[]; followups: FollowUp[] };

// ---- The outbox, read once for every part of the page and again on every change of the Inbox ----

let box: Outbox | null = null;
/** The first read failed: nothing more is coming, so the page stops waiting for it (no shimmer for good). */
let boxFailed = false;
const subs = new Set<() => void>();
let loading = false;
let again = false;
function loadOutbox() {
  if (loading) return void (again = true);
  loading = true;
  api.inboxOutbox().then(
    (b) => {
      box = b;
      boxFailed = false;
      for (const f of subs) f();
    },
    () => {
      boxFailed = !box;
      for (const f of subs) f();
    },
  ).finally(() => {
    loading = false;
    if (again) (again = false), loadOutbox();
  });
}
let listening = false;
/** The outbox's first read is still on its way (the Inbox list and Scheduled wait for it instead of jumping later). */
export const outboxPending = () => !box && !boxFailed;

export function useOutbox(): Outbox | null {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    subs.add(force);
    if (!listening) {
      listening = true;
      window.addEventListener(INBOX_EVENT, loadOutbox);
    }
    if (!box) loadOutbox();
    return () => void subs.delete(force);
  }, []);
  return box;
}

const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^\w-]/g, "");

// ---- Sending ----

/** What the compose looked like at Send (the page's own state), so Undo puts it back exactly. */
export type Snapshot = Record<string, unknown>;
type SnapEntry = { item?: OutItem; snap?: Snapshot; kind: OutKind; thread?: string; source?: string; body: OutBody };
const snaps = new Map<string, SnapEntry>();
/** POST /api/inbox/outbox requests still in flight, keyed by the send's idempotency key. */
const inflight = new Map<string, Promise<unknown>>();
/** Sends the person undid before the initial POST even returned: cancelled on the server as soon as it lands. */
const cancelledEarly = new Set<string>();
/** Optional hook called when a reply send is undone or fails, so the Inbox list stops hiding its thread. */
let onRestoreThread: ((thread: string) => void) | null = null;
export function setRestoreThreadHook(fn: ((thread: string) => void) | null) {
  onRestoreThread = fn;
}
/** The restore waiting for its conversation to open (`takeRestore`). */
const restores = new Map<string, { body: OutBody; snap?: Snapshot }>();
export const takeRestore = (thread: string) => {
  const r = restores.get(thread);
  restores.delete(thread);
  return r ?? null;
};
/** Opens a conversation (App's go), set by the toast's mount. */
let openThread: ((id: string) => void) | null = null;

/** The text of a cancelled or failed send back where it was written: its conversation's compose, or New mail. */
function giveBackEntry(entry: Pick<SnapEntry, "kind" | "thread" | "source" | "body" | "snap">) {
  if (entry.kind === "reply" && entry.thread) {
    onRestoreThread?.(entry.thread);
    restores.set(entry.thread, { body: entry.body, snap: entry.snap });
    openThread?.(entry.thread);
    window.dispatchEvent(new CustomEvent(INBOX_RESTORE, { detail: entry.thread }));
    return;
  }
  const b = entry.body;
  const draft = entry.snap ?? { source: entry.source, to: b.to ?? "", cc: b.cc ?? "", bcc: b.bcc ?? "", subject: b.subject ?? "", text: b.text ?? "", extra: !!(b.cc || b.bcc) };
  try {
    localStorage.setItem("inbox:compose", JSON.stringify(draft));
  } catch {}
  window.dispatchEvent(new Event(INBOX_COMPOSE));
}

function giveBack(item: OutItem) {
  giveBackEntry({ kind: item.kind, thread: item.thread, source: item.source, body: item.body, snap: snaps.get(item.id)?.snap });
}

/** Undo of a send in its undo window: cancels the held send on the service, then restores the compose. Still in flight: cancelled by its key at once (`cancelInFlight`). */
async function undoHeld(id: string) {
  dismiss(id);
  const entry = snaps.get(id);
  const pending = inflight.get(id);
  if (pending) {
    cancelledEarly.add(id);
    await cancelInFlight(() => api.inboxOutCancel(id), pending);
    if (entry) giveBackEntry(entry);
    loadOutbox();
    return;
  }
  const r = await api.inboxOutCancel(id);
  giveBack(r.item);
  loadOutbox();
}

/**
 * One Send of the person (reply, forward, New mail): held for their undo window, or at `sendAt` (Send later), with an
 * optional "remind me". Shows the sending toast optimistically on frame 0 and runs the request in the background so
 * Send feels instant. On failure before the send is held, restores the compose and rejects.
 */
export async function sendTimed(o: { kind: "reply" | "compose"; thread?: string; source?: string; body: OutBody; sendAt?: number; remind?: Remind | null; what: string; snapshot?: Snapshot; key?: string; scope?: string }): Promise<{ item: OutItem; thread?: InboxThread }> {
  const request = {
    kind: o.kind,
    ...(o.thread ? { thread: o.thread } : {}),
    ...(o.source ? { source: o.source } : {}),
    body: o.body,
    ...(o.sendAt ? { sendAt: o.sendAt } : {}),
    ...(o.remind ? { remind: o.remind } : {}),
  };
  const key = o.key ?? (o.scope ? attemptKey(o.scope, request) : newKey());
  const entry: SnapEntry = { snap: o.snapshot, kind: o.kind, thread: o.thread, source: o.source, body: o.body };
  snaps.set(key, entry);
  let step: UndoStep | null = null;
  if (!o.sendAt) {
    const undoSec = box?.undoSeconds ?? UNDO_DEFAULT;
    const optimisticAt = Date.now() + undoSec * 1000;
    if (undoSec > 0) step = record(o.what, () => undoHeld(key));
    else recordCant(o.what, t("It went out already."));
    show({ id: key, what: o.what, step, sendAt: optimisticAt });
  }
  const req = api.inboxOutSend({ key, ...request, tz: localZone() });
  inflight.set(key, req);
  let r: { item: OutItem; thread?: InboxThread };
  try {
    r = await req;
  } catch (e) {
    inflight.delete(key);
    const wasCancelled = cancelledEarly.delete(key);
    if (step) history.drop(step);
    dismiss(key);
    if (!wasCancelled) giveBackEntry(entry);
    if (isNetworkError(e)) throw Object.assign(new Error(t("No answer from Dreamshift. Send again: it will not go out twice.")), { network: true });
    if (o.scope) endAttempt(o.scope, key);
    throw e;
  }
  inflight.delete(key);
  if (o.scope) endAttempt(o.scope, key);
  const it = r.item;
  snaps.set(it.id, { ...entry, item: it, body: it.body, thread: it.thread ?? entry.thread, source: it.source });
  if (cancelledEarly.has(key)) {
    cancelledEarly.delete(key);
    if (it.state === "waiting") void api.inboxOutCancel(it.id).then(loadOutbox, loadOutbox);
    else loadOutbox();
    return r;
  }
  loadOutbox();
  if (it.state === "failed") {
    if (step) history.drop(step);
    dismiss(key);
    giveBackEntry(entry);
    throw Object.assign(new Error(it.error ?? t("Could not send")), { unsure: !!it.unsure });
  }
  if (it.state === "waiting" && it.undo) {
    if (!step) step = record(o.what, () => undoHeld(it.id));
    if (!shown || shown.id === key) show({ id: it.id, what: o.what, step, sendAt: it.sendAt });
  } else if (it.state === "waiting") {
    record(t("Scheduled {what}", { what: o.what }), () => cancelHeld(it, false, true));
  } else if (it.state === "sending") {
    if (step) history.drop(step);
    if (!shown || shown.id === key) show({ id: it.id, what: o.what, step: null, sendAt: it.sendAt });
  } else {
    if (step) history.drop(step);
    if (!shown || shown.id === key) show({ id: it.id, what: o.what, step: null, sendAt: it.sendAt });
  }
  return r;
}

/** Cancel (or Edit: its text back into the compose) of a send later. Z brings it back (`restore`). */
export function cancelHeld(item: OutItem, edit: boolean, undoSchedule = false): Promise<unknown> {
  const run = () =>
    api.inboxOutCancel(item.id).then((r) => {
      if (edit || (undoSchedule && restoreOnScheduleUndo(r.item, () => localStorage.getItem("inbox:compose")))) giveBack(r.item);
      loadOutbox();
      return r;
    });
  if (undoSchedule) return run();
  return undoable(edit ? t("Took the scheduled send back to edit it") : t("Cancelled a scheduled send"), run, () => api.inboxOutRestore(item.id).then(() => loadOutbox()));
}

// ---- The toast: "Sending… Undo (Z)" with the seconds left ----

type Shown = { id: string; what: string; step: UndoStep | null; sendAt: number };
let shown: Shown | null = null;
const toastSubs = new Set<() => void>();
const show = (s: Shown) => ((shown = s), toastSubs.forEach((f) => f()));
const dismiss = (id: string) => shown?.id === id && ((shown = null), toastSubs.forEach((f) => f()));

export function SendingToast({ onOpen }: { onOpen: (thread: string) => void }) {
  const tr = useT();
  const outbox = useOutbox();
  const [, force] = useReducer((x: number) => x + 1, 0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    openThread = onOpen;
  }, [onOpen]);
  useEffect(() => {
    toastSubs.add(force);
    return () => void toastSubs.delete(force);
  }, []);
  const s = shown;
  useEffect(() => {
    if (!s) return;
    setNow(Date.now());
    const iv = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(iv);
  }, [s]);
  const item = s ? outbox?.items.find((i) => i.id === s.id) : undefined;
  const state = item?.state ?? (s?.step ? "waiting" : "sending");
  // Sent or failed: the toast says so a moment, then goes. Cancelled: the app's own toast says "Undone".
  useEffect(() => {
    if (!s) return;
    if (state === "cancelled") return void dismiss(s.id);
    if (state === "sent" || state === "failed") {
      if (s.step) history.drop(s.step);
      const h = window.setTimeout(() => dismiss(s.id), state === "failed" ? 8000 : 2500);
      return () => window.clearTimeout(h);
    }
    // No word from the service long after the time: stop counting.
    if (now > s.sendAt + 30_000) dismiss(s.id);
  }, [s, state, now]);
  if (!s) return null;
  const curNow = Math.max(now, Date.now());
  const left = secondsLeft(s.sendAt, curNow);
  const undo = () => {
    if (s.step) history.drop(s.step);
    void undoHeld(s.id).catch((e: Error) => show({ ...s, what: e.message }));
  };
  const total = Math.max(1, Math.round((s.sendAt - (item?.createdAt ?? s.sendAt - 10_000)) / 1000));
  return (
    <div className={`snd-toast ${state}`} role="status" aria-live="polite">
      {state === "sent" ? (
        <span className="snd-text">
          <I.check /> {tr("Sent")}
        </span>
      ) : state === "failed" ? (
        <span className="snd-text snd-err">{tr("Not sent: {error}", { error: item?.error ?? "" })}</span>
      ) : (
        <>
          <span className="snd-text">{left > 0 ? tr("Sending in {n} s…", { n: left }) : tr("Sending…")}</span>
          {left > 0 && (
            <Button variant="ghost" size="sm" kbd="Z" tip={tr("Undo: the text goes back into the compose · Z")} onClick={undo}>
              {tr("Undo")}
            </Button>
          )}
          {left > 0 && <span className="snd-bar" style={{ ["--snd-left" as string]: `${Math.min(100, (left / total) * 100)}%` }} aria-hidden />}
        </>
      )}
    </div>
  );
}

// ---- Send later's picker (⌘⇧↵) and the custom time of "Remind me" ----

/** A dialog with presets and a field for a time in words ("tomorrow 3pm", "fri 9", "in 2 days"). `remind`: the presets
 *  are 1 day / 3 days / 1 week after the send. */
export function TimePicker({ remind = false, onPick, onClose }: { remind?: boolean; onPick: (r: { at?: number; after?: number }) => void; onClose: () => void }) {
  const tr = useT();
  const [now] = useState(() => Date.now());
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  type Row = { key: string; label: string; hint: string; run: () => void };
  const rows = useMemo(() => {
    const text = q.trim().toLowerCase();
    const out: Row[] = [];
    if (text) {
      for (const [i, s] of suggestWhen(text, now, 8, tr, uiLocale()).entries()) out.push({ key: `w${i}`, label: s.label, hint: whenAt(s.at, now), run: () => onPick({ at: s.at }) });
      // What suggestWhen does not list ("+3d", an exact date-time): the same reading as a card's reminder.
      const exact = remindAtOf(text, now);
      if (exact && !out.some((r) => r.hint === whenAt(exact, now))) out.unshift({ key: "exact", label: q.trim(), hint: whenAt(exact, now), run: () => onPick({ at: exact }) });
    }
    const presets = remind ? REMIND_PRESETS.map((p) => ({ key: p.id, label: tr(p.label), hint: tr("if nobody replies by then"), run: () => onPick({ after: p.after }) })) : sendLaterPresets(now, localZone()).map((p) => ({ key: p.id, label: tr(p.label), hint: whenAt(p.at, now), run: () => onPick({ at: p.at }) }));
    const words = text.split(" ").filter(Boolean);
    for (const p of presets) if (!words.length || words.every((w) => p.label.toLowerCase().split(" ").some((l) => l.startsWith(w)))) out.push(p);
    return out;
  }, [q, now, remind, tr, onPick]);
  const sel = Math.min(active, Math.max(0, rows.length - 1));
  useEffect(() => setActive(0), [q]);
  useEffect(() => input.current?.focus(), []);
  const onKey = (e: React.KeyboardEvent) => {
    const take = () => (e.preventDefault(), e.stopPropagation());
    if (e.key === "Escape") return escUsed(e), q ? setQ("") : onClose();
    if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)) return take(), setActive(rows.length ? (sel + 1) % rows.length : 0);
    if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)) return take(), setActive(rows.length ? (sel - 1 + rows.length) % rows.length : 0);
    if (e.key === "Enter") return take(), rows[sel]?.run();
    e.stopPropagation();
  };
  // In a portal: the thread pane is a containing block for fixed elements, so the scrim would cover only that pane.
  return createPortal(
    <div className="scrim" onMouseDown={onClose}>
      <div /* design-lint: allow the same picker as the reminder dialog (dialogs.tsx RemindDialog) */ className="dialog remind-dialog snd-picker" role="dialog" aria-label={remind ? tr("Remind me if no reply") : tr("Send later")} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKey}>
        <h2>{remind ? tr("Remind me if no reply") : tr("Send later")}</h2>
        <p className="dialog-lede">{remind ? tr("The conversation comes back to the top of your Inbox, marked “No reply yet”, if nobody else writes in it by then.") : tr("Dreamshift sends it at this time, also when this window is closed. Times are in your time zone ({zone}).", { zone: localZone() })}</p>
        <label className="remind-custom">
          <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder={tr("Type a time: tomorrow 3pm, fri 9, in 2 days, 24.12.")} spellCheck={false} aria-label={tr("A time in words")} />
          {q.trim() && rows.length === 0 && <span className="remind-preview bad">{tr("Not a time")}</span>}
        </label>
        <div className="pick-list remind-list" role="listbox">
          {rows.map((r, i) => (
            <button /* design-lint: allow a picker row like the reminder dialog's */ type="button" key={r.key} role="option" aria-selected={i === sel} className={`pal-row ${i === sel ? "on" : ""}`} onMouseMove={() => setActive(i)} onClick={r.run}>
              <span className="pal-label">{r.label}</span>
              <span className="pal-hint">{r.hint}</span>
            </button>
          ))}
        </div>
        <div className="dialog-bar">
          <span className="composer-hint">
            <span className="hint-item">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd> {tr("choose")}
            </span>
            <span className="hint-item">
              <Kbd>↵</Kbd> {remind ? tr("set") : tr("schedule")}
            </span>
            <span className="hint-item">
              <Kbd>Esc</Kbd> {tr("close")}
            </span>
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---- "Remind me if no reply" in a compose ----

export const remindLabel = (r: Remind, tr: (k: string, v?: Record<string, string | number>) => string) => {
  const p = r.after ? REMIND_PRESETS.find((x) => x.after === r.after) : undefined;
  return p ? tr(p.label) : r.at ? whenAt(r.at) : "";
};

/** The compose's "Remind me" chip and its menu (1 day / 3 days / 1 week / custom). `open` is the parent's, so ⇧H opens it. */
export function RemindControl({ value, onChange, open, setOpen, keyHint }: { value: Remind | null; onChange: (r: Remind | null) => void; open: boolean; setOpen: (v: boolean) => void; keyHint: string }) {
  const tr = useT();
  const [custom, setCustom] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const [act, setAct] = useState(0);
  const pick = useCallback((r: Remind | null) => (onChange(r), setOpen(false)), [onChange, setOpen]);
  const choices: { label: string; run: () => void }[] = [
    ...REMIND_PRESETS.map((p) => ({ label: tr(p.label), run: () => pick({ after: p.after }) })),
    { label: tr("Custom…"), run: () => (setOpen(false), setCustom(true)) },
    ...(value ? [{ label: tr("No reminder"), run: () => pick(null) }] : []),
  ];
  useEffect(() => {
    if (!open) return;
    setAct(0);
    const on = (e: KeyboardEvent) => {
      const take = () => (e.preventDefault(), e.stopImmediatePropagation());
      if (e.key === "Escape") return escUsed(e), setOpen(false);
      if (e.key === "ArrowDown" || e.key === "j") return take(), setAct((a) => (a + 1) % choices.length);
      if (e.key === "ArrowUp" || e.key === "k") return take(), setAct((a) => (a - 1 + choices.length) % choices.length);
      if (e.key === "Enter") return take(), setAct((a) => (choices[a]?.run(), a));
      if (/^[1-9]$/.test(e.key) && choices[Number(e.key) - 1]) return take(), choices[Number(e.key) - 1].run();
    };
    const away = (e: MouseEvent) => !menu.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("keydown", on, true);
    window.addEventListener("mousedown", away);
    return () => (window.removeEventListener("keydown", on, true), window.removeEventListener("mousedown", away));
  }, [open, choices.length]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <span className="snd-remind" ref={menu}>
      {value ? (
        <span className="snd-chip on">
          <button /* design-lint: allow the chip's own text opens its menu, like a select */ type="button" className="snd-chip-btn" onClick={() => setOpen(!open)} data-tip={tr("Remind me if no reply · {key}", { key: keyHint })}>
            <I.bell /> {tr("Remind if no reply: {when}", { when: remindLabel(value, tr) })}
          </button>
          <IconButton size="sm" label={tr("No reminder")} tip={tr("No reminder")} onClick={() => onChange(null)}>
            <I.close />
          </IconButton>
        </span>
      ) : (
        <Button variant="ghost" size="sm" onClick={() => setOpen(!open)} tip={tr("Remind me if no reply · {key}", { key: keyHint })} kbd={keyHint}>
          <I.bell /> <span className="ib-btn-label">{tr("Remind me")}</span>
        </Button>
      )}
      {open && (
        <Menu up className="snd-menu" label={tr("Remind me if no reply")}>
          <span className="snd-menu-head">{tr("Remind me if no reply in")}</span>
          {choices.map((c, i) => (
            <button /* design-lint: allow a <Menu> item is a plain button (ui/parts.tsx Menu) */ key={c.label} type="button" role="menuitem" className={i === act ? "on" : ""} onMouseMove={() => setAct(i)} onClick={c.run} aria-keyshortcuts={ariaKeys(i + 1)}>
              {c.label}
              <Kbd hint>{i + 1}</Kbd>
            </button>
          ))}
        </Menu>
      )}
      {custom && <TimePicker remind onPick={(r) => (onChange(r.at ? { at: r.at } : { after: r.after }), setCustom(false))} onClose={() => setCustom(false)} />}
    </span>
  );
}

// ---- A conversation's lines: "Scheduled for …", "Reminds you …", "No reply yet" ----

export function ThreadTiming({ thread, outbox, flash }: { thread: string; outbox: Outbox | null; flash: (m: string, o?: { undo?: boolean }) => void }) {
  const tr = useT();
  if (!outbox) return null;
  const later = scheduledOf(outbox.items, thread);
  const wait = waitingFollowUp(outbox.followups, thread);
  const due = outbox.followups.find((f) => f.thread === thread && f.state === "due");
  if (!later && !wait && !due) return null;
  return (
    <div className="snd-lines">
      {later && (
        <div className="snd-line sched">
          <I.clock />
          <span className="snd-line-text">
            <b>{tr("Scheduled for {when}", { when: whenAt(later.sendAt) })}</b>
            <span className="muted"> · {(later.body.text ?? "").replace(/\s+/g, " ").slice(0, 80)}</span>
          </span>
          <Button variant="ghost" size="sm" onClick={() => void cancelHeld(later, true).catch((e: Error) => flash(e.message))} tip={tr("Edit: the text goes back into the compose")}>
            {tr("Edit")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void cancelHeld(later, false).then(() => flash(tr("Scheduled send cancelled"), { undo: true }), (e: Error) => flash(e.message))} tip={tr("Cancel the scheduled send; Z brings it back")}>
            {tr("Cancel")}
          </Button>
        </div>
      )}
      {due && (
        <div className="snd-line due">
          <I.bell />
          <span className="snd-line-text">
            <b>{tr("No reply yet")}</b>
            <span className="muted"> · {tr("since your message {when}", { when: whenAt(due.since) })}</span>
          </span>
        </div>
      )}
      {wait && (
        <div className="snd-line">
          <I.bell />
          <span className="snd-line-text">{tr("Reminds you {when} if nobody replies", { when: whenAt(wait.at) })}</span>
          <IconButton
            size="sm"
            label={tr("No reminder")}
            tip={tr("No reminder")}
            onClick={() =>
              api.inboxFollowUpCancel(wait.id).then(
                () => (loadOutbox(), flash(tr("Reminder removed"))),
                (e: Error) => flash(e.message),
              )
            }
          >
            <I.close />
          </IconButton>
        </div>
      )}
    </div>
  );
}

// ---- The Scheduled view of the Inbox ----

export function ScheduledView({ sources, threads, onOpen, flash, badge }: { sources: InboxSource[]; threads: InboxThread[]; onOpen: (id: string) => void; flash: (m: string, o?: { undo?: boolean }) => void; badge: (s?: InboxSource) => React.ReactNode }) {
  const tr = useT();
  const outbox = useOutbox();
  const now = Date.now();
  const rows = useMemo(() => (outbox ? [...scheduledList(outbox.items), ...failedList(outbox.items, now)] : []), [outbox, now]);
  const [cur, setCur] = useState(0);
  const sel = Math.min(cur, Math.max(0, rows.length - 1));
  const open = useCallback(
    (it: OutItem) => (it.kind === "reply" && it.thread ? onOpen(it.thread) : it.state === "waiting" ? void cancelHeld(it, true).catch((e: Error) => flash(e.message)) : undefined),
    [onOpen, flash],
  );
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector(".scrim") || /^(INPUT|TEXTAREA)$/.test((document.activeElement as HTMLElement | null)?.tagName ?? "")) return;
      const take = () => (e.preventDefault(), e.stopPropagation());
      const it = rows[sel];
      if (e.key === "j" || e.key === "ArrowDown") return take(), setCur(Math.min(rows.length - 1, sel + 1));
      if (e.key === "k" || e.key === "ArrowUp") return take(), setCur(Math.max(0, sel - 1));
      if (!it) return;
      if (e.key === "Enter") return take(), open(it);
      if ((e.key === "Backspace" || e.key === "#") && it.state === "waiting") return take(), void cancelHeld(it, false).then(() => flash(tr("Scheduled send cancelled"), { undo: true }), (er: Error) => flash(er.message));
    };
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, [rows, sel, open, flash, tr]);
  if (!outbox) return outboxPending() ? <InboxListSkeleton label={tr("Loading…")} /> : null;
  if (!rows.length)
    return (
      <div className="snd-empty">
        <I.clock />
        <b>{tr("Nothing scheduled")}</b>
        <span className="muted">{tr("⌘⇧↵ in a reply or New mail picks a time to send it.")}</span>
      </div>
    );
  return (
    <div className="ib-list" role="listbox" aria-label={tr("Scheduled sends")}>
      {rows.map((it, i) => {
        const s = sources.find((x) => x.id === it.source);
        const th = it.thread ? threads.find((x) => x.id === it.thread) : undefined;
        const to = it.kind === "compose" ? it.body.to ?? "" : th ? th.people.join(", ") : "";
        const subject = it.kind === "compose" ? it.body.subject || tr("New mail") : th?.subject || tr("Conversation");
        return (
          <div key={it.id} className="ib-row-wrap">
            <div role="option" aria-selected={i === sel} className={`ib-row ${i === sel ? "sel" : ""}`} onMouseMove={() => i !== sel && setCur(i)} onClick={() => open(it)}>
              {badge(s)}
              <span className="ib-who">{to || (s ? channelName(s.channel) : "")}</span>
              <span className="ib-line">
                {it.state === "failed" ? <Badge size="sm" tone="bad" className="ib-tag">{tr("Not sent")}</Badge> : <Badge size="sm" tone="outline" className="ib-tag">{tr("Scheduled")}</Badge>}
                <span className="ib-subj">{subject}</span>
                <span className="ib-pv">— {it.state === "failed" ? it.error : (it.body.text ?? "").replace(/\s+/g, " ").slice(0, 160)}</span>
              </span>
              <span className="ib-time">{whenAt(it.sendAt)}</span>
              {it.state === "waiting" && (
                <span className="ib-acts">
                  <IconButton tip={tr("Edit: the text goes back into the compose · ↵")} label={tr("Edit")} onClick={(e) => (e.stopPropagation(), void cancelHeld(it, true).catch((er: Error) => flash(er.message)))}>
                    <I.pencil />
                  </IconButton>
                  <IconButton tip={tr("Cancel the scheduled send · ⌫")} label={tr("Cancel")} onClick={(e) => (e.stopPropagation(), void cancelHeld(it, false).then(() => flash(tr("Scheduled send cancelled"), { undo: true }), (er: Error) => flash(er.message)))}>
                    <I.close />
                  </IconButton>
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---- Settings › Tasks and replies: the undo window ----

export function UndoSendRow() {
  const tr = useT();
  const outbox = useOutbox();
  const cur = String(outbox?.undoSeconds ?? 10);
  const pick = (v: string) => {
    const before = outbox?.undoSeconds ?? 10;
    const n = Number(v);
    if (box) box = { ...box, undoSeconds: n as UndoSeconds };
    subs.forEach((f) => f());
    record(tr("Undo send: {n}", { n: n ? tr("{n} s", { n }) : tr("Off") }), () => api.inboxUndoWindow(before).then(loadOutbox));
    void api.inboxUndoWindow(n).then(loadOutbox, loadOutbox);
  };
  return (
    <SetRow label={tr("Undo send")} tip={tr("After Send in the Inbox a mail waits this long before it goes out; Z or Undo puts it back into the compose. Dreamshift holds it, so closing the window still sends it; your own setting")}>
      <Segmented as="span" label={tr("Undo send")} value={cur} onChange={pick} options={[{ value: "0", label: tr("Off") }, { value: "5", label: tr("{n} s", { n: 5 }) }, { value: "10", label: tr("{n} s", { n: 10 }) }, { value: "20", label: tr("{n} s", { n: 20 }) }]} />
    </SetRow>
  );
}
