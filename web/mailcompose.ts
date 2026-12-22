// New mail (C) in the Inbox, like Superhuman's compose (docs/inbox.md "New mail"): the rules behind MailCompose.tsx,
// shared with the server's contacts route. Pure, tested (mailcompose.test.ts).
import { parseAddrs, formatAddr, splitAddressList } from "./mailview.ts";
import type { Remind } from "./sendlater.ts";
import { norm } from "./inboxsearch.ts";
import type { InboxSource, InboxThread } from "./inbox-rules.ts";

/** One person the person mailed with: how often (`n`, their own mail to them counts 3) and when last. */
export type Contact = { name: string; email: string; n: number; at: number };

/** The draft of a new mail, kept on this device while the panel is closed (`inbox:compose`). */
export type MailDraft = { source: string | null; to: string; cc: string; bcc: string; subject: string; text: string; extra?: boolean; remind?: Remind | null };
export const emptyDraft = (source: string | null = null): MailDraft => ({ source, to: "", cc: "", bcc: "", subject: "", text: "" });
export const isBlank = (d: MailDraft) => !d.to.trim() && !d.cc.trim() && !d.bcc.trim() && !d.subject.trim() && !d.text.trim();

/** The reminder is part of the retry key. Restore it with the draft if the send response is lost. */
export function composePayload(draft: MailDraft) {
  const clean = (v: string) => v.trim().replace(/[,;]\s*$/, "");
  const { to, cc, bcc, subject, text, remind } = draft;
  return { body: { to: clean(to), cc: clean(cc), bcc: clean(bcc), subject, text }, remind, snapshot: { ...draft } };
}

const EMAIL = /^[^\s@<>",;()\\[\]]+@[^\s@<>",;()\\[\]]+\.[^\s@<>",;()\\[\]]+$/;
export const isEmail = (e: string) => EMAIL.test(e);

/** The people of the synced mail threads, most mailed first: whom the person wrote to (their own mail's To and Cc),
 *  who wrote to them (the sender's address) and who else was on the mail. Never the person's own addresses, and never
 *  one `skip` says no (the server passes the sync's rule for automatic senders: noreply, notifications@, GitHub's). */
export function contactsOf(threads: Pick<InboxThread, "messages">[], mine: string[], max = 500, skip: (email: string) => boolean = () => false): Contact[] {
  const me = new Set(mine.map((x) => x.toLowerCase()));
  const by = new Map<string, Contact>();
  // The most recent mail may only have the address. Track the name separately.
  const namedAt = new Map<string, number>();
  const add = (name: string, email: string, w: number, at: number) => {
    const e = email.trim().toLowerCase();
    if (!isEmail(e) || me.has(e) || skip(e)) return;
    const n = name.trim().replace(/^"|"$/g, "");
    const c = by.get(e) ?? { name: "", email: e, n: 0, at };
    c.n += w;
    c.at = Math.max(c.at, at);
    if (n && n.toLowerCase() !== e && at >= (namedAt.get(e) ?? -Infinity)) {
      c.name = n;
      namedAt.set(e, at);
    }
    by.set(e, c);
  };
  for (const t of threads)
    for (const m of t.messages) {
      if (m.addr && !m.fromMe) add(m.from, m.addr, 1, m.at);
      for (const a of [...parseAddrs(m.to), ...parseAddrs(m.cc)]) add(a.name, a.email, m.fromMe ? 3 : 1, m.at);
    }
  return [...by.values()].sort((a, b) => b.n - a.n || b.at - a.at).slice(0, max);
}

/** The recipient being typed and the earlier entries to keep when picking a suggestion. */
export function lastPart(field: string): { before: string; part: string } {
  const parts = splitAddressList(field);
  const part = parts.pop() ?? "";
  return { before: parts.length ? `${parts.join(",")}, ` : "", part: part.trim() };
}

/** The addresses already in a field (lower case). */
export const emailsIn = (field: string) => new Set(parseAddrs(field).map((a) => a.email.toLowerCase()).filter(isEmail));

/** The contacts that fit what is typed: an address or a name word that starts with it first, then any that contain
 *  it; the most mailed first within each. Never one already in the mail (`taken`). */
export function matchContacts(all: Contact[], q: string, taken: Set<string> = new Set(), n = 6): Contact[] {
  const typed = norm(q.trim());
  const s = typed.startsWith('"') ? typed.slice(1).replace(/\\(["\\])/g, "$1") : typed;
  if (!s) return [];
  const rank = (c: Contact) => {
    const name = norm(c.name);
    const email = norm(c.email);
    if (email.startsWith(s) || name.startsWith(s)) return 3;
    if (name.split(/[\s,.-]+/).some((w) => w.startsWith(s)) || email.split(/[@._+-]/).some((w) => w.startsWith(s))) return 2;
    return name.includes(s) || email.includes(s) ? 1 : 0;
  };
  return all
    .filter((c) => !taken.has(c.email))
    .map((c) => ({ c, r: rank(c) }))
    .filter((x) => x.r > 0)
    .sort((a, b) => b.r - a.r || b.c.n - a.c.n || b.c.at - a.c.at)
    .slice(0, n)
    .map((x) => x.c);
}

/** The field with the part being typed replaced by the picked contact, ready for the next one. */
export function pickInto(field: string, c: Pick<Contact, "name" | "email">): string {
  return `${lastPart(field).before}${formatAddr(c)}, `;
}

/** What is wrong with the recipients before Send (null: fine): a word that is not an address, or no one in To. */
export function recipientsProblem(d: Pick<MailDraft, "to" | "cc" | "bcc">): { field: "to" | "cc" | "bcc"; bad?: string } | null {
  for (const f of ["to", "cc", "bcc"] as const) {
    for (const part of splitAddressList(d[f])) {
      const p = part.trim();
      if (!p) continue;
      const a = parseAddrs(p)[0];
      if (!a || !isEmail(a.email.toLowerCase())) return { field: f, bad: p };
    }
  }
  return emailsIn(d.to).size ? null : { field: "to" };
}

/** The channels New mail can send from: mail read through a Gmail connector. */
export const mailSources = (sources: InboxSource[]) => sources.filter((s) => s.channel === "email" && !!s.connector);

/** The channel a new mail goes out from: the one kept in the draft, else the one the list is filtered to, else the
 *  first mail channel. Null: none can send. */
export function sendingSource(sources: InboxSource[], kept: string | null, filtered: string | null): string | null {
  const ok = mailSources(sources);
  for (const id of [kept, filtered]) if (id && ok.some((s) => s.id === id)) return id;
  return ok[0]?.id ?? null;
}
