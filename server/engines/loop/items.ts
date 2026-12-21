// Pure built-in agent loop (server/agentloop.ts) event mapper: turns LoopEvents into ChatItem updates keyed by stable
// ids. Keeps process/HTTP I/O in server/agentloop.ts and server/runner.ts.
import type { ChatItem, Phase, Tone } from '../../../shared/contracts/chatitem.gen.ts';
import { exitCodeOf, toItem } from '../../../shared/items/chatitem.ts';
import { clip } from '../../../web/imagerefs.ts';
import {
  buildReasoningItem,
  editLineStats,
  settleOpenItems,
  summarizeToolInput,
  type AdapterContext,
  type EngineAdapter,
  type EngineSession,
  type ItemUpdate,
} from '../adapter.ts';

/** Native event union emitted by Dreamshift's built-in agent loop (agentloop.ts). */
export type LoopNativeEvent =
  | { type: 'thought.start'; id?: string }
  | { type: 'thought.delta'; id?: string; delta: string }
  | { type: 'thought'; id?: string; text: string; durationMs?: number }
  | { type: 'text.delta'; id?: string; delta: string }
  | { type: 'text'; id?: string; text: string; phase?: Phase }
  | { type: 'tool.start'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool.end'; id: string; name?: string; input?: Record<string, unknown>; result: { text: string; isError?: boolean; exitCode?: number } }
  | { type: 'compact'; id?: string; before: number; after?: number; trigger: 'manual' | 'auto'; summary?: string }
  | { type: 'status'; id?: string; text: string; labelKey?: string; labelVars?: Record<string, string>; tone?: Tone; icon?: string }
  | { type: 'error'; id?: string; text: string; failure?: string; retry?: boolean };

type TrackedTool = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  summary: string;
  at: number;
  isShell: boolean;
  stats: { file?: string; added?: number; removed?: number };
};

export const loopAdapter: EngineAdapter<LoopNativeEvent> = {
  id: 'loop',
  capabilities: {
    streamingText: true,
    liveReasoning: true,
    nativePhase: false,
    exitCodes: true,
    subagents: false,
    compaction: true,
  },

  createSession(ctx: AdapterContext = {}): EngineSession<LoopNativeEvent> {
    const now = ctx.now ?? (() => Date.now());
    const prefix = ctx.idPrefix ?? 'loop';
    let seq = 0;
    const nextId = (kind: string) => `${prefix}-${kind}-${++seq}`;

    const openTools = new Map<string, TrackedTool>();
    const openItems = new Map<string, ChatItem>();
    let activeThought: { id: string; startedAt: number; text: string } | null = null;
    let activeTextId: string | null = null;

    const emitUpsert = (out: ItemUpdate[], item: ChatItem) => {
      if (item.status === 'running' || item.status === 'pending') openItems.set(item.id, item);
      else openItems.delete(item.id);
      out.push({ op: 'upsert', id: item.id, item });
    };

    return {
      feed(e: LoopNativeEvent): ItemUpdate[] {
        const out: ItemUpdate[] = [];
        if (!e || typeof e !== 'object') return out;

        switch (e.type) {
          case 'thought.start': {
            const id = e.id || nextId('think');
            const startedAt = now();
            activeThought = { id, startedAt, text: '' };
            emitUpsert(out, buildReasoningItem({ id, at: startedAt, status: 'running', startedAt }));
            return out;
          }

          case 'thought.delta': {
            if (!activeThought) {
              const id = e.id || nextId('think');
              const startedAt = now();
              activeThought = { id, startedAt, text: '' };
              emitUpsert(out, buildReasoningItem({ id, at: startedAt, status: 'running', startedAt }));
            }
            if (e.delta) {
              activeThought.text += e.delta;
              out.push({ op: 'delta', id: activeThought.id, target: 'reasoning', delta: e.delta });
            }
            return out;
          }

          case 'thought': {
            const id = e.id || activeThought?.id || nextId('think');
            const startedAt = activeThought?.startedAt ?? now();
            const endedAt = now();
            const durationMs = e.durationMs ?? Math.max(0, endedAt - startedAt);
            const text = e.text?.trim() ? e.text : activeThought?.text ?? '';
            activeThought = null;
            if (!text.trim() && !openItems.has(id)) return out;
            emitUpsert(out, buildReasoningItem({ id, at: startedAt, status: 'completed', startedAt, endedAt, durationMs, text }));
            return out;
          }

          case 'text.delta': {
            activeTextId = e.id || activeTextId || nextId('msg');
            if (e.delta) out.push({ op: 'delta', id: activeTextId, target: 'assistant_message', delta: e.delta });
            return out;
          }

          case 'text': {
            if (!e.text.trim()) {
              activeTextId = null;
              return out;
            }
            const id = e.id || activeTextId || nextId('msg');
            activeTextId = null;
            const item = toItem({ id, at: now(), kind: 'assistant', text: e.text, ...(e.phase ? { phase: e.phase } : {}) });
            if (item) emitUpsert(out, item);
            return out;
          }

          case 'tool.start': {
            if (!e.name || e.name.startsWith('mcp__taskdesk__')) return out;
            const input = e.input ?? {};
            const summary = summarizeToolInput(e.name, input);
            const stats = editLineStats(e.name, input);
            const at = now();
            const tracked: TrackedTool = { id: e.id, name: e.name, input, summary, at, isShell: e.name === 'Bash', stats };
            openTools.set(e.id, tracked);
            const item = toItem({
              id: e.id,
              at,
              kind: 'tool',
              name: e.name,
              summary,
              input: JSON.stringify(input, null, 2).slice(0, e.name === 'TodoWrite' ? 20000 : 4000),
              ...stats,
              status: 'running',
            });
            if (item) emitUpsert(out, item);
            return out;
          }

          case 'tool.end': {
            const tracked = openTools.get(e.id);
            const name = tracked?.name ?? e.name ?? '';
            if (!name || name.startsWith('mcp__taskdesk__')) return out;
            openTools.delete(e.id);
            const input = tracked?.input ?? e.input ?? {};
            const summary = tracked?.summary ?? summarizeToolInput(name, input);
            const stats = tracked?.stats ?? editLineStats(name, input);
            const at = tracked?.at ?? now();
            const endedAt = now();
            const isShell = tracked?.isShell ?? name === 'Bash';
            const resultText = clip(e.result.text, 4000);
            const failed = e.result.isError === true;
            const code = typeof e.result.exitCode === 'number' ? e.result.exitCode : isShell ? exitCodeOf(resultText) : null;
            const item = toItem({
              id: e.id,
              at,
              endedAt,
              kind: 'tool',
              name,
              summary,
              input: JSON.stringify(input, null, 2).slice(0, name === 'TodoWrite' ? 20000 : 4000),
              ...stats,
              result: resultText,
              isError: failed,
              status: failed ? 'failed' : 'completed',
              ...(code !== null ? { exitCode: code } : {}),
            });
            if (item) emitUpsert(out, item);
            return out;
          }

          case 'compact': {
            const id = e.id || nextId('compact');
            const item = toItem({
              id,
              at: now(),
              kind: 'compact',
              before: e.before,
              after: e.after,
              trigger: e.trigger,
              ...(e.summary ? { summary: e.summary } : {}),
            });
            if (item) emitUpsert(out, item);
            return out;
          }

          case 'status': {
            const id = e.id || nextId('status');
            const item = toItem({
              id,
              at: now(),
              kind: 'status',
              text: e.text,
              ...(e.labelKey ? { labelKey: e.labelKey } : {}),
              ...(e.labelVars ? { labelVars: e.labelVars } : {}),
              ...(e.tone ? { tone: e.tone } : {}),
              ...(e.icon ? { icon: e.icon } : {}),
            });
            if (item) emitUpsert(out, item);
            return out;
          }

          case 'error': {
            const id = e.id || nextId('err');
            const item = toItem({
              id,
              at: now(),
              kind: 'error',
              text: e.text,
              ...(e.failure ? { failure: e.failure } : {}),
              ...(e.retry !== undefined ? { retry: e.retry } : {}),
            });
            if (item) emitUpsert(out, item);
            return out;
          }
        }
      },

      finish(outcome: 'completed' | 'interrupted' | 'failed' = 'completed'): ItemUpdate[] {
        const out = settleOpenItems(openItems, outcome, now);
        openTools.clear();
        activeThought = null;
        activeTextId = null;
        return out;
      },
    };
  },
};
