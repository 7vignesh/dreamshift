// The Compact button (⇧C) and Claude Code's /compact in a task: the boundary and the summary the session writes
// become one row in the chat, the panel's "used" number comes from the API's usage (and from the summary after a
// compaction), and the task goes back to where it was, without the orchestrator: a compaction is not a turn to judge.
// Runs against a fake sudo, a fake run-as wrapper and a fake Claude Code speaking the SDK's stream-json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until as pollUntil } from './testuntil.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-compact-'));
const data = path.join(dir, 'data');
const log = path.join(dir, 'log');
const work = path.join(dir, 'work');
for (const d of [data, log, work]) fs.mkdirSync(d);
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_PEOPLE_HOME = log;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
process.env.TASKDESK_ACCOUNT_TEST_TOKEN = 'tok-test-123';
process.env.TASKDESK_ACCOUNT_TEST_EMAIL = 'team@example.com';
process.env.TASKDESK_ACCOUNT_TEST_SHARED = '*';
process.env.TASKDESK_JUDGE_TIMEOUT_MS = '1500';
fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n`, { mode: 0o755 });

// Fake Claude Code: a turn answers with usage (the size of what the request sent) and, in the compact unit only,
// writes a compaction boundary with its summary. The orchestrator's unit (td-judge-…) writes "judge": it must not
// run for a manual compaction.
const fake = path.join(dir, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `import fs from 'node:fs';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
const unit = process.env.FAKE_UNIT, L = process.env.FAKE_LOG;
const judge = unit.startsWith('td-judge-');
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const h = createHash('sha256').update(unit).digest('hex');
const sid = [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16), '8' + h.slice(17, 20), h.slice(20, 32)].join('-');
const SUMMARY = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';
let started = false;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    return;
  }
  if (m.type !== 'user' || started) return;
  started = true;
  fs.appendFileSync(L + '/' + unit + '.events', (judge ? 'judge' : 'turn') + '\\n');
  out({ type: 'system', subtype: 'init', session_id: sid, mcp_servers: [], tools: [], model: 'x', cwd: process.cwd(), permissionMode: 'bypassPermissions', apiKeySource: 'none', slash_commands: [], output_style: 'default', uuid: 'i-' + unit });
  if (judge) return; // the orchestrator only notes that it ran
  out({ ...m, session_id: sid, isReplay: true });
  // The last request's usage (the panel's "used"): the compaction turn itself says nothing (like the real /compact).
  out({ type: 'assistant', message: { id: 'm1', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: '' }], stop_reason: null, usage: { input_tokens: 300, cache_read_input_tokens: 120000, cache_creation_input_tokens: 0, output_tokens: 20 } }, parent_tool_use_id: null, session_id: sid, uuid: 'a1' });
  // Too little to compact: Claude Code answers in text and writes no boundary.
  if (fs.existsSync(L + '/noboundary')) {
    out({ type: 'result', subtype: 'success', is_error: false, result: 'Not enough messages to compact.', session_id: sid, total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1, num_turns: 1, usage: {}, modelUsage: {}, permission_denials: [], uuid: 'r0' });
    process.exit(0);
  }
  out({ type: 'system', subtype: 'compact_boundary', session_id: sid, uuid: 'b1', compact_metadata: { trigger: 'manual', pre_tokens: 120300, post_tokens: 3400, duration_ms: 900 } });
  // What the real Claude Code does: the summary goes into the session transcript (the row is marked transcript-only,
  // the SDK never streams it). The stream message below is only what some versions send: both ways must work.
  const noSummary = fs.existsSync(L + '/nosummary');
  if (!noSummary) {
    const dir = process.env.HOME + '/.claude/projects/-work';
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(dir + '/' + sid + '.jsonl', JSON.stringify({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: [{ type: 'text', text: SUMMARY }] } }) + '\\n');
    if (fs.existsSync(L + '/streamsummary')) out({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: SUMMARY }] }, parent_tool_use_id: null, session_id: sid, uuid: 'u9' });
  }
  out({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<local-command-stdout>Compacted </local-command-stdout>' }] }, parent_tool_use_id: null, session_id: sid, uuid: 'u10' });
  out({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: sid, total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1, num_turns: 1, usage: {}, modelUsage: {}, permission_denials: [], uuid: 'r1' });
  process.exit(0);
});
setInterval(() => {}, 1 << 30);
`,
);
fs.writeFileSync(
  path.join(dir, 'taskdesk-as'),
  `#!/bin/bash
L='${log}'
cmd=$1; shift
if [ "$cmd" = stop ]; then
  echo "$1" >> "$L/stop"
  [ -f "$L/$1.pid" ] && kill -TERM "$(cat "$L/$1.pid")" 2>/dev/null
  exit 0
fi
user=$1 mode=$2 unit=$3; shift 3
n=0
while [ $# -gt 0 ] && [ "$1" != -- ]; do [ "$1" = --secrets ] && n=$2; shift; done
for ((i = 0; i < n; i++)); do IFS= read -r line; done
[ "$1" = -- ] && shift
# The real wrapper sets HOME for the child (systemd-run -E HOME=…); sudo's environment has none.
export HOME='${dir}'
# A read the runner does as the person (the compaction summary from the session file): a plain shell command.
if [ "$1" = -c ] || [ "$1" = bash ]; then exec /bin/bash "$@"; fi
echo $$ > "$L/$unit.pid"
FAKE_UNIT=$unit FAKE_LOG=$L exec '${process.execPath}' '${fake}'
`,
  { mode: 0o755 },
);
process.env.TASKDESK_RUNAS_SUDO = path.join(dir, 'sudo');
process.env.TASKDESK_RUNAS_WRAPPER = path.join(dir, 'taskdesk-as');
process.env.TASKDESK_CLAUDE = path.join(dir, 'taskdesk-as');

const person = { id: 'sam', name: 'Sam', logins: ['sam@example.com'], linuxUser: 'td-sam', admin: true, git: { name: 'sam', email: 'sam@example.com' }, gateway: { port: 1 }, accountOrder: [], allowAgentWake: 'notify' };
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person] }));
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ name: 'Server' }));

const store = await import('./store.ts');
const { send, isRunning } = await import('./runner.ts');
const { unitForTask } = await import('./runas.ts');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = (what: string, ok: () => boolean, ms = 10_000) =>
  pollUntil(what, ok, ms, {
    poll: 50,
    detail: () => {
      const dump = store.listTasks().map((t) => [t.id, t.status, t.pending, store.getEvents(t.id).map((e) => e.kind)]);
      return `${JSON.stringify(dump)} ${fs.readdirSync(log)}`;
    },
  });
const ran = (prefix: string) => fs.readdirSync(log).filter((f) => f.startsWith(prefix) && f.endsWith('.events')).length;
const turns = (taskId: string) => {
  const f = path.join(log, `${unitForTask(taskId)}.events`);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter((l) => l === 'turn').length : 0;
};
const newTask = () => store.createTask({ prompt: 'p', cwd: work, model: 'opus', owner: 'sam', createdBy: { kind: 'person', person: 'sam' } });

test('a compaction shows the summary and the sizes; the task goes back where it was, with no orchestrator', async () => {
  const task = newTask();
  // A task that waits for a reply (its own session): the compaction happens where it was.
  store.updateTask(task.id, { status: 'input', pending: 'reply' });
  const judgesBefore = ran('td-judge-');
  fs.writeFileSync(path.join(log, 'streamsummary'), ''); // this one also comes as a stream message
  try {
    await send(task.id, '/compact', 'continue', 'person', undefined, { person: 'sam' });
    await until('the compaction is in the chat', () => store.getEvents(task.id).some((e) => e.kind === 'compact'));
  } finally {
    fs.rmSync(path.join(log, 'streamsummary'), { force: true });
  }

  const ev = store.getEvents(task.id).find((e) => e.kind === 'compact');
  assert.ok(ev?.kind === 'compact', JSON.stringify(ev));
  assert.equal(ev.trigger, 'manual');
  assert.equal(ev.before, 120300, 'the size before the compaction (from the boundary)');
  assert.equal(ev.after, 3400);
  assert.match(ev.summary ?? '', /^This session is being continued/);
  // The command itself is the person's message in the chat, like in Claude Code.
  const cmd = store.getEvents(task.id).find((e) => e.kind === 'user');
  assert.ok(cmd?.kind === 'user' && cmd.text === '/compact');

  const t = store.getTask(task.id)!;
  assert.equal(t.contextUsed, 3400, 'the panel shows the size after the compaction');
  assert.ok((t.contextUsedAt ?? 0) > 0);
  assert.equal(t.status, 'input');
  assert.equal(t.pending, 'reply', 'back where it was: the compaction is no turn to judge');
  assert.equal(isRunning(task.id), false);
  assert.equal(turns(task.id), 1);
  assert.deepEqual(store.getEvents(task.id).filter((e) => e.kind === 'ask'), [], 'no question card');
  await wait(200);
  assert.equal(ran('td-judge-'), judgesBefore, 'the orchestrator did not run');
});

test('the summary comes from the session transcript (the stream never carries it)', async () => {
  const task = newTask();
  store.updateTask(task.id, { status: 'input', pending: 'reply' });
  // No stream message (the fake sends one only with the "streamsummary" marker): the runner reads the session file.
  await send(task.id, '/compact', 'continue', 'person', undefined, { person: 'sam' });
  await until('the compaction is in the chat', () => store.getEvents(task.id).some((e) => e.kind === 'compact'));
  await until('the summary is in the row', () => {
    const ev = store.getEvents(task.id).find((e) => e.kind === 'compact');
    return !!ev && ev.kind === 'compact' && !!ev.summary;
  });
  const ev = store.getEvents(task.id).find((e) => e.kind === 'compact');
  assert.ok(ev?.kind === 'compact', JSON.stringify(ev));
  assert.match(ev.summary ?? '', /^This session is being continued/);
  assert.equal(store.getEvents(task.id).filter((e) => e.kind === 'compact').length, 1, 'one row, patched');
});

test('a row without a summary in the transcript keeps the sizes alone', async () => {
  const task = newTask();
  store.updateTask(task.id, { status: 'input', pending: 'reply' });
  fs.writeFileSync(path.join(log, 'nosummary'), '');
  try {
    await send(task.id, '/compact', 'continue', 'person', undefined, { person: 'sam' });
    await until('the compaction is in the chat', () => store.getEvents(task.id).some((e) => e.kind === 'compact'));
    await wait(400); // the summary, if one came, would be patched into the same row
  } finally {
    fs.rmSync(path.join(log, 'nosummary'), { force: true });
  }
  const rows = store.getEvents(task.id).filter((e) => e.kind === 'compact');
  assert.equal(rows.length, 1, 'one row, not one per message that follows');
  const ev = rows[0];
  assert.ok(ev?.kind === 'compact', JSON.stringify(ev));
  assert.equal(ev.before, 120300);
  assert.equal(ev.after, 3400);
  assert.equal(ev.trigger, 'manual');
  assert.equal(ev.summary, undefined, 'no summary in the row');
  assert.equal(store.getTask(task.id)!.contextUsed, 3400);
});

test('the API usage of the last request is the "used" number while the session works', async () => {
  const task = newTask();
  await send(task.id, 'work', 'continue', 'person', undefined, { person: 'sam' });
  // The first turn's usage (300 + 120000 + 0) is written before the compaction's smaller number.
  await until('the compaction is in the chat', () => store.getEvents(task.id).some((e) => e.kind === 'compact'));
  const t = store.getTask(task.id)!;
  assert.equal(t.contextUsed, 3400);
});

test('a /compact that writes no compaction ends with the one error', async () => {
  const task = newTask();
  store.updateTask(task.id, { status: 'input', pending: 'reply' });
  fs.writeFileSync(path.join(log, 'noboundary'), '');
  try {
    await send(task.id, '/compact', 'continue', 'person', undefined, { person: 'sam' });
    await until('the error is in the chat', () => store.getEvents(task.id).some((e) => e.kind === 'error'));
  } finally {
    fs.rmSync(path.join(log, 'noboundary'), { force: true });
  }
  const err = store.getEvents(task.id).find((e) => e.kind === 'error');
  assert.ok(err?.kind === 'error' && / could not compact this conversation\.$/.test(err.text), JSON.stringify(err));
  assert.equal(store.getEvents(task.id).filter((e) => e.kind === 'compact').length, 0);
});
