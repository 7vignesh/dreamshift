// The commands on a question card: which ran, which are left, and what the agent hears about them.
// Pure functions over a task's events, so the state survives a service restart.
import type { ChatEvent, Command } from './store.ts';
import { asksSomething as asksSomethingShared } from '../web/dock.ts';
import { isPagedAnswer } from '../web/multiask.ts';
import { urlChar, urlEnd } from '../web/urlfind.ts';

type Ev<K extends ChatEvent['kind']> = Extract<ChatEvent, { kind: K }>;
export type AskEv = Ev<'ask'>;
export type CommandEv = Ev<'command'>;

/** The last run of each command of the card (by index), or undefined when it has not run yet. */
export function cardRuns(events: ChatEvent[], askId: string): (CommandEv | undefined)[] {
  const ask = events.find((e): e is AskEv => e.kind === 'ask' && e.id === askId);
  if (!ask) return [];
  const runs: (CommandEv | undefined)[] = ask.commands.map(() => undefined);
  for (const e of events) if (e.kind === 'command' && e.askId === askId && e.index !== undefined && e.index < runs.length) runs[e.index] = e;
  return runs;
}

/** Commands of the card that have not succeeded yet (never ran, or the last run failed). */
export function commandsLeft(events: ChatEvent[], ask: AskEv): Command[] {
  const runs = cardRuns(events, ask.id);
  return ask.commands.filter((_, i) => runs[i]?.exitCode !== 0);
}

/** One line per command of the card for the agent. The output of a secret command never goes in. */
export function commandReport(events: ChatEvent[], ask: AskEv, who: string): string {
  const runs = cardRuns(events, ask.id);
  return ask.commands
    .map((c, i) => {
      const r = runs[i];
      if (!r) return `- \`${c.command}\`: not run yet.`;
      const head = `- \`${c.command}\`: ${who} ran it, exit code ${r.exitCode}.`;
      if (c.secret || r.secret) return `${head} (Output not shown: the command takes a secret.)`;
      const out = r.output?.trim();
      return out ? `${head} Output (last lines):\n\`\`\`\n${out}\n\`\`\`` : head;
    })
    .join('\n');
}

export type CommandDone =
  /** Nothing for the agent yet: other commands of the card have not run yet. The card stays. */
  | { action: 'none' }
  /** Every command ran (each its last run, with or without an error) and the card has no options: the card is answered,
   *  the agent continues with the results, a failed run's output and exit code included. */
  | { action: 'answer'; text: string }
  /** Every command ran, but the card still waits for an option: the agent gets the results, the card stays. */
  | { action: 'inform'; text: string };

/**
 * What happens after a command of a card exited. `events` already holds the command event. Once every command of the
 * card has run (its last run counts, success or not), the agent goes on with the results: it fixes a failure itself or
 * asks again, instead of the card waiting for a rerun nobody makes (Janik asked for it on 2026-12-20).
 */
export function afterCardCommand(events: ChatEvent[], askId: string, _exitCode: number, who: string): CommandDone {
  const ask = events.find((e): e is AskEv => e.kind === 'ask' && e.id === askId);
  if (!ask || ask.answered) return { action: 'none' };
  const runs = cardRuns(events, ask.id);
  if (runs.some((r) => !r)) return { action: 'none' };
  const n = ask.commands.length;
  const failed = runs.filter((r) => r!.exitCode !== 0).length;
  const report = commandReport(events, ask, who);
  const head = n === 1 ? `${who} ran the command of your question "${ask.question}":` : `${who} ran all ${n} commands of your question "${ask.question}":`;
  const fail = !failed
    ? ''
    : `\n${n === 1 ? 'It failed' : failed === n ? 'All of them failed' : `${failed} of them failed`} (exit code other than 0). Find the cause from the output, fix what you can yourself, and only if ${who} must run something again, put up a new card.`;
  if (!ask.options.length) return { action: 'answer', text: `${head}\n${report}${fail}\nContinue.` };
  return {
    action: 'inform',
    text: `${head}\n${report}${fail}\nThe card stays open for its options (${ask.options.map((o) => o.label).join(' | ')}); ${who}'s choice comes as the next message. Check the results now if that helps, but do not ask the question again.`,
  };
}

/**
 * Added to every message that answered a card, so the agent knows the card is gone (it tends to assume its last card
 * is still up). An option click is a plain answer: one line. A written message (the card's field or the reply box)
 * closes the card too, also when it only asks something back: the agent decides whether it still needs the answer and
 * then puts the card up again itself.
 */
export function closedNote(ask: Pick<AskEv, 'question' | 'options' | 'more'>, text: string, who: string): string {
  const t = text.trim();
  const picked = isPagedAnswer(ask, t) || ask.options.some((o) => o.kind !== 'remind' && [o.reply, o.label].some((r) => r && (t === r.trim() || t.startsWith(`${r.trim()}\n`))));
  if (picked) return `\n\n[Dreamshift: ${who} answered your card "${ask.question}" with this pick; that card is closed now.]`;
  const q = asksQuestion(t)
    ? ` This message asks you something: answer exactly that first, in plain chat text, in full (a "why" gets the reason, a "where is it" gets the thing itself, e.g. the command in a \`\`\`bash block). Do not only fix it silently or point to a card.`
    : '';
  return `\n\n[Dreamshift: ${who} wrote this while your card "${ask.question}" was open. The card is closed now and off the screen; nothing is open for ${who} to click.${q} Decide yourself: when this message settles the card, act on it; when it is a side question or about something else, answer it first in plain chat text, in full (not in a card's context), and only if you still need the card's answer, put the card up again with ask_user (updated by what ${who} wrote). Never write that the card is still open.]`;
}

/** Added to an answer to a card whose commands did not all run: the agent learns what ran and what did not. */
export function answerNote(events: ChatEvent[], ask: AskEv, who: string): string {
  if (!ask.commands.length) return '';
  const runs = cardRuns(events, ask.id);
  if (!runs.some(Boolean) || !commandsLeft(events, ask).length) return '';
  return `\n\n[Dreamshift: the commands of the question "${ask.question}":\n${commandReport(events, ask, who)}]`;
}

/** For the "still open" note: the commands of an open card that are left. */
export function leftNote(events: ChatEvent[], ask: AskEv): string {
  const left = commandsLeft(events, ask);
  if (!left.length) return '';
  return left.length === ask.commands.length
    ? ` (commands not run yet: ${left.map((c) => `\`${c.command}\``).join(', ')})`
    : ` (${ask.commands.length - left.length} of ${ask.commands.length} commands ran; left: ${left.map((c) => `\`${c.command}\``).join(', ')})`;
}

// ---- sudo on a server card ----

/** A command that runs sudo: at its start, at the start of a later line, or after ;, &, |, ( (so also after &&, || and
 *  inside $(…)), with an optional path in front of it (/usr/bin/sudo). A guard, not a security boundary: backticks or
 *  `bash -c "sudo …"` stay out of scope, and so does sudo as a word or an argument (grep sudo /etc/group,
 *  ls -la /usr/bin/sudo). */
export const usesSudo = (command: string) => /(^|[;&|(\n])\s*(?:\S*\/)?sudo\b/.test(command);

/**
 * ask_user, when sudo cannot work in the server's terminal (sudoBlocked in mode.ts): the error for a card with a
 * terminal command that uses sudo (null when none does). Such a card could only fail at the person's click and the
 * task would stall. Commands for the Mac (where "mac") run there and are fine.
 */
export function sudoCardError(commands: { command: string; where?: string }[], who: string): string | null {
  const bad = commands.filter((c) => c.where !== 'mac' && usesSudo(c.command));
  if (!bad.length) return null;
  return `sudo does not work in this server's terminal: the agents and the embedded terminal run with the "no new privileges" flag, so ${bad.map((c) => `\`${c.command}\``).join(', ')} would only fail with "sudo: The "no new privileges" flag is set". No card was shown. Do it without root if you can (a user service with \`systemctl --user\`, a tool in your home folder). Else it needs an admin of this server: call ask_user again without that command, and write the exact command into the question for ${who} to run as root in an SSH session of their own (Dreamshift's own scripts: \`sudo /opt/taskdesk-deploy/scripts/…\`); ${who} replies when it ran.`;
}

// ---- The person's questions (answered in plain chat text) ----

type State = { status: 'working' | 'input' | 'archived'; pending: 'ask' | 'done' | 'reply' | 'stopped' | 'error' | 'limit' | null };

/** Where a task goes back to after a turn that only answered the person's question: its state before the message.
 *  A task that looked like working (after a restart) waits for a reply. */
export function stateBefore(before: State): State {
  if (before.status === 'working') return { status: 'input', pending: 'reply' };
  return { status: before.status, pending: before.pending };
}

/**
 * The person asked something and the agent puts up a card with no answer in the chat right before it: it put the
 * answer into the card's context, or only re-asked the card a side question closed (seen 2026-12-10: "What is in the
 * CLAUDE.md?" got the same card again). True when no agent text came after the person's message and after the
 * agent's last tool call; `askedIds` are the events of the person's message that started the turn.
 *
 * A message of the person that comes in later in the same turn closes the window: an answer written before it counts
 * (seen 2026-12-16: the agent answered "What are you sending?", the person then wrote "something seems broken" without a
 * question, the agent checked the server and asked a card, and the card was refused for the first question). Such a
 * message that asks something itself is the question to answer from then on. Messages Dreamshift sends (system, the
 * orchestrator: a decision stack's picks) neither answer nor close it.
 */
export function cardBeforeAnswer(events: ChatEvent[], askedIds: string[]): boolean {
  let from = events.findLastIndex((e) => askedIds.includes(e.id));
  if (from < 0) return false;
  for (let i = from + 1; i < events.length; i++) {
    const e = events[i];
    if (e.hidden || !fromPerson(e)) continue;
    if (e.kind === 'user' && asksQuestion(e.text)) from = i;
    // An answered question closed by a later non-question message is done; keep scanning for a newer question.
    else if (from >= 0 && answeredIn(events, from, i)) from = -1;
  }
  return from >= 0 && !answeredIn(events, from, events.length);
}

const fromPerson = (e: ChatEvent) => e.kind === 'user' && e.by !== 'system' && e.by !== 'orchestrator';

/** The agent's last word between two events (exclusive) is text: after its last tool call, card or the person's message. */
function answeredIn(events: ChatEvent[], from: number, to: number): boolean {
  for (let i = to - 1; i > from; i--) {
    const e = events[i];
    if (e.hidden) continue;
    if (e.kind === 'user' && !fromPerson(e)) continue;
    if (e.kind === 'assistant') return !!e.text.trim();
    if (e.kind === 'tool' || e.kind === 'ask' || e.kind === 'user') return false;
  }
  return false;
}

/**
 * A card (ask_user, report_done) in a turn where nothing the agent wrote reached the person: no agent text since the
 * person's last message. Seen 2026-12-13: the agent worked out a table in its thinking, put up the card, and then wrote
 * "the table above shows ..." — the person never saw a table. Only text blocks show; thinking, tool calls and their
 * output never do. Dreamshift stored every text block, so the agent had simply never written it.
 */
export function cardWithoutText(events: ChatEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.hidden) continue;
    if (e.kind === 'assistant' && e.text.trim()) return false;
    if (e.kind === 'user' && e.by !== 'system' && e.by !== 'orchestrator') return true;
  }
  return false;
}

/** Added to the card tools' answer when `cardWithoutText` holds: the card is up, and the agent's closing text (it writes
 *  one after the card anyway) must hold what the person has not seen. A refusal did not work: in a live test the agent
 *  "wrote" the text in its thinking again and called the card a second time (2026-12-13). */
export const writeTextNow = (who: string) =>
  `\nBut ${who} has seen no text from you since their last message, so the card is all ${who} reads. Your thinking, your tool calls and their output never show: if the card points to a table, list, draft or answer you only worked out there, write that part now as a chat text, in full (it shows with the card), and never point to something "above" that is not in the chat. Do not repeat what the card already says; when the card holds it all, write nothing more.`

/**
 * A card the agent replaces with a newer one in the same turn, before the person wrote anything after it: a draft of
 * the same question (seen 2026-12-10: three mail cards in 15 s, one with stray options, one with none). It leaves the
 * chat instead of staying as a folded "Replaced by a newer card", so the person sees the question once. A card the
 * person already had a message after (they looked, then the agent asked anew) stays folded as before.
 */
export function replacedUnseen(events: ChatEvent[], ask: { id: string }): boolean {
  const from = events.findIndex((e) => e.id === ask.id);
  if (from < 0) return false;
  return !events.slice(from + 1).some((e) => e.kind === 'user' && !e.hidden && e.by !== 'system' && e.by !== 'orchestrator');
}

/** ask_user's answer when `cardBeforeAnswer` holds (once per turn). */
export const answerFirst = (who: string) =>
  `No card was shown. ${who} asked a question in their last message and has no answer in the chat yet. Answer it first in plain chat text, in full (the chat is the full record; the card then holds only what comes next, not the answer again). Then, only if you still need ${who}'s decision, call ask_user again.`;

/** A question mark outside code and links: the message asks something. Shared with the clients (web/dock.ts). */
export { asksSomething } from '../web/dock.ts';

// A question word at the start of a sentence or as the last word ("I don't see the command, why"): people often skip
// the "?". English and German, the languages of the app.
const QUESTION_WORD = String.raw`(?:why|how|what|where|when|which|who|can you|could you|is it|are you|do you|does it|did you|warum|wieso|weshalb|wie|was|wo|wann|welche[rsmn]?|wer|kannst du|könntest du|gibt es|ist das|hast du|geht das)`;
const STARTS = new RegExp(String.raw`(?:^|[.!\n]\s*)${QUESTION_WORD}\b`, 'i');
const ENDS = new RegExp(String.raw`[\s,]${QUESTION_WORD}\s*[.!]*\s*$`, 'i');

/** The server's reading of "this message asks something": a "?" (asksSomething, shared with the phone apps) or a
 *  question word without one. Seen 2026-12-10: "Ich sehe den Befehl nicht, warum" closed a card as an answer and the
 *  agent skipped the "why". */
export function asksQuestion(text: string): boolean {
  if (asksSomethingShared(text)) return true;
  const t = text.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/g, '').trim();
  return STARTS.test(t) || ENDS.test(t);
}

/**
 * "Explain this option": the person wants more on one option of a question card or one next step of a done card
 * before they decide. The message the agent gets; it picks nothing, and every card stays open (`send` with `explain`).
 * Null when the card or the option is gone.
 */
export function explainText(events: ChatEvent[], cardId: string, index: number, who: string): { text: string; note: string } | null {
  const card = events.find((e) => e.id === cardId);
  const item = card?.kind === 'ask' ? card.options[index] : card?.kind === 'done' ? card.nextSteps?.[index] : undefined;
  if (!item || !Number.isInteger(index)) return null;
  const label = item.label.trim();
  const desc = item.description?.trim();
  const kind = card?.kind === 'done' ? 'next step' : 'option';
  return {
    // What the person sees in the chat.
    text: `Explain this ${kind} further before I decide: "${label}"${desc ? ` (${desc})` : ''}. What it does, why you suggest it, trade-offs, what happens if I don't.`,
    // Only for the agent, after the text.
    note: `\n\n[Dreamshift: ${who} clicked "Explain" on this ${kind}. It is a question, not a choice. Answer in plain text and end your turn. Do not pick it or do it, and do not ask the question again: the card keeps its buttons and ${who} picks afterwards.]`,
  };
}

/** "Option + note": the reply of a picked option (or next step) with the person's own text along. The note goes after
 *  the reply on its own paragraph, so the agent reads the choice first and the condition right after it. */
export function withNote(reply: string, note: string): string {
  const n = note.trim();
  return n ? `${reply.trim()}\n\n${n}` : reply.trim();
}

// ---- A card that asks the person to run a command it never shows ----

const RUN_WORDS = /\b(?:command|commands|terminal|run (?:this|it|the)|paste (?:this|it)|befehl|befehle|ausf[üu]hren|ausgef[üu]hrt|f[üu]hr\w* (?:\w+ ){0,4}aus|einf[üu]gen)\b/i;
const SHOWS_CODE = /```|`[^`\n]+`/;

/**
 * ask_user: the card asks the person to run a command (question or context name one), but has no `commands` and shows
 * none: no `code` on the card, and no code block in the agent's chat text since the person's last message. Tool calls
 * and their output are folded in the chat, so "the command above" there is invisible. Seen 2026-12-10: "Hast du den
 * Befehl am Mac ausgeführt?" with nothing to run; the person asked "I don't see the command, why". Null when fine.
 */
export function commandNotShown(events: ChatEvent[], card: { question: string; context?: string; commands?: unknown[] }, who: string): string | null {
  if (card.commands?.length) return null;
  const words = `${card.question}\n${card.context ?? ''}`;
  if (!RUN_WORDS.test(words) || SHOWS_CODE.test(words)) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.hidden) continue;
    if (e.kind === 'user' && e.by !== 'system' && e.by !== 'orchestrator') break;
    if (e.kind === 'assistant' && SHOWS_CODE.test(e.text)) return null;
  }
  return `No card was shown. It asks ${who} to run a command, but shows none: ${who} sees no tool calls or their output, so a command "above" is invisible to them. Put each command ${who} must run into \`commands\` (it gets Copy and Run buttons), or write it in a \`\`\`bash block in your chat text first. Then call ask_user again. When the card runs no command, word it so it does not sound like one.`;
}

// A link in the agent's Markdown ends where every link finder ends it (urlChar, urlEnd in web/urlfind.ts).
const URL_IN = urlChar(String.raw`<>\x60()[\]"'`);
const URLS = new RegExp(String.raw`https?:\/\/(?:\(${URL_IN}*\)|${URL_IN})+`, 'giu');
// An inline code span that looks like a value to copy or check (a pairing code, an ID, a key): no spaces, slashes or
// dots (not a file path or a command), and a digit or a dash between capitals.
const CODES = /`([A-Za-z0-9][A-Za-z0-9_-]{3,79})`/g;
const looksLikeCode = (c: string) => /\d/.test(c) ? /[A-Za-z]/.test(c) || c.length >= 6 : /[A-Z]{2,}-[A-Z0-9]/.test(c);

/**
 * The links and codes the agent's chat text in this turn names that its new card leaves out. The person reads the card
 * (Needs you, the phone, a push), so a link or code only in the chat above it is easy to miss. Seen 2026-12-10: "check
 * that it shows code `TNRK-RPHG`" in the chat, a card with only "Open the link". Empty when the card has them all.
 */
export function leftOutOfCard(events: ChatEvent[], card: { question: string; context?: string; links?: { url: string }[]; commands?: { command: string }[]; approval?: unknown; browser?: string }): string[] {
  const inCard = [card.question, card.context ?? '', ...(card.links ?? []).map((l) => l.url), ...(card.commands ?? []).map((c) => c.command), JSON.stringify(card.approval ?? ''), card.browser ?? ''].join('\n');
  const said: string[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.hidden) continue;
    if (e.kind === 'user' && e.by !== 'system' && e.by !== 'orchestrator') break;
    if (e.kind !== 'assistant') continue;
    for (const m of e.text.matchAll(URLS)) {
      const url = urlEnd(m[0], true);
      if (/^https?:\/\/./i.test(url)) said.push(url);
    }
    for (const m of e.text.matchAll(CODES)) if (looksLikeCode(m[1])) said.push(m[1]);
  }
  return [...new Set(said)].filter((x) => !inCard.includes(x)).slice(0, 6);
}

/** The refusal for a card that leaves out what the chat above it names (leftOutOfCard). */
export function leftOutText(missing: string[], who: string): string {
  return `No card was shown. Your message above names ${missing.map((m) => `"${m}"`).join(', ')}, but this card does not, and ${who} reads the card. Put what ${who} needs into the card: a link alone on its own line (it gets an Open button), a code as \`code\` alone on its own line (it gets Copy), steps as a numbered list. Then call ask_user again. If the card does not need them, call ask_user again unchanged.`;
}
