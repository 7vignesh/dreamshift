// What the reply box writes to, when it is not a plain message (docs/cards.md "Decision stack"): every text on a card
// is typed in the chat's one reply box, never in a field of the card's own. The card sets a target ("Question or
// instructions" on a card, "Question on option 2"), the reply box shows it as a chip above the text, and Enter sends the
// text there instead of as a message. A pick on the card while text waits in the box takes the text as its note.
//
// One target per chat; the card that set it owns its `send`. Kept in memory only: a reload starts without one.
import { useEffect, useState } from "react";

export type CardTarget = {
  /** The chat the card belongs to. */
  task: string;
  /** What the chip says: "Question or instructions · D-3", "Question on option 2 · Merge now". */
  label: string;
  /** The card it is about, so a card that leaves the screen drops its own target. */
  card: string;
  /** A form's field the text goes to (CardFields in Dock.tsx). */
  field?: number;
  /** What the reply box held when the form first pointed it at a field: the person's own message, never a field's
   *  value (`fieldText`). Set here, not by the card. */
  had?: string;
  /** Sends the typed text; false keeps the text in the box (the card shows why); "message": the card takes nothing, the
   *  text goes out as a plain message (a done card's question or instructions with no step ticked). */
  send: (text: string) => Promise<boolean | "message">;
};

const CHANGED = "taskdesk:card-target";
const targets = new Map<string, CardTarget>();
type DraftBox = { get: () => string; clear: () => void; put: (text: string) => void; set?: (text: string) => void; focus: () => void };
const drafts = new Map<string, DraftBox>();

function emit(task: string) {
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: task }));
}

/** Points the reply box of `t.task` at a card and focuses it (`focus: false`: only points it, a card that just came in
 *  must not take the box). */
export function setCardTarget(t: CardTarget, opts?: { focus?: boolean }) {
  if (t.field !== undefined && t.had === undefined) {
    // The form's next field keeps what is known: the message was there before the form, not before this field.
    const prev = targets.get(t.task);
    t.had = prev?.card === t.card && prev.field !== undefined ? prev.had : drafts.get(t.task)?.get().trim();
  }
  targets.set(t.task, t);
  emit(t.task);
  if (opts?.focus !== false) drafts.get(t.task)?.focus();
}

/** Takes the target away (`card`: only when it is still that card's). */
export function clearCardTarget(task: string, card?: string) {
  const t = targets.get(task);
  if (!t || (card !== undefined && t.card !== card)) return;
  targets.delete(task);
  emit(task);
}

export function cardTarget(task: string): CardTarget | null {
  return targets.get(task) ?? null;
}

export function useCardTarget(task: string): CardTarget | null {
  const [t, setT] = useState(() => cardTarget(task));
  useEffect(() => {
    setT(cardTarget(task));
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail === task) setT(cardTarget(task));
    };
    window.addEventListener(CHANGED, on);
    return () => window.removeEventListener(CHANGED, on);
  }, [task]);
  return t;
}

/** The chat's reply box registers here, so a card can take the typed text with a pick (and empty the box). */
export function registerDraft(task: string, box: DraftBox) {
  drafts.set(task, box);
  // A chat opened with a form already there: its text (a saved draft) was there before the form.
  const t = targets.get(task);
  if (t?.field !== undefined && t.had === undefined) t.had = box.get().trim();
  return () => {
    if (drafts.get(task) === box) drafts.delete(task);
  };
}

/** The text that waits in the reply box while a target is set: it goes with a pick as its note. Empties the box. */
export function takeTargetDraft(task: string): string {
  if (!targets.has(task)) return "";
  const box = drafts.get(task);
  const text = box?.get().trim() ?? "";
  if (text) box?.clear();
  return text;
}

/** The reply box's text as the value of the form field `t` points at (docs/cards.md "Form"): what the person typed
 *  for it, never the message that already waited in the box when the form came in (`had`). Null: nothing for the
 *  field. The same rule on the iPhone (`CardTarget.fieldText`) and Android (`ComposerLink.fieldText`). */
export function fieldText(t: Pick<CardTarget, "field" | "had"> | null | undefined, box: string): string | null {
  const text = box.trim();
  return t?.field !== undefined && text && text !== t.had ? text : null;
}

/** The box holds the person's own message while a form points it at a field: it is no field's value (Send sends it as
 *  a message, a field's value is not put over it). */
export function holdsMessage(task: string): boolean {
  const t = targets.get(task);
  const text = drafts.get(task)?.get().trim() ?? "";
  return t?.field !== undefined && !!text && fieldText(t, text) === null;
}

/** The value typed in the reply box for the form `card` points at, and which field: it leaves the box. The person's own
 *  message stays there. */
export function takeFieldDraft(task: string, card: string): { field: number; text: string } | null {
  const t = targets.get(task);
  const box = drafts.get(task);
  if (t?.card !== card || t.field === undefined || !box) return null;
  const text = fieldText(t, box.get());
  if (text === null) return null;
  box.clear();
  return { field: t.field, text };
}

/** A pick that failed gives its note back to the reply box, so nothing typed is lost. */
export function restoreTargetDraft(task: string, text: string) {
  if (text) drafts.get(task)?.put(text);
}

/** Puts `text` into the reply box in place of what it holds (a card's form field moves its value there to edit it). */
export function setTargetDraft(task: string, text: string) {
  // The person's own message is never written over: the field's value stays in its row.
  if (holdsMessage(task)) return;
  const box = drafts.get(task);
  if (box?.set) box.set(text);
  else if (box) {
    box.clear();
    if (text) box.put(text);
  }
}
