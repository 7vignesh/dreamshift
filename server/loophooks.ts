// The PreToolUse hooks of a loop session (agentloop.ts `guard`): the checks Claude Code runs before a tool call, for
// the loop's own tool calls. Claude Code runs the command hooks of the person's and the project's settings (the kit's
// no-ai-attribution, pinned-installs, merge-needs-green, private-scan, … from `taskdesk setup`); the loop runs the
// same commands the same way: the call as JSON on stdin, exit 2 (or a JSON "deny"/"block" answer) refuses it with the
// hook's text; "ask"/"defer" refuse it too, since nobody can answer during a loop turn. On top, a Bot's level is
// always checked in process (`levelBlock`, the rule merge-needs-green runs as a hook), so a Bot below level 2 or 3
// never merges or deploys, also without the team profile. And on a server the heavy-job slots wrap a heavy Bash
// command (heavy.ts), as for Claude Code. Tests: agentloop.test.ts, loophooks.test.ts.
import type { HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk';
import { levelBlock } from '../kit/hooks/merge-needs-green.mjs';
import { matches, preToolHooks, runHook, unwrapCallTool, type GuardAnswer, type HookEntry } from '../kit/lib/pretool.mjs';

// The hooks themselves live in the kit (kit/lib/pretool.mjs), so the hook Codex runs (kit/hooks/engine-guard.mjs) reads
// and runs them the same way.
export { matches, preToolHooks, runHook, unwrapCallTool, type GuardAnswer, type HookEntry };

/**
 * The loop's guard for one session: before each tool call, the Bot level, then every matching hook (in order; the
 * first refusal wins, an input a hook changed goes on to the next and is checked against the level again), then
 * `rewrite` (the heavy-job slots). `tool` is the name Claude Code would see (Bash, Edit, mcp__server__tool).
 */
export function loopGuard(o: { cwd: string; env: Record<string, string>; sessionId: string; botLevel?: string; hooks?: HookEntry[]; rewrite?: (tool: string, input: Record<string, unknown>) => Record<string, unknown> | null; signal?: AbortSignal }) {
  const hooks = o.hooks ?? preToolHooks(o.cwd);
  // One call through the Bot level and the matching hooks: why it is refused, or the input that runs (a hook's
  // `updatedInput` goes on to the next hooks and is checked against the level again).
  const check = async (tool: string, input: Record<string, unknown>): Promise<{ block: string } | { input: Record<string, unknown>; changed: boolean }> => {
    const level = levelBlock({ tool_name: tool, tool_input: input, cwd: o.cwd }, o.botLevel ?? '');
    if (level) return { block: `Blocked by taskdesk (merge-needs-green): ${level}` };
    let current = input;
    let changed = false;
    for (const h of hooks) {
      if (!matches(h.matcher, tool)) continue;
      // Stop during an earlier hook: the abort listener of a hook started now would never fire.
      if (o.signal?.aborted) return { block: 'Stopped.' };
      const answer = await runHook(h, { session_id: o.sessionId, cwd: o.cwd, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: current }, o);
      if (answer?.block) return { block: answer.block };
      if (answer?.input) (current = answer.input), (changed = true);
    }
    const after = changed ? levelBlock({ tool_name: tool, tool_input: current, cwd: o.cwd }, o.botLevel ?? '') : null;
    if (after) return { block: `Blocked by taskdesk (merge-needs-green): ${after}` };
    return { input: current, changed };
  };
  return async (tool: string, input: Record<string, unknown>): Promise<GuardAnswer> => {
    const outer = await check(tool, input);
    if ('block' in outer) return { block: outer.block };
    let current = outer.input;
    let changed = outer.changed;
    // `connectors.call_tool` forwards to any connector tool (`enginemcp.ts`): evaluate the unwrapped target tool call
    // too so a Bot cannot bypass `levelBlock` or PreToolUse hooks through the wrapper. A hook's change to the target's
    // input goes back into the wrapper's `arguments`.
    const inner = unwrapCallTool(tool, current);
    if (inner) {
      const r = await check(inner.tool, inner.input);
      if ('block' in r) return { block: r.block };
      if (r.changed) (current = { ...current, arguments: r.input }), (changed = true);
    }
    const next = o.rewrite?.(tool, current);
    return next ? { input: next } : changed ? { input: current } : null;
  };
}

/**
 * A Bot's level for a Claude Code session (runner.ts `sessionHooks`): an SDK PreToolUse hook on every tool that refuses
 * what `levelBlock` refuses, also inside `connectors.call_tool`. Claude Code runs with bypassPermissions, so without it
 * the level held only with the team profile's merge-needs-green hook installed. None without a level (not a Bot).
 */
export function levelHooks(level: string | undefined): HookCallbackMatcher[] {
  if (!level) return [];
  return [{
    hooks: [
      async (h) => {
        const { tool_name: tool, tool_input: raw, cwd } = h as { tool_name?: string; tool_input?: unknown; cwd?: string };
        if (!tool) return {};
        const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        const inner = unwrapCallTool(tool, input);
        const why = levelBlock({ tool_name: tool, tool_input: input, cwd }, level) ?? (inner ? levelBlock({ tool_name: inner.tool, tool_input: inner.input, cwd }, level) : null);
        return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: `Blocked by taskdesk (merge-needs-green): ${why}` } } : {};
      },
    ],
  }];
}
