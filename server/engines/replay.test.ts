// Shared contract replay test suite for all engine adapters (claude, codex, acp, loop).
// Replays every recorded fixture under server/engines/fixtures/<engine>/*.ndjson through its EngineAdapter and verifies
// common invariants: JSON Schema validity against shared/contracts/chatitem.schema.json, stable native/item ids across
// start/update/complete, monotonic ItemStatus transitions, live reasoning without leaking thought text into labels,
// numeric exitCode on failed commands, and clean settlement on interrupted/failed turns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_ITEM_TYPES, type ChatItem, type ItemStatus } from '../../shared/contracts/chatitem.gen.ts';
import { itemProblems } from '../../shared/contracts/validate.ts';
import type { EngineAdapter, ItemUpdate } from './adapter.ts';
import { summarizeToolInput } from './adapter.ts';
import { claudeAdapter } from './claude/items.ts';
import { codexAdapter } from './codex/items.ts';
import { acpAdapter } from './acp/items.ts';
import { loopAdapter } from './loop/items.ts';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(DIR, 'fixtures');

// ---- Contract JSON Schema validator (shared/contracts/validate.ts) ----

function assertValidItem(item: ChatItem, ctx: string) {
  assert.ok(CHAT_ITEM_TYPES.includes(item.type), `${ctx}: unknown type ${item.type}`);
  assert.deepEqual(itemProblems(item), [], `${ctx}: schema`);
  assert.deepEqual(JSON.parse(JSON.stringify(item)), item, `${ctx}: survives JSON round-trip`);
}

// ---- Status transition rules ----

const ALLOWED_NEXT: Record<ItemStatus, ReadonlySet<ItemStatus>> = {
  pending: new Set(['pending', 'running', 'completed', 'failed', 'cancelled', 'interrupted']),
  running: new Set(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  completed: new Set(['completed']),
  failed: new Set(['failed']),
  cancelled: new Set(['cancelled']),
  interrupted: new Set(['interrupted']),
};

type ReplayResult = {
  updates: ItemUpdate[];
  history: Map<string, ChatItem[]>;
  finalItems: Map<string, ChatItem>;
  deltas: { id: string; target: 'assistant_message' | 'reasoning'; delta: string }[];
};

function replayFile(adapter: EngineAdapter<any>, filePath: string, outcome: 'completed' | 'interrupted' | 'failed' = 'completed'): ReplayResult {
  const lines = readFileSync(filePath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  let clock = 1_700_000_000_000;
  const session = adapter.createSession({
    now: () => {
      clock += 250;
      return clock;
    },
    mcpServers: ['taskdesk', 'linear', 'browser'],
  });

  const updates: ItemUpdate[] = [];
  for (const line of lines) {
    const ev = JSON.parse(line);
    updates.push(...session.feed(ev));
  }
  updates.push(...session.finish(outcome));

  const history = new Map<string, ChatItem[]>();
  const finalItems = new Map<string, ChatItem>();
  const deltas: ReplayResult['deltas'] = [];

  for (const u of updates) {
    if (u.op === 'delta') {
      assert.ok(u.id.length > 0, `${filePath}: delta has non-empty id`);
      deltas.push({ id: u.id, target: u.target, delta: u.delta });
      continue;
    }
    assert.equal(u.id, u.item.id, `${filePath}: upsert id matches item.id`);
    assert.ok(u.id.length > 0, `${filePath}: upsert has non-empty id`);
    assertValidItem(u.item, `${path.basename(filePath)}#${u.id}`);

    const prevList = history.get(u.id) ?? [];
    if (prevList.length > 0) {
      const prev = prevList[prevList.length - 1];
      assert.equal(u.item.type, prev.type, `${filePath}#${u.id}: item type stayed ${prev.type}`);
      assert.ok(
        ALLOWED_NEXT[prev.status].has(u.item.status),
        `${filePath}#${u.id}: invalid status transition ${prev.status} -> ${u.item.status}`,
      );
    }
    prevList.push(u.item);
    history.set(u.id, prevList);
    finalItems.set(u.id, u.item);
  }

  return { updates, history, finalItems, deltas };
}

const ADAPTERS: readonly EngineAdapter<any>[] = [claudeAdapter, codexAdapter, acpAdapter, loopAdapter];

// ---- Shared contract tests across all 4 engines ----

for (const adapter of ADAPTERS) {
  const dir = path.join(FIXTURES_DIR, adapter.id);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.ndjson'))
    .sort();

  test(`${adapter.id}: has recorded fixtures and valid capabilities`, () => {
    assert.ok(files.length >= 3, `${adapter.id}: expected at least 3 fixtures`);
    assert.equal(typeof adapter.capabilities.streamingText, 'boolean');
    assert.equal(typeof adapter.capabilities.liveReasoning, 'boolean');
    assert.equal(typeof adapter.capabilities.nativePhase, 'boolean');
    assert.equal(typeof adapter.capabilities.exitCodes, 'boolean');
  });

  test(`${adapter.id}: plain.ndjson streams text and emits a completed assistant_message`, () => {
    const r = replayFile(adapter, path.join(dir, 'plain.ndjson'), 'completed');
    if (adapter.capabilities.streamingText) {
      const textDeltas = r.deltas.filter((d) => d.target === 'assistant_message');
      assert.ok(textDeltas.length >= 2, `${adapter.id}: expected streaming text deltas`);
    }
    const msgs = [...r.finalItems.values()].filter((i) => i.type === 'assistant_message');
    assert.equal(msgs.length, 1, `${adapter.id}: one final assistant_message`);
    assert.equal(msgs[0].status, 'completed');
    assert.ok(msgs[0].text.length > 0);
  });

  test(`${adapter.id}: tools-and-edit.ndjson satisfies reasoning, failed command exitCode, and file_change invariants`, () => {
    const r = replayFile(adapter, path.join(dir, 'tools-and-edit.ndjson'), 'completed');

    // 1. Reasoning: starts as running, completes with same id, never leaks thought text into label/labelKey/vars.
    const reasoningIds = [...r.finalItems.entries()].filter(([, i]) => i.type === 'reasoning').map(([id]) => id);
    assert.equal(reasoningIds.length, 1, `${adapter.id}: expected exactly one reasoning item (no duplicates)`);
    const rHist = r.history.get(reasoningIds[0])!;
    if (adapter.capabilities.liveReasoning) {
      assert.equal(rHist[0].status, 'running', `${adapter.id}: reasoning starts as running`);
    }
    const rFinal = rHist[rHist.length - 1];
    assert.equal(rFinal.type, 'reasoning');
    assert.equal(rFinal.status, 'completed');
    assert.ok(rFinal.text?.includes('SECRET_THOUGHT_TOKEN'), `${adapter.id}: thought text kept in opened view`);
    for (const snap of rHist) {
      assert.ok(!(snap.label ?? '').includes('SECRET_THOUGHT_TOKEN'), `${adapter.id}: label must never leak thought text`);
      assert.ok(!(snap.labelKey ?? '').includes('SECRET_THOUGHT_TOKEN'), `${adapter.id}: labelKey must never leak thought text`);
      for (const v of Object.values(snap.vars ?? {})) {
        assert.ok(!v.includes('SECRET_THOUGHT_TOKEN'), `${adapter.id}: vars must never leak thought text`);
      }
    }

    // 2. Failed command: stable id across running -> failed, carries non-zero integer exitCode.
    const cmds = [...r.finalItems.values()].filter((i) => i.type === 'command');
    assert.ok(cmds.length >= 1, `${adapter.id}: expected at least one command`);
    const failedCmd = cmds.find((c) => c.status === 'failed');
    assert.ok(failedCmd && failedCmd.type === 'command', `${adapter.id}: expected a failed command`);
    const cmdHist = r.history.get(failedCmd.id)!;
    assert.equal(cmdHist[0].status, 'running', `${adapter.id}: command starts as running`);
    assert.equal(cmdHist[cmdHist.length - 1].status, 'failed', `${adapter.id}: command transitions to failed on same id`);
    if (adapter.capabilities.exitCodes) {
      assert.ok(typeof failedCmd.exitCode === 'number' && failedCmd.exitCode !== 0, `${adapter.id}: failed command carries non-zero exitCode`);
    }

    // 3. File edit: stable id across running -> completed, carries path.
    const edits = [...r.finalItems.values()].filter((i) => i.type === 'file_change');
    assert.ok(edits.length >= 1, `${adapter.id}: expected a file_change`);
    assert.equal(edits[0].status, 'completed');
    assert.ok(edits[0].path.length > 0, `${adapter.id}: file_change has path`);
    const editHist = r.history.get(edits[0].id)!;
    assert.equal(editHist[0].status, 'running');
    assert.equal(editHist[editHist.length - 1].status, 'completed');

    // 4. Final answer present.
    const msgs = [...r.finalItems.values()].filter((i) => i.type === 'assistant_message');
    assert.ok(msgs.length >= 1, `${adapter.id}: expected final assistant_message`);
    assert.equal(msgs[msgs.length - 1].status, 'completed');
  });

  test(`${adapter.id}: error-interrupted.ndjson emits error and settles open items to interrupted`, () => {
    const r = replayFile(adapter, path.join(dir, 'error-interrupted.ndjson'), 'failed');
    const errs = [...r.finalItems.values()].filter((i) => i.type === 'error');
    assert.ok(errs.length >= 1, `${adapter.id}: expected an error item`);
    const interrupted = [...r.finalItems.values()].filter((i) => i.status === 'interrupted');
    assert.ok(interrupted.length >= 1, `${adapter.id}: open running item settled to interrupted`);
    for (const item of r.finalItems.values()) {
      assert.notEqual(item.status, 'running', `${adapter.id}: no running items left after finish('failed')`);
    }
  });
}

// ---- Engine-specific contract checks ----

test('claude: native phase (commentary vs final_answer), subagent progress, and compaction summary', () => {
  const r = replayFile(claudeAdapter, path.join(FIXTURES_DIR, 'claude', 'tools-and-edit.ndjson'), 'completed');
  const msgs = [...r.finalItems.values()].filter((i) => i.type === 'assistant_message');
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].phase, 'commentary');
  assert.equal(msgs[1].phase, 'final_answer');

  const sub = [...r.finalItems.values()].find((i) => i.type === 'subagent');
  assert.ok(sub && sub.type === 'subagent');
  assert.equal(sub.id, 'toolu_sub_1');
  assert.equal(sub.status, 'completed');
  assert.equal(sub.result, 'All edge cases verified');

  const cmp = [...r.finalItems.values()].find((i) => i.type === 'compaction');
  assert.ok(cmp && cmp.type === 'compaction');
  assert.equal(cmp.before, 145000);
  assert.equal(cmp.after, 21000);
  assert.equal(cmp.summary, 'Summary of earlier investigation of parser.ts.');
});

test('claude: live SDK envelope events (message_*, status, rate_limit_event, command_lifecycle) replay cleanly', () => {
  const r = replayFile(claudeAdapter, path.join(FIXTURES_DIR, 'claude', 'session-envelope.ndjson'), 'completed');
  const msgs = [...r.finalItems.values()].filter((i) => i.type === 'assistant_message');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, 'Envelope ok.');
});

test('codex exec: the hook-trust warning Dreamshift causes makes no row; other error items stay red', () => {
  const r = replayFile(codexAdapter, path.join(FIXTURES_DIR, 'codex', 'exec-hook-trust.ndjson'), 'completed');
  const errors = [...r.finalItems.values()].filter((i) => i.type === 'error');
  assert.deepEqual(errors.map((e) => (e as { text?: string }).text), ['Model metadata for gpt-x not found.']);
  assert.ok([...r.finalItems.values()].some((i) => i.type === 'assistant_message'));
});

test('codex: app-server phase, mcp_tool_call, web_search, and recorded server/fixtures/codex-appserver sessions', () => {
  const r = replayFile(codexAdapter, path.join(FIXTURES_DIR, 'codex', 'tools-and-edit.ndjson'), 'completed');
  const msg = [...r.finalItems.values()].find((i) => i.type === 'assistant_message');
  assert.ok(msg && msg.type === 'assistant_message');
  assert.equal(msg.phase, 'final_answer');

  const mcp = [...r.finalItems.values()].find((i) => i.type === 'dynamic_tool' && i.server === 'linear');
  assert.ok(mcp && mcp.type === 'dynamic_tool');
  assert.equal(mcp.tool, 'get_issue');
  assert.equal(mcp.status, 'completed');

  const ws = [...r.finalItems.values()].find((i) => i.type === 'web');
  assert.ok(ws && ws.type === 'web');
  assert.equal(ws.status, 'completed');

  // Also replay the real recorded app-server fixtures already in server/fixtures/codex-appserver/
  const realDir = path.join(DIR, '..', 'fixtures', 'codex-appserver');
  for (const f of readdirSync(realDir).filter((n) => n.endsWith('.jsonl'))) {
    const outcome = f.includes('interrupt') ? 'interrupted' : f.includes('signedout') ? 'failed' : 'completed';
    const res = replayFile(codexAdapter, path.join(realDir, f), outcome);
    assert.ok(res.updates.length > 0, `real fixture ${f} emitted updates`);
  }
});

test('acp: plan updates reuse stable id and partial tool_call_update preserves tool metadata', () => {
  const r = replayFile(acpAdapter, path.join(FIXTURES_DIR, 'acp', 'tools-and-edit.ndjson'), 'completed');
  const plans = [...r.finalItems.values()].filter((i) => i.type === 'todo_list');
  assert.equal(plans.length, 1);
  assert.equal(plans[0].status, 'completed');
  const cmd = [...r.finalItems.values()].find((i) => i.type === 'command');
  assert.ok(cmd && cmd.type === 'command');
  assert.equal(cmd.command, 'npm run lint');
  assert.equal(cmd.exitCode, 1);
});

test('acp: live session envelope notifications (available_commands, config, session_info, usage, request_permission) replay cleanly', () => {
  const r = replayFile(acpAdapter, path.join(FIXTURES_DIR, 'acp', 'session-envelope.ndjson'), 'completed');
  const msgs = [...r.finalItems.values()].filter((i) => i.type === 'assistant_message');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, 'ACP envelope ok.');
});

test('codex: app-server session envelope and imageView notifications are ignored cleanly without breaking text', () => {
  const r = replayFile(codexAdapter, path.join(FIXTURES_DIR, 'codex', 'session-envelope.ndjson'), 'completed');
  const msgs = [...r.finalItems.values()].filter((i) => i.type === 'assistant_message');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, 'Codex envelope ok.');
  assert.equal(r.finalItems.size, 1);
});

test('loop: compaction, error failure/retry, and [exit code N] fallback', () => {
  const r = replayFile(loopAdapter, path.join(FIXTURES_DIR, 'loop', 'tools-and-edit.ndjson'), 'completed');
  const cmp = [...r.finalItems.values()].find((i) => i.type === 'compaction');
  assert.ok(cmp && cmp.type === 'compaction');
  assert.equal(cmp.before, 92000);
  assert.equal(cmp.after, 18000);

  const errRes = replayFile(loopAdapter, path.join(FIXTURES_DIR, 'loop', 'error-interrupted.ndjson'), 'failed');
  const err = [...errRes.finalItems.values()].find((i) => i.type === 'error');
  assert.ok(err && err.type === 'error');
  assert.equal(err.failure, 'limit');
  assert.equal(err.retry, true);

  // Fallback parsing of [exit code N] when result.exitCode is omitted.
  const sess = loopAdapter.createSession({ now: () => 1000 });
  sess.feed({ type: 'tool.start', id: 'b1', name: 'Bash', input: { command: 'exit 7' } });
  const end = sess.feed({ type: 'tool.end', id: 'b1', result: { text: 'boom\n[exit code 7]', isError: true } });
  assert.equal(end.length, 1);
  assert.equal(end[0].op, 'upsert');
  if (end[0].op === 'upsert' && end[0].item.type === 'command') {
    assert.equal(end[0].item.status, 'failed');
    assert.equal(end[0].item.exitCode, 7);
  } else {
    assert.fail('expected failed command item');
  }
});

test('summarizeToolInput keeps a long tool summary whole at 160 characters', () => {
  const text = `${'a'.repeat(159)}\u{1F600}tail`;
  assert.equal(summarizeToolInput('Bash', { description: text }), 'a'.repeat(159));
  assert.equal(summarizeToolInput('Read', { file_path: text }), 'a'.repeat(159));
  assert.equal(summarizeToolInput('Grep', { pattern: text }), 'a'.repeat(159));
  assert.equal(summarizeToolInput('WebFetch', { url: text }), 'a'.repeat(159));
  assert.equal(summarizeToolInput('WebSearch', { query: text }), 'a'.repeat(159));
  assert.equal(summarizeToolInput('Custom', { note: text }), 'a'.repeat(159));
});
