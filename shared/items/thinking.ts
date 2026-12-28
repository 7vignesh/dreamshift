// The agent's thinking as a step in the chat, the same for every engine (Claude Code's thinking blocks, Codex's
// reasoning items, ACP's agent_thought_chunk): a tool event named THINKING_TOOL (web/toolitem.ts) whose input holds how
// long it thought (`{ms}`, when the engine says it) and whose result is the text, cut at THINK_MAX. Its closed line is
// "Thought for 3s" / "Thought"; the text shows only opened. While it still runs, the chat shows no row for it (the
// working line already says "Thinking"); liveThought is that check. It folds and hides like every step, and stays out of
// exports, bug reports and the conversation handed to another engine (isThinking). Pure, tested in thinking.test.ts.
import { THINKING_TOOL } from './toolitem.ts';
import { clip } from '../text/clip.ts';

/** The most of a thought a step keeps (the rest is cut, with a note). */
export const THINK_MAX = 20_000;
/** What the phone apps get of it (server/mobile.ts slimEvents). */
export const THINK_PHONE_MAX = 8_000;

/** Cuts a thought at `max` characters, at a line or word end when one is near, never inside a surrogate pair. */
export function capThought(text: string, max = THINK_MAX): string {
  const t = text.replace(/\r\n?/g, '\n').trim();
  if (t.length <= max) return t;
  let cut = t.slice(0, max);
  const nl = cut.lastIndexOf('\n');
  const sp = cut.lastIndexOf(' ');
  const at = nl > max * 0.8 ? nl : sp > max * 0.9 ? sp : max;
  cut = clip(t, at);
  return `${cut.trimEnd()}\n…`;
}

/** The step of one thought, or null when it has no text (a redacted or empty block shows nothing). */
export function thinkingEvent(text: unknown, ms?: number | null): { kind: 'tool'; name: string; summary: string; input: string; result: string; status: 'completed' } | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const time = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.round(ms) : undefined;
  return { kind: 'tool', name: THINKING_TOOL, summary: 'Thought', input: JSON.stringify(time ? { ms: time } : {}), result: capThought(text), status: 'completed' };
}

/** The step of a thought that still runs (Claude content_block_start thinking, Codex item.started reasoning, ACP first
 *  agent_thought_chunk): status is running with no result yet; thinkingEvent's fields replace it when it ends. */
export function runningThought(): { kind: 'tool'; name: string; summary: string; input: string; status: 'running' } {
  return { kind: 'tool', name: THINKING_TOOL, summary: 'Thought', input: '{}', status: 'running' };
}

/** A thinking step the chat must not draw yet. The working line already says "Thinking" (with the clock and Stop)
 *  while one of these is the latest step; the row appears when the thought ends ("Thought for {time}"). A finished
 *  thought, including a short one with no time ("Thought"), stays. The event itself stays stored: the working line
 *  reads it. The phone apps repeat this check (they do not import this file): ToolSteps.isLiveThought, ToolGroups.isLiveThought. */
export function liveThought(ev: object): boolean {
  const e = ev as {
    kind?: string;
    name?: string;
    act?: string;
    result?: unknown;
    status?: string;
    running?: boolean | null;
    item?: { type?: string; status?: string } | null;
  };
  if (e.kind !== undefined && e.kind !== 'tool') return false;
  const item = e.item;
  const think = e.name === THINKING_TOOL || e.act === 'think' || item?.type === 'reasoning';
  if (!think) return false;
  const status = item?.status ?? e.status;
  if (status === 'running' || status === 'pending') return true;
  if (status === 'completed' || status === 'failed' || status === 'interrupted' || status === 'cancelled') return false;
  // No settled status: the phone says `running` while there is no result yet (server/mobile.ts slimEvents).
  if (e.running === true) return true;
  return e.result == null && e.running !== false;
}
