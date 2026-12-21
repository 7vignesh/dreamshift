// Pure engine adapter interface: maps one engine's native event stream into typed ChatItem updates keyed by stable
// native/item ids, plus the engine's adapter capabilities. Process I/O (SDK calls, relay, reattach) stays in
// runner.ts; each engine family (claude, codex, acp, loop) implements EngineAdapter here and passes the shared
// contract replay suite in server/engines/replay.test.ts.
import type { ChatItem, ItemStatus, ReasoningItem } from '../../shared/contracts/chatitem.gen.ts';
import { capThought } from '../../shared/items/thinking.ts';
import { THINKING_TOOL, toolItem } from '../../shared/items/toolitem.ts';
import { clip } from '../../web/imagerefs.ts';

/** What an engine's native event stream provides directly without Dreamshift guessing. */
export type EngineAdapterCaps = {
  /** Agent answer text arrives incrementally as deltas before completion. */
  streamingText: boolean;
  /** Reasoning/thinking starts as `running` while the model is still thinking. */
  liveReasoning: boolean;
  /** Engine reports or supports assistant message phase (`commentary` / `final_answer`). */
  nativePhase: boolean;
  /** Engine reports numeric exit codes on failed shell commands. */
  exitCodes: boolean;
  /** Engine reports subagent progress updates. */
  subagents: boolean;
  /** Engine reports context compaction events. */
  compaction: boolean;
};

/** One incremental or complete update to a chat row, keyed by a stable native/item id. */
export type ItemUpdate =
  | {
      /** Create or update the row with this stable id. */
      op: 'upsert';
      /** Stable native/item id (same across start, updates and completion). */
      id: string;
      /** Full contract-valid ChatItem snapshot for this row. */
      item: ChatItem;
    }
  | {
      /** Incremental streaming text chunk for an in-flight assistant message or reasoning row. */
      op: 'delta';
      /** Stable native/item id of the row receiving the delta. */
      id: string;
      /** Which item kind the delta belongs to. */
      target: 'assistant_message' | 'reasoning';
      /** The new text chunk. */
      delta: string;
    };

/** Optional context passed when creating a per-turn adapter session. */
export type AdapterContext = {
  /** Clock function (injectable for deterministic replay tests). */
  now?: () => number;
  /** Known MCP server names in this session (used by ACP to split `mcp_<server>_<tool>`). */
  mcpServers?: string[];
  /** Optional prefix for synthetic ids when a native event carries none. */
  idPrefix?: string;
};

/** Stateful per-turn mapper from native engine events to ChatItem updates. Pure (no I/O). */
export interface EngineSession<TEvent = unknown> {
  /** Feed one native engine event; returns zero or more ItemUpdates in order. */
  feed(event: TEvent): ItemUpdate[];
  /** Flush any buffered text/thinking at turn end and settle any still-open items. */
  finish(outcome?: 'completed' | 'interrupted' | 'failed'): ItemUpdate[];
}

/** Pure adapter for one engine family. */
export interface EngineAdapter<TEvent = unknown> {
  readonly id: 'claude' | 'codex' | 'acp' | 'loop';
  readonly capabilities: Readonly<EngineAdapterCaps>;
  createSession(ctx?: AdapterContext): EngineSession<TEvent>;
}

// ---- Shared pure helpers for engine adapters ----

const lineCount = (t: unknown): number => (typeof t === 'string' && t ? t.replace(/\n$/, '').split('\n').length : 0);

/** Short one-line summary of a tool's input (matches runner.ts summarizeInput). */
export function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  if (name === 'Bash' || name === 'run_command') return clip(String(input.description ?? input.command ?? input.CommandLine ?? '').split('\n')[0], 160);
  if (name === 'Read' || name === 'Edit' || name === 'Write') return clip(String(input.file_path ?? input.path ?? ''), 160);
  if (name === 'Grep' || name === 'Glob') return clip(String(input.pattern ?? ''), 160);
  if (name === 'WebFetch') return clip(String(input.url ?? ''), 160);
  if (name === 'WebSearch') return clip(String(input.query ?? ''), 160);
  const first = Object.values(input).find((v) => typeof v === 'string' && v.trim());
  return first ? clip(String(first).split('\n')[0], 160) : '';
}

/** Extract plain text from a tool_result / MCP content field (string or array of content blocks). */
export function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (typeof b === 'string') return b;
      if (b && typeof b === 'object' && 'text' in b && typeof (b as { text?: unknown }).text === 'string') return (b as { text: string }).text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** File path and line-change counts for Edit/Write tools. */
export function editLineStats(name: string, input: Record<string, unknown>): { file?: string; added?: number; removed?: number } {
  const file = typeof input.file_path === 'string' ? input.file_path : typeof input.path === 'string' ? input.path : undefined;
  if (name === 'Write') {
    const added = lineCount(input.content);
    return { ...(file ? { file } : {}), added, removed: 0 };
  }
  if (name === 'Edit') {
    const oldStr = typeof input.old_string === 'string' ? input.old_string : typeof input.oldText === 'string' ? input.oldText : undefined;
    const newStr = typeof input.new_string === 'string' ? input.new_string : typeof input.newText === 'string' ? input.newText : undefined;
    if (oldStr !== undefined || newStr !== undefined) {
      return { ...(file ? { file } : {}), added: lineCount(newStr), removed: lineCount(oldStr) };
    }
    return file ? { file } : {};
  }
  return {};
}

/** Build a contract-valid ReasoningItem. Thought text is placed only in `text` (never in `label` or `labelKey`). */
export function buildReasoningItem(p: {
  id: string;
  at: number;
  status: ItemStatus;
  text?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
}): ReasoningItem {
  const ms = typeof p.durationMs === 'number' && Number.isFinite(p.durationMs) && p.durationMs > 0 ? Math.round(p.durationMs) : undefined;
  const t = toolItem({ name: THINKING_TOOL, input: ms ? { ms } : {} });
  const capped = p.text && p.text.trim() ? capThought(p.text) : undefined;
  const item: ReasoningItem = {
    id: p.id,
    type: 'reasoning',
    at: p.at,
    status: p.status,
    labelKey: t.labelKey,
    ...(t.labelVars && Object.keys(t.labelVars).length ? { vars: t.labelVars } : {}),
    label: t.label,
    icon: t.icon,
    act: t.act,
    ...(p.startedAt !== undefined ? { startedAt: p.startedAt } : {}),
    ...(p.endedAt !== undefined ? { endedAt: p.endedAt } : {}),
    ...(capped !== undefined ? { text: capped } : {}),
    ...(ms !== undefined ? { durationMs: ms } : {}),
  };
  return item;
}

/** Transition any still-running or pending items to `interrupted` when a turn ends without completing them. */
export function settleOpenItems(open: Map<string, ChatItem>, outcome: 'completed' | 'interrupted' | 'failed', now: () => number): ItemUpdate[] {
  const out: ItemUpdate[] = [];
  const endStatus: ItemStatus = outcome === 'completed' ? 'completed' : 'interrupted';
  const endedAt = now();
  for (const [id, prev] of open) {
    if (prev.status === 'running' || prev.status === 'pending') {
      const next: ChatItem = { ...prev, status: endStatus, endedAt };
      out.push({ op: 'upsert', id, item: next });
    }
  }
  open.clear();
  return out;
}
