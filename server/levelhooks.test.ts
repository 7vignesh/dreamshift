// A Bot's level holds in a Claude Code session without the kit's team profile: the session's own SDK PreToolUse hook
// (loophooks.ts `levelHooks`, wired in runner.ts `sessionHooks`) refuses what the level does not allow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-levelhooks-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const { levelHooks } = await import('./loophooks.ts');
const { sessionHooks } = await import('./runner.ts');
const store = await import('./store.ts');

type Matchers = ReturnType<typeof levelHooks>;
const askHooks = async (hooks: Matchers, tool_name: string, tool_input: Record<string, unknown>) => {
  let deny: string | null = null;
  for (const m of hooks) {
    if (m.matcher) continue;
    for (const h of m.hooks) {
      const out = (await h({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '', cwd: '/tmp', tool_name, tool_input, tool_use_id: 't' } as never, 't', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
      if (out.hookSpecificOutput?.permissionDecision === 'deny') deny = out.hookSpecificOutput.permissionDecisionReason ?? 'deny';
    }
  }
  return deny;
};
const ask = (level: string | undefined, tool_name: string, tool_input: Record<string, unknown>) => askHooks(levelHooks(level), tool_name, tool_input);

test('not a Bot: no level hook', () => {
  assert.deepEqual(levelHooks(undefined), []);
  assert.deepEqual(levelHooks(''), []);
});

test('a level-1 Bot: a merge is refused (gh, the GitHub MCP tool, and through connectors.call_tool); other calls pass', async () => {
  assert.match((await ask('1', 'Bash', { command: 'gh pr merge 12 --squash' }))!, /merging needs level 2/);
  assert.match((await ask('1', 'mcp__github__merge_pull_request', { owner: 'o', repo: 'r', pullNumber: 3 }))!, /merging needs level 2/);
  assert.match((await ask('1', 'mcp__connectors__call_tool', { server: 'github', tool: 'merge_pull_request', arguments: { owner: 'o', repo: 'r', pullNumber: 3 } }))!, /merging needs level 2/);
  assert.equal(await ask('1', 'Bash', { command: 'gh pr create --fill' }), null);
  assert.equal(await ask('1', 'Read', { file_path: '/tmp/x' }), null);
});

test('level 2 merges but does not deploy; level 3 does both', async () => {
  assert.equal(await ask('2', 'Bash', { command: 'gh pr merge 12 --squash' }), null);
  assert.match((await ask('2', 'Bash', { command: 'npx wrangler deploy' }))!, /deploying or publishing needs level 3/);
  assert.match((await ask('0', 'Bash', { command: 'vercel --prod' }))!, /needs level 3/);
  assert.equal(await ask('3', 'Bash', { command: 'npx wrangler deploy' }), null);
});

test('a Claude Code session of a level-1 Bot carries the level hook, also away from this server; a plain chat does not', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.updateTask(t.id, { bot: { name: 'Ops', face: '🤖', job: 'j', budget: 0, level: 1, dir: '', since: Date.now(), spends: [] } });
  for (const here of [true, false]) {
    const pre = (sessionHooks(store.getTask(t.id)!, true, here)?.PreToolUse ?? []) as Matchers;
    assert.match((await askHooks(pre, 'Bash', { command: 'gh pr merge 12 --squash' }))!, /merging needs level 2/);
  }
  const plain = store.createTask({ prompt: 'y', cwd: dir, model: 'opus' });
  const pre = (sessionHooks(plain, true, false)?.PreToolUse ?? []) as Matchers;
  assert.equal(await askHooks(pre, 'Bash', { command: 'gh pr merge 12 --squash' }), null);
});
