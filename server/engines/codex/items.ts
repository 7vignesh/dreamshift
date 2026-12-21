// Pure Codex event mapper: maps BOTH Codex app-server JSON-RPC messages (via AppServerMapper in server/codexturn.ts)
// AND direct Codex SDK ThreadEvents / CodexTurnEvents into ChatItem updates keyed by stable native item ids.
import type { ChatItem, ItemStatus, Phase } from '../../../shared/contracts/chatitem.gen.ts';
import { engineStatus, toItem } from '../../../shared/items/chatitem.ts';
import { isOwnFlagNotice } from '../../../shared/items/hiddenrows.ts';
import { clip } from '../../../web/imagerefs.ts';
import { AppServerMapper, type CodexTurnEvent } from '../../codexturn.ts';
import {
  buildReasoningItem,
  extractToolResultText,
  settleOpenItems,
  summarizeToolInput,
  type AdapterContext,
  type EngineAdapter,
  type EngineSession,
  type ItemUpdate,
} from '../adapter.ts';

/** Either a raw Codex app-server JSON-RPC message or a CodexTurnEvent (SDK ThreadEvent + delta events). */
export type CodexNativeEvent =
  | CodexTurnEvent
  | { id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code?: number; message?: string } };

/** Count added/removed lines from a unified diff string (app-server fileChange.changes[].diff). */
function diffLineCounts(changes: { diff?: unknown }[]): { added?: number; removed?: number } {
  let added = 0;
  let removed = 0;
  let saw = false;
  for (const c of changes) {
    if (typeof c.diff !== 'string' || !c.diff) continue;
    saw = true;
    for (const line of c.diff.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
    }
  }
  return saw ? { added, removed } : {};
}

function isTurnEvent(e: CodexNativeEvent): e is CodexTurnEvent {
  return typeof (e as { type?: unknown }).type === 'string';
}

export const codexAdapter: EngineAdapter<CodexNativeEvent> = {
  id: 'codex',
  capabilities: {
    streamingText: true,
    liveReasoning: true,
    nativePhase: true,
    exitCodes: true,
    subagents: false,
    compaction: false,
  },

  createSession(ctx: AdapterContext = {}): EngineSession<CodexNativeEvent> {
    const now = ctx.now ?? (() => Date.now());
    const prefix = ctx.idPrefix ?? 'codex';
    let seq = 0;
    const nextId = (kind: string) => `${prefix}-${kind}-${++seq}`;

    const rpcMapper = new AppServerMapper();
    const startedAtById = new Map<string, number>();
    const openItems = new Map<string, ChatItem>();
    const reasoningStarted = new Set<string>();
    let lastAgentText = '';

    const emitUpsert = (out: ItemUpdate[], item: ChatItem) => {
      if (item.status === 'running' || item.status === 'pending') openItems.set(item.id, item);
      else openItems.delete(item.id);
      out.push({ op: 'upsert', id: item.id, item });
    };

    const handleTurnEvent = (e: CodexTurnEvent, out: ItemUpdate[]) => {
      if (e.type === 'agent_message.delta') {
        if (e.item_id && e.delta) out.push({ op: 'delta', id: e.item_id, target: 'assistant_message', delta: e.delta });
        return;
      }
      if (e.type === 'reasoning.delta') {
        if (!e.item_id) return;
        if (!reasoningStarted.has(e.item_id)) {
          const at = startedAtById.get(e.item_id) ?? now();
          startedAtById.set(e.item_id, at);
          reasoningStarted.add(e.item_id);
          emitUpsert(out, buildReasoningItem({ id: e.item_id, at, status: 'running', startedAt: at }));
        }
        if (e.delta) out.push({ op: 'delta', id: e.item_id, target: 'reasoning', delta: e.delta });
        return;
      }
      if (e.type === 'turn.failed' || e.type === 'error') {
        const text = e.type === 'error' ? e.message : e.error.message;
        const item = toItem({ id: nextId('err'), at: now(), kind: 'error', text: text || 'Codex reported an error.' });
        if (item) emitUpsert(out, item);
        return;
      }
      if (e.type !== 'item.started' && e.type !== 'item.updated' && e.type !== 'item.completed') return;

      const item = e.item;
      const done = e.type === 'item.completed';
      const id = item.id || nextId(item.type);
      const startedAt = startedAtById.get(id) ?? now();
      if (!startedAtById.has(id)) startedAtById.set(id, startedAt);
      const endedAt = done ? now() : undefined;

      switch (item.type) {
        case 'agent_message': {
          if (!done || !item.text.trim()) return;
          if (item.text.trim() === lastAgentText.trim()) return;
          lastAgentText = item.text;
          const rawPhase = (item as { phase?: unknown }).phase;
          const phase: Phase | undefined = rawPhase === 'commentary' || rawPhase === 'final_answer' ? rawPhase : undefined;
          const chatItem = toItem({ id, at: startedAt, kind: 'assistant', text: item.text, ...(phase ? { phase } : {}) });
          if (chatItem) emitUpsert(out, chatItem);
          return;
        }

        case 'reasoning': {
          if (!done) {
            if (!reasoningStarted.has(id)) {
              reasoningStarted.add(id);
              emitUpsert(out, buildReasoningItem({ id, at: startedAt, status: 'running', startedAt }));
            }
            return;
          }
          const end = endedAt ?? now();
          const durationMs = Math.max(0, end - startedAt);
          if (!item.text.trim() && !reasoningStarted.has(id)) return;
          reasoningStarted.add(id);
          emitUpsert(out, buildReasoningItem({ id, at: startedAt, status: 'completed', startedAt, endedAt: end, durationMs, text: item.text }));
          return;
        }

        case 'command_execution': {
          const failed = done && (item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0));
          const status: ItemStatus = failed ? 'failed' : (engineStatus(item.status) ?? (done ? 'completed' : 'running'));
          const chatItem = toItem({
            id,
            at: startedAt,
            ...(endedAt !== undefined ? { endedAt } : {}),
            kind: 'tool',
            name: 'Bash',
            summary: item.command.split('\n')[0].slice(0, 160),
            input: JSON.stringify({ command: item.command }, null, 2).slice(0, 4000),
            // The kept tail never starts on the second half of an emoji.
            ...(done ? { result: item.aggregated_output.slice(-4000).replace(/^[\uDC00-\uDFFF]/, ''), isError: failed } : {}),
            status,
            ...(typeof item.exit_code === 'number' ? { exitCode: item.exit_code } : {}),
          });
          if (chatItem) emitUpsert(out, chatItem);
          return;
        }

        case 'file_change': {
          const failed = item.status === 'failed';
          const status: ItemStatus = failed ? 'failed' : done ? 'completed' : 'running';
          const stats = diffLineCounts(item.changes as { diff?: unknown }[]);
          const chatItem = toItem({
            id,
            at: startedAt,
            ...(endedAt !== undefined ? { endedAt } : {}),
            kind: 'tool',
            name: 'Edit',
            summary: item.changes.map((c) => `${c.kind} ${c.path}`).join(', ').slice(0, 160),
            input: JSON.stringify(item.changes, null, 2).slice(0, 4000),
            file: item.changes[0]?.path,
            ...stats,
            isError: failed,
            status,
          });
          if (chatItem) emitUpsert(out, chatItem);
          return;
        }

        case 'mcp_tool_call': {
          if (item.server === 'taskdesk') return;
          const input = (item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments) ? item.arguments : {}) as Record<string, unknown>;
          const failed = item.status === 'failed';
          const status: ItemStatus = engineStatus(item.status) ?? (done ? (failed ? 'failed' : 'completed') : 'running');
          const chatItem = toItem({
            id,
            at: startedAt,
            ...(endedAt !== undefined ? { endedAt } : {}),
            kind: 'tool',
            name: `mcp__${item.server}__${item.tool}`,
            summary: summarizeToolInput(item.tool, input),
            input: JSON.stringify(input, null, 2).slice(0, 4000),
            ...(done ? { result: item.error?.message ?? clip(extractToolResultText(item.result?.content), 4000), isError: failed } : {}),
            status,
          });
          if (chatItem) emitUpsert(out, chatItem);
          return;
        }

        case 'web_search': {
          const chatItem = toItem({
            id,
            at: startedAt,
            ...(endedAt !== undefined ? { endedAt } : {}),
            kind: 'tool',
            name: 'WebSearch',
            summary: item.query.slice(0, 160),
            input: JSON.stringify({ query: item.query }),
            status: done ? 'completed' : 'running',
          });
          if (chatItem) emitUpsert(out, chatItem);
          return;
        }

        case 'todo_list': {
          const chatItem = toItem({
            id,
            at: startedAt,
            ...(endedAt !== undefined ? { endedAt } : {}),
            kind: 'tool',
            name: 'TodoWrite',
            summary: `${item.items.filter((t) => t.completed).length}/${item.items.length} done`,
            input: JSON.stringify({ todos: item.items.map((t) => ({ content: t.text, status: t.completed ? 'completed' : 'pending' })) }, null, 2).slice(0, 20000),
            status: done ? 'completed' : 'running',
          });
          if (chatItem) emitUpsert(out, chatItem);
          return;
        }

        case 'error': {
          // Codex's warning about the hook-trust flag Dreamshift sets: no row (shared/items/hiddenrows.ts).
          if (!done || isOwnFlagNotice(item.message)) return;
          const chatItem = toItem({ id, at: startedAt, kind: 'error', text: clip(item.message, 500) });
          if (chatItem) emitUpsert(out, chatItem);
          return;
        }
      }
    };

    return {
      feed(event: CodexNativeEvent): ItemUpdate[] {
        const out: ItemUpdate[] = [];
        if (!event || typeof event !== 'object') return out;
        if (isTurnEvent(event)) {
          handleTurnEvent(event, out);
          return out;
        }
        // Raw Codex app-server JSON-RPC message: normalize through AppServerMapper first.
        for (const e of rpcMapper.feed(event)) handleTurnEvent(e, out);
        return out;
      },

      finish(outcome: 'completed' | 'interrupted' | 'failed' = 'completed'): ItemUpdate[] {
        const out = settleOpenItems(openItems, outcome, now);
        return out;
      },
    };
  },
};
