// Shortcut hints: a main action done with the mouse (a click on Archive, the mic, Later, …) shows a
// small pill for a moment with its key ("Next time: E"). Only the main actions (the ones the tour teaches), never
// moving through the list. Rarely: one hint at most every few minutes, the same one at most once a day, at most
// five times each, and never again once the person used that key a few times. Off with Settings › Tasks and replies ›
// "Shortcut hints" or ⌘K (this device). Buttons opt in with `data-hint="<id>"` (and `data-hint-key` for a key that
// varies, like a card option's number). Pure rules here, tested in keyhints.test.ts; the pill is web/KeyHint.tsx.

export type HintId = 'archive' | 'later' | 'new' | 'reply' | 'quote' | 'stop' | 'option' | 'undo' | 'next' | 'help';

type KeyEv = { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean };

const plain = (e: KeyEv) => !e.metaKey && !e.ctrlKey && !e.altKey;

/** What each hint says and which key event counts as using its key (to stop hinting once it is learned). */
export const HINTS: Record<HintId, { key: string; say: string; used: (e: KeyEv) => boolean }> = {
  archive: { key: 'E', say: 'to archive', used: (e) => plain(e) && !e.shiftKey && e.key.toLowerCase() === 'e' },
  later: { key: 'H', say: 'for Later', used: (e) => plain(e) && !e.shiftKey && e.key.toLowerCase() === 'h' },
  new: { key: 'C', say: 'for a new chat', used: (e) => plain(e) && !e.shiftKey && e.key.toLowerCase() === 'c' },
  reply: { key: '↵', say: 'to reply', used: (e) => plain(e) && !e.shiftKey && e.key === 'Enter' },
  quote: { key: 'A', say: 'to reply to the last message', used: (e) => plain(e) && !e.shiftKey && e.key.toLowerCase() === 'a' },
  stop: { key: 'X', say: 'to stop', used: (e) => plain(e) && !e.shiftKey && e.key.toLowerCase() === 'x' },
  option: { key: '1', say: 'to pick it', used: (e) => plain(e) && /^[1-9]$/.test(e.key) },
  undo: { key: 'Z', say: 'to undo', used: (e) => plain(e) && !e.shiftKey && e.key.toLowerCase() === 'z' },
  next: { key: '→', say: 'for the next chat', used: (e) => plain(e) && !e.shiftKey && e.key === 'ArrowRight' },
  help: { key: '?', say: 'for all keys', used: (e) => plain(e) && e.key === '?' },
};

export const isHintId = (s: string | null | undefined): s is HintId => !!s && Object.hasOwn(HINTS, s);

export const STATE_KEY = 'keyHints:state';
export const OFF_KEY = 'keyHints';

/** One hint at most every 5 min, the same one at most once a day and five times in all; learned after 3 key uses. */
export const LIMITS = { gap: 5 * 60_000, same: 24 * 3600_000, shows: 5, learned: 3, showFor: 2600 };

type Per = { shown?: number; last?: number; used?: number; first?: number };
export type HintState = { last?: number; per: Partial<Record<HintId, Per>> };

type Storage = { getItem(k: string): string | null; setItem(k: string, v: string): void };

export function readState(s: Storage): HintState {
  try {
    const v = JSON.parse(s.getItem(STATE_KEY) ?? '{}');
    return { last: typeof v.last === 'number' ? v.last : undefined, per: v.per && typeof v.per === 'object' ? v.per : {} };
  } catch {
    return { per: {} };
  }
}

function write(s: Storage, st: HintState) {
  try {
    s.setItem(STATE_KEY, JSON.stringify(st));
  } catch {
    // storage blocked: hints just stay rare per session
  }
}

export function hintsOn(s: Storage): boolean {
  try {
    return s.getItem(OFF_KEY) !== '0';
  } catch {
    return false;
  }
}

/** Whether a mouse use of `id` shows its hint now (pure). */
export function shouldShow(st: HintState, id: HintId, now: number): boolean {
  const p = st.per[id] ?? {};
  if ((p.used ?? 0) >= LIMITS.learned) return false;
  if ((p.shown ?? 0) >= LIMITS.shows) return false;
  if (st.last !== undefined && now - st.last < LIMITS.gap) return false;
  if (p.last !== undefined && now - p.last < LIMITS.same) return false;
  return true;
}

/** A mouse use of `id`: true when its hint shows now (and counts it). */
export function onMouse(s: Storage, id: HintId, now = Date.now()): boolean {
  if (!hintsOn(s)) return false;
  const st = readState(s);
  if (!shouldShow(st, id, now)) return false;
  const p = st.per[id] ?? {};
  st.per[id] = { ...p, shown: (p.shown ?? 0) + 1, last: now };
  st.last = now;
  write(s, st);
  return true;
}

/** A key press outside a text field: counts toward "learned" for every hint whose key it is. */
export function onKey(s: Storage, e: KeyEv): void {
  const hit = (Object.keys(HINTS) as HintId[]).filter((id) => HINTS[id].used(e));
  if (!hit.length) return;
  const st = readState(s);
  let changed = false;
  for (const id of hit) {
    const p = st.per[id] ?? {};
    if ((p.used ?? 0) >= LIMITS.learned) continue;
    st.per[id] = { ...p, used: (p.used ?? 0) + 1 };
    changed = true;
  }
  if (changed) write(s, st);
}

// First-time hints, taught in the moment: the first real question card names its number key, the first done card E.
// Once each, ever (on this device), and never when that key was used already (the person knows it from the tour).
// Not limited by the gap of the mouse hints. The dock sends `FIRST_EVENT` (web/Dock.tsx); web/KeyHint.tsx shows it.
export type FirstId = 'option' | 'archive';
export const FIRST_EVENT = 'taskdesk:first-hint';
export const FIRST_SAY: Record<FirstId, { lead: string; say: string }> = {
  // i18n-ignore (English keys, translated where they show)
  option: { lead: 'An agent asks you something:', say: 'picks an answer' },
  // i18n-ignore (English keys, translated where they show)
  archive: { lead: 'A chat is done:', say: 'archives it' },
};
export const FIRST_FOR = 6000;

/** The first card of this kind: true when its hint shows now (and marks it shown for good). */
export function onFirst(s: Storage, id: FirstId, now = Date.now()): boolean {
  if (!hintsOn(s)) return false;
  const st = readState(s);
  const p = st.per[id] ?? {};
  if (p.first !== undefined || (p.used ?? 0) > 0) return false;
  st.per[id] = { ...p, first: now };
  write(s, st);
  return true;
}
