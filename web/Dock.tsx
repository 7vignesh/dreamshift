// The open cards (docs/cards.md §1): the questions, a proposal or the done card that wait for the person. They are the
// last thing in the chat's stream, whole, right above the reply box. web/dock.ts decides which show; this file draws them.

import { api, type ChatEvent, type Command, type RemindFrom, type Task } from "./api.ts";
import { ArtifactCards, artifactsIn } from "./Artifact.tsx";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { QuestionThread, questionsFor } from "./CardQA.tsx";
import { Dot, Badge, Button, Chip, IconButton, Kbd, Shimmer } from "./ui.tsx";
import { CardFoot, CardTag, FoldRow, useCardLetters } from "./DecisionLook.tsx";
import { cardTarget, clearCardTarget, setCardTarget, setTargetDraft, takeFieldDraft, takeTargetDraft, useCardTarget } from "./cardtarget.ts";
import { isTyping } from "./typing.ts";
import { Checkbox } from "./components/ui/checkbox.tsx";
import { Label } from "./components/ui/label.tsx";
import { RadioGroup, RadioGroupItem } from "./components/ui/radio-group.tsx";
import { answerText, answered, emptyPage, pagesOf, pickOn, type PageState } from "./multiask.ts";
import { loadCardDraft, saveCardDraft } from "./carddraft.ts";
import { ariaKeys, modKey } from "./keys.ts";
import { useOwns } from "./chatowner.ts";
import { archiveKey } from "./view.ts";
import {
  ExplainBtn,
  LinkChips,
  MediaList,
  PickBox,
  PicksBar,
  cardRuns,
  combineReplies,
  mediaOf,
  remindTip,
  stepText,
  useExplainKey,
  usePicks,
  type CardRef,
} from "./Chat.tsx";
import { doneSteps, fieldTabTarget, foldLine, proposalButtons, wantsText, withNoteLabel, type AskEv, type Dock, type DoneEv } from "./dock.ts";
import { approvalGone, clock, isSameDay, openApproval, useMinuteTick } from "./approval.ts";
import { I } from "./icons.tsx";
import { VoiceError, VoiceMic, useVoice } from "./Voice.tsx";
import { appendSaid, dictate, showBox } from "./voicetext.ts";
import { MacCmd } from "./Mac.tsx";
import { Md } from "./md.tsx";
import { extraLinks, fieldsReply, replyWithFields } from "./cardparts.ts";
import { canDo, onlyText, personName, type OwnerAction } from "./team.ts";
import { remindAtOf } from "./when.ts";
import { useT, whenAt } from "./i18n.ts";
import { FIRST_EVENT } from "./keyhints.ts";
import { StackDock } from "./Stack.tsx";

/** A number key (1–9) for the focused open card (App.tsx sends it). */
export const DOCK_KEY = "taskdesk:dock-key";
const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);
const tipFor = (task: Task, action: OwnerAction, tip: string) => (canDo(task, action) ? tip : onlyText(task, action));
/** An option's label with " + note" when the reply box holds text (withNoteLabel of dock.ts, in the person's language). */

export type DockProps = {
  task: Task;
  events: ChatEvent[];
  dock: Dock;
  /** The reply box's text: options become "X + note" and a pick sends it along. */
  note: string;
  /** An option (or several, combined) of a question card, with the note. */
  onPick: (reply: string, askId: string, note: string) => void;
  /** The answers of a card with several questions (multiask.ts), as one message. */
  onAnswer: (reply: string, askId: string) => void;
  /** A button of a proposal ("Dreamshift suggests"). Ends when Dreamshift has acted on it (the button waits till then). */
  onProposal: (reply: string, askId: string) => Promise<void> | void;
  onCommand: (c: Command, card: CardRef) => void;
  /** "?" under an option or a next step: a question on it (empty text: "Explain this option"); the answer shows in the card (CardQA.tsx). */
  onExplain: (cardId: string, index: number, text?: string) => void;
  onRemind: (until: number | null, from?: RemindFrom) => void;
  onArchive: () => void;
  onUndo: () => void;
  /** Close a decision stack without deciding the rest: off the screen at once, the call behind (rejects on a refusal). */
  onCloseStack: (stackId: string) => Promise<unknown>;
  onNext: (index: number, note: string) => void;
  onNextMany: (indices: number[], note: string) => void;
  onTodo: (index: number, done: boolean) => void;
  /** A card that wants a written answer: the reply box opens and focuses. */
  onWrite: () => void;
};

/** The open card, the last thing in the chat's stream: only ever one (web/dock.ts). The open question, else a
 *  proposal, else the done card. Nothing when nothing waits for the person. */
export function OpenCards(p: DockProps) {
  const tr = useT();
  const { dock } = p;
  // The first real question with options and the first done card name their key once (web/keyhints.ts).
  const firstKind = dock.asks.some((a) => a.options.some((o) => o.kind !== "remind")) ? "option" : !dock.asks.length && !dock.proposal && dock.done ? "archive" : null;
  useEffect(() => {
    if (firstKind) window.dispatchEvent(new CustomEvent(FIRST_EVENT, { detail: firstKind }));
  }, [firstKind, p.task.id]);
  if (dock.asks.length) {
    const ask = dock.asks[0];
    return (
      <section className="dock" aria-label={tr("Needs you")}>
        <DockAsk key={ask.id} p={p} ask={ask} />
      </section>
    );
  }
  if (dock.stack) {
    return (
      <section className="dock" aria-label={tr("Needs you")}>
        <StackDock key={dock.stack.id} task={p.task} stack={dock.stack} onUndo={p.onUndo} onClose={p.onCloseStack} />
      </section>
    );
  }
  const split = dock.proposal?.proposal?.kind === "split" && dock.proposal.proposal.title ? dock.proposal : null;
  const body = split ? <DockSplit key={split.id} p={p} ask={split} /> : dock.proposal ? <DockProposal key={dock.proposal.id} p={p} ask={dock.proposal} /> : dock.done ? <DockDone key={dock.done.id} p={p} done={dock.done} /> : null;
  if (!body) return null;
  return (
    <section className="dock" aria-label={dock.done ? tr("Done") : dock.proposal?.proposal?.kind === "teammate" ? tr("Message from {name}", { name: personName(dock.proposal.proposal.from) }) : tr("Dreamshift suggests")}>
      {body}
    </section>
  );
}

/** The open card folded to one line at the end of the chat: the person sent something while it stays open (an Explain
 *  click, a question the agent only answers), so their message and the agent's answer show right above it (dock.ts sentAfterCard). A
 *  click (or a number key) shows the card whole again. */
export function FoldedOpenCard({ card, onOpen }: { card: AskEv | DoneEv; onOpen: () => void }) {
  const tr = useT();
  const line = foldLine(card);
  return (
    <section className="dock dock-fold" aria-label={card.kind === "done" ? tr("Done") : tr("Needs you")}>
      <FoldRow icon={line.icon} title={line.title} answer={tr("Show card")} tone="accent" onOpen={onOpen} tip={tr("Show the whole card · 1")} />
    </section>
  );
}

/** Calls `f(n)` for the number keys while `on` (the focused card). */
function useDockKey(on: boolean, f: (n: number) => void) {
  const ref = useRef(f);
  ref.current = f;
  const mine = useOwns();
  useEffect(() => {
    if (!on) return;
    const h = (e: Event) => mine() && ref.current((e as CustomEvent<number>).detail);
    window.addEventListener(DOCK_KEY, h);
    return () => window.removeEventListener(DOCK_KEY, h);
  }, [on]);
}

/** A longer text of a card (the question's context, the Done summary): always whole, no "more". */
function CardText({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`dock-text${className ? ` ${className}` : ""}`}>
      <Md text={text} card />
    </div>
  );
}

/** The shown question, in the one decision look (DecisionLook.tsx, docs/cards.md "One look for every card"): an
 *  optional tag, the question and its context, one list of rows (the card's commands, the passkey page, the server
 *  browser, the options; 1–9 in that order), and the centred foot. Every text goes in the chat's reply box: "?" on an
 *  option and Question or instructions (⌘I) point it at this card (cardtarget.ts); a pick takes the text along. */
function DockAsk({ p, ask }: { p: DockProps; ask: AskEv }) {
  const tr = useT();
  const on = true;
  const { task } = p;
  const root = useRef<HTMLDivElement>(null);
  // The card's form values live here, not in the form: an option's button sends them too (replyWithFields), so a typed value is never lost.
  // What was typed stays as a draft of this card on this device (carddraft.ts): leaving the task never loses it.
  const fieldsAt = (id: string) => {
    const given = (ask.fields ?? []).map((f) => f.value ?? "");
    const kept = loadCardDraft<string[]>(id, "fields");
    return Array.isArray(kept) && kept.length === given.length && kept.every((v) => typeof v === "string") ? kept : given;
  };
  const [fieldState, setFieldStateRaw] = useState(() => ({ id: ask.id, values: fieldsAt(ask.id) }));
  const setFieldState = (s: { id: string; values: string[] }) => {
    setFieldStateRaw(s);
    saveCardDraft(s.id, "fields", s.values.some((v) => v.trim()) ? s.values : undefined);
  };
  const fieldValues = fieldState.id === ask.id ? fieldState.values : fieldsAt(ask.id);
  const withFields = (reply: string) => replyWithFields(ask.fields, fieldValues, reply);
  // Number keys follow the order on the card: the commands, the passkey page, then the options (no reminders).
  const opts = ask.options.flatMap((o, i) => (o.kind === "remind" ? [] : [{ o, i }]));
  const reminds = ask.options.flatMap((o, i) => (o.kind === "remind" && o.at ? [{ o, i }] : []));
  // Several questions (ask_user `more`): one page each, with a tile per question, sent together (DockPages).
  const paged = !!ask.more?.length && opts.length > 0;
  const multi = !paged && !!ask.multi && opts.length > 1;
  const approval = ask.approval;
  // The site's request ended (approval.ts): its page has nothing to approve, so the row is off until a new request.
  const gone = !!approval && approvalGone(approval, Date.now());
  useMinuteTick(!!approval?.expires && !gone);
  const cmds = ask.commands.length + (approval ? 1 : 0);
  // The text that waits in the reply box for this card goes along with a pick as its note.
  const takeNote = () => {
    const n = takeTargetDraft(task.id);
    clearCardTarget(task.id, ask.id);
    return n;
  };
  // While the reply box writes a form field, its text is that field's value, not a note. A message that waited there
  // before the form came in is neither: it stays in the box.
  const send = (reply: string) => {
    const t = cardTarget(task.id);
    if (t?.card === ask.id && t.field !== undefined) {
      const typed = takeFieldDraft(task.id, ask.id);
      clearCardTarget(task.id, ask.id);
      const all = fieldValues.map((x, k) => (k === typed?.field ? typed.text : x));
      return p.onPick(replyWithFields(ask.fields, all, reply), ask.id, "");
    }
    p.onPick(withFields(reply), ask.id, takeNote());
  };
  const picks = usePicks(multi && on, (idx) => send(combineReplies(idx.map((k) => opts[k]).filter(Boolean).map(({ o }) => o.reply || o.label))), cmds);
  const runs = cardRuns(p.events, ask);
  const pick = (k: number) => {
    if (approval && k === ask.commands.length) return gone ? undefined : openApproval(approval.url);
    if (k < cmds) return p.onCommand(ask.commands[k], { askId: ask.id, index: k });
    const x = opts[k - cmds];
    if (x) send(x.o.reply || x.o.label);
  };
  useDockKey(on && !paged, (n) => pick(n - 1));
  // ⌘↵ (Ctrl+↵) takes the proposed answer: the ticked options of a multi card, else the first (recommended) option.
  // Not on a passkey card (its first option is no proposal), a card with a form or pages (there ⌘↵ sends those).
  const modEnter = !paged && !approval && !ask.fields?.length && opts.length > 0;
  useModEnter(on && modEnter, () => (multi && picks.picked.length ? picks.send() : pick(cmds)));
  const text = !paged && wantsText(ask);
  const short = ask.question.replace(/\s+/g, " ").slice(0, 48);
  // "?" on an option: the reply box asks about it; the agent answers inside the card, nothing is picked.
  const askOn = (i: number, n: number, label: string) =>
    setCardTarget({
      task: task.id,
      card: ask.id,
      label: tr("Question on option {n} · {label}", { n, label }),
      send: async (t) => {
        p.onExplain(ask.id, i, t);
        return true;
      },
    });
  useExplainKey(on, (k) => k >= cmds && k - cmds < opts.length && askOn(opts[k - cmds].i, k + 1, opts[k - cmds].o.label));
  // Question or instructions (⌘I): the reply box writes to this card; a question leaves it open (dock.ts sideQuestion).
  const instructions = () =>
    setCardTarget({
      task: task.id,
      card: ask.id,
      label: text ? tr("Your answer · {q}", { q: short }) : tr("Question or instructions · {card}", { card: short }),
      send: async (t) => {
        p.onAnswer(withFields(t), ask.id);
        return true;
      },
    });
  // Skip: the agent goes on without an answer (the text in the reply box goes along). A next-step offer has no Skip:
  // its second option (Not now) is that.
  const skip = paged || ask.offer ? undefined : () => send("(skipped)");
  useCardLetters(on && !paged, root, { instructions, skip });
  useEffect(() => () => clearCardTarget(task.id, ask.id), [task.id, ask.id]);
  const tag = approval ? (
    <CardTag icon={<I.lock />} text={tr("Approval")} tone="lock" />
  ) : ask.browser ? (
    <CardTag icon={<I.globe />} text={tr("Sign-in")} tone="lock" />
  ) : null;
  const an = ask.commands.length + 1;
  const approvalHint = () => {
    if (!approval) return "";
    const now = Date.now();
    if (gone) {
      const at = approval.expires ?? approval.expired ?? 0;
      return isSameDay(at, now)
        ? tr("The request on {host} expired at {time}. Pick New request below for a fresh one.", { host: hostOf(approval.url), time: clock(at, now) })
        : tr("The request on {host} expired ({when}). Pick New request below for a fresh one.", { host: hostOf(approval.url), when: clock(at, now) });
    }
    const until = approval.expires
      ? ` · ${isSameDay(approval.expires, now) ? tr("valid until {time}", { time: clock(approval.expires, now) }) : tr("valid until {when}", { when: clock(approval.expires, now) })}`
      : "";
    return `${hostOf(approval.url)}${until} · ${approval.check ? tr("this card closes by itself once you approved") : tr("tap Approved below when you are done")}`;
  };
  const rows = ask.commands.length > 0 || !!approval || !!ask.browser || (!paged && opts.length > 0);
  return (
    <div ref={root} className={`dock-card ask decision${approval ? " approval" : ""}`} data-card={ask.id}>
      <div className="dock-body">
        {tag}
        {!paged && <Md text={ask.question} className="dock-q" card />}
        {ask.context && <CardText text={ask.context} className="dock-ctx" />}
        <MediaList paths={mediaOf(ask)} />
        <ArtifactCards items={artifactsIn(ask.links, ask.question, ask.context)} />
        {!!ask.fields?.length && <CardFields key={ask.id} task={task.id} card={ask.id} fields={ask.fields} values={fieldValues} onValues={(values) => setFieldState({ id: ask.id, values })} hasOptions={opts.length > 0} can onSend={(reply) => p.onAnswer(reply, ask.id)} />}
        {rows && (
          <div className="dock-opts">
            {ask.commands.map((c, ci) => {
              const n = ci + 1;
              const run = runs[ci];
              if (c.where === "mac")
                return (
                  <div className="dock-opt-wrap mac" key={c.command + ci}>
                    <MacCmd c={c} run={run} state={ask.mac?.[ci]} n={on && n <= 9 ? n : null} live can={canDo(task, "command")} tip={tipFor(task, "command", "")} onRun={() => p.onCommand(c, { askId: ask.id, index: ci })} />
                  </div>
                );
              const ok = run?.exitCode === 0;
              return (
                <div className={`dock-opt-wrap cmd${run ? (ok ? " ok" : " failed") : ""}`} key={c.command + ci}>
                  {/* design-lint: allow the same option row as every card's (dock-opt) */}
                  <button
                    type="button"
                    className={`dock-opt${ci === 0 && !run ? " first" : ""}`}
                    disabled={!canDo(task, "command")}
                    onClick={() => p.onCommand(c, { askId: ask.id, index: ci })}
                    data-tip={tipFor(task, "command", `${run ? tr("Runs it again in the terminal") : tr("Runs in the terminal; the agent gets the result")}${on && n <= 9 ? ` · ${n}` : ""}`)}
                    aria-keyshortcuts={ariaKeys(on && n <= 9 && n)}
                  >
                    {on && n <= 9 && <Kbd hint>{n}</Kbd>}
                    <span className="opt-text">
                      <span className="opt-label">
                        {c.label}
                        {c.secret && <Badge>{tr("secret")}</Badge>}
                        {run && (
                          <span className={`cmd-state ${ok ? "ok" : "failed"}`}>
                            {ok ? <I.check /> : <I.close />} {tr("exit {code}", { code: run.exitCode ?? "" })}
                          </span>
                        )}
                      </span>
                      <code className="opt-cmd" title={c.command}>
                        {c.command}
                      </code>
                    </span>
                    <span className="opt-run">{run ? <I.repeat /> : <I.play />}</span>
                  </button>
                  <IconButton className="opt-explain" onClick={() => navigator.clipboard.writeText(c.command)} tip={tr("Copy")} label={tr("Copy the command")}>
                    <I.copy />
                  </IconButton>
                </div>
              );
            })}
            {approval && (
              <div className={`dock-opt-wrap approval-row${gone ? " expired" : ""}`}>
                {/* design-lint: allow the same option row as every card's (dock-opt) */}
                <button
                  type="button"
                  className={`dock-opt${gone ? "" : " first"}`}
                  disabled={!canDo(task, "command") || gone}
                  onClick={() => openApproval(approval.url)}
                  data-tip={tipFor(task, "command", `${tr("Opens {host} in a small window on this device", { host: hostOf(approval.url) })}${on && an <= 9 ? ` · ${an}` : ""}`)}
                  aria-keyshortcuts={ariaKeys(on && an <= 9 && an)}
                >
                  {on && an <= 9 && <Kbd hint>{an}</Kbd>}
                  <span className="opt-text">
                    <span className="opt-label">
                      <I.lock /> {tr("Approve with passkey")}
                      {approval.label ? ` · ${approval.label}` : ""}
                    </span>
                    <span className={`opt-desc approval-hint${gone ? " expired" : ""}`}>{approvalHint()}</span>
                  </span>
                </button>
              </div>
            )}
            {ask.browser && (
              <div className="dock-opt-wrap">
                {/* design-lint: allow the same option row as every card's (dock-opt) */}
                <button
                  type="button"
                  className={`dock-opt${cmds === 0 ? " first" : ""}`}
                  disabled={!canDo(task, "browser")}
                  onClick={() => window.dispatchEvent(new CustomEvent("taskdesk:browser", { detail: ask.browser }))}
                  data-tip={tipFor(task, "browser", tr("Sign in in the server browser · ⇧B"))}
                  aria-keyshortcuts={ariaKeys("⇧B")}
                >
                  <Kbd hint>⇧B</Kbd>
                  <span className="opt-text">
                    <span className="opt-label">{tr("Open the server browser")}</span>
                    <span className="opt-desc">{hostOf(ask.browser)}</span>
                  </span>
                </button>
              </div>
            )}
            {!paged &&
              opts.map(({ o, i }, k) => (
                <Fragment key={o.label + i}>
                  <div className={`dock-opt-wrap${picks.picked.includes(k) ? " picked" : ""}`}>
                    {/* design-lint: allow the same option row as every card's (dock-opt) */}
                    <button
                      type="button"
                      className={`dock-opt${k === 0 && cmds === 0 && !ask.browser ? " first" : ""}`}
                      onClick={() => pick(cmds + k)}
                      data-hint={on && cmds + k < 9 ? "option" : undefined}
                      data-hint-key={String(cmds + k + 1)}
                      aria-keyshortcuts={[ariaKeys(on && cmds + k < 9 && cmds + k + 1), k === 0 && modEnter ? ariaKeys("⌘↵") : undefined].filter(Boolean).join(" ") || undefined}
                    >
                      {on && cmds + k < 9 && <Kbd hint>{cmds + k + 1}</Kbd>}
                      <span className="opt-text">
                        <span className="opt-label">{o.label}</span>
                        {o.description && <span className="opt-desc">{o.description}</span>}
                      </span>
                      {k === 0 && modEnter && <Kbd className="dock-mod">⌘↵</Kbd>}
                    </button>
                    {multi && <PickBox on={picks.picked.includes(k)} n={cmds + k + 1} keys={on} label={o.label} onToggle={() => picks.toggle(k)} />}
                    <ExplainBtn n={cmds + k + 1} keys={on} what="option" label={o.label} asked={questionsFor(ask.qa, i).length > 0} onExplain={() => askOn(i, cmds + k + 1, o.label)} />
                  </div>
                  <QuestionThread qa={ask.qa} option={i} />
                </Fragment>
              ))}
            {multi && <PicksBar count={picks.picked.length} keys={on} onSend={picks.send} onClear={picks.clear} what="options" />}
          </div>
        )}
        {paged && <DockPages task={task.id} ask={ask} cmds={cmds} onRunCmd={(k) => pick(k)} onSend={(reply) => p.onAnswer(withFields(reply), ask.id)} />}
        {reminds.length > 0 && <RemindChips task={task} items={reminds.map(({ o, i }) => ({ at: o.at!, label: o.label, reply: o.reply, from: { askId: ask.id, option: i } }))} onRemind={p.onRemind} />}
        <LinkChips links={extraLinks(ask.links, ask.question, ask.context)} />
      </div>
      {!paged && <CardFoot task={task.id} card={ask.id} onInstructions={text && !ask.fields?.length ? () => (instructions(), p.onWrite()) : instructions} onSkip={skip} answer={text && !ask.fields?.length} />}
    </div>
  );
}

/** A card's small form (ask_user `fields`), in the decision look: one row per field with its value, typed in the chat's
 *  reply box ("Field 2 of 2 · Code from the SMS", cardtarget.ts). ↵ there keeps the value and moves on to the next
 *  field; a click on a row moves the reply box there with its value to edit. A card without options sends after the
 *  last field (and with Send, ⌘↵); with options, every option sends the values along (replyWithFields). The message
 *  says "label: value" per line (cardparts.ts `fieldsReply`). */
function CardFields({ task, card, fields, values, onValues, hasOptions, can, onSend }: { task: string; card: string; fields: NonNullable<AskEv["fields"]>; values: string[]; onValues: (v: string[]) => void; hasOptions: boolean; can: boolean; onSend: (reply: string) => void }) {
  const tr = useT();
  const target = useCardTarget(task);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const onValuesRef = useRef(onValues);
  onValuesRef.current = onValues;
  const ready = values.some((v) => v.trim());
  // A value still in the reply box belongs to the field the box points at: it goes along (never the message that was
  // there before the form, cardtarget.ts `fieldText`).
  const send = (given = valuesRef.current) => {
    const typed = takeFieldDraft(task, card);
    const all = typed ? given.map((x, k) => (k === typed.field ? typed.text : x)) : given;
    if (typed) {
      valuesRef.current = all;
      onValuesRef.current(all);
    }
    return all.some((v) => v.trim()) && can && (clearCardTarget(task, card), onSend(fieldsReply(fields, all)));
  };
  const at = target?.card === card && target.field !== undefined ? target.field : null;
  const point = (i: number, focus = true) => {
    setCardTarget(
      {
        task,
        card,
        field: i,
        label: tr("Field {n} of {of} · {label}", { n: i + 1, of: fields.length, label: fields[i].label }),
        send: async (text) => {
          const all = valuesRef.current.map((x, k) => (k === i ? text : x));
          valuesRef.current = all;
          onValuesRef.current(all);
          const next = all.findIndex((v, k) => k > i && !v.trim());
          if (next >= 0) point(next);
          else if (i + 1 < fields.length) point(i + 1);
          else if (!hasOptions) send(all);
          return true;
        },
      },
      { focus },
    );
    if (focus) setTargetDraft(task, valuesRef.current[i] ?? "");
  };
  // The reply box points at the first empty field once the card is there; the field itself takes the focus when nobody types.
  useEffect(() => {
    if (!can) return;
    const first = valuesRef.current.findIndex((v) => !v.trim());
    point(first >= 0 ? first : 0, false);
    // The first empty field takes the focus when the card comes in, but never while the person types somewhere else.
    if (!isTyping()) document.getElementById(`${task}-${card}-field-${first >= 0 ? first : 0}`)?.focus({ preventScroll: true });
    return () => clearCardTarget(task, card);
  }, [task, card, can]);
  useModEnter(ready && can && !hasOptions, () => send());
  return (
    <div className="dock-opts card-fields" role="group" aria-label={tr("Form")}>
      {fields.map((f, i) => (
        <CardFieldRow
          key={f.label + i}
          task={task}
          card={card}
          field={f}
          index={i}
          count={fields.length}
          value={values[i] ?? ""}
          on={at === i}
          can={can}
          onPoint={() => point(i, false)}
          onChange={(text) => {
            const all = valuesRef.current.map((x, k) => (k === i ? text : x));
            valuesRef.current = all;
            onValuesRef.current(all);
          }}
          onEnter={() => {
            const all = valuesRef.current;
            const next = all.findIndex((v, k) => k > i && !v.trim());
            if (next >= 0) point(next);
            else if (i + 1 < fields.length) point(i + 1);
            else if (!hasOptions) send(all);
          }}
        />
      ))}
      {!hasOptions && (
        <div className="dock-opt-wrap">
          {/* design-lint: allow the same option row as every card's (dock-opt) */}
          <button type="button" className="dock-opt first" disabled={!ready || !can} onClick={() => send()} aria-keyshortcuts={ariaKeys("⌘↵")}>
            <span className="opt-text">
              <span className="opt-label">{tr("Send")}</span>
            </span>
            <Kbd className="dock-mod">⌘↵</Kbd>
          </button>
        </div>
      )}
    </div>
  );
}

/** One row of a card's form: the label, the field to type or dictate into (the mic on its right), the check once it has
 *  a value. The chat's reply box below writes to the same value ("Field 2 of 2 · …"), so a form can also be answered
 *  with one prompt. ↵ in a one-line field moves on; a long field takes ↵ as a new line (⌘↵ sends). */
function CardFieldRow({ task, card, field, index, count, value, on, can, onPoint, onChange, onEnter }: { task: string; card: string; field: NonNullable<AskEv["fields"]>[number]; index: number; count: number; value: string; on: boolean; can: boolean; onPoint: () => void; onChange: (text: string) => void; onEnter: () => void }) {
  const tr = useT();
  const box = `card:${card}:${index}`;
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const el = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  // Dictated words come in at the end of what is in the field (voicetext.ts).
  useEffect(() => showBox(box, (said) => onChangeRef.current(appendSaid(valueRef.current, said))), [box]);
  const voice = useVoice(box, (rec) => rec && dictate(box, rec, { before: valueRef.current, after: "" }), { label: field.label });
  const long = field.kind === "long";
  const Tag = long ? "textarea" : "input";
  return (
    <div className={`dock-opt-wrap card-field-row${on ? " on" : ""}${field.kind ? ` ${field.kind}` : ""}`}>
      <div className="dock-opt card-field-box" onClick={() => { onPoint(); el.current?.focus(); }}>
        <label className="opt-text" htmlFor={`${task}-${card}-field-${index}`}>
          <span className="opt-desc card-field-label">{field.label}</span>
          <Tag
            ref={el as never}
            id={`${task}-${card}-field-${index}`}
            className="card-field-input"
            disabled={!can}
            value={value}
            rows={long ? 3 : undefined}
            placeholder={field.placeholder || tr("Field {n} of {of}", { n: index + 1, of: count })}
            spellCheck
            onFocus={onPoint}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
                const to = fieldTabTarget(index, count, e.shiftKey);
                const next = to === null ? null : document.getElementById(`${task}-${card}-field-${to}`);
                if (next) {
                  e.preventDefault();
                  next.focus();
                }
                return;
              }
              if (e.key !== "Enter") return;
              if (long && !e.metaKey && !e.ctrlKey) return;
              if (e.metaKey || e.ctrlKey) return; // ⌘↵ sends the card (useModEnter)
              e.preventDefault();
              if (value.trim()) onEnter();
            }}
          />
        </label>
        {value.trim() && !voice.recording ? <I.check /> : null}
        <VoiceMic voice={voice} />
        {voice.recording && (
          <IconButton size="sm" className="voice-mic" onMouseDown={(e) => e.preventDefault()} onClick={() => voice.toggle()} tip={tr("Stop and put the text in the box")} label={tr("Stop and put the text in the box")}>
            <I.check />
          </IconButton>
        )}
      </div>
      <VoiceError voice={voice} />
    </div>
  );
}

/** A card with several questions: one question at a time with radio buttons or tick boxes and Other, the decision
 *  stack's foot (Skip S, Next / Submit ⌘↵, ← a tile per question →). Other's text is typed in the chat's reply box
 *  (cardtarget.ts). Number keys pick on the shown question. */
function DockPages({ task, ask, cmds, onRunCmd, onSend }: { task: string; ask: AskEv; cmds: number; onRunCmd: (k: number) => void; onSend: (reply: string) => void }) {
  const tr = useT();
  const uid = useId();
  const root = useRef<HTMLDivElement>(null);
  const pages = pagesOf(ask);
  // The picks, Other texts and the shown page stay as a draft of this card on this device (carddraft.ts), so leaving
  // the task and coming back goes on where it was.
  const [kept] = useState(() => {
    const d = loadCardDraft<{ at: number; states: PageState[] }>(ask.id, "pages");
    const ok = d && Array.isArray(d.states) && d.states.length === pages.length && d.states.every((x) => x && Array.isArray(x.picked));
    return ok ? { at: Math.min(Math.max(0, d.at | 0), pages.length - 1), states: d.states } : null;
  });
  const [at, setAt] = useState(kept?.at ?? 0);
  const [states, setStates] = useState<PageState[]>(() => kept?.states ?? pages.map(emptyPage));
  useEffect(() => {
    const touched = at > 0 || states.some((x) => x.skipped || x.picked.length > 0 || x.other !== null);
    saveCardDraft(ask.id, "pages", touched ? { at, states } : undefined);
  }, [ask.id, at, states]);
  const page = pages[at];
  const st = states[at] ?? emptyPage();
  const last = at === pages.length - 1;
  const statesRef = useRef(states);
  statesRef.current = states;
  // Submit sends once: a second ⌘↵ or click while the card is still on screen must not send the answers again.
  const [sent, setSent] = useState(false);
  const sentRef = useRef(false);
  const go = (to: number) => setAt(Math.min(pages.length - 1, Math.max(0, to)));
  /** Moves on from page `from` with its state `s`; on the last page the answers go out together. */
  const finish = (from: number, s: PageState) => {
    if (sentRef.current) return;
    const all = statesRef.current.map((x, i) => (i === from ? s : x));
    setStates(all);
    if (from < pages.length - 1) return go(from + 1);
    sentRef.current = true;
    setSent(true);
    clearCardTarget(task, ask.id);
    onSend(answerText(pages, all));
  };
  const next = (skip = false) => finish(at, skip ? { ...emptyPage(), skipped: true } : st);
  // Other: the own answer is typed in the chat's reply box (cardtarget.ts); ↵ there writes it here and moves on.
  const writeOther = (n: number) =>
    setCardTarget({
      task,
      card: ask.id,
      label: tr("Your answer · {q}", { q: pages[n].question.replace(/\s+/g, " ").slice(0, 48) }),
      send: async (text) => {
        finish(n, { picked: pages[n].multi ? (statesRef.current[n]?.picked ?? []) : [], other: text, skipped: false });
        return true;
      },
    });
  // From the newest state: two quick picks in a row must both count.
  const choose = (i: number) => {
    const s = pickOn(page, st, i);
    setStates((all) => all.map((x, k) => (k === at ? pickOn(page, x, i) : x)));
    if (i < 0 && s.other !== null) writeOther(at);
    else if (i < 0) clearCardTarget(task, ask.id);
  };
  const nextRef = useRef(next);
  nextRef.current = next;
  useDockKey(true, (n) => {
    if (n <= cmds) return onRunCmd(n - 1);
    const k = n - cmds - 1;
    if (k < page.options.length) choose(k);
    else if (k === page.options.length) choose(-1);
  });
  // ⌘↵ (Ctrl+↵): Next, or Submit on the last page. Not while the reply box holds text (↵ sends that).
  const mineQ = useOwns();
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || !modKey(e) || !mineQ()) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT") && (t as HTMLInputElement).value.trim()) return;
      e.preventDefault();
      e.stopPropagation();
      nextRef.current();
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, []);
  useCardLetters(!sent, root, { skip: () => nextRef.current(true) });
  // ← and → move between the questions, like the decision stack's cards.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.key !== "ArrowLeft" && e.key !== "ArrowRight") || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || isTyping(e) || !mineQ()) return;
      if (!root.current?.getClientRects().length || document.activeElement?.closest("[role=radiogroup], .rp-tabs")) return;
      e.preventDefault();
      setAt((a) => Math.min(pages.length - 1, Math.max(0, a + (e.key === "ArrowRight" ? 1 : -1))));
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [pages.length]);
  useEffect(() => () => clearCardTarget(task, ask.id), [task, ask.id]);
  const ok = answered(st);
  const num = (k: number) => cmds + k + 1;
  const row = (k: number, label: string, desc?: string) => {
    const on = k < 0 ? st.other !== null : st.picked.includes(k);
    const n = num(k < 0 ? page.options.length : k);
    const id = `${uid}-${at}-${k}`;
    // The whole row is the control's label: a click anywhere on it picks (Radix RadioGroup / Checkbox), arrows move.
    return (
      <Label key={k} htmlFor={id} className={`ask-page-opt${on ? " on" : ""}`}>
        {page.multi ? <Checkbox id={id} aria-keyshortcuts={ariaKeys(n <= 9 && n)} className="ask-mark box" checked={on} onCheckedChange={() => choose(k)} /> : <RadioGroupItem id={id} aria-keyshortcuts={ariaKeys(n <= 9 && n)} value={String(k)} className="ask-mark dot" onClick={() => k < 0 && on && writeOther(at)} onFocus={(e) => { if (!on && e.currentTarget.matches(":focus-visible")) choose(k); }} />}
        <span className="opt-text">
          <span className="opt-label">{label}</span>
          {desc && <span className="opt-desc">{desc}</span>}
        </span>
        {n <= 9 && <Kbd hint>{n}</Kbd>}
      </Label>
    );
  };
  const otherDesc = st.other?.trim() ? st.other.trim() : st.other !== null ? tr("Type it in the reply box below") : undefined;
  return (
    <div ref={root} className="ask-pages">
      <div className="ask-page-head">
        <Md text={page.question} className="dock-q" card />
        <span className="stack-count" role="status" aria-live="polite" aria-label={tr("Question {n} of {of}", { n: at + 1, of: pages.length })}>
          {at + 1} / {pages.length}
        </span>
      </div>
      {page.multi ? (
        <div className="ask-page-opts" role="group" aria-label={page.question}>
          {page.options.map((o, k) => row(k, o.label, o.description))}
          {row(-1, tr("Other"), otherDesc)}
        </div>
      ) : (
        <RadioGroup className="ask-page-opts" aria-label={page.question} value={st.other !== null ? "-1" : st.picked.length ? String(st.picked[0]) : ""} onValueChange={(v) => choose(Number(v))}>
          {page.options.map((o, k) => row(k, o.label, o.description))}
          {row(-1, tr("Other"), otherDesc)}
        </RadioGroup>
      )}
      <div className="card-foot pages">
        <div className="stack-actions">
          <Button variant="outline" disabled={sent} onClick={() => next(true)} kbd="S" tip={tr("Skip this question")}>
            {tr("Skip")}
          </Button>
          <Button variant="primary" disabled={!ok || sent} onClick={() => next()} tip={last ? tr("Send all answers") : tr("Next question")} kbd={sent ? undefined : "⌘↵"}>
            {sent ? tr("Sent") : last ? tr("Submit") : tr("Next##step")}
          </Button>
        </div>
        <div className="stack-nav">
          <IconButton disabled={at === 0} onClick={() => go(at - 1)} label={tr("Previous question")} tip={`${tr("Previous question")} · ←`} aria-keyshortcuts="ArrowLeft">
            <I.chevronLeft />
          </IconButton>
          <div className="stack-tiles" role="group" aria-label={tr("Questions")}>
            {pages.map((_, i) => {
              const s = states[i] ?? emptyPage();
              const done = answered(s);
              return (
                // design-lint: allow a tile per question, the decision stack's tile
                <button
                  key={i}
                  type="button"
                  className={`stack-tile${done ? (s.skipped ? " withdrawn" : " decided") : ""}${i === at ? " cur" : ""}`}
                  onClick={() => go(i)}
                  aria-current={i === at ? "step" : undefined}
                  aria-label={tr("Question {n}", { n: i + 1 })}
                  data-tip={pages[i].question.replace(/\s+/g, " ").slice(0, 80)}
                >
                  {i + 1}
                </button>
              );
            })}
          </div>
          <IconButton disabled={last} onClick={() => go(at + 1)} label={tr("Next question")} tip={`${tr("Next question")} · →`} aria-keyshortcuts="ArrowRight">
            <I.chevron />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

/** ⌘↵ (Ctrl+↵) calls `f` while `on`; not while a text field holds text (↵ sends that). */
export function useModEnter(on: boolean, f: () => void) {
  const ref = useRef(f);
  ref.current = f;
  const mine = useOwns();
  useEffect(() => {
    if (!on) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || !modKey(e) || !mine()) return;
      const t = e.target as HTMLInputElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT") && t.value.trim()) return;
      e.preventDefault();
      e.stopPropagation();
      ref.current();
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [on]);
}

/** A card's button that waits for Dreamshift (a proposal, a suggested task): the clicked one shimmers (`busy`) until the
 *  call ends, the others take no clicks, so a click never looks lost and never goes out twice. */
function useSending() {
  const [sending, setSending] = useState<string | null>(null);
  const run = (key: string, f: () => Promise<unknown> | unknown) => {
    if (sending) return;
    setSending(key);
    void Promise.resolve()
      .then(f)
      .finally(() => setSending(null));
  };
  return { sending, run };
}

/** A suggested chat (propose_split), in the decision look: the tag "Suggested chat", the new chat's title as the
 *  question, the start of its brief (Show all shows the whole brief and why; Copy the brief), then Start chat (1) and
 *  Do it here (2). */
function DockSplit({ p, ask }: { p: DockProps; ask: AskEv }) {
  const tr = useT();
  const [whole, setWhole] = useState(false);
  const { title = "", brief = "" } = ask.proposal ?? {};
  const why = (ask.context ?? "").split(/\n\nThe new (?:chat|task)'s brief:/)[0].trim();
  const start = ask.options.find((o) => o.reply === "split") ?? ask.options[0];
  const here = ask.options.find((o) => o.reply === "together") ?? ask.options[1];
  const { sending, run } = useSending();
  const send = (o?: { label: string; reply?: string }) => o && run(o.reply || o.label, () => p.onProposal(o.reply || o.label, ask.id));
  useDockKey(true, (n) => (n === 1 ? send(start) : n === 2 ? send(here) : undefined));
  const rows = [
    { o: start, label: tr("Start chat"), desc: tr("Start it as a chat of its own, in the same folder") },
    { o: here, label: tr("Do it here"), desc: tr("Keep it in this chat: the agent does it here") },
  ];
  return (
    <div className="dock-card decision split-card" data-card={ask.id}>
      <div className="dock-body">
        <CardTag icon={<I.split />} text={tr("Suggested chat")} tone="info" />
        <div className="dock-q">{title}</div>
        <div className={`split-brief${whole ? " whole" : ""}`}>
          <Md text={brief} />
        </div>
        {whole && why && <div className="split-why">{why}</div>}
        <div className="card-links">
          <Button variant="ghost" size="sm" onClick={() => setWhole((w) => !w)}>
            {whole ? tr("Show less") : tr("Show the whole brief and why")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void navigator.clipboard.writeText(`${title}\n\n${brief}`)} icon={<I.copy />}>
            {tr("Copy the brief")}
          </Button>
        </div>
        <div className="dock-opts">
          {rows.map(({ o, label, desc }, k) =>
            o ? (
              <div className="dock-opt-wrap" key={label}>
                {/* design-lint: allow the same option row as every card's (dock-opt) */}
                <button type="button" className={`dock-opt${k === 0 ? " first" : ""}`} disabled={!!sending} aria-busy={sending === (o.reply || o.label)} onClick={() => send(o)} aria-keyshortcuts={ariaKeys(k + 1)}>
                  <Kbd hint>{k + 1}</Kbd>
                  <span className="opt-text">
                    <span className="opt-label">{sending === (o.reply || o.label) ? <Shimmer>{label}</Shimmer> : label}</span>
                    <span className="opt-desc">{desc}</span>
                  </span>
                </button>
              </div>
            ) : null,
          )}
        </div>
      </div>
    </div>
  );
}

/** The agent's suggested reminders: small bell chips ("🔔 Fri 9:35"). The chip shows only the time, so its accessible
 *  name also says what the reminder is (the option's or step's label). */
function RemindChips({ task, items, onRemind }: { task: Task; items: { at: string; label: string; reply?: string; from: RemindFrom }[]; onRemind: (until: number | null, from?: RemindFrom) => void }) {
  const tr = useT();
  return (
    <div className="dock-reminds">
      {items.map((r, k) => {
        const until = remindAtOf(r.at);
        return (
          <Chip
            key={k}
            className="dock-remind"
            disabled={until === null || !canDo(task, "remind")}
            onClick={() => until !== null && onRemind(until, r.from)}
            data-tip={tipFor(task, "remind", remindTip(r.at, r.reply))}
            aria-label={tr("Remind me: {label}, {when}", { label: r.label, when: until === null ? tr("Passed") : whenAt(until) })}
          >
            <I.bell /> {until === null ? tr("Passed") : whenAt(until)}
          </Chip>
        );
      })}
    </div>
  );
}

const PROPOSAL_ICON: Partial<Record<NonNullable<AskEv["proposal"]>["kind"], typeof I.merge>> = { merge: I.merge, split: I.split, move: I.server, mac: I.server, bug: I.bug, takeover: I.user, teammate: I.user, "risky-login": I.warn, "hard-site": I.warn, "site-blocked": I.warn, "security-mode": I.shield };

/** "Dreamshift suggests", in the decision look: the tag (suggests, warns, a handover), the question and its first
 *  line of context, then every choice as a row with its key 1–9 (proposalButtons in dock.ts), the main one first. */
/** What a site report holds, as the server writes it under the tickbox (server/siteblock.ts TICK_HINT). */
const TICK_HINT = "Only the site's name, the kind of block and which address it came through.";

function DockProposal({ p, ask }: { p: DockProps; ask: AskEv }) {
  const tr = useT();
  const Icon = PROPOSAL_ICON[ask.proposal!.kind] ?? I.split;
  // An approved Mac command waits or runs: its buttons are done.
  const opts = ask.proposal?.kind === "mac" && ask.mac?.[0] ? [] : ask.options;
  const { sending, run } = useSending();
  // "Set up a residential IP" on a hard-site or blocked-site card (server/hardsites.ts, siteblock.ts) also opens
  // Settings › Agent browser › Residential IP.
  const pick = (o: (typeof opts)[number]) =>
    run(o.reply || o.label, async () => {
      await p.onProposal(o.reply || o.label, ask.id);
      if (/^(risky|hard|block)-setup$/.test(o.reply || "")) location.hash = "#/settings/residential-ip";
    });
  // The card's tickbox (Report to Dreamshift): its key is the one after the last option.
  const [ticked, setTicked] = useState(ask.tick?.on ?? false);
  useEffect(() => setTicked(ask.tick?.on ?? false), [ask.tick?.on]);
  const toggle = () => {
    const next = !ticked;
    setTicked(next);
    void api.setCardTick(p.task.id, ask.id, next).catch(() => setTicked(!next));
  };
  useDockKey(true, (n) => {
    const o = opts[n - 1];
    if (o) pick(o);
    else if (ask.tick && n === opts.length + 1) toggle();
  });
  // Every choice is a row with its key 1–9 (proposalButtons in dock.ts keeps their order and keys); the main one first.
  const b = proposalButtons(opts);
  const ordered = [...b.main, ...(b.decline ? [b.decline] : []), ...b.more].sort((x, y) => x.key - y.key);
  const warns = ask.proposal?.kind === "risky-login" || ask.proposal?.kind === "hard-site" || ask.proposal?.kind === "site-blocked";
  // A bug offer, a handover and a warning say what it means in their first line of context; Server Security's three
  // choices (server/securityguard.ts proposeGuardMode) say what each one does, in full.
  // A teammate's held message shows all of what they sent.
  const full = ask.proposal?.kind === "security-mode" || ask.proposal?.kind === "teammate";
  const why = (ask.proposal?.kind === "bug" || ask.proposal?.kind === "takeover" || warns) && ask.context ? ask.context.split("\n\n")[0] : "";
  const tag = ask.proposal?.kind === "takeover" ? tr("Handover from {name}", { name: personName(ask.proposal.from) }) : ask.proposal?.kind === "teammate" ? tr("Message from {name}", { name: personName(ask.proposal.from) }) : warns ? tr("Dreamshift warns") : tr("Dreamshift suggests");
  return (
    <div className={`dock-card decision proposal${warns ? " warns" : ""}`} data-card={ask.id}>
      <div className="dock-body">
        <CardTag icon={<Icon />} text={tag} tone={warns ? "warn" : "info"} />
        <Md text={ask.question} className="dock-q" card />
        {why && <p className="dock-suggest-why full">{why}</p>}
        {full && ask.context && <Md text={ask.context} className="dock-suggest-md" card />}
        {ask.commands.length > 0 && (
          <div className="dock-suggest-cmd">
            {ask.commands.map((c, i) => (
              <code key={i} title={c.command}>
                {c.command}
              </code>
            ))}
          </div>
        )}
        {ask.proposal?.kind === "mac" && ask.mac?.[0] && <div className="hint">{ask.mac[0].state === "queued" ? tr("Waits for your computer") : tr("Runs on your computer…")}</div>}
        {ordered.length > 0 && (
          <div className="dock-opts">
            {ordered.map(({ o, key }, k) => (
              <div className="dock-opt-wrap" key={o.label + key}>
                {/* design-lint: allow the same option row as every card's (dock-opt) */}
                <button type="button" className={`dock-opt${k === 0 ? " first" : ""}`} disabled={!!sending} aria-busy={sending === (o.reply || o.label)} onClick={() => pick(o)} aria-keyshortcuts={ariaKeys(key <= 9 && key)}>
                  {key <= 9 && <Kbd hint>{key}</Kbd>}
                  <span className="opt-text">
                    <span className="opt-label">{sending === (o.reply || o.label) ? <Shimmer>{o.label}</Shimmer> : o.label}</span>
                    {o.description && <span className="opt-desc">{o.description}</span>}
                  </span>
                </button>
              </div>
            ))}
          </div>
        )}
        {ask.tick && (
          <label className="dock-tick">
            <Checkbox checked={ticked} onCheckedChange={toggle} disabled={!!sending} />
            <span>{ask.tick.label === "Report to Dreamshift" ? tr("Report to Dreamshift") : ask.tick.label}</span>
            {opts.length < 9 && <Kbd hint>{String(opts.length + 1)}</Kbd>}
          </label>
        )}
        {ask.tick?.hint && <p className="dock-tick-hint">{ask.tick.hint === TICK_HINT ? tr("Only the site's name, the kind of block and which address it came through.") : ask.tick.hint}</p>}
      </div>
    </div>
  );
}

function DockDone({ p, done }: { p: DockProps; done: DoneEv }) {
  const tr = useT();
  const uid = useId();
  const root = useRef<HTMLDivElement>(null);
  const { task } = p;
  const steps = done.nextSteps ?? [];
  const todos = done.todos ?? [];
  const openTodos = todos.filter((t) => !t.done).length;
  const s = doneSteps(steps, done.reminded);
  // The decision look (docs/cards.md "One look for every card"): the next steps are rows like a decision's options; a row
  // starts its step at once, its box (⇧1–9) ticks it, and "Start n steps" (⌘↵) starts the ticked ones, else the first.
  // Alternatives (report_done `one_of`: fix it with A or with B): no tick boxes, a row or Start starts exactly one.
  const oneOf = !!done.oneOf;
  const picks = usePicks(!oneOf, (idx) => p.onNextMany(idx.map((k) => s.keys[k]).filter((i) => i !== undefined), ""));
  const start = () => (picks.picked.length ? picks.send() : p.onNext(s.keys[0], ""));
  // With only reminders, 1 sets the first one (the card's main button).
  const firstRemind = s.main === "remind" ? remindAtOf(steps[s.remind[0]].at ?? "") : null;
  useModEnter(s.keys.length > 0, start);
  useDockKey(true, (n) => {
    const i = s.keys[n - 1];
    if (i !== undefined) p.onNext(i, "");
    else if (n === 1 && firstRemind !== null && canDo(task, "remind")) p.onRemind(firstRemind, { step: s.remind[0] });
  });
  // "?" on a step: the reply box asks about it; the agent answers inside the card, nothing starts.
  const askOn = (i: number, n: number, label: string) =>
    setCardTarget({
      task: task.id,
      card: done.id,
      label: tr("Question on next step {n} · {label}", { n, label }),
      send: async (t) => {
        p.onExplain(done.id, i, t);
        return true;
      },
    });
  useExplainKey(true, (k) => k < s.keys.length && askOn(s.keys[k], k + 1, steps[s.keys[k]].label));
  // Question or instructions (⌘I): with ticked steps the text starts them as their note; else it goes out as a message.
  const instructions = () =>
    setCardTarget({
      task: task.id,
      card: done.id,
      label: tr("Question or instructions · {card}", { card: tr("Done") }),
      send: async (t) => {
        if (!picks.picked.length) return "message";
        p.onNextMany(picks.picked.map((k) => s.keys[k]).filter((i) => i !== undefined), t);
        picks.clear();
        return true;
      },
    });
  useCardLetters(true, root, { instructions });
  useEffect(() => () => clearCardTarget(task.id, done.id), [task.id, done.id]);
  const kindTag = (kind: string) =>
    kind === "new" ? (
      <span className="step-kind kind-new">
        <I.plus /> {tr("New chat")}
      </span>
    ) : null;
  const canArchive = canDo(task, "archive");
  const n = picks.picked.length;
  return (
    <div className="dock-card decision done" data-card={done.id} ref={root}>
      <div className="dock-body">
        <CardTag icon={<I.check />} text={tr("Done")} tone="info" />
        <CardText text={done.summary} className="dock-summary" />
        <MediaList paths={mediaOf(done)} />
        <ArtifactCards items={artifactsIn(done.links, done.summary)} />
        {todos.length > 0 && (
          <div className="dock-todos">
            {todos.map((t, i) => (
              <Label key={t.text + i} htmlFor={`${uid}-todo-${i}`} className={`todo ${t.done ? "done" : ""}`} data-tip={t.done ? tr("Mark as open") : tr("Mark as done")}>
                <Checkbox id={`${uid}-todo-${i}`} className="todo-box" checked={!!t.done} onCheckedChange={(v) => p.onTodo(i, v === true)} />
                <span className="todo-text">{t.text}</span>
              </Label>
            ))}
          </div>
        )}
        {s.keys.length > 0 && (
          <div className="dock-opts dock-steps">
            {s.keys.map((i, k) => (
              <Fragment key={steps[i].label + i}>
                <div className={`dock-opt-wrap${picks.picked.includes(k) ? " picked" : ""}`}>
                  {/* design-lint: allow the same option row as every card's (dock-opt) */}
                  <button
                    type="button"
                    className="dock-opt"
                    onClick={() => p.onNext(i, "")}
                    data-tip={steps[i].kind === "new" ? `${tr("Starts a new chat in the same folder; this one stays open")} · ${k + 1}` : `${tr("The agent goes on with this here")} · ${k + 1}`}
                    aria-keyshortcuts={ariaKeys(k < 9 && k + 1)}
                  >
                    {k < 9 && <Kbd hint>{k + 1}</Kbd>}
                    <span className="opt-text">
                      <span className="opt-label">{steps[i].label}</span>
                      {stepText(steps[i]) && <span className="opt-desc">{stepText(steps[i])}</span>}
                    </span>
                    {k === 0 && s.keys.length > 1 && !/recommend/i.test(steps[i].label) && <span className="dock-rec">{tr("Recommended")}</span>}
                    {kindTag(steps[i].kind)}
                  </button>
                  {!oneOf && <PickBox on={picks.picked.includes(k)} n={k + 1} keys label={steps[i].label} onToggle={() => picks.toggle(k)} />}
                  <ExplainBtn n={k + 1} keys what="next step" label={steps[i].label} asked={questionsFor(done.qa, i).length > 0} onExplain={() => askOn(i, k + 1, steps[i].label)} />
                </div>
                <QuestionThread qa={done.qa} option={i} />
              </Fragment>
            ))}
          </div>
        )}
        {(() => {
          const chips = s.main === "remind" ? s.remind.slice(1) : s.remind;
          const links = extraLinks(done.links, done.summary);
          return (chips.length > 0 || links.length > 0) && (
            <div className="dock-foot">
              {chips.length > 0 && <RemindChips task={task} items={chips.map((i) => ({ at: steps[i].at ?? "", label: steps[i].label, reply: steps[i].reply, from: { step: i } }))} onRemind={p.onRemind} />}
              <LinkChips links={links} />
            </div>
          );
        })()}
      </div>
      {/* The centred foot of every card: start the steps (⌘↵), Archive (E), Question or instructions (⌘I). */}
      <CardFoot task={task.id} card={done.id} onInstructions={instructions}>
        {s.keys.length > 0 && (
          <Button variant="primary" className="dock-start-btn" onClick={start} kbd="⌘↵" tip={n ? tr("Starts the ticked steps") : `${tr("Starts the first, recommended step")} · ${steps[s.keys[0]].label}`}>
            {/* Nothing ticked: the button names the step it starts, so it reads like the row it stands for (not "step 1"). */}
            <span className="dock-start-label">{n > 1 ? tr("Start {n} steps", { n }) : n === 1 ? tr("Start 1 step") : tr("Start: {step}", { step: steps[s.keys[0]].label })}</span>
          </Button>
        )}
        {s.main === "remind" && (
          <Button
            variant="primary"
            disabled={firstRemind === null || !canDo(task, "remind")}
            onClick={() => firstRemind !== null && p.onRemind(firstRemind, { step: s.remind[0] })}
            tip={tipFor(task, "remind", `${remindTip(steps[s.remind[0]].at ?? "", steps[s.remind[0]].reply)} · 1`)}
            icon={<I.bell />}
            kbd="1"
          >
            {firstRemind === null ? tr("Passed") : tr("Remind me {when}", { when: whenAt(firstRemind) })}
          </Button>
        )}
        <Button
          variant={s.main === "archive" ? "primary" : "outline"}
          className="dock-archive-btn"
          disabled={!canArchive}
          onClick={p.onArchive}
          data-hint="archive"
          tip={tipFor(task, "archive", openTodos ? tr("{action}; the open to-dos stay in To-dos · E", { action: tr(archiveKey(task)) }) : `${tr(archiveKey(task))} · E`)}
          icon={<I.archive />}
          kbd="E"
        >
          {tr(archiveKey(task))}
        </Button>
      </CardFoot>
    </div>
  );
}
