// The outbox (docs/mesh.md "The outbox"): a message that did not get through (no answer within the send's budget,
// connection.ts) stays "Not sent" in the chat, is kept on this device across a reload or an app restart, and goes out
// again by itself once the connection is back. One rule for every app: web/outbox.cases.json, which the iPhone
// (`OutboxRules` in ios/Dreamshift/Outbox.swift) and Android (`OutboxRules.kt`) run too. Pure, tested in outbox.test.ts.
//
// - A kept message settles (leaves the outbox) when the task's chat shows its copy: a message of mine with the same
//   text that is newer than the newest event the chat had when I sent it (`after`, the service's clock). Each copy
//   settles one message, oldest first.
// - It goes out again by itself only when all of these hold: it is "Not sent" (not on its way), the connection is
//   back, the chat was loaded after that (so a copy that did arrive settles it first, and it is never sent twice),
//   no try of it ran on this connection (a send that failed on it, or an automatic one, waits for the next reconnect:
//   no loop),
//   and it is at most a day old (an older one waits for the person's Retry). It goes with its own Idempotency-Key.
// - A refusal of the service (its own error answer) never goes in: that text goes back into the reply box as before.
import { ATTACHED } from "./imagerefs.ts";
import { PICKED_HEADS } from "./picker.ts";

/** A message older than this goes out again only by the person's Retry. */
export const AUTO_RESEND_MS = 24 * 60 * 60 * 1000;

/** What the rule reads of a kept message. */
export type OutboxMsg = {
  /** the text as it shows in the chat (with a picked option's note) */
  text: string;
  /** its author in a team task (`person` of the chat's events); null: one person on this service */
  person: string | null;
  /** the time of the newest event the chat had when it was sent (the service's clock); -1: none */
  after: number;
};

/** The part of a chat event the rule reads. */
export type OutboxEvent = { kind: string; by?: string; text?: string; at: number; person?: string };

/** The text of a kept message's copy: the same text, or the text plus a block the composer adds (the file list, the
 *  picked elements). Only a whole head counts: a sentence that starts with the same words is a new message. */
export function matchesEchoText(text: string, t: string): boolean {
  if (text.trim() === t) return true;
  return [ATTACHED, ...PICKED_HEADS].some((head) => text.startsWith(`${t}\n\n${head}\n`));
}

/** The service's copy of a kept message. */
export function isOutboxEcho(m: OutboxMsg, e: OutboxEvent): boolean {
  if (e.kind !== "user" || e.by !== "person" || e.at <= m.after) return false;
  if (m.person !== null && e.person !== m.person) return false;
  const t = m.text.trim();
  const text = e.text ?? "";
  if (!t) return false;
  return matchesEchoText(text, t);
}

/** The kept messages the chat does not show yet (their indexes, in order): each copy settles one, oldest first. */
export function stillKept(msgs: OutboxMsg[], events: OutboxEvent[]): number[] {
  const used = new Set<number>();
  const left: number[] = [];
  msgs.forEach((m, i) => {
    const at = events.findIndex((e, j) => !used.has(j) && isOutboxEcho(m, e));
    if (at >= 0) used.add(at);
    else left.push(i);
  });
  return left;
}

export type ResendState = "sending" | "failed" | "sent";

/** Where the connection stands for one kept message. */
export type ResendCtx = {
  now: number;
  /** the connection to the service is open */
  online: boolean;
  /** the task's chat was loaded after the connection came back (a copy that arrived has settled the message) */
  loadedSince: boolean;
  /** a try of this message ran since the connection came back: an automatic one, or the send itself failed on this
   *  connection (it goes again only after the next reconnect) */
  triedSince: boolean;
};

/** Send this kept message again now, by itself. `at`: when it was first sent (this device's clock). */
export function resendNow(m: { at: number; state: ResendState }, c: ResendCtx): boolean {
  return m.state === "failed" && c.online && c.loadedSince && !c.triedSince && c.now - m.at <= AUTO_RESEND_MS;
}
