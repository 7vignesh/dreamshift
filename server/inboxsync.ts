// EXPERIMENTAL BETA — NOT READY TO USE:
// The Inbox is an experimental beta feature and is NOT ready for general use. It is hidden by default for new users
// and gated behind an explicit opt-in setting in Settings › App › Advanced (web/features.ts).
//
// The Inbox's sync in code (docs/inbox.md, "Sync"): every 2 minutes Dreamshift reads each person's Gmail and Slack
// channels itself, with their own connectors' sign-ins, and writes the threads into their Inbox. No agent, no model
// call: the reading is the kit's `taskdesk inbox-sync` (kit/lib/inboxsync.mjs), run as the person on a shared server
// (it reads their token files and keys), in this process elsewhere. Each channel keeps its cursor (`source.sync`), so a
// run reads only what is new. New messages go to the Inbox manager (server/inboxmanager.ts) in rounds, when it is on;
// no conversation gets a session of its own unless the person opens one. TASKDESK_INBOX_SYNC=off turns it off; TASKDESK_INBOX_SYNC_MS sets the interval (default 2 minutes).
import { composeMail, fetchThread, gmailAction, mirrorAction, readable, readAgenda, readMail, runSync, searchMail, sendReply, type AgendaInput, type AgendaEvent, type ComposeInput, type ComposeResult, type FetchedThread, type GmailLabel, type SearchHit, type MailMessage, type MailInput, type MirrorAction, type MirrorInput, type Readable, type SendInput, type SendResult, type SyncResult, type SyncSource } from '../kit/lib/inboxsync.mjs';
import { slackReplyTarget, type InboxThread } from '../web/inbox-rules.ts';
import { answeredToDone, applyMirror, markMirrored, readInbox, retireAgent, setSourceSync, upsertThread } from './inbox.ts';
import { getTask, updateTask } from './store.ts';
import { isNudged, settleFollowUps } from './inboxsend.ts';
import { send } from './runner.ts';
import { managerRound } from './inboxmanager.ts';
import { kitJson } from './kit.ts';
import { slackView, type SlackView, type SlackViewInput } from '../kit/lib/slackview.mjs';
import { getPerson, isMultiplayer, listPeople } from './people.ts';
import type { InboxSource } from '../web/inbox-rules.ts';

export const syncOn = (env: NodeJS.ProcessEnv = process.env) => env.TASKDESK_INBOX_SYNC !== 'off';
export const syncEvery = (env: NodeJS.ProcessEnv = process.env) => Math.max(30_000, Number(env.TASKDESK_INBOX_SYNC_MS) || 120_000);

/**
 * A conversation archived in Gmail (the person's own Done there, applyMirror): its session goes to the archive too, so
 * it does not wait in Needs you or open as the next task (#1597). Not while it works or a card waits for the person;
 * it comes back with the conversation (routes/inbox.ts toThread, followSession).
 */
export function archiveIdleSession(t: Pick<InboxThread, 'task'>): boolean {
  const task = t.task ? getTask(t.task) : undefined;
  if (!task || task.status === 'archived' || task.busy || task.status === 'working' || task.asking) return false;
  updateTask(task.id, { status: 'archived', pending: null, remindAt: null });
  return true;
}

/** Moved back into the Gmail inbox: the session put away with it comes back (like back from Done in the Inbox). */
export function unarchiveSession(t: Pick<InboxThread, 'task'>): boolean {
  const task = t.task ? getTask(t.task) : undefined;
  if (!task || task.status !== 'archived') return false;
  updateTask(task.id, { status: 'input', pending: null });
  return true;
}

/** The channels a run reads: mail and Slack with a connector; one the kit found no adapter for waits until its
 *  connector changes. Pure, tested. */
export function syncSources(sources: InboxSource[], threads: Pick<InboxThread, 'source' | 'ext'>[] = []): SyncSource[] {
  return sources
    .filter((s) => s.connector && (s.channel === 'email' || s.channel === 'slack'))
    .filter((s) => !(s.sync?.unsupported && s.sync.connector === s.connector))
    .map((s) => ({
      id: s.id,
      channel: s.channel,
      connector: s.connector,
      account: s.account,
      ...(s.sync?.cursor ? { cursor: s.sync.cursor } : {}),
      ...(s.sync?.pending?.length ? { pending: s.sync.pending } : {}),
      // The conversations the Inbox has: Gmail's mirror reads only the ones it does not know; Slack reads the person's own
      // replies in these again (an answer written in Slack itself shows in the Inbox too).
      known: threads.filter((t) => t.source === s.id).map((t) => t.ext),
    }));
}

/** Runs the kit as the person (shared server) or here (this computer's one person). */
async function kit(person: string | null, input: Record<string, unknown>): Promise<unknown> {
  if (isMultiplayer()) {
    const p = person ? getPerson(person) : undefined;
    if (!p) throw new Error('no such person');
    return kitJson(p, ['inbox-sync'], { stdin: JSON.stringify(input), timeoutMs: 110_000 });
  }
  if (input.send) return sendReply(input.send as SendInput);
  if (input.compose) return composeMail(input.compose as ComposeInput);
  if (input.mirror) return mirrorAction(input.mirror as MirrorInput);
  if (input.mail) return readMail(input.mail as MailInput);
  if (input.gmail) return gmailAction(input.gmail as Parameters<typeof gmailAction>[0]);
  if (input.slack) return slackView(input.slack as SlackViewInput);
  if (input.search) return searchMail(input.search as Parameters<typeof searchMail>[0]);
  if (input.fetch) return fetchThread(input.fetch as MailInput);
  if (input.agenda) return readAgenda(input.agenda as AgendaInput);
  return input.list ? readable() : runSync(input as { sources: SyncSource[] });
}

/** Whether Dreamshift sends this channel's replies itself (Gmail and Slack with a connector), not the thread's agent. */
export const sendsInCode = (s: InboxSource) => !!s.connector && (s.channel === 'email' || s.channel === 'slack');

/** What one Send gives the kit: the exact text and where it goes (Gmail: the thread; Slack: always a thread reply). Pure. */
// Always reply to all of the thread: a recipient an agent named (`draft.to`) is never used here, since the person approves
// the text and does not see the address (an injected mail could otherwise redirect the reply).
// The person's own compose (Reply, Reply all, Forward, recipients they typed) comes as `how`; only the route's person
// path passes it (agents cannot call Send).
export type SendHow = { mode?: 'reply' | 'all' | 'forward'; msg?: string; to?: string; cc?: string; files?: unknown; /** Slack: also send to the channel */ broadcast?: unknown };
export function sendInput(t: Pick<InboxThread, 'ext' | 'messages'>, s: InboxSource, text: string, how: SendHow = {}): SendInput {
  const base = { channel: s.channel, connector: s.connector, account: s.account, text };
  // A scheduled forward can outlive the local message history. Gmail checks the id against the full thread.
  const forward = s.channel === 'email' && how.mode === 'forward';
  const msg = typeof how.msg === 'string' && (forward || t.messages.some((m) => m.id === how.msg)) ? how.msg : undefined;
  if (s.channel === 'slack') {
    const r = slackReplyTarget(t, msg);
    return { ...base, channelId: r.channel, threadTs: r.threadTs, ...(how.broadcast === true ? { broadcast: true } : {}) };
  }
  const own = (v: unknown) => (typeof v === 'string' && v.trim() ? v.replace(/[\r\n]+/g, ' ').trim().slice(0, 2000) : undefined);
  const mode = how.mode === 'reply' || how.mode === 'forward' ? how.mode : undefined;
  // A forward's attachments the person kept: their numbers in the message (default all).
  const files = mode === 'forward' && Array.isArray(how.files) ? [...new Set(how.files.filter((n): n is number => Number.isInteger(n) && n >= 0 && n < 100))] : undefined;
  return { ...base, ext: t.ext, ...(mode ? { mode } : {}), ...(msg ? { msg } : {}), ...(own(how.to) ? { to: own(how.to) } : {}), ...(own(how.cc) ? { cc: own(how.cc) } : {}), ...(files ? { files } : {}) };
}

/** A mail thread as it looks (HTML, recipients, attachments), read from Gmail when the person opens it. Kept a short
 *  while per thread and its newest message, so J/K back and forth reads Gmail once. */
const mailCache = new Map<string, { at: number; v: { ok: boolean; messages?: MailMessage[]; error?: string; unsupported?: boolean } }>();
const MAIL_TTL = 30 * 60_000;
export async function readMailInCode(person: string | null, t: Pick<InboxThread, 'id' | 'ext' | 'messages'>, s: InboxSource) {
  if (s.channel !== 'email' || !s.connector) return { ok: false, unsupported: true };
  const key = `${person ?? ''}|${t.id}|${t.messages.length}|${t.messages.at(-1)?.id ?? ''}`;
  const hit = mailCache.get(key);
  if (hit && Date.now() - hit.at < MAIL_TTL) return hit.v;
  let v: { ok: boolean; messages?: MailMessage[]; error?: string; unsupported?: boolean };
  try {
    v = (await kit(person, { mail: { channel: s.channel, connector: s.connector, account: s.account, ext: t.ext } })) as typeof v;
  } catch (e) {
    v = { ok: false, error: (e as Error).message };
  }
  if (v.ok) {
    mailCache.set(key, { at: Date.now(), v });
    while (mailCache.size > 40) mailCache.delete(mailCache.keys().next().value as string);
  }
  return v;
}

/** One Google account's calendar events between two instants (the Inbox's calendar pane, server/inboxcalendar.ts),
 *  read as the person in code like the mail. */
export async function agendaInCode(person: string | null, s: InboxSource, from: number, to: number): Promise<{ ok: boolean; events?: AgendaEvent[]; error?: string; unsupported?: boolean }> {
  if (s.channel !== 'email' || !s.connector) return { ok: false, unsupported: true };
  try {
    return (await kit(person, { agenda: { connector: s.connector, account: s.account, from: new Date(from).toISOString(), to: new Date(to).toISOString() } })) as { ok: boolean; events?: AgendaEvent[]; error?: string };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** A Slack conversation as it looks in Slack (names, avatars, files, reactions, custom emoji), read when the person
 *  opens it (docs/inbox.md, "Reading Slack"). Kept a short while per thread and its newest message, like the mail. */
const slackCache = new Map<string, { at: number; v: SlackView }>();
export async function readSlackInCode(person: string | null, t: Pick<InboxThread, 'id' | 'ext' | 'messages'>, s: InboxSource, fresh = false): Promise<SlackView> {
  if (s.channel !== 'slack' || !s.connector) return { ok: false, unsupported: true };
  const key = `${person ?? ''}|${t.id}|${t.messages.length}|${t.messages.at(-1)?.id ?? ''}`;
  const hit = slackCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < MAIL_TTL) return hit.v;
  let v: SlackView;
  try {
    v = (await kit(person, { slack: { op: 'read', connector: s.connector, account: s.account, ext: t.ext } })) as SlackView;
  } catch (e) {
    v = { ok: false, error: (e as Error).message };
  }
  if (v.ok) {
    slackCache.set(key, { at: Date.now(), v });
    while (slackCache.size > 40) slackCache.delete(slackCache.keys().next().value as string);
  }
  return v;
}
/** Forgets the cached view of one thread (after the person's own change in Slack, e.g. a reaction). */
export function forgetSlackView(person: string | null, threadId: string): void {
  for (const k of [...slackCache.keys()]) if (k.startsWith(`${person ?? ''}|${threadId}|`)) slackCache.delete(k);
}

/** The person's own reaction on a message of a Slack conversation, in code (never an agent's: the route checks). */
export async function slackReactInCode(person: string | null, t: Pick<InboxThread, 'id' | 'ext'>, s: InboxSource, ts: string, name: string, on: boolean): Promise<{ ok: boolean; error?: string }> {
  if (s.channel !== 'slack' || !s.connector) return { ok: false, error: 'Works for Slack read through a Slack connector.' };
  forgetSlackView(person, t.id);
  try {
    return (await kit(person, { slack: { op: 'react', connector: s.connector, account: s.account, ext: t.ext, ts, name, on } })) as { ok: boolean; error?: string };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** The workspace's people for @mentions (the kit caches them a day; here 10 minutes per channel). */
const memberCache = new Map<string, { at: number; v: SlackView }>();
export async function slackMembersInCode(person: string | null, s: InboxSource): Promise<SlackView> {
  if (s.channel !== 'slack' || !s.connector) return { ok: false, unsupported: true };
  const key = `${person ?? ''}|${s.id}`;
  const hit = memberCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  let v: SlackView;
  try {
    v = (await kit(person, { slack: { op: 'members', connector: s.connector, account: s.account } })) as SlackView;
  } catch (e) {
    v = { ok: false, error: (e as Error).message };
  }
  if (v.ok) memberCache.set(key, { at: Date.now(), v });
  return v;
}

/** The person's own Gmail action on a thread (star, unstar, trash, untrash, labels), in code. The thread view's
 *  copy of the mail is read again afterwards (its labels changed). */
export type GmailOp = 'star' | 'unstar' | 'trash' | 'untrash' | 'labels';
export async function gmailInCode(person: string | null, t: Pick<InboxThread, 'id' | 'ext'>, s: InboxSource, op: GmailOp, add?: unknown, remove?: unknown): Promise<{ ok: boolean; error?: string }> {
  if (s.channel !== 'email' || !s.connector || !sendsInCode(s)) return { ok: false, error: 'Works for mail read through a Gmail connector.' };
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 20) : undefined);
  for (const k of [...mailCache.keys()]) if (k.startsWith(`${person ?? ''}|${t.id}|`)) mailCache.delete(k);
  if (op === 'trash' || op === 'untrash') markMirrored(person, t.id);
  try {
    return (await kit(person, { gmail: { connector: s.connector, account: s.account, ext: t.ext, op, add: ids(add), remove: ids(remove) } })) as { ok: boolean; error?: string };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** The person's own Gmail labels of one channel (for the label picker), kept 10 minutes. */
const labelCache = new Map<string, { at: number; v: GmailLabel[] }>();
export async function gmailLabels(person: string | null, s: InboxSource, fresh = false): Promise<{ ok: boolean; labels?: GmailLabel[]; error?: string }> {
  if (s.channel !== 'email' || !s.connector || !sendsInCode(s)) return { ok: false, error: 'Works for mail read through a Gmail connector.' };
  const key = `${person ?? ''}|${s.id}`;
  const hit = labelCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 10 * 60_000) return { ok: true, labels: hit.v };
  try {
    const r = (await kit(person, { gmail: { connector: s.connector, account: s.account, op: 'list' } })) as { ok: boolean; labels?: GmailLabel[]; error?: string };
    if (r.ok && r.labels) labelCache.set(key, { at: Date.now(), v: r.labels });
    return r;
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** The whole mailbox of one channel, searched with its own search (Gmail's threads.list q, Slack's search.messages),
 *  as the person, read only (docs/inbox.md "Search"). The same query again within a minute is answered from memory. */
const searchCache = new Map<string, { at: number; v: { ok: boolean; hits?: SearchHit[]; error?: string } }>();
export async function searchInCode(person: string | null, s: InboxSource, q: string): Promise<{ ok: boolean; hits?: SearchHit[]; error?: string }> {
  if (!sendsInCode(s) || !q.trim()) return { ok: true, hits: [] };
  const key = `${person ?? ''}|${s.id}|${q}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  let v: { ok: boolean; hits?: SearchHit[]; error?: string };
  try {
    v = (await kit(person, { search: { channel: s.channel, connector: s.connector, account: s.account, q } })) as typeof v;
  } catch (e) {
    v = { ok: false, error: (e as Error).message };
  }
  if (v.ok) {
    searchCache.set(key, { at: Date.now(), v });
    while (searchCache.size > 50) searchCache.delete(searchCache.keys().next().value as string);
  }
  return v;
}

/** One Gmail thread or Slack conversation read whole, also outside the inbox (a search result the person opens). */
export async function fetchInCode(person: string | null, s: InboxSource, ext: string): Promise<{ ok: boolean; thread?: FetchedThread; error?: string }> {
  if (!sendsInCode(s)) return { ok: false, error: 'Works for Gmail and Slack read through a connector.' };
  try {
    return (await kit(person, { fetch: { channel: s.channel, connector: s.connector, account: s.account, ext } })) as { ok: boolean; thread?: FetchedThread; error?: string };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Sends one approved draft with the person's own connector, in code: no agent, no model call. */
export async function sendInCode(person: string | null, input: SendInput): Promise<SendResult> {
  try {
    return (await kit(person, { send: input })) as SendResult;
  } catch (e) {
    // The kit itself failed or timed out: the send may have left already.
    return { ok: false, error: `Not sure it went out (${(e as Error).message}). Check the conversation before you send again.` };
  }
}

/** The person's New mail (C), sent as a new Gmail thread with their own connector, in code: no agent, no model call.
 *  Only the recipients, subject and text the person typed; the route refuses agents. */
export type ComposeFields = { to?: unknown; cc?: unknown; bcc?: unknown; subject?: unknown; text?: unknown };
/** Fields longer than this are refused, never cut: a cut address could be another real address. */
export const COMPOSE_MAX = { line: 4000, subject: 500, text: 50_000 };
export function composeTooLong(f: ComposeFields): string | null {
  const len = (v: unknown) => (typeof v === 'string' ? v.length : 0);
  if (len(f.to) > COMPOSE_MAX.line || len(f.cc) > COMPOSE_MAX.line || len(f.bcc) > COMPOSE_MAX.line) return 'Too many recipients in one field.';
  if (len(f.subject) > COMPOSE_MAX.subject) return 'The subject is too long.';
  if (len(f.text) > COMPOSE_MAX.text) return 'The text is too long for one mail.';
  return null;
}
export function composeInput(s: InboxSource, f: ComposeFields): ComposeInput {
  const line = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').trim().slice(0, n) : '');
  return {
    connector: s.connector,
    account: s.account,
    to: line(f.to, 4000),
    ...(line(f.cc, 4000) ? { cc: line(f.cc, 4000) } : {}),
    ...(line(f.bcc, 4000) ? { bcc: line(f.bcc, 4000) } : {}),
    subject: line(f.subject, 500),
    text: typeof f.text === 'string' ? f.text.slice(0, 50_000) : '',
  };
}
export async function composeInCode(person: string | null, s: InboxSource, f: ComposeFields): Promise<ComposeResult> {
  if (s.channel !== 'email' || !sendsInCode(s)) return { ok: false, error: 'New mail goes out through a Gmail connector.' };
  try {
    return (await kit(person, { compose: composeInput(s, f) })) as ComposeResult;
  } catch (e) {
    return { ok: false, error: `Not sure it went out (${(e as Error).message}). Check your Sent mail before you send again.` };
  }
}

/** What changed in the Inbox, as actions on the real mailbox (pure, tested): Gmail mirrors Done (archive), back from
 *  Done or a snooze (inbox), a snooze (archive: Gmail's own snooze has no API) and read / unread; Slack only marks read
 *  (when the person reads or closes a conversation). */
export type MirrorState = Pick<InboxThread, 'state' | 'unread' | 'snoozeUntil'>;
export function mirrorActions(before: MirrorState | undefined, after: MirrorState, channel: string): MirrorAction[] {
  if (!before) return [];
  const out: MirrorAction[] = [];
  const away = (x: MirrorState) => x.state === 'done' || !!x.snoozeUntil;
  const read = !!before.unread && !after.unread;
  if (channel === 'email') {
    if (!away(before) && away(after)) out.push('archive');
    if (away(before) && !away(after)) out.push('inbox');
    if (read) out.push('read');
    if (!before.unread && after.unread) out.push('unread');
  } else if (channel === 'slack') {
    if (read || (before.state !== 'done' && after.state === 'done')) out.push('read');
  }
  return out;
}

/** The mirror action(s) when sync closes a thread to Done (archive in Gmail, mark read in Slack). */
export const doneMirrorActions = (channel: string): MirrorAction[] => (channel === 'slack' ? ['read'] : ['archive']);

/** Does `actions` on the person's real mailbox, in code, as the person, and notes when (so the next sync does not undo
 *  it from a list read a moment before). A failure is only logged: the Inbox's own state is what the person sees. */
export async function mirrorInCode(person: string | null, t: Pick<InboxThread, 'id' | 'ext' | 'messages'>, s: InboxSource, actions: MirrorAction[]): Promise<void> {
  if (!s.connector || !actions.length || !sendsInCode(s)) return;
  markMirrored(person, t.id);
  const ts = t.messages.at(-1)?.id;
  for (const action of actions) {
    try {
      const r = (await kit(person, { mirror: { channel: s.channel, connector: s.connector, account: s.account, ext: t.ext, action, ...(ts ? { ts } : {}) } })) as { ok?: boolean; error?: string };
      if (r && r.ok === false) {
        console.error(`[inbox] ${action} ${t.id}: ${r.error}`);
        markMirrored(person, t.id, 0); // not done there: the next sync shows the mailbox as it really is
      }
    } catch (e) {
      console.error(`[inbox] ${action} ${t.id}: ${(e as Error).message}`);
      markMirrored(person, t.id, 0);
    }
  }
}

/** The person's connectors the Inbox can read, not yet added as a channel (one click in the Inbox page). */
export async function readableConnectors(person: string | null): Promise<Readable[]> {
  const r = (await kit(person, { list: true })) as { connectors?: Readable[] };
  const have = new Set(readInbox(person).sources.map((s) => `${s.channel}|${s.connector ?? ''}|${s.account.toLowerCase()}`));
  return (r.connectors ?? []).filter((c) => !have.has(`${c.channel}|${c.connector}|${c.account.toLowerCase()}`));
}

/**
 * Writes one run's results into the Inbox: the threads (merged by message id), each channel's cursor and state.
 * Returns the threads to archive again in the channel (automatic mail already sorted to Done that came back). New
 * messages need nothing here: the Inbox manager's queue finds them (managerQueue in web/inbox-rules.ts).
 */
export function applyResults(person: string | null, results: SyncResult[], now = Date.now()): { id: string; archive: true }[] {
  const archive: { id: string; archive: true }[] = [];
  const sources = readInbox(person).sources;
  for (const r of results) {
    const src = sources.find((s) => s.id === r.id);
    if (!src) continue;
    if (!r.ok) {
      setSourceSync(person, r.id, { ...src.sync, at: now, ok: false, error: r.error ?? 'failed', unsupported: r.unsupported || undefined, connector: src.connector });
      continue;
    }
    let failed = false;
    for (const t of r.threads ?? []) {
      const before = readInbox(person).threads.find((x) => x.source === src.id && x.ext === t.ext);
      try {
        const up = upsertThread(person, {
          source: src.id,
          ext: t.ext,
          subject: t.subject,
          url: t.url,
          people: t.people,
          messages: t.messages,
          // Automatic mail: FYI when new, and it never opens a thread the person closed. A new thread the person wrote
          // last waits on the others: Handled.
          ...(t.auto ? { state: before ? before.state : 'fyi' } : !before && t.mine ? { state: 'handled' } : {}),
        });
        if (up.incoming && t.auto && before?.state === 'done') {
          // Recurring automatic mail already sorted to Done: Gmail put it in the inbox again, so out it goes again.
          archive.push({ id: up.id, archive: true });
          markMirrored(person, up.id, now); // the mirror below must not open it again before the archive runs
        }
      } catch (e) {
        failed = true;
        console.error(`[inbox-sync] ${src.id} ${t.ext}: ${(e as Error).message}`);
      }
    }
    // The mirror: archived or read in Gmail is the same here (inbox.ts applyMirror).
    // Archived in Gmail is the person's Done: the conversation's own session leaves Needs you too (#1597).
    if (r.inbox) {
      const m = applyMirror(person, src.id, { inbox: r.inbox, unread: r.unread ?? [], complete: !!r.inboxComplete, unreadComplete: !!r.unreadComplete }, now);
      for (const t of m.done) archiveIdleSession(t);
      for (const t of m.back) unarchiveSession(t);
    }
    // A thread that could not be written is read again next time: the cursor stays.
    // Gmail's quota can end a run early: the threads it did not read wait in `pending` (the cursor still moves on).
    const pending = failed ? [...(src.sync?.pending ?? []), ...(r.pending ?? [])].filter((x, i, a) => a.findIndex((y) => y.id === x.id) === i) : (r.pending ?? []);
    if (r.limited) console.log(`[inbox-sync] ${src.id}: ${r.note ?? 'Gmail quota'}; ${pending.length} threads wait for the next run`);
    setSourceSync(person, r.id, {
      cursor: failed ? src.sync?.cursor : (r.cursor ?? src.sync?.cursor),
      at: now,
      ok: true,
      connector: src.connector,
      ...(pending.length ? { pending: pending.slice(0, 200) } : {}),
      ...(r.limited ? { limited: true } : {}),
    });
  }
  return archive;
}

const running = new Set<string>();

/** One run for one person: read every channel, write the threads, then the Inbox manager's next round. */
export async function syncPerson(person: string | null): Promise<void> {
  const k = person ?? '';
  if (!syncOn() || running.has(k)) return;
  const sources = syncSources(readInbox(person).sources, readInbox(person).threads);
  if (!sources.length) return;
  running.add(k);
  try {
    const out = (await kit(person, { sources })) as { results?: SyncResult[] };
    const jobs: { id: string; archive: true }[] = applyResults(person, out.results ?? []);
    // "Remind me if no reply" (inboxsend.ts): a reply that came in with this run ends it; one that came due stays in the Inbox.
    await settleFollowUps(person).catch((e: Error) => console.error(`[inbox-sync] reminders: ${e.message}`));
    // Answered last by the person: out of the Inbox and out of the Gmail inbox (Slack: read).
    for (const t of answeredToDone(person, Date.now(), (t) => isNudged(person, t.id))) {
      markMirrored(person, t.id);
      jobs.push({ id: t.id, archive: true });
    }
    for (const r of jobs) {
      const t = readInbox(person).threads.find((x) => x.id === r.id);
      const s = t && readInbox(person).sources.find((x) => x.id === t.source);
      if (t && s) await mirrorInCode(person, t, s, doneMirrorActions(s.channel));
    }
    // New messages: no session per conversation. The Inbox manager (when on) takes the next round of everything it has
    // not looked at yet (inboxmanager.ts).
    await managerRound(person).catch((e: Error) => console.error(`[inbox-manager] ${person ?? 'this computer'}: ${e.message}`));
  } catch (e) {
    console.error(`[inbox-sync] ${person ?? 'this computer'}: ${(e as Error).message}`);
  } finally {
    running.delete(k);
  }
}

/** After an agent wrote in a conversation (a send it did itself, its sorting), the channels are read again soon, not
 *  only at the next 2-minute run: once after a few seconds and once later (Slack's search finds a new message only after
 *  a short while). Repeated calls in that time start nothing more. */
export const SOON = [5_000, 40_000];
const soon = new Map<string, ReturnType<typeof setTimeout>[]>();
export function syncSoon(person: string | null, delays = SOON): void {
  const k = person ?? '';
  if (!syncOn() || soon.has(k)) return;
  const timers = delays.map((d, i) =>
    setTimeout(() => {
      if (i === delays.length - 1) soon.delete(k);
      void syncPerson(person);
    }, d),
  );
  for (const t of timers) t.unref?.();
  soon.set(k, timers);
}

/** Every person's channels, every 2 minutes (first run 20 s after the start). */
export function startInboxSync() {
  if (!syncOn()) return;
  const people = () => (isMultiplayer() ? listPeople().map((p) => p.id) : [null]);
  // An Inbox agent of before would fill the Inbox a second time: tell it once to stop.
  for (const p of people()) {
    const old = retireAgent(p);
    const t = old ? getTask(old) : undefined;
    if (t && t.status !== 'archived')
      void send(t.id, 'Dreamshift now reads Gmail and Slack into the Inbox itself (docs/inbox.md, "Sync"). Stop writing threads to /api/inbox/threads: end the schedule jobs that only did that (unschedule) and keep only other work. Reply in one line what you changed.', 'continue', 'system').catch(() => {});
  }
  const all = () => {
    for (const p of people()) void syncPerson(p);
  };
  setTimeout(all, 20_000).unref();
  setInterval(all, syncEvery()).unref();
}
