// The text each chat's agent writes right now (runner.ts `delta` pieces since the last `delta-clear`), for a window that
// connects: `/ws` sends it first (index.ts, issue #6237), so a reload or a reconnect shows what was written meanwhile and
// nothing of an answer that finished while it was away. Kept from the service's start whether or not a window is open:
// index.ts's live handler stops while none is. The phone stream keeps its own copy (mobilestream.ts `partials`).
import { onChange } from './store.ts';

/** Kept up to this length per chat, like the phone stream (mobilestream.ts MAX_PARTIAL); more comes with the message. */
const MAX_TEXT = 200_000;
const texts = new Map<string, string>();
/** Chats whose text reached the cap: nothing more goes on, or a later piece would follow a gap. */
const full = new Set<string>();

onChange((msg) => {
  const m = msg as { type?: string; taskId?: string; id?: string; text?: unknown };
  if (m.type === 'delta' && m.taskId && typeof m.text === 'string' && m.text && !full.has(m.taskId)) {
    const had = texts.get(m.taskId) ?? '';
    let add = m.text.slice(0, MAX_TEXT - had.length);
    if (add.length < m.text.length) {
      full.add(m.taskId);
      // Cut at the cap: never in the middle of a surrogate pair.
      if (/[\ud800-\udbff]$/.test(add)) add = add.slice(0, -1);
    }
    if (add) texts.set(m.taskId, had + add);
  } else if (m.type === 'delta-clear' || m.type === 'task-deleted') {
    const id = m.type === 'delta-clear' ? m.taskId : m.id;
    if (id) {
      texts.delete(id);
      full.delete(id);
    }
  }
});

/** Each chat's text of the moment. */
export const streamTexts = (): ReadonlyMap<string, string> => texts;
