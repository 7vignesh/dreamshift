// The WhatsApp chat's log: every message in and out, so the chat's agent reaches the whole chat, not only what is
// still in its session's context. Most of a session's context is tool output; a compaction or a new session loses
// the chat itself, the log keeps it.
//
// One JSON line per message in <data>/whatsapp/<person>/chat/YYYY-MM.jsonl (the month in local time): time, who
// (the person or the agent), the message number ("#12"), the text (a voice note's transcript, attached file names).
// No tool output. Per person, not per task: /new starts a new chat task, the log goes on. Written by the service
// (whatsapp.ts: incoming, say), read by the chat agent through the `chat_search` and `chat_read` tools (tools.ts) and
// put into a new session of the chat (`chatContext`, runner.ts) with the person's open threads
// (threads.md in the chat's folder, `notes` in whatsapp.ts, kept by the agent). The first start fills it once from the chat tasks' events (`backfill`).
// What the agent reads is on the person's clock (`tz`, their `personZone`; the server's without one): the times, the
// chat day and the dates of chat_read / chat_search. Only the file months stay on the server's clock.
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { readTextSafe } from './safefile.ts';
import { DATA_DIR, getEvents, listTasks, type ChatEvent } from './store.ts';
import { clip } from '../web/imagerefs.ts';
import { fold } from '../web/search.ts';
import { instantOf } from '../web/wallclock.ts';

export type ChatEntry = {
  /** ms */
  at: number;
  from: 'person' | 'agent';
  /** The person's message number (#12), or the one the agent's message answers. */
  ref?: number;
  text: string;
  /** A voice note (text is its transcript). */
  voice?: boolean;
};

const keyOf = (person: string | null) => (person && /^[a-z0-9_-]+$/i.test(person) ? person : 'local');
export const chatDir = (person: string | null) => path.join(DATA_DIR, 'whatsapp', keyOf(person), 'chat');

const pad = (n: number) => String(n).padStart(2, '0');
/** Local month of a time: "2026-12". */
export const monthOf = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};
/** The wall clock of `tz` at `at` (to the minute) as ms whose UTC fields are its fields; the server's zone without `tz`. */
export function wallOf(at: number, tz?: string | null): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz || undefined, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, Number(x.value)]));
  const d = new Date(Date.UTC(2000, p.month - 1, p.day, p.hour, p.minute));
  d.setUTCFullYear(p.year);
  return d.getTime();
}
/** The instant that shows the wall clock `wall` (from `wallOf`) in `tz`; a time the clock skips is the time it skipped to. */
export function instantAt(wall: number, tz?: string | null): number {
  return instantOf(wall, -Infinity, tz ?? undefined) ?? wall;
}
/** "2026-12-03 19:09" in `tz` (the server's zone without one). */
export const stamp = (at: number, tz?: string | null) => new Date(wallOf(at, tz)).toISOString().slice(0, 16).replace('T', ' ');

/** Adds one message to the person's log. Never throws: a full disk must not stop the chat. */
export function appendChat(person: string | null, e: ChatEntry) {
  const text = e.text.trim();
  if (!text) return;
  try {
    const dir = chatDir(person);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, `${monthOf(e.at)}.jsonl`), `${JSON.stringify({ ...e, text })}\n`, { mode: 0o600 });
  } catch (err) {
    console.error(`[chatlog] ${keyOf(person)}: could not write: ${(err as Error).message}`);
  }
}

/** The person's messages from `since` to `until` (ms), oldest first. */
export function readChat(person: string | null, since = 0, until = Infinity): ChatEntry[] {
  let files: string[];
  try {
    files = fs.readdirSync(chatDir(person)).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return [];
  }
  const from = since > 0 ? monthOf(since) : '';
  const to = Number.isFinite(until) ? monthOf(until) : '9999-99';
  const out: ChatEntry[] = [];
  for (const f of files) {
    const m = f.slice(0, 7);
    if (m < from || m > to) continue;
    for (const line of fs.readFileSync(path.join(chatDir(person), f), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as ChatEntry;
        if (typeof e.at === 'number' && typeof e.text === 'string' && e.at >= since && e.at <= until) out.push(e);
      } catch {
        // a line cut by a crash
      }
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** One message as the agent reads it: "2026-12-03 19:09 · Alex #12: …". */
export function renderEntry(e: ChatEntry, name: string, tz?: string | null): string {
  const who = e.from === 'person' ? `${name}${e.ref ? ` #${e.ref}` : ''}${e.voice ? ' (voice)' : ''}` : `You${e.ref ? ` (re #${e.ref})` : ''}`;
  return `${stamp(e.at, tz)} · ${who}: ${e.text}`;
}

/** Messages as text, the newest kept when it is longer than `max` characters. */
export function renderChat(entries: ChatEntry[], name: string, max = 60_000, tz?: string | null): string {
  const out: string[] = [];
  let size = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = renderEntry(entries[i], name, tz);
    if (size + line.length > max) {
      out.push(`[… ${i + 1} older messages: chat_search / chat_read]`);
      break;
    }
    out.push(line);
    size += line.length + 1;
  }
  return out.reverse().join('\n');
}

/** The app's search rule (docs/search.md): "Müller" matches "muller" (not "mueller"; the agent tries spellings itself).
 *  NFC first: a Mac's file names come with Korean and Japanese letters taken apart. */
const plain = (s: string) => fold(s.normalize('NFC'));

export type SearchOpts = {
  /** Words that must all be in a message (any order), or a regular expression with `regex`. */
  query: string;
  regex?: boolean;
  /** "person" or "agent" */
  from?: 'person' | 'agent';
  since?: number;
  until?: number;
  /** Messages before and after each hit. */
  context?: number;
  /** Hits, newest first. */
  limit?: number;
  /** The person's zone for the times shown. */
  tz?: string | null;
};

/** How long a `regex` search may run. The pattern comes from the agent, and one with nested quantifiers can take
 *  exponential time on a single long message, so it runs in a worker thread that is stopped after this (ms). */
export const REGEX_LIMIT_MS = 2000;
const REGEX_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const re = new RegExp(workerData.query, 'iu');
parentPort.postMessage(workerData.texts.map((t) => re.test(t)));
`;

/** Which of `texts` match the regular expression `query` (case-insensitive), tested off the main thread so a slow
 *  pattern never blocks the service; rejects when it takes longer than `limit` ms. A broken pattern throws at once. */
export function regexMatches(query: string, texts: string[], limit = REGEX_LIMIT_MS): Promise<boolean[]> {
  new RegExp(query, 'iu');
  if (!texts.length) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const w = new Worker(REGEX_WORKER, { eval: true, execArgv: [], workerData: { query, texts }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    let done = false;
    const finish = (err: Error | null, v?: boolean[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void w.terminate();
      if (err) reject(err);
      else resolve(v!);
    };
    const timer = setTimeout(() => finish(new Error(`The pattern took longer than ${limit / 1000} s and was stopped. Use a simpler pattern (no nested repeats like (a+)+) or a word search.`)), limit);
    w.once('message', (v: boolean[]) => finish(null, v));
    w.once('error', (e: Error) => finish(e));
    w.once('exit', () => finish(new Error('The search stopped before it finished.')));
  });
}

/** Search over the whole log: newest hits first, each with the messages around it. */
export async function searchChat(person: string | null, o: SearchOpts, name: string): Promise<{ hits: number; text: string }> {
  const all = readChat(person, o.since ?? 0, o.until ?? Infinity);
  const mine = (e: ChatEntry) => !o.from || e.from === o.from;
  let test: (t: string, i: number) => boolean;
  if (o.regex) {
    const hit = await regexMatches(o.query, all.map((e) => (mine(e) ? e.text : '')));
    test = (_t, i) => hit[i];
  } else {
    // Each word, or one of its "a|b" alternatives, must be in the message.
    const words = o.query
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w.split('|').map(plain).filter(Boolean))
      .filter((alts) => alts.length > 0);
    test = (t) => {
      if (!words.length) return false;
      const f = plain(t);
      return words.every((alts) => alts.some((a) => f.includes(a)));
    };
  }
  const idx: number[] = [];
  for (let i = all.length - 1; i >= 0; i--) if (mine(all[i]) && test(all[i].text, i)) idx.push(i);
  const limit = Math.max(1, Math.min(o.limit ?? 20, 100));
  const ctx = Math.max(0, Math.min(o.context ?? 2, 20));
  const shown = idx.slice(0, limit);
  const blocks = shown.map((i) => {
    const lines: string[] = [];
    for (let j = Math.max(0, i - ctx); j <= Math.min(all.length - 1, i + ctx); j++) lines.push(`${j === i ? '>' : ' '} ${renderEntry(all[j], name, o.tz)}`);
    return lines.join('\n');
  });
  const more = idx.length > shown.length ? `\n\n[${idx.length - shown.length} more hits: narrow the dates or raise limit]` : '';
  return { hits: idx.length, text: idx.length ? `${idx.length} hit(s), newest first:\n\n${blocks.join('\n\n')}${more}` : 'No message matches.' };
}

// ---------- the context of a new session ----------

/** The start of a "chat day": 04:00 in `tz`, so a late evening and the night belong to the day before. */
export const DAY_START_HOUR = 4;
export const chatDay = (at: number, tz?: string | null) => new Date(wallOf(at, tz) - DAY_START_HOUR * 3600_000).toISOString().slice(0, 10);
/** Idle time after which the first message of a new chat day starts a new session. */
export const IDLE_FOR_NEW_SESSION = 4 * 3600_000;

/** A new session for this message: the person's last message was on an earlier chat day and long enough ago. */
export function newDaySession(lastPersonAt: number | null | undefined, now = Date.now(), tz?: string | null): boolean {
  if (!lastPersonAt) return false;
  return now - lastPersonAt >= IDLE_FOR_NEW_SESSION && chatDay(lastPersonAt, tz) !== chatDay(now, tz);
}

export const THREADS_MAX = 3000;

/** The open threads the agent keeps (threads.md in the chat's folder, whatsapp.ts chatNotesDir), cut to THREADS_MAX.
 *  `home` (a shared server): the file is read only when it really is in that home, so a symlink there cannot hand the
 *  service another person's file or its own data. */
export function readThreads(notes: string, home?: string): string {
  try {
    // Opened once, never blocking and never through a link at its end, and the place checked is the file that was
    // opened (safefile.ts): the person controls this folder, so the name can change between a check and a read.
    const roots = home ? [fs.realpathSync(home)] : undefined;
    const t = (readTextSafe(path.join(notes, 'threads.md'), roots ? { roots } : {}) ?? '').trim();
    // clip, not slice: the agent never reads half an emoji.
    return t.length > THREADS_MAX ? `${clip(t, THREADS_MAX)}\n[… cut: keep threads.md under ${THREADS_MAX} characters]` : t;
  } catch {
    return '';
  }
}

/** What a new (or compacted) session of the chat gets: the open threads and the last two chat days. */
export function chatContext(person: string | null, notes: string, name: string, why: 'new' | 'compact', now = Date.now(), home?: string, tz?: string | null): string {
  const since = now - 2 * 24 * 3600_000;
  const recent = readChat(person, since, now);
  const threads = readThreads(notes, home);
  const head =
    why === 'compact'
      ? 'Your context was just compacted. To go on without gaps, here again are the open threads and the chat of the last two days.'
      : 'This is a new session of the WhatsApp chat (a new chat day). Your earlier sessions are not in your context; here are the open threads and the chat of the last two days.';
  return [
    `[Dreamshift: ${head} Everything older is in the chat log: when ${name} refers to something that is not below, search the chat first (\`chat_search\`, \`chat_read\`), before mail or other sources.`,
    `Open threads (${path.join(notes, 'threads.md')}):\n${threads || '(none yet)'}`,
    `The chat, last two days (oldest first):\n${recent.length ? renderChat(recent, name, 60_000, tz) : '(no messages)'}`,
    ']',
  ].join('\n\n');
}

// ---------- backfill ----------

const REF = /^\[#(\d+)\]\s*/;
const RE_REF = /^\[re #(\d+)\]\s*/i;

/** Log entries from a chat task's events (the backfill of the time before the log): the person's messages, the
 *  agent's text, cards and done reports as they went out, and messages sent on purpose (/api/whatsapp/send). */
export function entriesOfEvents(events: ChatEvent[], outgoing: (ev: ChatEvent) => { text: string } | null): ChatEntry[] {
  const out: ChatEntry[] = [];
  for (const ev of events) {
    if (ev.kind === 'user') {
      if (ev.by !== 'person' || ev.explain) continue;
      let text = ev.text ?? '';
      const m = REF.exec(text);
      text = text.replace(REF, '');
      out.push({ at: ev.at, from: 'person', ...(m ? { ref: Number(m[1]) } : {}), text, ...(ev.voice ? { voice: true } : {}) });
    } else if (ev.kind === 'tool') {
      const t = ev as ChatEvent & { name?: string; input?: string };
      if (t.name !== 'mcp__taskdesk__api' || !t.input) continue;
      try {
        const i = JSON.parse(t.input) as { path?: string; body?: { text?: unknown } };
        if (i.path === '/api/whatsapp/send' && typeof i.body?.text === 'string') out.push(agentEntry(ev.at, i.body.text));
      } catch {
        // not JSON
      }
    } else {
      if (ev.kind === 'assistant' && /^(Quiet|Failed):/.test(ev.text.trim())) continue;
      const o = outgoing(ev);
      if (o?.text.trim()) out.push(agentEntry(ev.at, o.text));
    }
  }
  return out;
}

export function agentEntry(at: number, text: string): ChatEntry {
  const m = RE_REF.exec(text.trim());
  return { at, from: 'agent', ...(m ? { ref: Number(m[1]) } : {}), text: text.trim().replace(RE_REF, '') };
}

/** Once per person: the log from the events of their chat tasks (also archived ones), before the log existed. */
export function backfill(person: string | null, outgoing: (ev: ChatEvent) => { text: string } | null): number {
  const mark = path.join(chatDir(person), '.backfilled');
  if (fs.existsSync(mark)) return 0;
  const first = readChat(person)[0]?.at ?? Infinity;
  const tasks = listTasks().filter((t) => t.channel === 'whatsapp' && (t.owner ?? null) === person);
  if (!tasks.length) return 0;
  const entries = tasks.flatMap((t) => entriesOfEvents(getEvents(t.id), outgoing)).filter((e) => e.at < first);
  entries.sort((a, b) => a.at - b.at);
  // Older lines go in front of what the live log already wrote since the start.
  const byMonth = new Map<string, ChatEntry[]>();
  for (const e of entries) byMonth.set(monthOf(e.at), [...(byMonth.get(monthOf(e.at)) ?? []), e]);
  fs.mkdirSync(chatDir(person), { recursive: true, mode: 0o700 });
  for (const [m, list] of byMonth) {
    const f = path.join(chatDir(person), `${m}.jsonl`);
    const rest = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    fs.writeFileSync(f, list.map((e) => `${JSON.stringify(e)}\n`).join('') + rest, { mode: 0o600 });
  }
  fs.writeFileSync(mark, `${new Date().toISOString()} ${entries.length}\n`);
  return entries.length;
}
