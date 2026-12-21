// The reply box of a Slack conversation, like Slack's (docs/inbox.md, "Answering in Slack"): @ opens the workspace's
// people (↑↓, ↵ or Tab picks, Esc closes; the pick becomes a real mention when it is sent), ⌘B / ⌘I / ⌘⇧X wrap the
// selection in Slack's markers, a preview shows how formatted text will look, and a thread reply can go to the
// channel too. The rules are in slackview.ts; the box itself stays InboxPage's textarea.
import { useEffect, useId, useMemo, useState, type RefObject } from "react";
import type { SlackView } from "../kit/lib/slackview.mjs";
import { api } from "./api.ts";
import { useT } from "./i18n.ts";
import { SlackText } from "./SlackBody.tsx";
import { hasMarkup, insertMention, matchMembers, mentionPool, mentionQuery, toSlackText, wrapSelection, type Member } from "./slackview.ts";
import { Switch, Shimmer } from "./ui.tsx";
import { Popover, PopoverAnchor, PopoverContent } from "./components/ui/popover.tsx";
import { menuItem } from "./components/ui/dropdown-menu.tsx";
import { Label } from "./components/ui/label.tsx";

/** The workspace's people for one thread's channel, read once when the person first types @ (and kept per thread). */
const memberCache = new Map<string, Member[]>();
export function useSlackMembers(threadId: string, want: boolean): Member[] | null {
  const [list, setList] = useState<Member[] | null>(memberCache.get(threadId) ?? null);
  useEffect(() => {
    if (!want || list) return;
    let live = true;
    api.inboxSlackMembers(threadId).then((r) => {
      if (!live || !r.ok) return;
      memberCache.set(threadId, r.members ?? []);
      setList(r.members ?? []);
    }, () => {});
    return () => {
      live = false;
    };
  }, [threadId, want, list]);
  return list;
}

export function SlackCompose(props: {
  box: RefObject<HTMLTextAreaElement | null>;
  text: string;
  setText: (v: string) => void;
  threadId: string;
  view: SlackView | null;
  emoji: Record<string, string> | null;
  /** a thread in a channel (or a DM's thread): its reply can show in the channel too */
  thread: boolean;
  broadcast: boolean;
  setBroadcast: (v: boolean) => void;
  /** the people a send turns into mentions: the members once read */
  onMembers: (m: Member[]) => void;
}) {
  const { box, text, setText, view } = props;
  const tr = useT();
  const [caret, setCaret] = useState(0);
  const [at, setAt] = useState(0);
  const [closed, setClosed] = useState<number | null>(null);
  const query = mentionQuery(text, caret);
  const open = !!query && closed !== query.start;
  const members = useSlackMembers(props.threadId, open);
  const onMembers = props.onMembers;
  useEffect(() => {
    if (members) onMembers(members);
  }, [members, onMembers]);
  const pool = useMemo(() => mentionPool(view, members), [view, members]);
  const hits = useMemo(() => (open && query ? matchMembers(pool, query.q, 8) : []), [open, query?.q, pool]);
  useEffect(() => setAt(0), [query?.q]);
  const listId = useId();
  const listOpen = open && hits.length > 0;
  // The box drives the list: screen readers hear the person the arrows picked (aria-activedescendant).
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.setAttribute("aria-autocomplete", "list");
    if (listOpen) (el.setAttribute("aria-controls", listId), el.setAttribute("aria-activedescendant", `${listId}-${at}`));
    else (el.removeAttribute("aria-controls"), el.removeAttribute("aria-activedescendant"));
  }, [box, listOpen, listId, at]);

  // The box's caret, and the keys of the list and the formatting, on the textarea itself.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const sync = () => setCaret(el.selectionStart ?? 0);
    const pick = (m: Member) => {
      if (!query) return;
      const r = insertMention(el.value, query.start, el.selectionStart ?? query.start, m.name);
      setText(r.text);
      requestAnimationFrame(() => {
        el.setSelectionRange(r.caret, r.caret);
        setCaret(r.caret);
      });
    };
    const key = (e: KeyboardEvent) => {
      if (open && hits.length) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          setAt((a) => (a + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length);
          return;
        }
        if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          pick(hits[at] ?? hits[0]);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setClosed(query!.start);
          return;
        }
      }
      const mark = (e.metaKey || e.ctrlKey) && !e.altKey ? (e.key.toLowerCase() === "b" && !e.shiftKey ? "*" : e.key.toLowerCase() === "i" && !e.shiftKey ? "_" : e.key.toLowerCase() === "x" && e.shiftKey ? "~" : null) : null;
      if (mark) {
        e.preventDefault();
        e.stopPropagation();
        const r = wrapSelection(el.value, el.selectionStart, el.selectionEnd, mark);
        setText(r.text);
        requestAnimationFrame(() => el.setSelectionRange(r.s, r.e));
      }
    };
    el.addEventListener("keydown", key, true);
    el.addEventListener("keyup", sync);
    el.addEventListener("click", sync);
    el.addEventListener("input", sync);
    return () => {
      el.removeEventListener("keydown", key, true);
      el.removeEventListener("keyup", sync);
      el.removeEventListener("click", sync);
      el.removeEventListener("input", sync);
    };
  }, [box, open, hits, at, query, setText]);

  const pickClick = (m: Member) => {
    const el = box.current;
    if (!el || !query) return;
    const r = insertMention(el.value, query.start, caret, m.name);
    setText(r.text);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(r.caret, r.caret);
      setCaret(r.caret);
    });
  };
  const c = view?.channel;
  const where = c?.kind === "dm" ? tr("Also send as a direct message") : c?.kind === "group" ? tr("Also send to the group") : c?.name ? tr("Also send to #{channel}", { channel: c.name }) : tr("Also send to the channel");
  return (
    <div className="sl-compose">
      {/* The people to mention: a listbox attached to the reply box. The focus stays in the box (↑ ↓, ↵ or Tab, Esc
          are its keys above); a click picks one. */}
      <Popover open={listOpen} onOpenChange={(o) => !o && query && setClosed(query.start)}>
        <PopoverAnchor virtualRef={box as RefObject<HTMLTextAreaElement>} />
        <PopoverContent
          side="top"
          align="start"
          className="sl-mentions"
          role="listbox"
          id={listId}
          aria-label={tr("People to mention")}
          onOpenAutoFocus={(e) => e.preventDefault()}
          // Esc is the box's own key above (it must stop there, before the app's Esc): Radix leaves it alone.
          onEscapeKeyDown={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.target === box.current && e.preventDefault()}
        >
          {hits.map((m, i) => (
            <div key={m.id} id={`${listId}-${i}`} role="option" aria-selected={i === at} className={menuItem} data-highlighted={i === at ? "" : undefined} onMouseEnter={() => setAt(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pickClick(m)}>
              {m.avatar ? <img className="sl-mention-av" src={m.avatar} alt="" aria-hidden /> : <span className="sl-mention-av" aria-hidden />}
              <b>{m.name}</b>
              {m.full && <span className="muted">{m.full}</span>}
            </div>
          ))}
        </PopoverContent>
      </Popover>
      {open && members === null && !hits.length && <Shimmer className="sl-small">{tr("Loading people…")}</Shimmer>}
      {text.trim() && hasMarkup(text) && view && (
        <div className="sl-preview" aria-label={tr("How it looks in Slack")}>
          <span className="sl-small muted">{tr("Preview")}</span>
          <SlackText text={toSlackText(text, pool)} view={view} emoji={props.emoji} />
        </div>
      )}
      {props.thread && (
        <span className="sl-broadcast">
          <Switch id={`${listId}-bc`} checked={props.broadcast} onCheckedChange={props.setBroadcast} />
          <Label htmlFor={`${listId}-bc`} className="sl-broadcast-label">{where}</Label>
        </span>
      )}
    </div>
  );
}
