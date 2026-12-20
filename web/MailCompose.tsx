// New mail (C) in the Inbox, like Superhuman's compose (docs/inbox.md "New mail"): a panel rises from the bottom with
// From (when there are several Gmail channels), To, Cc and Bcc with names from the synced mail, Subject and the text.
// ⌘↵ sends it in code (POST /api/inbox/compose, the person's own click only), Esc closes and keeps the draft on this
// device (`inbox:compose`). The rules are in mailcompose.ts; App.tsx mounts it while the Inbox shows.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { inOverlay } from "./typing.ts";
import { api } from "./api.ts";
import { Button, CloseX, IconButton, Select } from "./ui.tsx";
import { Popover, PopoverAnchor, PopoverContent } from "./components/ui/popover.tsx";
import { Input } from "./components/ui/input.tsx";
import { Textarea } from "./components/ui/textarea.tsx";
import { Label } from "./components/ui/label.tsx";
import { I } from "./icons.tsx";
import { useT } from "./i18n.ts";
import { INBOX_COMPOSE } from "./inboxcommands.ts";
import { composePayload, emailsIn, emptyDraft, isBlank, lastPart, mailSources, matchContacts, pickInto, recipientsProblem, sendingSource, type Contact, type MailDraft } from "./mailcompose.ts";
import { channelName, type InboxSource } from "./inbox-rules.ts";
import { SnippetBox, snippetPickerOpen, type SnippetApply } from "./Snippets.tsx";
import { addRecipients } from "./snippets.ts";
import { RemindControl, sendTimed, TimePicker } from "./SendTiming.tsx";
import { endAttempt } from "./sendlater.ts";
import { whenAt } from "./i18n.ts";

const KEY = "inbox:compose";
const COMPOSE_SCOPE = "compose";
const readDraft = (): MailDraft | null => {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? ({ ...emptyDraft(), ...JSON.parse(raw) } as MailDraft) : null;
  } catch {
    return null;
  }
};
const keepDraft = (d: MailDraft | null) => {
  try {
    if (!d || isBlank(d)) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(d));
  } catch {}
};
/** The people of the synced mail, read once per page load (the list changes slowly). */
let contactsCache: Promise<Contact[]> | null = null;
const loadContacts = () =>
  (contactsCache ??= api.inboxContacts().then(
    (r) => r.contacts,
    () => ((contactsCache = null), []),
  ));

type Field = "to" | "cc" | "bcc";

/** One recipients field with suggestions from the people the person mailed with (↑/↓, ↵ or Tab picks). */
function Recipients({ field, label, value, onChange, contacts, taken, inputRef }: { field: Field; label: string; value: string; onChange: (v: string) => void; contacts: Contact[]; taken: Set<string>; inputRef?: React.RefObject<HTMLInputElement | null> }) {
  const [focus, setFocus] = useState(false);
  const [active, setActive] = useState(0);
  const part = lastPart(value).part;
  const hits = useMemo(() => (focus ? matchContacts(contacts, part, taken) : []), [focus, contacts, part, taken]);
  useEffect(() => setActive(0), [part]);
  // The rows the list last had: after a pick (the new last part matches nobody) or a blur it closes, and it keeps them
  // while it fades out, not an empty box.
  const shown = useRef<Contact[]>([]);
  if (hits.length) shown.current = hits;
  const pick = (c: Contact) => onChange(pickInto(value, c));
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!hits.length) return;
    const take = () => (e.preventDefault(), e.stopPropagation());
    if (e.key === "ArrowDown") return take(), setActive((i) => Math.min(hits.length - 1, i + 1));
    if (e.key === "ArrowUp") return take(), setActive((i) => Math.max(0, i - 1));
    if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") return take(), pick(hits[active] ?? hits[0]);
    if (e.key === "Escape") return take(), setFocus(false);
  };
  const id = `mc-${field}`;
  return (
    <div className="mc-row">
      <Label htmlFor={id} className="mc-label">
        {label}
      </Label>
      {/* The suggestions: a listbox attached to the field (a popover under it); the focus stays in the field. */}
      <Popover open={hits.length > 0} onOpenChange={(o) => o || setFocus(false)}>
        <PopoverAnchor asChild>
          <div className="mc-field">
            <Input
              bare
              id={id}
              ref={inputRef}
              value={value}
              onChange={(e) => (onChange(e.target.value), setFocus(true))}
              onFocus={() => setFocus(true)}
              onBlur={() => window.setTimeout(() => setFocus(false), 120)}
              onKeyDown={onKey}
              autoComplete="off"
              spellCheck={false}
              role="combobox"
              aria-expanded={hits.length > 0}
              aria-controls={`${id}-list`}
              aria-autocomplete="list"
              aria-activedescendant={hits.length ? `${id}-o${active}` : undefined}
            />
          </div>
        </PopoverAnchor>
        <PopoverContent className="mc-suggest" role="listbox" id={`${id}-list`} aria-label={label} alignOffset={-8} onOpenAutoFocus={(e) => e.preventDefault()} onEscapeKeyDown={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()} onInteractOutside={(e) => e.target === inputRef?.current && e.preventDefault()}>
          {shown.current.map((c, i) => (
            <div key={c.email} id={`${id}-o${i}`} role="option" aria-selected={i === active} className={`mc-opt ${i === active ? "on" : ""}`} onMouseDown={(e) => (e.preventDefault(), pick(c))} onMouseMove={() => setActive(i)}>
              <span className="mc-opt-name">{c.name || c.email}</span>
              {c.name && <span className="mc-opt-mail">{c.email}</span>}
            </div>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function MailCompose({ sources, filtered, flash, onSent }: { sources: InboxSource[]; filtered: string | null; flash: (m: string, o?: { undo?: boolean }) => void; onSent?: (threadId: string | null) => void }) {
  const tr = useT();
  const [draft, setDraft] = useState<MailDraft | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [unsure, setUnsure] = useState<string | null>(null);
  // Send timing (SendTiming.tsx): "Remind me if no reply" (⌘⇧H) and Send later (⌘⇧↵).
  const [remindOpen, setRemindOpen] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  const refs = { to: useRef<HTMLInputElement>(null), cc: useRef<HTMLInputElement>(null), bcc: useRef<HTMLInputElement>(null) };
  const subject = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const mail = mailSources(sources);
  // The field to focus once the panel has rendered (it opens with the first empty one).
  const focusNext = useRef<"to" | "subject" | "body" | null>(null);
  useEffect(() => {
    const f = focusNext.current;
    if (!draft || !f) return;
    focusNext.current = null;
    (f === "body" ? body : f === "subject" ? subject : refs.to).current?.focus();
  });

  const open = useCallback(() => {
    const kept = readDraft();
    // A draft that was started keeps its channel; a new one goes out from the channel the list is filtered to.
    const d = kept && !isBlank(kept) ? kept : emptyDraft();
    setDraft({ ...d, source: sendingSource(sources, kept && !isBlank(kept) ? d.source : null, filtered) });
    void loadContacts().then(setContacts);
    focusNext.current = d.to.trim() ? (d.subject.trim() ? "body" : "subject") : "to";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, filtered]);
  useEffect(() => {
    const on = () => (draft ? panel.current?.querySelector<HTMLElement>("input, textarea")?.focus() : open());
    window.addEventListener(INBOX_COMPOSE, on);
    return () => window.removeEventListener(INBOX_COMPOSE, on);
  }, [draft, open]);
  // Every change is kept on this device, so a reload or leaving the Inbox loses nothing.
  useEffect(() => {
    if (draft) keepDraft(draft);
  }, [draft]);

  const set = (f: Partial<MailDraft>) => setDraft((d) => (d ? { ...d, ...f } : d));
  const close = useCallback(() => (setDraft(null), setUnsure(null)), []);
  const discard = () => (keepDraft(null), setDraft(null), flash(tr("Draft discarded")));
  // ⌘↵ sends after the person's undo window, held on the service (Undo puts the draft back here); `at`: Send later.
  const send = (anyway = false, at?: number) => {
    if (!draft) return;
    if (unsure && !anyway) return flash(tr("Check your Sent mail first: it may have gone out. Send anyway sends it again."));
    // One key per send attempt (`scope` in sendTimed): the service answers a repeat with the first answer and never
    // sends twice. After a send that may have left ("Not sure it went out") only "Send anyway" makes a new attempt.
    if (anyway) (endAttempt(COMPOSE_SCOPE), setUnsure(null));
    if (!draft.source) return flash(tr("Add a Gmail channel under Channels and style to send mail."));
    const bad = recipientsProblem(draft);
    if (bad) {
      if (bad.field !== "to") set({ extra: true });
      window.setTimeout(() => refs[bad.field].current?.focus(), 0);
      return flash(bad.bad ? tr("Not a mail address: {text}", { text: bad.bad }) : tr("Name who it goes to."));
    }
    if (!draft.text.trim() && !draft.subject.trim()) return flash(tr("Nothing to send: write a subject or a text.")), body.current?.focus();
    const payload = composePayload(draft);
    // Instant close: the toast tracks the send in the background; Undo or a failure brings the draft back.
    keepDraft(null);
    setDraft(null);
    if (at) flash(tr("Scheduled for {when}", { when: whenAt(at) }), { undo: true });
    sendTimed({ kind: "compose", scope: COMPOSE_SCOPE, source: draft.source, ...payload, sendAt: at, what: tr("Sent {name}", { name: draft.subject.trim() ? `“${draft.subject.trim().slice(0, 40)}”` : payload.body.to }) }).then(
      (r) => {
        onSent?.(r.item.thread ?? null);
      },
      (e: Error & { unsure?: boolean; network?: boolean }) => {
        if (e.unsure || /^Not sure it went out/.test(e.message)) return setUnsure(e.message);
        // No answer: the service may have the send. The same key again returns it, never a second mail.
        if (e.network) return flash(e.message);
        flash(tr("Not sent: {error}", { error: e.message }));
      },
    );
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (document.querySelector(".snd-menu")) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && e.shiftKey) return e.preventDefault(), e.stopPropagation(), !unsure && setLaterOpen(true);
    if ((e.key === "h" || e.key === "H") && (e.metaKey || e.ctrlKey) && e.shiftKey) return e.preventDefault(), e.stopPropagation(), setRemindOpen((x) => !x);
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return e.preventDefault(), e.stopPropagation(), send();
    if (e.key === "Escape") return e.preventDefault(), e.stopPropagation(), close();
  };
  // Esc and ⌘↵ also when the focus is on the panel itself (a click on its background), before the Inbox's own keys.
  useEffect(() => {
    if (!draft) return;
    const on = (e: KeyboardEvent) => {
      if (!panel.current?.contains(document.activeElement) || inOverlay(e)) return;
      // The snippet picker, Send later's picker and the Remind me menu close themselves first.
      if (snippetPickerOpen() || document.querySelector(".snd-menu") || document.activeElement?.closest(".snd-picker")) return;
      if (e.key === "Escape" && !document.activeElement?.closest(".mc-field")) (e.preventDefault(), e.stopImmediatePropagation(), close());
    };
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, [draft, close]);

  // A snippet's To, Cc and Bcc join the fields; its subject goes in only while the subject is empty.
  const applySnippet = useCallback((a: SnippetApply) =>
    setDraft((d) => d && { ...d, to: addRecipients(d.to, a.to), cc: addRecipients(d.cc, a.cc), bcc: addRecipients(d.bcc, a.bcc), subject: d.subject.trim() || !a.subject ? d.subject : a.subject, extra: d.extra || !!a.cc || !!a.bcc }), []);
  const taken = useMemo(() => (draft ? new Set([...emailsIn(draft.to), ...emailsIn(draft.cc), ...emailsIn(draft.bcc)]) : new Set<string>()), [draft]);
  if (!draft) return null;
  const from = mail.find((s) => s.id === draft.source);
  return (
    <div ref={panel} className="mc-panel" role="region" aria-label={tr("New mail")} onKeyDown={onKey} tabIndex={-1}>
      <header className="mc-head">
        <span className="mc-title">{draft.subject.trim() || tr("New mail")}</span>
        <span className="mc-sp" />
        {!draft.extra && (
          <Button variant="ghost" size="sm" tip={tr("Add Cc and Bcc")} onClick={() => (set({ extra: true }), window.setTimeout(() => refs.cc.current?.focus(), 0))}>
            {tr("Cc Bcc")}
          </Button>
        )}
        <IconButton size="sm" label={tr("Discard the draft")} tip={tr("Discard the draft")} onClick={discard}>
          <I.trash />
        </IconButton>
        <CloseX label={tr("Close, the draft stays")} tip={tr("Close, the draft stays · Esc")} onClick={close} />
      </header>
      {mail.length > 1 && (
        <div className="mc-row">
          <span className="mc-label">{tr("From")}</span>
          <Select ariaLabel={tr("Send from")} className="mc-from" value={draft.source ?? ""} onChange={(v) => set({ source: v })} options={mail.map((s) => ({ value: s.id, label: s.label ? `${s.label} · ${s.account}` : s.account }))} />
        </div>
      )}
      {mail.length === 1 && from && (
        <div className="mc-row">
          <span className="mc-label">{tr("From")}</span>
          <span className="mc-from-one muted">
            {from.account} · {channelName(from.channel)}
          </span>
        </div>
      )}
      <Recipients field="to" label={tr("To")} value={draft.to} onChange={(v) => set({ to: v })} contacts={contacts} taken={taken} inputRef={refs.to} />
      {draft.extra && <Recipients field="cc" label={tr("Cc")} value={draft.cc} onChange={(v) => set({ cc: v })} contacts={contacts} taken={taken} inputRef={refs.cc} />}
      {draft.extra && <Recipients field="bcc" label={tr("Bcc")} value={draft.bcc} onChange={(v) => set({ bcc: v })} contacts={contacts} taken={taken} inputRef={refs.bcc} />}
      <div className="mc-row">
        <Label htmlFor="mc-subject" className="mc-label">
          {tr("Subject")}
        </Label>
        <Input bare id="mc-subject" ref={subject} className="mc-subject" value={draft.subject} onChange={(e) => set({ subject: e.target.value })} spellCheck />
      </div>
      <Textarea bare ref={body} className="mc-body" value={draft.text} onChange={(e) => set({ text: e.target.value })} aria-label={tr("Text")} placeholder={tr("Write your mail…")} />
      <footer className="mc-foot">
        {unsure ? (
          <>
            <span className="mc-unsure">{tr("Not sure it went out. Check your Sent mail before you send again.")}</span>
            <Button variant="outline" size="sm" onClick={() => send(true)}>
              {tr("Send anyway")}
            </Button>
          </>
        ) : (
          <>
            <Button variant="primary" size="sm" kbd="⌘↵" disabled={!draft.source} onClick={() => send()}>
              {tr("Send")}
            </Button>
            <IconButton size="sm" label={tr("Send later")} tip={tr("Send later · ⌘⇧↵")} disabled={!draft.source} onClick={() => setLaterOpen(true)}>
              <I.clock />
            </IconButton>
            <RemindControl value={draft.remind ?? null} onChange={(remind) => set({ remind })} open={remindOpen} setOpen={setRemindOpen} keyHint="⌘⇧H" />
            <span className="mc-note muted">{tr("Esc closes, the draft stays.")}</span>
            <span className="mc-sp" />
            <SnippetBox box={body} text={draft.text} setText={(v) => set({ text: v })} to={draft.to} onApply={applySnippet} saveFrom={() => ({ subject: draft.subject, to: draft.to, cc: draft.cc, bcc: draft.bcc })} />
          </>
        )}
      </footer>
      {laterOpen && <TimePicker onPick={(r) => (setLaterOpen(false), r.at && send(false, r.at))} onClose={() => setLaterOpen(false)} />}
    </div>
  );
}
