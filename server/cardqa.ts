// Questions on a card (docs/cards.md "Questions on a card"): the person asks about one option (or the whole card) of a
// question card, a done card's next step or a decision stack's card; the agent answers into the card itself
// (`card_answer`), so question and answer stay with what they are about instead of in the chat. Nothing is picked: the
// card keeps its buttons. A stack card with an open question moves to the end of the person's queue and comes back with
// the answer (web/stack.ts queueOf). Pure functions here; the effects are in cardqaflow.ts. Tested in cardqa.test.ts.
import crypto from 'node:crypto';
import { clip } from '../web/imagerefs.ts';

export type CardQuestion = {
  id: string;
  /** The person's question, as they wrote it (or the default "Explain …" of the ? button). */
  q: string;
  /** Index of the option (question or stack card) or next step (done card) it is about; none: the whole card. */
  option?: number;
  /** Who asked (multiplayer: the person id). */
  by?: string;
  at: number;
  /** The agent's answer (Markdown). */
  a?: string;
  aAt?: number;
  /** Media the answer shows (paths, like a card's media). */
  media?: string[];
  /** The answer came from the agent's chat text at the turn's end, not from card_answer. */
  fromChat?: boolean;
};

/** At most this many questions on one card; the oldest go first. */
export const MAX_QUESTIONS = 20;

export const newQuestionId = () => `q-${crypto.randomBytes(4).toString('hex')}`;

/** A question still without an answer. */
export const openQuestion = (q: CardQuestion) => !q.a;
export const hasOpenQuestion = (list: CardQuestion[] | undefined) => !!list?.some(openQuestion);

/** An already-open question on the same card with the same text and option. */
export function findOpenDuplicate(list: CardQuestion[] | undefined, q: string, option?: number): CardQuestion | undefined {
  // clip, not slice (also below, the stored text): the key and the question must be cut the same way to match.
  const normQ = clip(q.trim(), 2000);
  const normOpt = Number.isInteger(option) && (option as number) >= 0 ? option : undefined;
  return list?.find((item) => openQuestion(item) && item.q === normQ && item.option === normOpt);
}

/** The list with a new question, or the existing open duplicate unchanged when the same question is already pending. */
export function addQuestion(
  list: CardQuestion[] | undefined,
  q: Omit<CardQuestion, 'id' | 'at'> & { id?: string; at?: number },
  now = Date.now(),
): { list: CardQuestion[]; question: CardQuestion; existing?: true } {
  const dup = findOpenDuplicate(list, q.q, q.option);
  if (dup) return { list: list ?? [], question: dup, existing: true };
  const question: CardQuestion = {
    id: q.id ?? newQuestionId(),
    q: clip(q.q.trim(), 2000),
    ...(Number.isInteger(q.option) && (q.option as number) >= 0 ? { option: q.option } : {}),
    ...(q.by ? { by: q.by } : {}),
    at: q.at ?? now,
  };
  return { list: [...(list ?? []), question].slice(-MAX_QUESTIONS), question };
}

/** The list with an answer to question `id`; null when no such question. A second answer replaces the first. */
export function answerQuestion(list: CardQuestion[] | undefined, id: string, a: { text: string; media?: string[]; fromChat?: boolean }, now = Date.now()): CardQuestion[] | null {
  if (!list?.some((q) => q.id === id)) return null;
  // A second answer replaces the first: the old answer's media and fromChat go too.
  return list.map(({ media: _m, fromChat: _f, ...q }, k) =>
    q.id === id
      ? {
          ...q,
          // clip, not slice: a limit inside an emoji drops one character, never half a surrogate pair.
          a: clip(a.text.trim(), 6000),
          aAt: now,
          ...(a.media?.length ? { media: a.media } : {}),
          ...(a.fromChat ? { fromChat: true } : {}),
        }
      : list[k],
  );
}

/** What the person sees of their question in the chat's place: the question alone. The default of the ? button. */
export function defaultQuestion(kind: 'option' | 'next step' | 'card', label?: string): string {
  return kind === 'card' ? 'Explain this card before I decide.' : `Explain "${label ?? ''}" before I decide.`;
}

/** Lines Claude Code (or another engine) writes as its own reply when the turn could not run: never an answer. */
const ENGINE_LINE = /^(API Error|Invalid API key|Not logged in|OAuth|Failed to authenticate|Credit balance|Your (organi[sz]ation|account|subscription|credit balance)|This (organi[sz]ation|account)|Claude Code (is )?(not enabled|disabled)|Prompt is too long|Request timed out|Execution error)/i;

/** Turn end: the agent wrote its answer into the chat instead of calling card_answer. Its text after the question
 *  becomes the answer (so the card never waits forever); the engine's own error lines never do. `texts`: the agent's
 *  chat texts after the question, in order. */
export function answerFromChat(texts: string[]): string | null {
  const t = texts.map((x) => x.trim()).filter((x) => x && !ENGINE_LINE.test(x)).join('\n\n');
  return t ? t : null;
}
