// The one look of every card that asks the person something (docs/cards.md "One look for every card"): an optional
// tag ("Approval", "Dreamshift suggests"), the question, its context, one list of rows (options, commands, the passkey
// page) and the centred foot with "Question or instructions" (⌘I) and Skip (S). The decision stack (Stack.tsx) is the
// same look with tiles under the foot. Text is never typed into the card: the foot and "?" point the chat's reply box
// at the card (cardtarget.ts).
import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "./ui.tsx";
import { useT } from "./i18n.ts";
import { useOwns } from "./chatowner.ts";
import { modKey } from "./keys.ts";
import { stepOf, stepText } from "./keymap.ts";
import { STACK_INSTRUCTIONS_KEY } from "./keymap.data.ts";
import { inOverlay, isTyping } from "./typing.ts";
import { useCardTarget } from "./cardtarget.ts";
import { I } from "./icons.tsx";
import type { FoldIcon, FoldLine } from "./dock.ts";

/** The small line above the question that says what kind of card this is. */
export function CardTag({ icon, text, tone }: { icon?: ReactNode; text: string; tone?: "info" | "warn" | "lock" }) {
  return (
    <div className={`card-tag${tone ? ` ${tone}` : ""}`}>
      {icon && <span className="card-tag-icon">{icon}</span>}
      <span>{text}</span>
    </div>
  );
}

/** ⌘I (question or instructions) and S (skip) for the card on screen; not while typing or in an overlay. */
export function useCardLetters(on: boolean, root: React.RefObject<HTMLElement | null>, f: { instructions?: () => void; skip?: () => void }) {
  const ref = useRef(f);
  ref.current = f;
  const mine = useOwns();
  useEffect(() => {
    if (!on) return;
    const h = (e: KeyboardEvent) => {
      if (!mine() || !root.current?.getClientRects().length || e.defaultPrevented) return;
      if (inOverlay(e) || document.activeElement?.closest(".term, .xterm, iframe, webview, [role=dialog]")) return;
      if (modKey(e) && !(e.metaKey && e.ctrlKey)) {
        const step = stepOf(e);
        if (ref.current.instructions && step && stepText(step) === STACK_INSTRUCTIONS_KEY) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!e.repeat) ref.current.instructions();
        }
        return;
      }
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() === "s" && ref.current.skip) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) ref.current.skip();
      }
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [on]);
}

/** The centred foot of a single card: Question or instructions (⌘I, points the reply box at the card) and Skip (S). */
export function CardFoot({ task, card, onInstructions, onSkip, answer, children }: { task: string; card: string; onInstructions?: () => void; onSkip?: () => void; answer?: boolean; children?: ReactNode }) {
  const tr = useT();
  const target = useCardTarget(task);
  const here = !!target && target.card === card;
  if (!onInstructions && !onSkip && !children) return null;
  return (
    <div className="card-foot">
      {children}
      {onInstructions && (
        <Button variant="outline" onClick={onInstructions} kbd={STACK_INSTRUCTIONS_KEY} aria-pressed={here} tip={answer ? tr("Type your answer in the reply box") : tr("Type it in the reply box; an option or Skip takes it along")}>
          {answer ? tr("Write your answer") : tr("Question or instructions")}
        </Button>
      )}
      {onSkip && (
        <Button variant="outline" onClick={onSkip} kbd="S" tip={tr("Go on without an answer")}>
          {tr("Skip")}
        </Button>
      )}
    </div>
  );
}

const FOLD_ICON: Record<FoldIcon, () => ReactNode> = { question: () => <I.question />, done: () => <I.check />, suggest: () => <I.sparkle />, warn: () => <I.warn />, approval: () => <I.lock /> };

/** The answer side of a fold line: the person's own text as is, a status translated. */
export function foldAnswerText(l: FoldLine, tr: (k: string, v?: Record<string, string | number>) => string): string {
  return l.answer ?? (l.answerKey ? tr(l.answerKey, l.n !== undefined ? { n: l.n } : undefined) : "");
}

/** Every folded card in the chat is this one line (docs/cards.md "Folded cards"): its icon, the question or title, and
 *  on the right what came of it. A click shows the whole card. `icon` is a FoldIcon or the node of its own (the stack). */
export function FoldRow({ icon, title, answer, tone, extra, onOpen, tip, data }: { icon: FoldIcon | ReactNode; title: string; answer?: string; tone?: "accent"; extra?: ReactNode; onOpen: () => void; tip?: string; data?: Record<string, string> }) {
  const tr = useT();
  const node = typeof icon === "string" && icon in FOLD_ICON ? FOLD_ICON[icon as FoldIcon]() : icon;
  return (
    // design-lint: allow a whole card line that opens, not a Button
    <button type="button" className={`fold-row${icon === "done" ? " ok" : ""}`} onClick={onOpen} data-tip={tip ?? tr("Show the whole card")} aria-expanded={false} {...data}>
      <span className="fold-row-icon">{node}</span>
      <span className="fold-row-title">{title}</span>
      {extra}
      {answer && <span className={`fold-row-answer${tone ? ` ${tone}` : ""}`} title={answer}>{answer}</span>}
      <span className="fold-row-chev">
        <I.chevron />
      </span>
    </button>
  );
}
