// The decision stack (docs/cards.md "Decision stack"): an agent puts many prepared decisions up at once, the person goes
// through them one after the other, and each answer reaches the agent a few seconds later while the person goes on.
// Pure functions over one stack event; stackflow.ts stores them and sends the answers. Tested in stack.test.ts.
import type { Link, Option } from './store.ts';
import type { CardQuestion } from './cardqa.ts';
import { clip } from '../web/imagerefs.ts';

/** open: waits for the person. back: the agent brought it back (it needs the person again, `note` says why).
 *  decided: the person picked (sent to the agent once `decision.sent`). running / done / failed: what the agent did with
 *  it. withdrawn: the agent took it off the stack (`note` says why). */
export type StackState = 'open' | 'back' | 'decided' | 'running' | 'done' | 'failed' | 'withdrawn';

export type StackItem = { label: string; url?: string };

export type StackDecision = {
  /** Index into the card's options; SKIP (-1): none (skipped, or only the note). */
  option: number;
  label: string;
  /** What the agent reads: the option's reply, else its label. */
  reply: string;
  /** The option's description at the pick (bots put the approved text there, e.g. a Slack draft): the agent reads it
   *  with the decision and when it reads the stack back, also in a new session. */
  description?: string;
  /** The person's own words with the pick. */
  note?: string;
  /** Items of a group card the person left out (indexes into `items`). */
  skip?: number[];
  /** Who picked (multiplayer: the person id). */
  by?: string;
  at: number;
  /** Handed to the agent. Until then Undo takes it back without a word to the agent. */
  sent?: boolean;
};

export type StackCard = {
  id: string;
  question: string;
  context?: string;
  links: Link[];
  options: Option[];
  /** Plain words for "?": what this means for the person, written by the agent beforehand (no agent turn). */
  explain?: string;
  risks?: string[];
  /** Screenshots or videos (a UI change: before and after), paths like a card's media. */
  media?: string[];
  /** A caption per media file, same order ("Before", "After"); "" for none. */
  captions?: string[];
  /** The person's questions on the card and the agent's answers (cardqa.ts); an open one moves the card to the end of
   *  the queue until it is answered. */
  qa?: CardQuestion[];
  /** Cards this one waits for: it shows "waits for …" until they are decided, and can still be decided. */
  after?: string[];
  /** A group card: several things decided at once (e.g. three small PRs); the person may leave some out. */
  items?: StackItem[];
  /** Grows with every change of the card's content: a pick for an older rev is refused (the person saw another card). */
  rev: number;
  state: StackState;
  decision?: StackDecision;
  /** The agent's last word on the card: why it came back or was withdrawn, or what happened ("merged as abc123"). */
  note?: string;
  /** A link of that status (the merged PR, the failed run). */
  link?: Link;
  /** When the agent last changed what the card asks, and why (the card shows "Changed …"). */
  changed?: { at: number; why?: string };
};

export type Stack = { title: string; cards: StackCard[]; closed?: string };

export const MAX_CARDS = 50;
export const MAX_OPTIONS = 9;
/** How long an answer waits before it goes to the agent: Undo in this time takes it back without a word. */
export const GRACE_MS = 5_000;
/** Picks in a row go together: at most this long after the oldest one not sent yet. */
export const BUNDLE_MAX_MS = 15_000;

/** The cards that wait for the person: open or brought back. */
export const waiting = (c: StackCard) => c.state === 'open' || c.state === 'back';
export const openCards = (s: Stack): StackCard[] => (s.closed ? [] : s.cards.filter(waiting));
/** The stack still wants something of the person. */
export const stackWaits = (s: Stack) => openCards(s).length > 0;

export type CardInput = {
  id: string;
  question: string;
  context?: string;
  links?: Link[];
  options: Option[];
  explain?: string;
  risks?: string[];
  media?: string[];
  captions?: string[];
  after?: string[];
  items?: StackItem[];
};

const clean = (s: string | undefined, max: number) => clip((s ?? '').trim(), max);

function checkCard(c: CardInput): string | null {
  if (!/^[\w.#-]{1,40}$/.test(c.id)) return `Card id "${c.id}": use 1-40 letters, digits, - _ . # (e.g. "pr-2059").`;
  if (!c.question?.trim()) return `Card "${c.id}" has no question.`;
  const opts = (c.options ?? []).filter((o) => o.kind !== 'remind');
  if (!opts.length) return `Card "${c.id}" needs at least one option (the recommendation first).`;
  if (opts.length > MAX_OPTIONS) return `Card "${c.id}" has ${opts.length} options; at most ${MAX_OPTIONS} (the keys 1-9).`;
  return null;
}

function fromInput(c: CardInput, rev = 1): StackCard {
  return {
    id: c.id,
    question: clean(c.question, 400),
    ...(c.context?.trim() ? { context: clean(c.context, 2000) } : {}),
    links: (c.links ?? []).slice(0, 8),
    options: c.options.filter((o) => o.kind !== 'remind').map((o) => ({ label: clean(o.label, 60), ...(o.reply ? { reply: clean(o.reply, 500) } : {}), ...(o.description ? { description: clean(o.description, 200) } : {}) })),
    ...(c.explain?.trim() ? { explain: clean(c.explain, 2000) } : {}),
    ...(c.risks?.length ? { risks: c.risks.map((r) => clean(r, 300)).filter(Boolean).slice(0, 6) } : {}),
    ...(c.media?.length ? { media: c.media.slice(0, 6) } : {}),
    ...(c.media?.length && c.captions?.some((x) => x?.trim()) ? { captions: c.media.slice(0, 6).map((_, i) => clean(c.captions?.[i], 60)) } : {}),
    ...(c.after?.length ? { after: [...new Set(c.after)].filter((a) => a !== c.id) } : {}),
    ...(c.items?.length ? { items: c.items.slice(0, 20).map((i) => ({ label: clean(i.label, 200), ...(i.url ? { url: i.url } : {}) })) } : {}),
    rev,
    state: 'open',
  };
}

export type Change = {
  add?: CardInput[];
  update?: (Partial<CardInput> & { id: string; why?: string })[];
  withdraw?: { id: string; why: string }[];
  order?: string[];
  status?: { id: string; state: 'running' | 'done' | 'failed' | 'back'; note?: string; link?: Link }[];
};

export type ChangeResult = { stack: Stack; error?: undefined; notes: string[] } | { error: string; stack?: undefined; notes?: undefined };

/** One call of the agent's `decisions` tool on a stack: everything checked first, then applied together. */
export function applyChange(stack: Stack, ch: Change, now = Date.now()): ChangeResult {
  const cards = stack.cards.map((c) => ({ ...c }));
  const byId = new Map(cards.map((c) => [c.id, c]));
  const notes: string[] = [];
  for (const c of ch.add ?? []) {
    const bad = checkCard(c);
    if (bad) return { error: bad };
    if (byId.has(c.id)) return { error: `A card "${c.id}" is on the stack already; use update to change it.` };
    const card = fromInput(c);
    cards.push(card);
    byId.set(card.id, card);
  }
  if (cards.length > MAX_CARDS) return { error: `At most ${MAX_CARDS} cards on one stack (this would make ${cards.length}). Open a second stack for the rest later.` };
  for (const u of ch.update ?? []) {
    const c = byId.get(u.id);
    if (!c) return { error: `No card "${u.id}" on the stack.` };
    if (c.state === 'withdrawn') return { error: `Card "${u.id}" was withdrawn; add a new card instead.` };
    const merged: CardInput = {
      id: c.id,
      question: u.question ?? c.question,
      context: u.context ?? c.context,
      links: u.links ?? c.links,
      options: u.options ?? c.options,
      explain: u.explain ?? c.explain,
      risks: u.risks ?? c.risks,
      media: u.media ?? c.media,
      captions: u.media ? u.captions : (u.captions ?? c.captions),
      after: u.after ?? c.after,
      items: u.items ?? c.items,
    };
    const bad = checkCard(merged);
    if (bad) return { error: bad };
    // What the card asks changed (question, options, items): a pick for the old version is refused (rev), and a
    // decision not started yet is void, the card waits again ("Changed …"). A decision already started (running, done)
    // stays as it is. A new explain, context or link changes nothing the person picked on.
    const asked = u.question !== undefined || u.options !== undefined || u.items !== undefined;
    const next = fromInput(merged, asked ? c.rev + 1 : c.rev);
    let state = c.state;
    let decision = c.decision;
    if (asked && (state === 'decided' || waiting(c))) {
      if (state === 'decided') notes.push(`Card "${c.id}" was decided (${c.decision?.label}); your change voided that, it waits for the person again.`);
      state = state === 'back' ? 'back' : 'open';
      decision = undefined;
    }
    Object.assign(c, next, { state, ...(decision ? { decision } : {}), ...(asked ? { changed: { at: now, ...(u.why ? { why: clean(u.why, 300) } : {}) } } : {}) });
    if (!decision) delete c.decision;
    // fromInput leaves out an empty field, and Object.assign keeps what `next` does not name: an update that sends
    // `after: []` or `explain: ""` clears it.
    for (const k of ['context', 'explain', 'risks', 'media', 'captions', 'after', 'items'] as const) if (!(k in next)) delete c[k];
    if (c.note && waiting(c) && c.state === 'open') delete c.note;
  }
  for (const w of ch.withdraw ?? []) {
    const c = byId.get(w.id);
    if (!c) return { error: `No card "${w.id}" on the stack.` };
    if (c.state === 'done') return { error: `Card "${w.id}" is done already; it cannot be withdrawn.` };
    if (c.decision && c.decision.sent && c.state !== 'decided') notes.push(`Card "${c.id}" was ${c.state}; withdrawn anyway.`);
    c.state = 'withdrawn';
    c.note = clean(w.why, 300) || 'No longer needed.';
    c.rev += 1;
  }
  for (const s of ch.status ?? []) {
    const c = byId.get(s.id);
    if (!c) return { error: `No card "${s.id}" on the stack.` };
    if (c.state === 'withdrawn') return { error: `Card "${s.id}" was withdrawn.` };
    if (s.state === 'back') {
      if (!s.note?.trim()) return { error: `Card "${s.id}": say why it comes back (note), e.g. "master moved, rebased, tests green again".` };
      c.state = 'back';
      delete c.decision;
      c.rev += 1;
    } else {
      if (!c.decision) return { error: `Card "${s.id}" is not decided yet; only a decided card can be ${s.state}.` };
      c.state = s.state;
    }
    if (s.note?.trim()) c.note = clean(s.note, 300);
    else delete c.note;
    if (s.link) c.link = s.link;
  }
  for (const c of cards) if (c.after) for (const a of c.after) if (!byId.has(a)) return { error: `Card "${c.id}" waits for "${a}", which is not on the stack.` };
  let out = cards;
  if (ch.order?.length) {
    for (const id of ch.order) if (!byId.has(id)) return { error: `order names "${id}", which is not on the stack.` };
    const first = ch.order.map((id) => byId.get(id)!);
    out = [...new Set([...first, ...cards])];
  }
  return { stack: { ...stack, cards: out }, notes };
}

/** The option index of a pick without an option: Skip, or the person's instructions alone. */
export const SKIP = -1;

export type PickInput = { card: string; option: number; rev: number; note?: string; skip?: number[]; by?: string };
export type PickResult = { stack: Stack; card: StackCard } | { error: string; status: 404 | 409 | 400; card?: StackCard };

/** The person's pick of an option. Refused when the card changed since the person saw it (rev) or someone else
 *  decided it first. */
export function pick(stack: Stack, p: PickInput, now = Date.now(), nameOf: (person: string) => string = (x) => x): PickResult {
  if (stack.closed) return { error: 'This stack is closed.', status: 409 };
  const c = stack.cards.find((x) => x.id === p.card);
  if (!c) return { error: 'No such card on the stack.', status: 404 };
  if (c.state === 'withdrawn') return { error: `The agent withdrew this card: ${c.note ?? ''}`.trim(), status: 409, card: c };
  if (c.rev !== p.rev) return { error: 'This card changed just now. Read it again and pick again.', status: 409, card: c };
  if (!waiting(c)) return { error: c.decision ? `Decided already${c.decision.by && c.decision.by !== p.by ? ` by ${nameOf(c.decision.by)}` : ''}: ${c.decision.label}.` : 'Decided already.', status: 409, card: c };
  const note = p.note?.trim();
  // SKIP (-1): no option. Without a note the person skipped the card (it is done for them, Undo opens it again); with a
  // note the note is the whole answer ("open a new task for this"), so the card does not come back like a question.
  const o: { label: string; reply?: string; description?: string } | undefined = p.option === SKIP ? { label: note ? 'Instructions only' : 'Skipped', reply: note ? 'No option picked: follow the note.' : 'Skipped: the person wants nothing done on this card.' } : c.options[p.option];
  if (!o) return { error: 'No such option.', status: 400 };
  const skip = (p.skip ?? []).filter((i) => Number.isInteger(i) && i >= 0 && i < (c.items?.length ?? 0));
  const decision: StackDecision = { option: p.option, label: o.label, reply: o.reply ?? o.label, ...(o.description ? { description: o.description } : {}), ...(note ? { note: clip(note, 2000) } : {}), ...(skip.length ? { skip } : {}), ...(p.by ? { by: p.by } : {}), at: now };
  const card: StackCard = { ...c, state: 'decided', decision };
  return { stack: { ...stack, cards: stack.cards.map((x) => (x.id === c.id ? card : x)) }, card };
}

export type UndoResult =
  /** Not sent yet: gone without a word to the agent. */
  | { stack: Stack; kind: 'silent' }
  /** Sent, not started: the card waits again and the agent hears it was taken back. */
  | { stack: Stack; kind: 'reopened'; was: StackDecision }
  /** Already running or done: the agent is asked whether it can still be undone; the card stays as it is. */
  | { stack: Stack; kind: 'ask'; was: StackDecision }
  | { error: string; status: 404 | 409 };

/** Undo (or "change my answer") on a decided card. */
export function undo(stack: Stack, cardId: string): UndoResult {
  if (stack.closed) return { error: 'This stack is closed.', status: 409 };
  const c = stack.cards.find((x) => x.id === cardId);
  if (!c) return { error: 'No such card on the stack.', status: 404 };
  if (c.state === 'withdrawn') return { error: 'This card was withdrawn.', status: 409 };
  if (!c.decision) return { error: 'This card is not decided.', status: 409 };
  const was = c.decision;
  if (c.state !== 'decided') return { stack, kind: 'ask', was };
  const { decision: _d, ...rest } = c;
  const card: StackCard = { ...rest, state: 'open', rev: c.rev + 1 };
  const next = { ...stack, cards: stack.cards.map((x) => (x.id === c.id ? card : x)) };
  return was.sent ? { stack: next, kind: 'reopened', was } : { stack: next, kind: 'silent' };
}

/** Picks not handed to the agent yet (a closed stack never flushes picks). */
export const unsent = (s: Stack) => (s.closed ? [] : s.cards.filter((c) => c.state === 'decided' && c.decision && !c.decision.sent));

/** When the picks waiting now go to the agent: GRACE_MS after the newest, but no later than BUNDLE_MAX_MS after the
 *  oldest (a person who clicks on and on still gets the work started). null: nothing waits. */
export function flushAt(s: Stack): number | null {
  const list = unsent(s).map((c) => c.decision!.at);
  if (!list.length) return null;
  return Math.min(Math.max(...list) + GRACE_MS, Math.min(...list) + BUNDLE_MAX_MS);
}

/** The cards' decisions as the agent reads them, one block per card. */
export function decisionsText(s: Stack, cards: StackCard[], who: string): string {
  return `${decidedText(s, cards, who)}\n\n${actText(s, who)}`;
}

/** Picks by several people in one message: a block under each person's name, one closing line for the stack. */
export function decisionsTextMany(s: Stack, groups: { cards: StackCard[]; who: string }[]): string {
  return `${groups.map((g) => decidedText(s, g.cards, g.who)).join('\n')}\n\n${actText(s, 'the person')}`;
}

function decidedText(s: Stack, cards: StackCard[], who: string): string {
  const lines = cards.map((c) => {
    const d = c.decision!;
    const left = d.skip?.length && c.items ? `\n  Left out: ${d.skip.map((i) => c.items![i]?.label).filter(Boolean).join('; ')}` : '';
    const note = d.note ? `\n  ${who}'s note: ${d.note.replace(/\n/g, '\n  ')}` : '';
    return `- [${c.id}] ${c.question}\n  → ${d.label}${chosenText(c, d, '  ')}${left}${note}`;
  });
  return `[Decision stack "${s.title}"] ${who} decided ${cards.length === 1 ? 'a card' : `${cards.length} cards`}:\n${lines.join('\n')}`;
}

function actText(s: Stack, who: string): string {
  const left = openCards(s).length;
  const tail = left ? `${left} card${left === 1 ? '' : 's'} still wait${left === 1 ? 's' : ''} for ${who}.` : `Every card of the stack is decided now.`;
  return `Act on them now (start workers for independent ones), and report each card's progress with the decisions tool (status running, then done or failed; back when it needs ${who} again). ${tail}`;
}

/** The chosen option's description and reply, word for word, each when it says more than the label: the text the
 *  person approved (a mail or Slack draft) often stands there, and the agent must act on exactly that. Decisions from
 *  before `description` was kept read it from the card's option. */
function chosenText(c: StackCard, d: StackDecision, indent: string): string {
  const description = d.description ?? (d.option >= 0 ? c.options[d.option]?.description : undefined);
  const block = (name: string, v: string | undefined) => (v?.trim() && v.trim() !== d.label.trim() ? `\n${indent}${name}: ${v.trim().replace(/\n/g, `\n${indent}  `)}` : '');
  return block('Option text', description) + block('Reply', d.reply);
}

/** One line for the chat (what the person sees of the message to the agent). */
export function decisionsLine(cards: StackCard[]): string {
  return `Decisions: ${cards.map((c) => `${c.id} ${c.decision!.label}`).join(' · ')}`;
}

/** The stack as the agent reads it back (the tool without arguments, after a compaction or a restart). */
export function stackSummary(s: Stack): string {
  if (!s.cards.length) return `Stack "${s.title}" has no cards.`;
  const rows = s.cards.map((c) => {
    const d = c.decision ? ` → ${c.decision.label}${c.decision.sent ? '' : ' (not sent yet)'}${c.decision.note ? ` + note: ${c.decision.note}` : ''}` : '';
    // A decision still to act on (decided, running, failed) shows the chosen option in full (description, reply): after a
    // restart, a compaction or a switch of model the agent has nothing else to go on. Done and withdrawn cards stay one line.
    const full = c.decision && (c.state === 'decided' || c.state === 'running' || c.state === 'failed') ? chosenText(c, c.decision, '    ') : '';
    const asked = (c.qa ?? []).filter((q) => !q.a).map((q) => ` · open question "${q.id}": ${clip(q.q, 120)} (answer with card_answer)`).join('');
    return `- [${c.id}] ${c.state}${d}${c.note ? ` · ${c.note}` : ''} · ${c.question}${asked}${full}`;
  });
  const counts = countStates(s);
  const head = `Stack "${s.title}"${s.closed ? ` (closed: ${s.closed})` : ''}: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`;
  return `${head}\n${rows.join('\n')}`;
}

export function countStates(s: Stack): Partial<Record<StackState, number>> {
  const out: Partial<Record<StackState, number>> = {};
  for (const c of s.cards) out[c.state] = (out[c.state] ?? 0) + 1;
  return out;
}

/** What keeps a task from being done: cards still open, picks not sent, or work still running. */
export function unfinished(s: Stack): StackCard[] {
  if (s.closed) return [];
  return s.cards.filter((c) => waiting(c) || c.state === 'running' || (c.state === 'decided' && !c.decision?.sent));
}
