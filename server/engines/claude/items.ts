// Pure Claude Code (stream-json / Claude Agent SDK) event mapper: turns native SDK messages into ChatItem updates
// keyed by stable native ids. Process I/O, relay, rate-limit persistence and session storage stay in server/runner.ts.
import type { AssistantMessageItem, ChatItem, CompactionItem, ItemStatus, SubagentItem } from '../../../shared/contracts/chatitem.gen.ts';
import { exitCodeOf, toItem } from '../../../shared/items/chatitem.ts';
import { clip } from '../../../web/imagerefs.ts';
import {
  buildReasoningItem,
  editLineStats,
  extractToolResultText,
  settleOpenItems,
  summarizeToolInput,
  type AdapterContext,
  type EngineAdapter,
  type EngineSession,
  type ItemUpdate,
} from '../adapter.ts';

/** Minimal shape of a Claude Agent SDK / stream-json message handled by this adapter. */
export type ClaudeNativeEvent = {
  type: string;
  subtype?: string;
  parent_tool_use_id?: string | null;
  error?: string;
  event?: {
    type?: string;
    index?: number;
    content_block?: { type?: string };
    delta?: { type?: string; text?: string; thinking?: string };
  };
  message?: {
    content?: unknown;
  };
  compact_metadata?: {
    pre_tokens?: number;
    post_tokens?: number;
    trigger?: string;
  };
  is_error?: boolean;
  result?: string;
  // Subagent system events (task_started, task_progress, task_updated, task_notification)
  task_id?: string;
  task_type?: string;
  ambient?: boolean;
  tool_use_id?: string;
  description?: string;
  workflow_name?: string;
  usage?: { tool_uses?: number; total_tokens?: number };
  summary?: string;
  status?: string;
  patch?: { status?: string; end_time?: number };
};

type TrackedTool = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  summary: string;
  at: number;
  isShell: boolean;
  stats: { file?: string; added?: number; removed?: number };
};

type ActiveThinking = {
  id: string;
  index: number;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  text: string;
  completed: boolean;
};

const AGENT_TASKS = new Set(['local_agent', 'remote_agent', 'in_process_teammate', 'local_workflow']);

export const claudeAdapter: EngineAdapter<ClaudeNativeEvent> = {
  id: 'claude',
  capabilities: {
    streamingText: true,
    liveReasoning: true,
    nativePhase: true,
    exitCodes: true,
    subagents: true,
    compaction: true,
  },

  createSession(ctx: AdapterContext = {}): EngineSession<ClaudeNativeEvent> {
    const now = ctx.now ?? (() => Date.now());
    const prefix = ctx.idPrefix ?? 'claude';
    let seq = 0;
    const nextId = (kind: string) => `${prefix}-${kind}-${++seq}`;

    const openTools = new Map<string, TrackedTool>();
    const openItems = new Map<string, ChatItem>();
    const subagentItems = new Map<string, SubagentItem>();
    const taskToItemId = new Map<string, string>();

    let activeThinking: ActiveThinking | null = null;
    let activeTextId: string | null = null;
    let lastAssistant: { id: string; item: AssistantMessageItem } | null = null;
    let activeCompact: { id: string; item: CompactionItem; hasSummary: boolean } | null = null;

    const emitUpsert = (out: ItemUpdate[], item: ChatItem) => {
      if (item.status === 'running' || item.status === 'pending') openItems.set(item.id, item);
      else openItems.delete(item.id);
      out.push({ op: 'upsert', id: item.id, item });
    };

    return {
      feed(m: ClaudeNativeEvent): ItemUpdate[] {
        const out: ItemUpdate[] = [];
        if (!m || typeof m !== 'object') return out;

        // 1. Streaming content block events (live text & thinking deltas).
        if (m.type === 'stream_event') {
          if (m.parent_tool_use_id) return out;
          const ev = m.event;
          if (!ev || typeof ev !== 'object') return out;
          if (ev.type === 'content_block_start') {
            if (ev.content_block?.type === 'thinking') {
              const id = nextId('think');
              const at = now();
              activeThinking = { id, index: ev.index ?? -1, startedAt: at, text: '', completed: false };
              emitUpsert(out, buildReasoningItem({ id, at, status: 'running', startedAt: at }));
            } else if (ev.content_block?.type === 'text') {
              activeTextId = nextId('msg');
            }
          } else if (ev.type === 'content_block_delta') {
            if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking && activeThinking) {
              activeThinking.text += ev.delta.thinking;
              out.push({ op: 'delta', id: activeThinking.id, target: 'reasoning', delta: ev.delta.thinking });
            } else if (ev.delta?.type === 'text_delta' && ev.delta.text) {
              activeTextId ??= nextId('msg');
              out.push({ op: 'delta', id: activeTextId, target: 'assistant_message', delta: ev.delta.text });
            }
          } else if (ev.type === 'content_block_stop') {
            if (activeThinking && !activeThinking.completed && (ev.index === undefined || ev.index === activeThinking.index)) {
              const endedAt = now();
              const durationMs = Math.max(0, endedAt - activeThinking.startedAt);
              activeThinking.endedAt = endedAt;
              activeThinking.durationMs = durationMs;
              activeThinking.completed = true;
              emitUpsert(
                out,
                buildReasoningItem({
                  id: activeThinking.id,
                  at: activeThinking.startedAt,
                  status: 'completed',
                  startedAt: activeThinking.startedAt,
                  endedAt,
                  durationMs,
                  text: activeThinking.text,
                }),
              );
            }
          }
          return out;
        }

        // 2. System events: compaction boundary & subagent lifecycle.
        if (m.type === 'system') {
          if (m.subtype === 'compact_boundary') {
            const md = m.compact_metadata ?? {};
            const id = nextId('compact');
            const item = toItem({
              id,
              at: now(),
              kind: 'compact',
              before: md.pre_tokens ?? 0,
              after: md.post_tokens,
              trigger: md.trigger === 'manual' ? 'manual' : 'auto',
            });
            if (item && item.type === 'compaction') {
              activeCompact = { id, item, hasSummary: false };
              emitUpsert(out, item);
            }
            return out;
          }
          if (m.subtype === 'task_started') {
            if (!m.task_id || !m.task_type || !AGENT_TASKS.has(m.task_type) || m.ambient) return out;
            const itemId = m.tool_use_id || m.task_id;
            taskToItemId.set(m.task_id, itemId);
            const prev = subagentItems.get(itemId);
            const at = prev?.at ?? now();
            const item: SubagentItem = prev
              ? { ...prev, status: 'running', description: m.description || m.workflow_name || prev.description }
              : (toItem({
                  id: itemId,
                  at,
                  kind: 'tool',
                  name: 'Agent',
                  input: { description: m.description || m.workflow_name || 'Subagent' },
                  status: 'running',
                  sub: { status: 'running', startedAt: at },
                }) as SubagentItem);
            if (item) {
              subagentItems.set(itemId, item);
              emitUpsert(out, item);
            }
            return out;
          }
          if (m.subtype === 'task_progress' && m.task_id) {
            const itemId = taskToItemId.get(m.task_id) ?? m.task_id;
            const prev = subagentItems.get(itemId);
            if (prev) {
              const next: SubagentItem = {
                ...prev,
                ...(typeof m.usage?.tool_uses === 'number' ? { toolUses: m.usage.tool_uses } : {}),
                ...(typeof m.usage?.total_tokens === 'number' ? { tokens: m.usage.total_tokens } : {}),
                ...(m.summary ? { result: clip(m.summary, 400) } : {}),
              };
              subagentItems.set(itemId, next);
              emitUpsert(out, next);
            }
            return out;
          }
          if ((m.subtype === 'task_updated' || m.subtype === 'task_notification') && m.task_id) {
            const itemId = taskToItemId.get(m.task_id) ?? m.task_id;
            const prev = subagentItems.get(itemId);
            if (prev) {
              const rawStatus = m.subtype === 'task_updated' ? m.patch?.status : m.status;
              const status: ItemStatus | undefined =
                rawStatus === 'completed' ? 'completed' : rawStatus === 'failed' ? 'failed' : rawStatus === 'killed' || rawStatus === 'stopped' ? 'interrupted' : undefined;
              const endedAt = m.subtype === 'task_updated' ? (m.patch?.end_time ?? (status ? now() : undefined)) : now();
              const next: SubagentItem = {
                ...prev,
                ...(status ? { status } : {}),
                ...(endedAt !== undefined ? { endedAt } : {}),
                ...(typeof m.usage?.tool_uses === 'number' ? { toolUses: m.usage.tool_uses } : {}),
                ...(typeof m.usage?.total_tokens === 'number' ? { tokens: m.usage.total_tokens } : {}),
                ...(m.summary ? { result: clip(m.summary, 400) } : {}),
              };
              subagentItems.set(itemId, next);
              emitUpsert(out, next);
            }
            return out;
          }
          return out;
        }

        // 3. Assistant message blocks (thinking, text, tool_use) or assistant-level error.
        if (m.type === 'assistant' && !m.parent_tool_use_id) {
          const blocks = Array.isArray(m.message?.content) ? (m.message.content as Record<string, unknown>[]) : [];
          if (m.error) {
            const errText =
              blocks
                .filter((b) => b.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text as string)
                .join('\n')
                .trim() || `Claude Code error: ${m.error}`;
            const item = toItem({
              id: nextId('err'),
              at: now(),
              kind: 'error',
              text: errText,
              failure: m.error === 'rate_limit' ? 'limit' : String(m.error),
            });
            if (item) emitUpsert(out, item);
            activeTextId = null;
            return out;
          }
          for (const block of blocks) {
            if (block.type === 'thinking') {
              const thought = typeof block.thinking === 'string' ? block.thinking : '';
              if (activeThinking) {
                const endedAt = activeThinking.endedAt ?? now();
                const durationMs = activeThinking.durationMs ?? Math.max(0, endedAt - activeThinking.startedAt);
                const finalText = thought.trim() ? thought : activeThinking.text;
                const item = buildReasoningItem({
                  id: activeThinking.id,
                  at: activeThinking.startedAt,
                  status: 'completed',
                  startedAt: activeThinking.startedAt,
                  endedAt,
                  durationMs,
                  text: finalText,
                });
                activeThinking = null;
                emitUpsert(out, item);
              } else if (thought.trim()) {
                const id = nextId('think');
                const at = now();
                emitUpsert(out, buildReasoningItem({ id, at, status: 'completed', startedAt: at, endedAt: at, text: thought }));
              }
            } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              const id = activeTextId ?? nextId('msg');
              activeTextId = null;
              const item = toItem({ id, at: now(), kind: 'assistant', text: block.text });
              if (item && item.type === 'assistant_message') {
                lastAssistant = { id, item };
                emitUpsert(out, item);
              }
            } else if (block.type === 'tool_use') {
              const name = typeof block.name === 'string' ? block.name : '';
              if (!name || name.startsWith('mcp__taskdesk__')) continue;
              // Any assistant text right before a tool call is commentary.
              if (lastAssistant && lastAssistant.item.phase !== 'commentary') {
                const updated: AssistantMessageItem = { ...lastAssistant.item, phase: 'commentary' };
                emitUpsert(out, updated);
                lastAssistant = null;
              }
              const id = typeof block.id === 'string' && block.id ? block.id : nextId('tool');
              const input = (block.input && typeof block.input === 'object' && !Array.isArray(block.input) ? block.input : {}) as Record<string, unknown>;
              const summary = summarizeToolInput(name, input);
              const stats = editLineStats(name, input);
              const at = now();
              const tracked: TrackedTool = { id, name, input, summary, at, isShell: name === 'Bash', stats };
              openTools.set(id, tracked);
              const item = toItem({
                id,
                at,
                kind: 'tool',
                name,
                summary,
                input: JSON.stringify(input, null, 2).slice(0, name === 'TodoWrite' ? 20000 : 4000),
                ...stats,
                status: 'running',
              });
              if (item) {
                if (item.type === 'subagent') subagentItems.set(id, item);
                emitUpsert(out, item);
              }
            }
          }
          return out;
        }

        // 4. User message: tool_result blocks + compaction summary text.
        if (m.type === 'user' && !m.parent_tool_use_id) {
          const content = m.message?.content;
          if (!Array.isArray(content)) return out;
          if (activeCompact && !activeCompact.hasSummary) {
            const summary = content
              .flatMap((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' && typeof (b as { text?: unknown }).text === 'string' ? [(b as { text: string }).text] : []))
              .join('\n')
              .trim();
            if (summary && !summary.startsWith('<')) {
              activeCompact.hasSummary = true;
              const updated: CompactionItem = { ...activeCompact.item, summary };
              activeCompact.item = updated;
              emitUpsert(out, updated);
            }
          }
          for (const raw of content) {
            if (!raw || typeof raw !== 'object' || (raw as { type?: string }).type !== 'tool_result') continue;
            const block = raw as { tool_use_id?: string; content?: unknown; is_error?: boolean };
            if (!block.tool_use_id) continue;
            const tracked = openTools.get(block.tool_use_id);
            if (!tracked) continue;
            openTools.delete(block.tool_use_id);
            const result = clip(extractToolResultText(block.content), 4000);
            const failed = block.is_error === true;
            const code = failed && tracked.isShell ? exitCodeOf(result) : null;
            const endedAt = now();
            const item = toItem({
              id: tracked.id,
              at: tracked.at,
              endedAt,
              kind: 'tool',
              name: tracked.name,
              summary: tracked.summary,
              input: JSON.stringify(tracked.input, null, 2).slice(0, tracked.name === 'TodoWrite' ? 20000 : 4000),
              ...tracked.stats,
              result,
              isError: failed,
              status: failed ? 'failed' : 'completed',
              ...(code !== null ? { exitCode: code } : {}),
            });
            if (item) {
              if (item.type === 'subagent') subagentItems.set(tracked.id, item);
              emitUpsert(out, item);
            }
          }
          return out;
        }

        // 5. Turn result: marks last assistant text as final_answer, or emits an error item.
        if (m.type === 'result') {
          if (m.subtype !== 'success' || m.is_error) {
            const text = m.is_error ? m.result || 'The session ended with an error.' : `The session ended with: ${m.subtype ?? 'error'}`;
            const item = toItem({ id: nextId('err'), at: now(), kind: 'error', text });
            if (item) emitUpsert(out, item);
          } else if (lastAssistant) {
            const updated: AssistantMessageItem = { ...lastAssistant.item, phase: 'final_answer' };
            emitUpsert(out, updated);
          }
          lastAssistant = null;
          activeTextId = null;
          return out;
        }

        return out;
      },

      finish(outcome: 'completed' | 'interrupted' | 'failed' = 'completed'): ItemUpdate[] {
        const out = settleOpenItems(openItems, outcome, now);
        openTools.clear();
        activeThinking = null;
        activeTextId = null;
        lastAssistant = null;
        return out;
      },
    };
  },
};
