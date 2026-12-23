// The open cards (docs/cards.md §1): what in a task needs the person. They show at the end of the chat's stream, right
// above the reply box. Which ones, given the task's events. Pure, tested in dock.test.ts.
import { perList } from './evcache.ts';
import type { ChatEvent, NextStep } from './api.ts';
import { noMarks } from './headline.ts';
import { isPagedAnswer } from './multiask.ts';
import { monitorStackOf, openStackOf, type StackEv } from './stack.ts';
import { proposalShown } from './takeover.ts';

type Ev<K extends ChatEvent['kind']> = Extract<ChatEvent, { kind: K }>;
export type AskEv = Ev<'ask'>;
export type DoneEv = Ev<'done'>;

export type Dock = {
  /** The open question card of the agent: at most one. The server keeps one open (a new card replaces the older one);
   *  old data with several shows the newest, then the next after an answer. */
  asks: AskEv[];
  /** An open merge/split/move/Mac proposal ("Dreamshift suggests"), shown only when no question is open. */
  proposal: AskEv | null;
  /** The open done card, shown only when nothing else is open. */
  done: DoneEv | null;
  /** A decision stack with cards that wait (stack.ts), shown when no question is open: before a proposal or a done card. */
  stack?: StackEv | null;
};

/** An ask card that waits for the person: not answered, not closed, not still with the orchestrator, not rewound. */
export const isOpenAsk = (e: ChatEvent): e is AskEv => e.kind === 'ask' && askIsOpen(e);
export const askIsOpen = (e: AskEv): boolean => !e.answered && !e.closed && !e.hidden && !(e as { deciding?: boolean }).deciding;

/** A person's message that moves the work on (the done card is then no longer open): not a question only (wait), not
 *  an Explain, not a question the agent only answered, and not a voice message in which nothing was said (the service
 *  gives it to nobody, as for the open question card: `closesCard`). Dreamshift's note of a person's act (`handover`: a
 *  merge) counts as theirs (`asks`, stamped by the service when the turn ends: the task went back to its done card,
 *  server runner.ts). */
export const movesOn = (e: ChatEvent): boolean =>
  e.kind === 'user' && !e.hidden && (e.by === 'person' || e.by === 'coordinator' || !!e.handover) && !e.explain && !e.asks && e.mode !== 'wait' && e.voice?.state !== 'empty';

/** The newest done card when no person message moved on after it and none of its next steps was chosen. */
export function openDoneOf(events: ChatEvent[]): DoneEv | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.hidden) continue;
    if (movesOn(e)) return null;
    if (e.kind === 'done') return e.chosen === undefined && !e.chosenMany?.length && !e.closed ? e : null;
  }
  return null;
}

/** A person's message below an open card: it closes the card (server runner.ts `markAnswered`, any message, also a
 *  question the agent only answers or a voice message whose transcript is not ready yet). The card goes off the screen at once, before
 *  the service's copy says `answered`. Not an Explain, not Dreamshift's or an agent's messages, not a voice message in
 *  which nothing was said (the service gives it to nobody). */
const closesCard = (e: ChatEvent): e is Ev<'user'> => e.kind === 'user' && !e.hidden && !e.explain && e.by === 'person' && e.voice?.state !== 'empty';

/** Open bug-report offer cards (`proposal.kind === 'bug'`) superseded by a later `done` card or by a person's direct
 *  message while no plain question card consumed that message, mapped to their close reason. */
export function supersededBugOffers(events: readonly ChatEvent[]): Map<string, 'No longer needed.' | 'Closed with the done report.'> {
  const out = new Map<string, 'No longer needed.' | 'Closed with the done report.'>();
  let waitingPlain: AskEv[] = [];
  let openBugs: string[] = [];
  for (const e of events) {
    if (e.hidden) continue;
    if (e.kind === 'ask') {
      const plainTakesReply =
        !e.proposal &&
        !e.closed &&
        !e.byOrchestrator &&
        !e.watch?.done &&
        !e.approval?.done &&
        !(e as { deciding?: boolean }).deciding &&
        !(e as { macJob?: boolean }).macJob &&
        !(e as { signIn?: unknown }).signIn &&
        !(e.answered && e.commands.length > 0 && e.options.length === 0);
      if (plainTakesReply) waitingPlain.push(e);
      else if (e.proposal?.kind === 'bug' && askIsOpen(e)) openBugs.push(e.id);
    } else if (e.kind === 'activity' && e.act === 'remind') {
      waitingPlain = waitingPlain.filter((a) => !a.answered);
    } else if (e.kind === 'done') {
      for (const id of openBugs) out.set(id, 'Closed with the done report.');
      openBugs = [];
      waitingPlain = [];
    } else if (closesCard(e)) {
      if (waitingPlain.length) {
        waitingPlain = waitingPlain.filter((a) => !!e.asks && sideQuestion(a, e.text));
      } else {
        for (const id of openBugs) out.set(id, 'No longer needed.');
        openBugs = [];
      }
    }
  }
  return out;
}

/** The open question cards (and superseded bug-report offer cards) a person's message or done card below them closes. */
// Once per events list (web/evcache.ts): the chat, its dock and the app shell ask for the same list. The web's lists never
// change in place; the server, whose events are patched in place, uses neither.
export const answeredBelow = perList(answeredWalk);
function answeredWalk(events: ChatEvent[]): Set<string> {
  const out = new Set<string>();
  const last = events.findLastIndex(closesCard);
  // A reply answers the newest open question card above it: older open ones (a Mac-waiting card beside a newer ask)
  // stay open. Already answered cards stay in the running, so the service's later `answered` patch does not shift it.
  for (let i = last - 1; i >= 0; i--) {
    const e = events[i];
    if (!e.hidden && e.kind === 'ask' && !(e as AskEv).proposal) {
      out.add(e.id);
      break;
    }
  }
  for (const id of supersededBugOffers(events).keys()) out.add(id);
  return out;
}

/** The open cards. `live`: the task is not archived (an archived task has none, but a takeover card offered to me:
 *  its owner may archive it after the offer, and it is my only way to take it). `me`: the viewer (null: single-user);
 *  a task takeover card shows only to the person it is offered to, a teammate's held message only to the owner, first
 *  of all, the oldest first (takeover.ts). The same order on the iPhone (ChatModel) and Android (Dock.kt). */
export const dockOf = perList(dockWalk, (live: boolean, me: string | null = null) => `${live}|${me ?? ''}`);
function dockWalk(events: ChatEvent[], live: boolean, me: string | null = null): Dock {
  if (!live) {
    const offer = me ? (events.findLast((e): e is AskEv => isOpenAsk(e) && e.proposal?.kind === 'takeover' && proposalShown(e.proposal, me)) ?? null) : null;
    return { asks: [], proposal: offer, done: null };
  }
  const byMsg = answeredBelow(events);
  const open = events.filter((e): e is AskEv => isOpenAsk(e) && !byMsg.has(e.id) && proposalShown(e.proposal, me));
  // A teammate's message waits for my OK (takeover.ts proposalShown: mine alone): before the agent's own question, which
  // it may answer.
  const held = open.find((a) => a.proposal?.kind === 'teammate');
  if (held) return { asks: [], proposal: held, done: null };
  const asks = open.filter((a) => !a.proposal);
  if (asks.length) return { asks: asks.slice(-1), proposal: null, done: null };
  const stack = openStackOf(events);
  if (stack) return { asks: [], proposal: null, done: null, stack };
  const proposal = open.findLast((a) => !!a.proposal) ?? null;
  if (proposal) return { asks: [], proposal, done: null };
  const done = openDoneOf(events);
  if (done) return { asks: [], proposal: null, done };
  const monitor = monitorStackOf(events);
  if (monitor) return { asks: [], proposal: null, done: null, stack: monitor };
  return { asks: [], proposal: null, done: null };
}

/** Where the small Archive goes under the agent's last text, or null. It shows whenever the agent is idle (the task
 *  waits for the person, whatever for: a reply, also one that asks something like "Which demo do you mean?", a done card
 *  or question not on the screen, a stop or an error) and no card is open: the person can always end the task in one
 *  click, and an open question card keeps the place to itself. `unanswered`: question cards not answered yet (also ones
 *  still with the orchestrator, which come back as cards). Same rule on the iPhone and Android (`replyArchive`). */
export function replyArchiveOf(events: ChatEvent[], dock: Dock, task: { busy?: boolean; status: string; pending?: string | null }, unanswered: number): string | null {
  if (task.busy || task.status !== 'input') return null;
  if (unanswered || openCardOf(dock) || dock.stack) return null;
  // System and orchestrator user prompts (scheduled runs, agent notes) are not the person speaking:
  // a quiet run after an earlier reply leaves the chat waiting in Needs you and still needs the Archive / Back to Bots button.
  const last = events.findLast(
    (e) =>
      !e.hidden &&
      ((e.kind === 'user' && e.by !== 'system' && e.by !== 'orchestrator') || e.kind === 'ask' || e.kind === 'done' || e.kind === 'assistant'),
  );
  return last?.kind === 'assistant' ? last.id : null;
}

/** The open card of a dock (the one `OpenCards` draws), or null. */
export const openCardOf = (dock: Dock): AskEv | DoneEv | null => dock.asks[0] ?? dock.proposal ?? dock.done;

/**
 * A new card never takes the reply box (#1031, #1140): when a question card opens that was not open before (`before` /
 * `now`: the open card, `openCardOf`) and the box holds no text, the box lets go (closes, loses the focus, keys are
 * shortcuts again). A send keeps the box open and focused like a chat app (Chat.tsx `keepComposing`, App.tsx `decided`
 * with `keepBox`), and in the narrow layout it never closes at all, so without this the next card found the cursor in the
 * box and the next ↵ or letter went into it. Text the person already typed keeps the box as it is. ↵ or a click opens it.
 * Only a card that asks for an answer (text or options): a done card or a proposal only offers actions, and a person who
 * starts the next message as it arrives must not archive the task with the first "E" (the box stays as it is).
 * `holding`: the box records a voice message or still writes one down: it holds the box like typed text (recorder.ts).
 */
export const letGoOfBox = (before: AskEv | DoneEv | null, now: AskEv | DoneEv | null, draft: string, holding = false): boolean =>
  !!now && now.kind === 'ask' && !now.proposal && now.id !== before?.id && !draft.trim() && !holding;

/** The person's messages after the open card while it stays open: an Explain click, a question the agent only answers (`wait`), a
 *  question the agent only answered on a done card. Then the open card folds to one line at the end of the chat, so the
 *  message and the agent's answer show right above it and the person sees at once that it went out (docs/cards.md
 *  "The open card folds"). A tap on the line shows the card whole again, until the next such message. Same rule on the
 *  iPhone and Android (`sentAfterCard`). */
export function sentAfterCard(events: ChatEvent[], cardId: string): number {
  const at = events.findIndex((e) => e.id === cardId);
  if (at < 0) return 0;
  // A question on a card (`cardQ`, CardQA.tsx) shows inside the card with its answer: it folds nothing.
  return events.slice(at + 1).filter((e) => e.kind === 'user' && !e.hidden && (e.by === 'person' || e.by === 'coordinator') && e.voice?.state !== 'empty' && !e.cardQ).length;
}

/** The folds of the open card on this device: `fold` a card folded at once by a click (an Explain, before the service
 *  has the message), `opened` the card the person opened again and how many messages were after it then. */
export type CardFold = { fold: string | null; opened: { id: string; n: number } | null };
export const NO_FOLD: CardFold = { fold: null, opened: null };

/** Whether the open card shows as its folded line. */
export function cardFolded(cardId: string, sent: number, f: CardFold): boolean {
  if (f.opened?.id === cardId && f.opened.n === sent && f.fold !== cardId) return false;
  return sent > 0 || f.fold === cardId;
}

/** What the folded line of the open card says. `t`: the app's translator (Dock.tsx passes useT's). */
/** Tab and Shift+Tab in a card's form field go to the next or the previous field (#5733): the field's mic sits between
 *  them in the page, and a letter typed after Tab landed on the mic ran the chat's one-key shortcuts (E archived the
 *  chat). Null at the ends: there the browser's own Tab order goes on (to Send, or before the form). */
export function fieldTabTarget(index: number, count: number, back: boolean): number | null {
  const to = back ? index - 1 : index + 1;
  return to >= 0 && to < count ? to : null;
}

export function foldLineText(card: AskEv | DoneEv, t: (k: string, v?: Record<string, string>) => string = (k, v) => k.replace(/\{(\w+)\}/g, (_, n) => v?.[n] ?? '')): string {
  if (card.kind === 'done') return t('Done · {text}', { text: firstLine(card.summary) });
  if (card.proposal?.kind === 'risky-login' || card.proposal?.kind === 'hard-site' || card.proposal?.kind === 'site-blocked') return t('Dreamshift warns · {text}', { text: firstLine(card.question) });
  return card.proposal ? t('Dreamshift suggests · {text}', { text: firstLine(card.question) }) : firstLine(card.question);
}
/** What a card folded in the chat shows (docs/cards.md "Folded cards"): its kind's icon, the question (or the done
 *  card's first line) and, on the right, what came of it. `answer` is the person's own text (picked labels, their
 *  note); `answerKey` a status to translate (`n` fills "{n}"). Shared with the phones: cardfold.cases.json "line". */
export type FoldIcon = 'question' | 'done' | 'suggest' | 'warn' | 'approval';
export type FoldLine = { icon: FoldIcon; title: string; answer?: string; answerKey?: string; n?: number };
const WARNS = ['risky-login', 'hard-site', 'site-blocked'];
export function foldLine(card: AskEv | DoneEv, answer?: { picked?: number[]; note: string } | null): FoldLine {
  const withNote = (labels: string[], note: string | undefined): string => [labels.join(' · '), (note ?? '').trim().replace(/\s+/g, ' ')].filter(Boolean).join(' · ');
  if (card.kind === 'done') {
    const steps = card.nextSteps ?? [];
    const picked = (card.chosenMany?.length ? card.chosenMany : card.chosen !== undefined ? [card.chosen] : []).map((i) => steps[i]?.label).filter((l): l is string => !!l);
    const title = firstLine(card.summary);
    const base = { icon: 'done' as const, title };
    if (picked.length) return { ...base, answer: withNote(picked, answer?.note) };
    const open = (card.todos ?? []).filter((t) => !t.done).length;
    if (open) return open === 1 ? { ...base, answerKey: '1 to-do open' } : { ...base, answerKey: '{n} to-dos open', n: open };
    return base;
  }
  const kind = card.proposal?.kind;
  const icon: FoldIcon = card.approval ? 'approval' : kind && WARNS.includes(kind) ? 'warn' : card.proposal ? 'suggest' : 'question';
  const base = { icon, title: firstLine(card.question) };
  if (card.closed) return { ...base, answerKey: 'No longer needed' };
  if (card.approval?.done) return { ...base, answerKey: 'Approved' };
  if (card.byOrchestrator) return { ...base, answerKey: 'Answered by Dreamshift' };
  // Its watch saw the step work and answered it (server/cardwatch.ts, #5735).
  if (card.watch?.done) return { ...base, answerKey: 'Done by itself' };
  // A proposal keeps the option the person picked (#5734).
  const chosen = card.proposal && card.chosen !== undefined ? card.options[card.chosen]?.label : undefined;
  if (chosen) return { ...base, answer: chosen };
  if (!answer) return base;
  const labels = (answer.picked ?? []).map((i) => card.options[i]?.label).filter((l): l is string => !!l);
  if (labels.length) return { ...base, answer: withNote(labels, answer.note) };
  return { ...base, answerKey: 'You replied below' };
}
// The first line with text, without Markdown marks: `_` only as emphasis, so `parse_date` keeps it (`noMarks`, as the
// done card's headline), and `#`/`>` only where they start a heading or a quote, so "#4512" and "a > b" keep theirs.
const firstLine = (t: string): string => t.split('\n').map((l) => noMarks(l.replace(/^\s*(?:>\s*|#{1,6}(?:\s+|$))*/, '')).trim()).find(Boolean) ?? '';

type CardShape = Pick<AskEv, 'options' | 'input' | 'commands' | 'browser'> & { proposal?: unknown; question?: string; more?: AskEv['more'] };

/** A question card that wants a written answer: it has `input`, or nothing to click (only reminders, no command). */
export const wantsText = (a: CardShape): boolean =>
  !a.proposal && (!!a.input || (a.options.every((o) => o.kind === 'remind') && a.commands.length === 0 && !a.browser));

/** A question mark outside code and links: the message asks something (server asks.ts uses the same rule). */
export function asksSomething(text: string): boolean {
  return text.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/g, '').includes('?');
}

/**
 * A side question while a choice card is open ("What are the options again?", "Why option 2?"): the person's typed
 * message asks something, picks none of the card's options, and the card has options to click (not one that wants
 * text). It answers nothing, like an Explain click: the card stays open (server runner.ts `markAnswered`), and the
 * clients do not show it as answered while the message is on its way (`reply` in App.tsx).
 */
export function sideQuestion(card: CardShape, text: string): boolean {
  if (card.proposal || wantsText(card) || !asksSomething(text)) return false;
  const t = text.trim();
  // The answers of a card with several questions repeat the questions (and their "?"): an answer, not a side question.
  if (card.question !== undefined && isPagedAnswer({ question: card.question, options: card.options, more: card.more }, t)) return false;
  // A pick (also "option + note" with a "?" in the note) is an answer.
  const replies = card.options.filter((o) => o.kind !== 'remind').map((o) => (o.reply || o.label).trim()).filter(Boolean);
  if (replies.some((r) => t === r || t.startsWith(`${r}\n`))) return false;
  return !readAnswer(card.options, t).picked.length;
}

/** An option's label while the reply box has text: "EU + note". */
export const withNoteLabel = (label: string, note: string): string => (note.trim() ? `${label} + note` : label);

/** The done card's buttons: the next steps (not reminders) as one list, the first one the recommendation,
 *  reminders as bell chips. `keys`: the step index of number key n is keys[n - 1]. */
export function doneSteps(steps: NextStep[], reminded: number[] = []): { primary: number | null; more: number[]; remind: number[]; keys: number[]; main: 'step' | 'remind' | 'archive' } {
  const plain = steps.flatMap((s, i) => (s.kind === 'remind' ? [] : [i]));
  // A reminder that is already set is not offered again.
  const remind = steps.flatMap((s, i) => (s.kind === 'remind' && !reminded.includes(i) ? [i] : []));
  return {
    primary: plain[0] ?? null,
    more: plain.slice(1),
    remind,
    keys: plain,
    // The card's main (dark) button: the first step; with only reminders the first reminder (Archive would drop it:
    // an archived task never comes back), and Archive only when the agent suggests nothing else.
    main: plain.length ? 'step' : remind.length ? 'remind' : 'archive',
  };
}

/** The buttons of a "Dreamshift suggests" card: the first choice is the main button, the last one (Not now, Keep
 *  separate, Stay here, …) a quiet button on the right, the rest plain buttons between them; choices marked `more` go
 *  into the ⋯ menu. `key` is the choice's number on the card (1–9), unchanged by where it shows. */
export function proposalButtons<O extends { label: string; more?: boolean }>(opts: O[]): { main: { o: O; key: number }[]; decline: { o: O; key: number } | null; more: { o: O; key: number }[] } {
  const all = opts.map((o, i) => ({ o, key: i + 1 }));
  const more = all.filter((x) => x.o.more);
  const shown = all.filter((x) => !x.o.more);
  const decline = shown.length > 1 ? shown[shown.length - 1] : null;
  return { main: decline ? shown.slice(0, -1) : shown, decline, more };
}

/** One answer for several picked options: each option's reply as a list. */
export function combineReplies(replies: string[]): string {
  return replies.length === 1 ? replies[0] : `I pick several of the options:\n${replies.map((r) => `- ${r}`).join('\n')}`;
}

/** The message a pick with a note becomes (same as withNote in server/asks.ts): the reply, then the note. */
export function withNote(reply: string, note: string | undefined): string {
  const n = note?.trim() ?? '';
  return n ? `${reply.trim()}\n\n${n}` : reply.trim();
}

/** How a past question card was answered: the person's message after it, read as the option(s) they picked plus their
 *  note, or as a written answer (`picked` empty). `evId`: that message (a pure pick is not shown again as a bubble). */
export type CardAnswer = { evId: string; text: string; picked: number[]; note: string };

const SEVERAL = 'I pick several of the options:\n';

/** Reads an answer message against the card's options (the forms `withNote` and `combineReplies` make). */
export function readAnswer(options: { label: string; reply?: string; kind?: string }[], text: string): { picked: number[]; note: string } {
  const t = text.trim();
  const replies = options.map((o) => (o.kind === 'remind' ? '' : (o.reply || o.label).trim()));
  const index = (r: string) => replies.findIndex((x) => x && x === r.trim());
  if (t.startsWith(SEVERAL)) {
    const [list, ...rest] = t.slice(SEVERAL.length).split('\n\n');
    const picked = list.split('\n').map((l) => index(l.replace(/^- /, ''))).filter((i) => i >= 0);
    if (picked.length) return { picked, note: rest.join('\n\n').trim() };
  }
  // The longest reply first: "Send" must not win over "Send and archive".
  const order = replies.map((r, i) => i).filter((i) => replies[i]).sort((a, b) => replies[b].length - replies[a].length);
  for (const i of order) {
    const r = replies[i];
    if (t === r) return { picked: [i], note: '' };
    if (t.startsWith(`${r}\n\n`)) return { picked: [i], note: t.slice(r.length).trim() };
  }
  return { picked: [], note: '' };
}

/** The answers of the past question cards, by card id: the next message a person wrote after the card. */
export function cardAnswers(events: ChatEvent[]): Record<string, CardAnswer> {
  const out: Record<string, CardAnswer> = {};
  let waiting: AskEv[] = [];
  for (const e of events) {
    if (e.hidden) continue;
    if (e.kind === 'ask' && e.answered && !e.byOrchestrator && !e.closed && !e.proposal) waiting.push(e);
    else if (e.kind === 'user' && (e.by === 'person' || e.by === 'coordinator') && !e.explain && waiting.length) {
      // A side question the card stayed open for (stamped `asks`) answers no card: the pick after it does.
      const left: AskEv[] = [];
      for (const a of waiting) {
        if (e.asks && sideQuestion(a, e.text)) left.push(a);
        else out[a.id] = { evId: e.id, text: e.text, ...readAnswer(a.options, e.text) };
      }
      waiting = left;
    }
  }
  return out;
}

/** How a past done card was answered: the next step(s) the person picked are on the card (`chosen`/`chosenMany`);
 *  their message after it (the step's reply, or "picked several next steps at once…", with the note after it) is
 *  `evId`, and is not shown again as a bubble. `note`: the person's own words with the pick. */
export type DoneAnswer = { evId: string; note: string };

export function doneAnswers(events: ChatEvent[]): Record<string, DoneAnswer> {
  const out: Record<string, DoneAnswer> = {};
  let waiting: DoneEv | null = null;
  for (const e of events) {
    if (e.hidden) continue;
    if (e.kind === 'done') waiting = e.chosen !== undefined || e.chosenMany?.length ? e : null;
    else if (waiting && e.kind === 'user' && (e.by === 'person' || e.by === 'coordinator') && !e.explain) {
      const steps = waiting.nextSteps ?? [];
      const picked = (waiting.chosenMany?.length ? waiting.chosenMany : [waiting.chosen ?? -1]).map((i) => steps[i]).filter(Boolean);
      const here = picked.filter((s) => s.kind !== 'new' && s.kind !== 'remind');
      const t = e.text.trim();
      let note: string | null = null;
      if (/picked several next steps at once/i.test(t.split('\n')[0])) note = t.split('\n\n').slice(1).join('\n\n');
      else if (here.length === 1) {
        const r = (here[0].reply?.trim() || here[0].label).trim();
        if (t === r || t.startsWith(`${r}\n\n`)) note = t.slice(r.length);
      }
      if (note !== null) {
        // "(Started as their own chats: …)" is Dreamshift's, not the person's (older events say "tasks").
        note = note.split('\n\n').filter((b) => !/^\(Started as their own (chats|tasks)/.test(b.trim())).join('\n\n').trim();
        out[waiting.id] = { evId: e.id, note };
      }
      waiting = null;
    }
  }
  return out;
}
