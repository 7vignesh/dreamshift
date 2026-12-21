// What the nightly curator reads to find facts worth keeping (docs/memory.md, kit/retro/NIGHTLY.md "Memory"): the
// person's own messages of the day across their tasks, each with the agent's text right before it (a correction makes
// sense only with what it corrects). Pure: the store's tasks and events come in. Tests: memory.test.ts.
import { clip } from '../web/imagerefs.ts';
import type { ChatEvent, Task } from './store.ts';

export type DayMessage = { at: number; text: string; before?: string };
export type DayTask = { id: string; title: string; folder: string; chat?: boolean; messages: DayMessage[] };

const cut = (s: string, n: number) => (s.length > n ? `${clip(s, n)} …` : s);

/** Tasks of `owner` (null: every task, one user) with person messages since `since`, newest task last. */
export function dayMessages(tasks: Task[], events: (id: string) => ChatEvent[], owner: string | null, since: number, opts: { max?: number; text?: number } = {}): { tasks: DayTask[]; messages: number } {
  const max = opts.max ?? 400;
  const len = opts.text ?? 800;
  const out: DayTask[] = [];
  let total = 0;
  for (const t of tasks) {
    if (t.incognito || (owner !== null && t.owner !== owner) || (t.updatedAt ?? 0) < since) continue;
    const msgs: DayMessage[] = [];
    let lastAgent: string | undefined;
    for (const e of events(t.id)) {
      if (e.hidden) continue;
      if (e.kind === 'assistant') lastAgent = e.text;
      else if (e.kind === 'ask') lastAgent = e.question;
      else if (e.kind === 'done') lastAgent = e.summary;
      else if (e.kind === 'user' && e.by === 'person' && e.at >= since && e.text.trim()) {
        // A teammate's message in this person's task is theirs, not this person's: never into this person's memory.
        if (owner !== null && (e.person ?? t.owner) !== owner) continue;
        msgs.push({ at: e.at, text: cut(e.text.trim(), len), ...(lastAgent ? { before: cut(lastAgent.trim(), 300) } : {}) });
        lastAgent = undefined;
      }
    }
    if (!msgs.length) continue;
    out.push({ id: t.id, title: t.title, folder: t.cwd, ...(t.channel === 'whatsapp' ? { chat: true } : {}), messages: msgs });
    total += msgs.length;
  }
  out.sort((a, b) => a.messages[a.messages.length - 1].at - b.messages[b.messages.length - 1].at);
  if (total > max) {
    // A task with the latest reply can also have the oldest message. Rank messages across tasks,
    // then keep their original grouping, order and preceding context. Later entries win ties.
    const ranked = out.flatMap(t => t.messages).sort((a, b) => a.at - b.at);
    const keep = new Set(ranked.slice(total - max));
    for (const t of out) t.messages = t.messages.filter(m => keep.has(m));
    return { tasks: out.filter(t => t.messages.length), messages: keep.size };
  }
  return { tasks: out, messages: total };
}
