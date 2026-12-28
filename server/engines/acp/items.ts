// Pure ACP event mapper: maps Agent Client Protocol `session/update` notifications from every ACP agent in
// server/acpagents.ts (Kiro, OpenCode, Cursor, Gemini CLI, Copilot, Grok Build, goose, Qwen Code, …) and Google
// Antigravity (`agy`) into ChatItem updates keyed by stable native ids. Reuses `toolEvent` from server/antigravity.ts.
import type { ChatItem, ItemStatus } from '../../../shared/contracts/chatitem.gen.ts';
import { engineStatus, toItem } from '../../../shared/items/chatitem.ts';
import { toolEvent } from '../../antigravity.ts';
import {
  buildReasoningItem,
  settleOpenItems,
  type AdapterContext,
  type EngineAdapter,
  type EngineSession,
  type ItemUpdate,
} from '../adapter.ts';

/** Either a raw ACP `session/update` payload or a full JSON-RPC envelope (`method: 'session/update'`). */
export type AcpNativeEvent =
  | Record<string, unknown>
  | { jsonrpc?: string; method?: string; params?: { update?: Record<string, unknown> }; error?: { message?: string } };

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Unwrap a JSON-RPC `session/update` envelope, or return the payload directly. */
function unwrap(event: AcpNativeEvent): Record<string, unknown> | null {
  if (!event || typeof event !== 'object') return null;
  if ('method' in event) {
    if (event.method === 'session/update') {
      const u = (event.params as { update?: Record<string, unknown> } | undefined)?.update;
      return u && typeof u === 'object' ? u : null;
    }
    return null;
  }
  if ('error' in event && !('sessionUpdate' in event)) {
    const err = event.error as { message?: unknown } | undefined;
    if (err && typeof err.message === 'string') return { sessionUpdate: 'error', message: err.message };
    return null;
  }
  return event as Record<string, unknown>;
}

export const acpAdapter: EngineAdapter<AcpNativeEvent> = {
  id: 'acp',
  capabilities: {
    streamingText: true,
    liveReasoning: true,
    nativePhase: false,
    exitCodes: true,
    subagents: true,
    compaction: false,
  },

  createSession(ctx: AdapterContext = {}): EngineSession<AcpNativeEvent> {
    const now = ctx.now ?? (() => Date.now());
    const prefix = ctx.idPrefix ?? 'acp';
    const mcpServers = ctx.mcpServers ?? ['taskdesk'];
    let seq = 0;
    const nextId = (kind: string) => `${prefix}-${kind}-${++seq}`;

    const calls = new Map<string, Record<string, unknown>>();
    const startedAtById = new Map<string, number>();
    const openItems = new Map<string, ChatItem>();

    let thought: { id: string; text: string; startedAt: number } | null = null;
    let message: { id: string; text: string; startedAt: number } | null = null;

    const emitUpsert = (out: ItemUpdate[], item: ChatItem) => {
      if (item.status === 'running' || item.status === 'pending') openItems.set(item.id, item);
      else openItems.delete(item.id);
      out.push({ op: 'upsert', id: item.id, item });
    };

    const flushThought = (out: ItemUpdate[], endStatus: ItemStatus = 'completed') => {
      if (!thought) return;
      const endedAt = now();
      const durationMs = Math.max(0, endedAt - thought.startedAt);
      const item = buildReasoningItem({
        id: thought.id,
        at: thought.startedAt,
        status: endStatus,
        startedAt: thought.startedAt,
        endedAt,
        durationMs,
        text: thought.text,
      });
      thought = null;
      emitUpsert(out, item);
    };

    const flushMessage = (out: ItemUpdate[]) => {
      if (!message) return;
      const text = message.text.trim();
      const { id, startedAt } = message;
      message = null;
      if (!text) return;
      const item = toItem({ id, at: startedAt, kind: 'assistant', text });
      if (item) emitUpsert(out, item);
    };

    return {
      feed(event: AcpNativeEvent): ItemUpdate[] {
        const out: ItemUpdate[] = [];
        const raw = unwrap(event);
        if (!raw) return out;

        const kind = str(raw.sessionUpdate);
        if (thought && (kind === 'agent_message_chunk' || kind === 'tool_call' || kind === 'tool_call_update' || kind === 'plan' || kind === 'error')) {
          flushThought(out, 'completed');
        }

        switch (kind) {
          case 'agent_thought_chunk': {
            const c = raw.content as { type?: string; text?: string } | undefined;
            if (c?.type !== 'text' || !c.text) return out;
            if (message?.text.trim()) flushMessage(out);
            if (!thought) {
              const id = nextId('think');
              const startedAt = now();
              thought = { id, text: '', startedAt };
              emitUpsert(out, buildReasoningItem({ id, at: startedAt, status: 'running', startedAt }));
            }
            if (thought.text.length < 200_000) thought.text += c.text;
            out.push({ op: 'delta', id: thought.id, target: 'reasoning', delta: c.text });
            return out;
          }

          case 'agent_message_chunk': {
            const c = raw.content as { type?: string; text?: string } | undefined;
            if (c?.type !== 'text' || !c.text) return out;
            if (!message) message = { id: nextId('msg'), text: '', startedAt: now() };
            message.text += c.text;
            out.push({ op: 'delta', id: message.id, target: 'assistant_message', delta: c.text });
            return out;
          }

          case 'tool_call':
          case 'tool_call_update': {
            let u = raw;
            const callId = str(u.toolCallId) || nextId('tool');
            if (calls.has(callId) || str(u.toolCallId)) {
              const merged: Record<string, unknown> = { ...(calls.get(callId) ?? {}) };
              for (const [k, v] of Object.entries(u)) {
                if (v === undefined || v === null) continue;
                const empty = v === '' || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length);
                if (k in merged && (empty || (k === 'kind' && v === 'other'))) continue;
                merged[k] = k === '_meta' && typeof v === 'object' && typeof merged[k] === 'object' ? { ...(merged[k] as object), ...(v as object) } : v;
              }
              u = merged;
              const st = str(u.status);
              if (st === 'completed' || st === 'failed' || st === 'cancelled') calls.delete(callId);
              else calls.set(callId, u);
            }
            const ev = toolEvent(u, mcpServers);
            if (!ev) return out;
            flushMessage(out);
            const startedAt = startedAtById.get(callId) ?? now();
            if (!startedAtById.has(callId)) startedAtById.set(callId, startedAt);
            const rawStatus = str(u.status);
            const status: ItemStatus = ev.status ?? engineStatus(rawStatus) ?? 'running';
            const done = status === 'completed' || status === 'failed' || status === 'cancelled';
            const item = toItem({
              id: callId,
              at: startedAt,
              ...(done ? { endedAt: now() } : {}),
              ...ev,
              status,
            });
            if (item) emitUpsert(out, item);
            return out;
          }

          case 'plan': {
            flushMessage(out);
            const entries = (Array.isArray(raw.entries) ? raw.entries : []) as { content?: string; status?: string }[];
            const todos = entries.map((e) => ({
              content: str(e.content),
              status: e.status === 'completed' ? 'completed' : e.status === 'in_progress' ? 'in_progress' : 'pending',
              activeForm: str(e.content),
            }));
            const id = `${prefix}-plan`;
            const startedAt = startedAtById.get(id) ?? now();
            if (!startedAtById.has(id)) startedAtById.set(id, startedAt);
            const allDone = todos.length > 0 && todos.every((t) => t.status === 'completed');
            const item = toItem({
              id,
              at: startedAt,
              kind: 'tool',
              name: 'TodoWrite',
              summary: `${todos.filter((t) => t.status === 'completed').length}/${todos.length} done`,
              input: JSON.stringify({ todos }, null, 2).slice(0, 20000),
              status: allDone ? 'completed' : 'running',
            });
            if (item) emitUpsert(out, item);
            return out;
          }

          case 'error': {
            flushMessage(out);
            const text = str(raw.message) || str(raw.text) || 'ACP agent reported an error.';
            const item = toItem({ id: nextId('err'), at: now(), kind: 'error', text });
            if (item) emitUpsert(out, item);
            return out;
          }

          default:
            return out;
        }
      },

      finish(outcome: 'completed' | 'interrupted' | 'failed' = 'completed'): ItemUpdate[] {
        const out: ItemUpdate[] = [];
        flushThought(out, outcome === 'completed' ? 'completed' : 'interrupted');
        flushMessage(out);
        out.push(...settleOpenItems(openItems, outcome, now));
        calls.clear();
        return out;
      },
    };
  },
};
