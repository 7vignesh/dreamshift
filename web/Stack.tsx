// The decision stack on the web (docs/cards.md "Decision stack"): the card that waits now, with its media (before and
// after), the person's questions and the agent's answers (CardQA.tsx), the keys (1–9 pick, ⌥1–9 or "?" a question on
// an option, ⌘I question or instructions in the reply box, S skip, → next, ← back, Z undo), and a tile per card with
// its state. The rules (which card, which order) are web/stack.ts; the server checks every pick.
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, sendKey, type StackCard, type StackSnapshot, type Task } from "./api.ts";
import { patchStackEvent } from "./eventstore.ts";
import { Badge, Button, CloseX, IconButton, Kbd, Shimmer } from "./ui.tsx";
import { Md } from "./md.tsx";
import { Checkbox } from "./components/ui/checkbox.tsx";
import { ExplainBtn, LinkChips, MediaList, useExplainKey } from "./Chat.tsx";
import { QuestionThread } from "./CardQA.tsx";
import { cardTarget, clearCardTarget, restoreTargetDraft, setCardTarget, takeTargetDraft, useCardTarget } from "./cardtarget.ts";
import { useT } from "./i18n.ts";
import { safeHref } from "./links.ts";
import { record } from "./undo.ts";
import { inOverlay, isTyping } from "./typing.ts";
import { useOwns } from "./chatowner.ts";
import { myId } from "./team.ts";
import { flashNote } from "./shot.ts";
import { ariaKeys, modKey } from "./keys.ts";
import { stepOf, stepText } from "./keymap.ts";
import { STACK_INSTRUCTIONS_KEY } from "./keymap.data.ts";
import {
  SKIP,
  applyPendingPicks,
  askingCard,
  countsOf,
  currentOf,
  decisionPhase,
  graceCountdownSec,
  graceDueAt,
  nextAfter,
  positionOf,
  prunePendingPicks,
  resolvePickConflict,
  shownCards,
  shownReset,
  stackLine,
  STATE_WORD,
  undoKind,
  unsentCards,
  waitingCard,
  waitsFor,
  type DecisionPhase,
  type PendingPick,
  type Shown,
  type StackEv,
} from "./stack.ts";
import { I } from "./icons.tsx";
import { FoldRow } from "./DecisionLook.tsx";
import { asksSomething } from "./dock.ts";

/** A number key (1–9) for the open card (App.tsx sends it; Dock.tsx exports the same name). */
const DOCK_KEY = "taskdesk:dock-key";
/** The server's default question for explaining a whole card (server/cardqa.ts defaultQuestion('card')). */
const EXPLAIN_CARD_Q = "Explain this card before I decide.";

const STATE_TONE: Record<StackCard["state"], "neutral" | "outline" | "ok" | "bad" | "warn" | "now"> = {
  open: "outline",
  back: "warn",
  decided: "neutral",
  running: "ok",
  done: "neutral",
  failed: "bad",
  withdrawn: "outline",
};

export function StateBadge({ c }: { c: StackCard }) {
  const tr = useT();
  return (
    <Badge tone={STATE_TONE[c.state]} size="sm" className={`stack-state ${c.state}`}>
      {tr(STATE_WORD[c.state])}
    </Badge>
  );
}

/** The stack's card that waits now, the last thing in the chat's stream (Dock.tsx OpenCards). One look for every card:
 *  the question and its context, the options (each with its "?"), then centred: "Question or instructions" (⌘I) and
 *  Skip (S), the tiles of every card between ← and →, and one line of status. Every text goes into the chat's reply
 *  box (cardtarget.ts), never into a field on the card. */
export function StackDock({ task, stack, onClose }: StackDockProps) {
  const latest = useRef(onClose);
  latest.current = onClose;
  const close = useCallback((stackId: string) => latest.current(stackId), []);
  return <StackDockCard task={task} stack={stack} onClose={close} />;
}

type StackDockProps = { task: Task; stack: StackEv; onUndo?: () => void; onClose: (stackId: string) => Promise<unknown> };

/** It draws again only when the stack event or the task changes (events keep their object while unchanged,
 *  eventstore.ts): the chat draws on every live event and task update while an agent works, and each drew the whole card
 *  (its markdown, options and tiles) under the person's scroll. It reads only `task.id`; its close action is called
 *  through a ref (StackDock), so the newest one always runs. A new prop it reads goes into this compare. */
const StackDockCard = memo(StackDockView, (a, b) => a.task.id === b.task.id && a.stack === b.stack && a.onClose === b.onClose);

function StackDockView({ task, stack, onClose }: StackDockProps) {
  const tr = useT();
  const root = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<string | null>(null);
  const [flushing, setFlushing] = useState(false);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [leftOut, setLeftOut] = useState<number[]>([]);
  // Read when a text is sent: `ask` runs from the reply box's target, a closure made when the box was pointed here.
  const leftOutRef = useRef(leftOut);
  leftOutRef.current = leftOut;
  const [error, setError] = useState<string | null>(null);
  // Optimistic local picks and in-flight HTTP ids: applied on top of `stack.cards` so rapid sequential picks or lagging
  // WebSocket updates never bounce back to a card whose decision is already saving/processing.
  const [pendingPicks, setPendingPicks] = useState<Record<string, PendingPick>>({});
  const pendingRef = useRef<Record<string, PendingPick>>({});
  pendingRef.current = pendingPicks;
  const [inFlightIds, setInFlightIds] = useState<Set<string>>(() => new Set());
  const inFlightRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    setPendingPicks((prev) => {
      const next = prunePendingPicks(stack.cards, prev);
      pendingRef.current = next;
      return next;
    });
  }, [stack.cards]);
  const effectiveStack = useMemo<StackEv>(
    () => ({ ...stack, cards: applyPendingPicks(stack.cards, pendingPicks) }),
    [stack, pendingPicks],
  );
  // Read by `ask`, which runs from the reply box's target (a closure of an earlier render): the stack as it is now.
  const stackRef = useRef(stack);
  stackRef.current = stack;
  const effectiveRef = useRef(effectiveStack);
  effectiveRef.current = effectiveStack;
  const allDecided = !effectiveStack.cards.some(waitingCard);
  const anyInFlight = inFlightIds.size > 0;
  const unsent = useMemo(() => unsentCards(effectiveStack.cards), [effectiveStack.cards]);
  const dueAt = useMemo(() => graceDueAt(effectiveStack.cards), [effectiveStack.cards]);
  const flushNow = async () => {
    if (flushing || anyInFlight || !unsent.length) return;
    setError(null);
    setFlushing(true);
    try {
      const res = await api.stackFlush(task.id, stack.id);
      syncFromPayload(res);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) syncFromPayload(e.data as { stack?: StackSnapshot; card?: StackCard });
      setError((e as Error).message);
    } finally {
      setFlushing(false);
    }
  };
  // The card on screen stays there while the stack changes under it (an answer brings another card back to its place).
  const [pin, setPin] = useState<string | null>(null);
  const [info, setInfo] = useState<{ card: string; text: string } | null>(null);
  const pinned = pin && effectiveStack.cards.some((c) => c.id === pin && waitingCard(c)) ? pin : null;
  const card = currentOf(effectiveStack, [], at ?? pinned);
  useEffect(() => {
    if (card && waitingCard(card) && card.id !== pin) setPin(card.id);
  }, [card, pin]);
  const counts = countsOf(effectiveStack);
  const pos = card ? positionOf(effectiveStack, card.id) : null;
  const blocked = card ? waitsFor(effectiveStack, card) : [];
  const monitorMode = allDecided && at === null;
  const decidedView = !!card && !waitingCard(card) && !monitorMode;
  const phase: DecisionPhase | null = card ? decisionPhase(card, inFlightIds) : null;
  // A new card on screen starts clean: every item ticked, no error.
  const shownId = monitorMode ? null : (card?.id ?? null);
  const shownRev = card?.rev ?? 0;
  // `lastShown`: the card and revision seen last (`shownReset` in stack.ts, the rule of every client).
  const lastShown = useRef<Shown>({ id: null, rev: 0 });
  const reset = shownReset(lastShown.current, { id: shownId, rev: shownRev });
  if (reset !== "none") {
    lastShown.current = { id: shownId, rev: shownRev };
    if (leftOut.length) setLeftOut([]);
    if (reset === "all" && error) setError(null);
  }
  // A target in the reply box belongs to the card it was set on: another card on screen takes it away.
  useEffect(() => {
    const t = cardTarget(task.id);
    if (t && t.card.startsWith(`${stack.id}:`) && t.card !== `${stack.id}:${shownId ?? ""}`) clearCardTarget(task.id);
  }, [shownId, stack.id, task.id]);
  useEffect(() => () => clearCardTarget(task.id, undefined), [task.id]);

  const go = (id: string | null) => {
    setError(null);
    setInfo(null);
    setAt(id);
    if (id === null) setPin(null);
  };
  const advanceTo = (nextId: string | null) => {
    setError(null);
    setAt(null);
    setPin(nextId);
  };
  const setCardPending = (cardId: string, entry: PendingPick | null) => {
    setPendingPicks((prev) => {
      const next = { ...prev };
      if (entry) next[cardId] = entry;
      else delete next[cardId];
      pendingRef.current = next;
      return next;
    });
  };
  const setCardInFlight = (cardId: string, on: boolean) => {
    const next = new Set(inFlightRef.current);
    if (on) next.add(cardId);
    else next.delete(cardId);
    inFlightRef.current = next;
    setInFlightIds(next);
  };
  const syncFromPayload = (payload: { stack?: StackSnapshot; card?: StackCard } | null | undefined) => {
    if (!payload) return;
    if (payload.stack || payload.card) patchStackEvent(task.id, stack.id, payload);
  };

  /** A question or instructions on the card or one of its options: it goes to the agent, and the person goes on with
   *  the next card; a question comes back with the answer (web/stack.ts queueOf). Instructions on the whole card the
   *  server decides it with (`decided`, Skip with the text as its note): like a pick, with Undo. */
  const ask = async (target: StackCard, text: string, index?: number) => {
    // The card as it is now, with a pick on its way applied (another device may have decided or changed it since the
    // reply box was pointed here; a pick of this person may still be in flight).
    const asked = effectiveRef.current.cards.find((c) => c.id === target.id) ?? target;
    const wasWaiting = waitingCard(asked);
    const onScreen = lastShown.current.id === asked.id;
    // The card's left-out items when the text goes: a failed text brings the card back with them, not the next card's.
    const askedOut = leftOutRef.current;
    setError(null);
    // The next card shows at once, before the server answers (it may first let a small model read the text, up to
    // 8 s; Tim, 21.12.2026: "going to the next field doesn't feel instant"). Text on the whole card without a "?" will
    // most likely decide it (Skip with the text as its note, server cardqaflow.ts stackTextAsks): it shows as decided
    // (saving) meanwhile, like a pick. A question goes to the agent and this card comes back with the answer.
    const whole = wasWaiting && index === undefined && onScreen;
    const likelyDecides = whole && !asksSomething(text);
    const entry: PendingPick | null = likelyDecides ? { option: SKIP, label: tr("Instructions only"), note: text, rev: asked.rev, at: Date.now() } : null;
    if (entry) {
      setCardPending(asked.id, entry);
      setCardInFlight(asked.id, true);
    }
    const ahead = { ...pendingRef.current, ...(entry ? { [asked.id]: entry } : {}) };
    const now = stackRef.current;
    const next = whole ? nextAfter({ ...now, cards: applyPendingPicks(now.cards, ahead) }, [], asked.id) : null;
    const moved = whole && (likelyDecides || (!!next && next !== asked.id));
    if (moved) {
      setInfo(likelyDecides ? null : { card: asked.id, text: tr("The agent’s reply will appear on the card.") });
      advanceTo(next);
    }
    try {
      const res = await api.stackAsk(task.id, stack.id, asked.id, text, index);
      if (entry) setCardPending(asked.id, null);
      syncFromPayload(res);
      if (res.decided) {
        record(tr("Decided {card}: {label}", { card: asked.id, label: tr("Instructions only") }), async () => {
          const u = await api.stackUndo(task.id, stack.id, asked.id);
          syncFromPayload(u);
          setAt(null);
          setPin(asked.id);
        });
        // A "?" the server read as a decision after all: no "reply will appear" note for it.
        if (moved) {
          setInfo((i) => (i?.card === asked.id ? null : i));
          return true;
        }
        setInfo(null);
        if (lastShown.current.id === asked.id) advanceTo(nextAfter(res.stack ?? effectiveRef.current, [], asked.id));
        return true;
      }
      // The server read it as a question: the card waits again and gets the agent's answer.
      if (moved) {
        if (likelyDecides) setInfo({ card: asked.id, text: tr("The agent’s reply will appear on the card.") });
        return true;
      }
      if (lastShown.current.id !== asked.id) return true;
      const later = wasWaiting ? nextAfter(effectiveRef.current, [], asked.id) : null;
      if (later && later !== asked.id) {
        setInfo({ card: asked.id, text: tr("The agent’s reply will appear on the card.") });
        advanceTo(later);
      } else setInfo(null);
      return true;
    } catch (e) {
      if (entry) setCardPending(asked.id, null);
      if (e instanceof ApiError && e.status === 409) syncFromPayload(e.data as { stack?: StackSnapshot; card?: StackCard });
      if (moved) {
        // Back to the card, and the reply box points at it again: the caller puts the text back there.
        setInfo(null);
        setAt(asked.id);
        // The card counts as shown already, so the reset of a newly shown card does not drop the error below.
        lastShown.current = { id: asked.id, rev: asked.rev };
        setLeftOut(askedOut);
        setCardTarget({
          task: task.id,
          card: `${stack.id}:${asked.id}`,
          label: tr("Question or instructions · {card}", { card: asked.id }),
          send: (t) => ask(asked, t),
        });
      }
      if (moved || lastShown.current.id === asked.id) setError((e as Error).message);
      return false;
    } finally {
      if (entry) setCardInFlight(asked.id, false);
    }
  };
  /** Points the chat's reply box at this card (or one of its options): the text typed there goes to the agent. */
  const openTarget = (k?: number) => {
    if (monitorMode) {
      setCardTarget({
        task: task.id,
        card: `${stack.id}:`,
        label: tr("Question on the stack · {title}", { title: stack.title }),
        send: async (text) => {
          const last = [...effectiveRef.current.cards].reverse().find((c) => c.state !== "withdrawn");
          return last ? ask(last, text) : false;
        },
      });
      return;
    }
    if (!card) return;
    const target = card;
    const o = k === undefined ? undefined : target.options[k];
    setCardTarget({
      task: task.id,
      card: `${stack.id}:${target.id}`,
      label: o
        ? tr("Question on option {n} · {label}", { n: (k ?? 0) + 1, label: o.label })
        : tr("Question or instructions · {card}", { card: target.id }),
      send: (text) => ask(target, text, k),
    });
  };
  const navigate = (direction: 1 | -1) => {
    // Both arrows only move along the tiles; nothing is decided or deferred. Skip (S) decides a card.
    const cards = shownCards(effectiveStack);
    if (!cards.length) return;
    const index = monitorMode || !card ? (direction === 1 ? -1 : 0) : cards.findIndex((entry) => entry.id === card.id);
    const next = cards[(index + direction + cards.length) % cards.length];
    go(next.id);
  };

  /** Undo (or ask to undo) a specific card on this stack, patching the store immediately from the response. */
  const undoCard = async (target: StackCard) => {
    if (undoing === target.id || inFlightRef.current.has(target.id)) return;
    setError(null);
    setUndoing(target.id);
    try {
      const res = await api.stackUndo(task.id, stack.id, target.id);
      setCardPending(target.id, null);
      syncFromPayload(res);
      if (res.kind === "ask") {
        flashNote(tr("Asked the agent to undo {card}", { card: target.id }));
      } else {
        setAt(null);
        setPin(target.id);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) syncFromPayload(e.data as { stack?: StackSnapshot; card?: StackCard });
      setError((e as Error).message);
    } finally {
      setUndoing((id) => (id === target.id ? null : id));
    }
  };

  /** An option (0–8), or SKIP: the card is done for the person without an option. Text that waits in the reply box
   *  for this card goes with it as its note (with Skip it is the whole answer); Undo (Z) opens it again. */
  const pick = async (k: number) => {
    if (!card || !waitingCard(card) || inFlightRef.current.has(card.id)) return;
    const t = cardTarget(task.id);
    const mineTarget = t?.card === `${stack.id}:${card.id}`;
    const o = k === SKIP ? { label: "" } : card.options[k];
    if (!o) return;
    const note = mineTarget ? takeTargetDraft(task.id) : "";
    if (mineTarget) clearCardTarget(task.id);
    const label = k === SKIP ? (note ? tr("Instructions only") : tr("Skipped")) : o.label;
    const pickedCard = card;
    const pickedLeftOut = [...leftOut];
    const entry: PendingPick = {
      option: k,
      label,
      ...(note ? { note } : {}),
      ...(pickedLeftOut.length ? { skip: pickedLeftOut } : {}),
      rev: pickedCard.rev,
      at: Date.now(),
    };
    const nextPending = { ...pendingRef.current, [pickedCard.id]: entry };
    const nextEffective: StackEv = { ...stack, cards: applyPendingPicks(stack.cards, nextPending) };
    const next = nextAfter(nextEffective, [], pickedCard.id);
    setCardPending(pickedCard.id, entry);
    setCardInFlight(pickedCard.id, true);
    setInfo(null);
    advanceTo(next);
    const idempKey = sendKey();
    try {
      const res = await api.stackPick(
        task.id,
        stack.id,
        pickedCard.id,
        k,
        pickedCard.rev,
        { ...(note ? { note } : {}), ...(pickedLeftOut.length ? { skip: pickedLeftOut } : {}) },
        idempKey,
      );
      setCardPending(pickedCard.id, null);
      syncFromPayload(res);
      record(k === SKIP && !note ? tr("Skipped {card}", { card: pickedCard.id }) : tr("Decided {card}: {label}", { card: pickedCard.id, label }), async () => {
        const u = await api.stackUndo(task.id, stack.id, pickedCard.id);
        syncFromPayload(u);
        setAt(null);
        setPin(pickedCard.id);
      });
    } catch (e) {
      setCardPending(pickedCard.id, null);
      if (e instanceof ApiError && e.status === 409) {
        const payload = e.data as { stack?: StackSnapshot; card?: StackCard };
        syncFromPayload(payload);
        const serverCard = payload.card ?? payload.stack?.cards.find((c) => c.id === pickedCard.id);
        if (serverCard) {
          const kind = resolvePickConflict(serverCard, k, myId());
          if (kind === "same") return; // Already decided with the same option (stale client / double-tap).
          if (kind === "withdrawn") {
            setInfo({ card: pickedCard.id, text: e.message });
            return;
          }
          if (kind === "other") {
            setAt(pickedCard.id);
            setInfo({ card: "", text: e.message });
            return;
          }
        } else if (payload.stack?.closed) {
          return;
        }
      }
      // Genuine error or agent updated card (`changed`): the typed note goes back into the reply box, nothing is lost.
      setAt(pickedCard.id);
      // Returning to the failed pick is a retry, not a fresh card. A newer revision still resets the checklist.
      lastShown.current = { id: pickedCard.id, rev: pickedCard.rev };
      restoreTargetDraft(task.id, note);
      setLeftOut(pickedLeftOut);
      setError((e as Error).message);
    } finally {
      setCardInFlight(pickedCard.id, false);
    }
  };

  // Close goes off the screen at once (App.tsx patches the stack event as closed, optimistic.ts) and the call runs
  // behind; a refused close brings the stack back and says why (Tim, 15.12.2026: it waited for the round trip).
  const closeStack = async () => {
    if (anyInFlight) return;
    const title = stack.title;
    try {
      await onClose(stack.id);
      record(tr("Closed {title}", { title }), async () => {
        const res = await api.stackClose(task.id, stack.id, true);
        syncFromPayload(res);
      });
    } catch (e) {
      flashNote(tr("Not closed: {error}", { error: (e as Error).message }));
    }
  };
  const skip = () => void pick(SKIP);
  const keys = useRef({ pick, navigate, skip, openTarget, decidedView, go, flushNow, hasUnsent: unsent.length > 0 });
  keys.current = { pick, navigate, skip, openTarget, decidedView, go, flushNow, hasUnsent: unsent.length > 0 };
  useExplainKey(!!card && !decidedView && !monitorMode, (k) => card && k < card.options.length && openTarget(k));
  const mine = useOwns();
  useEffect(() => {
    const num = (e: Event) => {
      if (mine()) void keys.current.pick((e as CustomEvent<number>).detail - 1);
    };
    const hasVisibleDialog = () =>
      Array.from(document.querySelectorAll("[role=dialog]")).some((el) => !el.closest("[hidden]") && el.getClientRects().length > 0);
    const letters = (e: KeyboardEvent) => {
      if (!mine() || !root.current?.getClientRects().length || e.defaultPrevented || hasVisibleDialog()) return;
      const elsewhere = () => inOverlay(e) || !!document.activeElement?.closest(".term, .xterm, iframe, webview");
      // Shift+Enter sends the decisions that wait out their 5 s at once.
      if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === "Enter" && !isTyping(e) && keys.current.hasUnsent) {
        if (elsewhere()) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) void keys.current.flushNow();
        return;
      }
      if (modKey(e) && !(e.metaKey && e.ctrlKey)) {
        if (e.key === "Enter" && !isTyping(e) && !monitorMode) {
          if (elsewhere()) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!e.repeat) void keys.current.pick(0);
          return;
        }
        const step = stepOf(e);
        if (step && stepText(step) === STACK_INSTRUCTIONS_KEY) {
          if (elsewhere()) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!e.repeat) keys.current.openTarget();
          return;
        }
      }
      if (isTyping(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key === "Escape" && keys.current.decidedView) {
        e.preventDefault();
        e.stopImmediatePropagation();
        keys.current.go(null);
        return;
      }
      const arrow = e.key === "ArrowRight" || e.key === "ArrowLeft";
      if (arrow && document.activeElement?.closest(".rp-tabs")) return;
      const skipKey = e.key.toLowerCase() === "s" && !monitorMode && !keys.current.decidedView;
      if (!arrow && !skipKey) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (skipKey) {
        if (!e.repeat) keys.current.skip();
      } else keys.current.navigate(e.key === "ArrowRight" ? 1 : -1);
    };
    window.addEventListener(DOCK_KEY, num);
    window.addEventListener("keydown", letters, true);
    return () => {
      window.removeEventListener(DOCK_KEY, num);
      window.removeEventListener("keydown", letters, true);
    };
  }, [monitorMode]);

  const phaseText =
    phase === "saving"
      ? tr("Saving your answer…")
      : phase === "queued"
        ? tr("Queued for the agent · Undo is instant")
        : phase === "sent"
          ? tr("Sent to the agent · processing")
          : phase === "running"
            ? tr("Agent is working on this")
            : null;
  // One line under the tiles: where the person is, and what the agent does with the rest.
  const status = [
    monitorMode ? tr("All decided") : pos ? tr("Card {n} of {of}", { n: pos.n, of: pos.of }) : "",
    !monitorMode && counts.waiting ? tr("{n} wait", { n: counts.waiting }) : "",
    counts.running ? tr("{n} running", { n: counts.running }) : "",
    counts.done ? tr("{n} done", { n: counts.done }) : "",
    counts.failed ? tr("{n} failed", { n: counts.failed }) : "",
  ].filter(Boolean).join(" · ");
  const sending = unsent.length > 0;
  const targetOn = useCardTarget(task.id);
  const targetHere = targetOn?.card === `${stack.id}:${monitorMode ? "" : (card?.id ?? "")}`;

  return (
    <div ref={root} className="dock-card stack-card" aria-label={tr("Decision stack")}>
      <div className="stack-head">
        <span className="stack-title">{effectiveStack.title}</span>
        {/* Where the person is, in the corner: "4 / 14" (the tiles show each card's state; the counts are its tooltip),
            or the decisions that wait to go out. */}
        <span className="stack-count" role="status" aria-live="polite" data-tip={status}>
          {sending ? (
            <>
              <GraceCountdown dueAt={dueAt} flushing={flushing} />
              <Button size="sm" variant="ghost" disabled={flushing || anyInFlight} onClick={() => void flushNow()} kbd="⇧↵" tip={tr("Send queued decisions to the agent right away")}>
                {tr("Send now")}
              </Button>
            </>
          ) : monitorMode ? (
            tr("All decided")
          ) : pos ? (
            `${pos.n} / ${pos.of}`
          ) : null}
        </span>
        {!anyInFlight && (
          <CloseX className="stack-close" label={tr("Close decision stack")} tip={tr("Close without deciding the rest")} onClick={() => void closeStack()} />
        )}
      </div>
      {monitorMode || !card ? (
        <div className="dock-body">
          {error && <div className="stack-banner error">{error}</div>}
          <div className="stack-empty">{tr("Every card is decided. The agent works on them; a tile shows each card with its answer.")}</div>
        </div>
      ) : (
        <div className="dock-body" data-card={card.id}>
          {decidedView && (
            <div className="stack-kicker">
              <StateBadge c={card} />
            </div>
          )}
          {card.state === "back" && card.note && <div className="stack-banner back">↩ {tr("Came back")}: {card.note}</div>}
          {card.changed && waitingCard(card) && <div className="stack-banner changed">↻ {tr("Changed by the agent")}{card.changed.why ? `: ${card.changed.why}` : ""}</div>}
          {blocked.length > 0 && <div className="stack-banner wait">⏸ {tr("Waits for {ids}. You can still decide it now.", { ids: blocked.join(", ") })}</div>}
          {(card.qa?.some((q) => !q.a) || askingCard(card)) && <div className="stack-banner asking" role="status">{tr("Waiting for the agent’s reply. You can decide the other cards now.")}</div>}
          {info && card.id !== info.card && <div className="stack-banner info">{info.text}</div>}
          {error && <div className="stack-banner error">{error}</div>}
          <Md text={card.question} className="dock-q" card />
          {(card.context || card.explain || !!card.risks?.length) && (
            <div className="dock-text dock-ctx">
              <Md text={cardText(card)} />
            </div>
          )}
          {!!card.media?.length && <MediaList paths={card.media} captions={card.captions} />}
          <LinkChips links={card.links} />
          <QuestionThread qa={card.qa} option={null} />
          {!!card.items?.length && (
            <div className="stack-items">
              {card.items.map((it, i) => {
                const href = safeHref(it.url);
                const skippedItems = decidedView ? (card.decision?.skip ?? []) : leftOut;
                return (
                  <label key={it.label + i} className="stack-item">
                    <Checkbox checked={!skippedItems.includes(i)} disabled={!waitingCard(card)} onCheckedChange={(on) => setLeftOut((l) => (on === true ? l.filter((x) => x !== i) : [...l, i]))} />
                    {href ? (
                      <a href={href} target="_blank" rel="noreferrer">
                        {it.label}
                      </a>
                    ) : (
                      it.label
                    )}
                  </label>
                );
              })}
            </div>
          )}
          {decidedView ? (
            <div className="stack-decided">
              <div>
                {card.decision ? tr("Your answer: {label}", { label: card.decision.label }) : tr(STATE_WORD[card.state])}
                {card.decision?.note ? ` · ${card.decision.note}` : ""}
              </div>
              {phaseText && (
                <div className="stack-phase-line" role="status">
                  {phase === "saving" ? <Shimmer>{phaseText}</Shimmer> : phaseText}
                </div>
              )}
              {card.note && <div className="stack-note">{card.note}</div>}
              {card.link && <LinkChips links={[card.link]} />}
            </div>
          ) : (
            <div className="dock-opts">
              {card.options.map((o, k) => (
                <Fragment key={o.label + k}>
                  <div className="dock-opt-wrap">
                    {/* design-lint: allow the same option button as the question card's (Dock.tsx), shared look in dock-opt */}
                    <button
                      type="button"
                      className={`dock-opt${k === 0 ? " first" : ""}`}
                      disabled={inFlightIds.has(card.id)}
                      onClick={() => void pick(k)}
                      aria-keyshortcuts={ariaKeys(k < 9 && k + 1)}
                    >
                      {k < 9 && <Kbd hint>{k + 1}</Kbd>}
                      <span className="opt-text">
                        <span className="opt-label">{o.label}</span>
                        {o.description && <span className="opt-desc">{o.description}</span>}
                      </span>
                      {k === 0 && !/recommend/i.test(o.label) && <span className="dock-rec">{tr("Recommended")}</span>}
                    </button>
                    <ExplainBtn n={k + 1} keys what="option" label={o.label} asked={!!card.qa?.some((q) => q.option === k)} onExplain={() => openTarget(k)} />
                  </div>
                  <QuestionThread qa={card.qa} option={k} />
                </Fragment>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="stack-foot">
        <div className="stack-actions">
          <Button variant="outline" onClick={() => openTarget()} kbd={STACK_INSTRUCTIONS_KEY} aria-pressed={targetHere} tip={tr("Type it in the reply box; an option or Skip takes it along")}>
            {monitorMode ? tr("Question on the stack") : tr("Question or instructions")}
          </Button>
          {!monitorMode && card && waitingCard(card) && (
            <Button variant="outline" disabled={inFlightIds.has(card.id)} onClick={skip} kbd="S" tip={tr("Done without an option; Z opens it again")}>
              {tr("Skip")}
            </Button>
          )}
          {decidedView && undoKind(card) && (
            <Button
              variant="outline"
              disabled={undoing === card.id || phase === "saving"}
              onClick={() => void undoCard(card)}
              tip={undoKind(card) === "undo" ? tr("The card waits for you again") : tr("Asks the agent to take it back")}
            >
              {undoKind(card) === "undo" ? tr("Change answer") : tr("Ask to undo")}
            </Button>
          )}
        </div>
        <div className="stack-nav">
          <IconButton onClick={() => navigate(-1)} label={tr("Previous card")} tip={`${tr("Previous card")} · ←`} aria-keyshortcuts="ArrowLeft">
            <I.chevronLeft />
          </IconButton>
          <Tiles stack={effectiveStack} current={monitorMode ? null : (card?.id ?? null)} inFlight={inFlightIds} onGo={go} />
          <IconButton onClick={() => navigate(1)} label={tr("Next card")} tip={`${tr("Next card")} · →`} aria-keyshortcuts="ArrowRight">
            <I.chevron />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

/** A card's text under its question: the context, and what older stacks still send apart (plain words, risks). */
function cardText(c: StackCard): string {
  const parts = [c.context?.trim(), c.explain?.trim()];
  if (c.risks?.length) parts.push(c.risks.map((r) => `- ${r}`).join("\n"));
  return parts.filter(Boolean).join("\n\n");
}

/** One tile per card, in the stack's order: a number while it waits, its state after, the card on screen framed.
 *  A click shows that card. Many cards scroll sideways; the one on screen stays in view. */
function Tiles({ stack, current, inFlight, onGo }: { stack: StackEv; current: string | null; inFlight: ReadonlySet<string>; onGo: (id: string) => void }) {
  const tr = useT();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);
  // A mouse wheel moves the row sideways (a trackpad already does).
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.deltaX || !e.deltaY || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  return (
    <div ref={box} className="stack-tiles" role="group" aria-label={tr("Cards")}>
      {shownCards(stack).map((c, i) => {
        const phase = decisionPhase(c, inFlight);
        const statusWord = phase === "saving" ? tr("Saving…") : phase === "sent" ? tr("Sent to the agent") : tr(STATE_WORD[c.state]);
        const mark = c.state === "done" ? "✓" : c.state === "failed" ? "!" : c.state === "running" || phase === "sent" ? "…" : waitingCard(c) ? String(i + 1) : "";
        return (
          // design-lint: allow one small tile per card, a whole-row button would not fit 50 of them
          <button
            key={c.id}
            type="button"
            className={`stack-tile ${c.state}${phase === "sent" ? " sent" : ""}${askingCard(c) ? " asking" : ""}${c.id === current ? " cur" : ""}`}
            onClick={() => onGo(c.id)}
            data-tip={`${c.id} · ${statusWord}${c.decision ? ` · ${c.decision.label}` : ""}`}
            aria-label={`${c.id}: ${statusWord}`}
            aria-current={c.id === current || undefined}
          >
            {mark}
          </button>
        );
      })}
    </div>
  );
}

/** Every card of a past stack with its state and answer (StackRow): a click shows the card in full. */
export function Overview({ stack, onGo, allowWithdrawn = false }: { stack: StackEv; onGo?: (id: string) => void; allowWithdrawn?: boolean }) {
  const tr = useT();
  const rows = stack.cards.filter((c) => allowWithdrawn || c.state !== "withdrawn");
  return (
    <div className="stack-overview-wrap">
      <div className="stack-overview">
        <table>
          <thead>
            <tr>
              <th>{tr("State")}</th>
              <th>{tr("Card")}</th>
              <th>{tr("Answer")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => {
              const clickable = !!onGo;
              return (
                <tr key={c.id} onClick={clickable ? () => onGo(c.id) : undefined} className={clickable ? "go" : undefined}>
                  <td>
                    <StateBadge c={c} />
                  </td>
                  <td className="q">
                    <span className="stack-id">{c.id}</span> {c.question}
                    {c.note && <div className="stack-note">{c.note}</div>}
                  </td>
                  <td>
                    {c.decision?.label ?? ""}
                    {c.decision?.note && <div className="stack-note">{c.decision.note}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** One card of a past decision stack, opened read-only from StackRow so every detail stays inspectable afterwards. */
function PastStackCard({ stack, card, onBack, onGo }: { stack: StackEv; card: StackCard; onBack: () => void; onGo: (id: string) => void }) {
  const tr = useT();
  const cards = stack.cards;
  const idx = cards.findIndex((c) => c.id === card.id);
  const step = (dir: -1 | 1) => {
    if (cards.length < 2 || idx < 0) return;
    onGo(cards[(idx + dir + cards.length) % cards.length].id);
  };
  const skipped = new Set(card.decision?.skip ?? []);
  return (
    <div className="stack-past">
      <div className="stack-past-nav">
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← {tr("Overview")}
        </Button>
        <span className="stack-meta">{tr("{n} of {of}", { n: idx + 1, of: cards.length })}</span>
        {cards.length > 1 && (
          <div className="stack-nav">
            <Button size="sm" variant="ghost" onClick={() => step(-1)} aria-label={tr("Previous card")} tip={tr("Previous card")}>
              ←
            </Button>
            <Button size="sm" variant="ghost" onClick={() => step(1)} aria-label={tr("Next card")} tip={tr("Next card")}>
              →
            </Button>
          </div>
        )}
      </div>
      <div className="stack-past-body">
        <div className="stack-kicker">
          <span className="stack-id">{card.id}</span>
          <StateBadge c={card} />
        </div>
        <Md text={card.question} className="ask-q" />
        {(card.context || card.explain || !!card.risks?.length) && <Md text={cardText(card)} className="ask-ctx" />}
        {!!card.media?.length && <MediaList paths={card.media} captions={card.captions} />}
        <LinkChips links={card.links} />
        <QuestionThread qa={card.qa} option={null} />
        {!!card.items?.length && (
          <div className="stack-items">
            {card.items.map((it, i) => {
              const href = safeHref(it.url);
              const leftOut = skipped.has(i);
              return (
                <div key={it.label + i} className={`stack-item${leftOut ? " skipped" : ""}`}>
                  {leftOut ? <span className="past-dot" /> : <I.check />}
                  {href ? (
                    <a href={href} target="_blank" rel="noreferrer">
                      {it.label}
                    </a>
                  ) : (
                    <span>{it.label}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {!!card.options.length && (
          <div className="past-opts">
            {card.options.map((o, k) => {
              const picked = card.decision?.option === k;
              return (
                <Fragment key={o.label + k}>
                  <div className={`past-opt${picked ? " picked" : ""}`}>
                    {picked ? <I.check /> : <span className="past-dot" />}
                    <span>
                      {o.label}
                      {o.description && <span className="opt-desc"> · {o.description}</span>}
                    </span>
                  </div>
                  <QuestionThread qa={card.qa} option={k} />
                </Fragment>
              );
            })}
          </div>
        )}
        {(card.decision?.option === SKIP || card.decision?.note || card.note || card.link) && (
          <div className="stack-decided">
            {card.decision?.option === SKIP && <div>{tr("Your answer: {label}", { label: card.decision.label })}</div>}
            {card.decision?.note && <div className="fold-note">{card.decision.note}</div>}
            {card.note && <div className="stack-note">{card.note}</div>}
            {card.link && <LinkChips links={[card.link]} />}
          </div>
        )}
      </div>
    </div>
  );
}

/** The stack in the chat once it is finished or closed: one line with the counts; a click shows the overview and lets
 *  the person inspect every card in full. While cards wait, StackDock shows it at the end of the chat. */
export function StackRow({ stack }: { stack: StackEv }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? (stack.cards.find((c) => c.id === selectedId) ?? null) : null;
  const toggle = () => {
    setOpen((v) => {
      if (v) setSelectedId(null);
      return !v;
    });
  };
  return (
    <div className={`stack-row${open ? " open" : " card-fold"}`} data-ev={stack.id}>
      {open ? (
        // design-lint: allow the open stack's head folds it again, like an open past card's head
        <button type="button" className="stack-row-line" onClick={toggle} aria-expanded data-tip={tr("Fold the card")}>
          <span className="card-icon">
            <I.listView />
          </span>
          <span className="stack-row-title">
            {tr("Decisions")} · {stack.title}
          </span>
          <span className="chev open">
            <I.chevron />
          </span>
        </button>
      ) : (
        <FoldRow icon={<I.listView />} title={`${tr("Decisions")} · ${stack.title}`} answer={stack.closed ? `${stackLine(stack)} · ${stack.closed}` : stackLine(stack)} onOpen={toggle} />
      )}
      {open && (selected ? <PastStackCard stack={stack} card={selected} onBack={() => setSelectedId(null)} onGo={(id) => setSelectedId(id)} /> : <Overview stack={stack} onGo={(id) => setSelectedId(id)} allowWithdrawn />)}
    </div>
  );
}

/** "Sends in 4 s" while queued decisions wait out their 5 s. Its clock ticks here, not in the card: a 250 ms tick in
 *  StackDock drew the whole card (markdown, options, tiles) four times a second for 5 s after every pick, right while
 *  the next card came in. Here it ticks once a second and only this text draws again. */
function GraceCountdown({ dueAt, flushing }: { dueAt: number | null; flushing: boolean }) {
  const tr = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (dueAt === null) return;
    setNow(Date.now());
    let id = 0;
    const tick = () => {
      const rem = dueAt - Date.now();
      setNow(Date.now());
      if (rem > 0) id = window.setTimeout(tick, Math.max(rem % 1000, 20) + 5);
    };
    id = window.setTimeout(tick, Math.max((dueAt - Date.now()) % 1000, 20) + 5);
    return () => window.clearTimeout(id);
  }, [dueAt]);
  const sec = graceCountdownSec(dueAt, now);
  return flushing || sec <= 0 ? <Shimmer>{tr("Sending to the agent…")}</Shimmer> : <>{tr("Sends in {s} s", { s: sec })}</>;
}
