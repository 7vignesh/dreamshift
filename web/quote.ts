// Reply to one earlier message, like WhatsApp's reply: the message carries a short quote of the message it answers.
// The quote is part of the message's text, so the agent reads it as it is (Claude Code, Codex, Antigravity alike) and
// every path a message takes (queue, rewind, fork, the WhatsApp log) keeps it without a field of its own:
//
//   [Replying to the agent's message]
//   > first line of that message
//   > second line …
//
//   The person's own text
//
// The web, the iPhone and the Android app read it back (`splitQuote`) and show it as a quote block above the text.
// The cases in quote.cases.json are run by all three: change them together.

export type Quote = {
  /** Whose message: "the agent's message", "my message", "Janik's message". */
  who: string;
  /** The quoted text: at most QUOTE_LINES lines and QUOTE_CHARS characters, "…" when cut. */
  excerpt: string;
};

export const QUOTE_LINES = 4;
export const QUOTE_CHARS = 280;

const ATTACHED = "Attached files (open them with the Read tool):";
// Elements picked in the local browser (picker.ts PICKED_HEAD): never part of a quote.
// The old wording ("in the preview") stays readable: messages sent before the rename carry it.
const PICKED = ["\nElements picked in the local browser (", "\nElements picked in the preview ("];
const HEAD = /^\[Replying to ([^\]\n]{1,80})\]\n((?:>[^\n]*(?:\n|$))+)\n?/;

/** The person's text without the quote it starts with (a reply to a reply quotes only the text, never the older quote)
 *  and without the attached files' list. */
function ownText(text: string): string {
  // The file list is the header and its "- path" lines; a voice message's transcript comes after it, so only the list goes.
  let body = text;
  const i = body.indexOf(ATTACHED);
  if (i >= 0) {
    const rest = body.slice(i + ATTACHED.length).split("\n");
    let n = 1;
    while (n < rest.length && /^- /.test(rest[n])) n++;
    body = body.slice(0, i) + rest.slice(n).join("\n");
  }
  const p = Math.min(...PICKED.map((h) => body.indexOf(h)).filter((i) => i >= 0), body.length);
  body = body.slice(0, p);
  return splitQuote(body).body.trim();
}

/** The short quote of a message's text: its first lines, without code fences, the file list or an older quote. */
export function excerptOf(text: string): string {
  const lines = ownText(text)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l && !/^```/.test(l));
  let out = lines.slice(0, QUOTE_LINES).join("\n");
  let cut = lines.length > QUOTE_LINES;
  if (out.length > QUOTE_CHARS) {
    // Never half an emoji: a cut right after the first half of a surrogate pair goes one unit earlier (a lone half is
    // not text, and strict model APIs refuse it).
    const end = /[\uD800-\uDBFF]/.test(out[QUOTE_CHARS - 1]) ? QUOTE_CHARS - 1 : QUOTE_CHARS;
    out = out.slice(0, end).replace(/\s+\S*$/, "");
    cut = true;
  }
  return cut ? `${out.trimEnd()} …` : out;
}

const excerpts = new WeakMap<object, string>();
/** excerptOf of an event's text, worked out once per event object: a long chat has thousands of messages and the chat
 *  asks for every one on each update (39 ms per live event on a chat of 12,000 events). A changed event is a new object. */
export function excerptOfEvent(ev: { text: string }): string {
  let out = excerpts.get(ev);
  if (out === undefined) excerpts.set(ev, (out = excerptOf(ev.text)));
  return out;
}

/** The message to send: the quote first, then the person's text (the file list the composer adds comes after). */
export function withQuote(text: string, quote: Quote | null | undefined): string {
  if (!quote || !quote.excerpt.trim()) return text;
  const lines = quote.excerpt.split("\n").map((l) => `> ${l}`.trimEnd());
  return `[Replying to ${quote.who}]\n${lines.join("\n")}\n\n${text}`;
}

/** A message's quote and the rest of its text; `quote` is null when it answers no earlier message. */
export function splitQuote(text: string): { quote: Quote | null; body: string } {
  const m = HEAD.exec(text);
  if (!m) return { quote: null, body: text };
  const excerpt = m[2]
    .replace(/\n$/, "")
    .split("\n")
    .map((l) => l.replace(/^> ?/, ""))
    .join("\n");
  return { quote: { who: m[1], excerpt }, body: text.slice(m[0].length) };
}

/** Whose message, in the words the agent reads. `mine`: the message's author is the one who replies. */
export function whoOf(ev: { kind: string; by?: string; person?: string }, me: string | undefined, nameOf: (id: string) => string): string {
  if (ev.kind !== "user") return "the agent's message";
  if (ev.by === "coordinator") return "the coordinator's message";
  if (!ev.person || ev.person === me) return "my message";
  return `${nameOf(ev.person)}'s message`;
}

/** The newest of `events` whose excerpt is this quote's: where a click on a quote jumps to. `reply`: the id of the
 *  message that carries the quote. A reply quotes only what came before it, so the search stops at the reply: a later
 *  message with the same words, or the reply itself, is never its source. A reply not in `events` (not sent yet)
 *  comes after all of them. */
export function sourceOf<E extends { id: string; text: string }>(events: E[], quote: Quote, reply?: string): E | undefined {
  const at = reply === undefined ? -1 : events.findIndex((e) => e.id === reply);
  for (let i = (at >= 0 ? at : events.length) - 1; i >= 0; i--) if (excerptOfEvent(events[i]) === quote.excerpt) return events[i];
  return undefined;
}

/** The messages a reply can quote (⌥↑ ⌥↓, A, ↩): the agent's and the people's as the chat shows them. No picks, no
 *  system lines, no reply still on its way, and not the orchestrator's message to the agent: the chat never draws it
 *  (chatitems.ts), so a quote of it would be a message the person never saw. No question on a card unless it is still
 *  queued (the card shows it, not the chat). The phone apps' rule (Android `Quotes.quotable`, the iPhone's
 *  ChatModel.swift); the card clause is in the iPhone's rows, not in Android's `Quotes.quotable`. */
export function isQuotable(e: { id: string; kind: string; by?: string; hidden?: unknown; local?: unknown; cardQ?: unknown; queued?: unknown; text?: string }, picks: Set<string>): boolean {
  return !e.hidden && (e.kind === "assistant" || (e.kind === "user" && e.by !== "system" && e.by !== "orchestrator" && !picks.has(e.id) && !e.local && !(e.cardQ && !e.queued))) && !!excerptOfEvent(e as { text: string });
}

/** A (App's key) and ⌘K "Reply to a message": quote the agent's last message in the reply box. */
/** ⌘K "Reply quoting the selected text" (Chat.tsx; ⌘L does the same). */
export const QUOTE_SELECTION = "taskdesk:quote-selection";

export const QUOTE_MSG = "taskdesk:quote";

/** Esc in the open reply box: App asks the chat to drop its quote first (the event is cancelled when it did). */
export const DROP_QUOTE = "taskdesk:drop-quote";
