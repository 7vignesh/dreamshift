// A question turn that a restart of the service cut off (#4655), here a "question only" message (mode wait). The
// turn lives in memory (runner.ts Run.before/asked); the task keeps it in Task.questionTurn, so resumeAfterRestart
// resumes it as a question turn: after the answer no orchestrator decides (here it would answer the agent's own
// question "Shall I delete it?" with "Yes, delete it.") and the chat stays "question only".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-waitrestart-'));
const data = path.join(dir, 'data');
const log = path.join(dir, 'log');
const work = path.join(dir, 'work');
for (const d of [data, log, work]) fs.mkdirSync(d);
process.on('exit', () => {
  // The hanging judge of the first service (its process outlives the service in this test).
  for (const f of fs.existsSync(log) ? fs.readdirSync(log) : []) {
    if (!f.endsWith('.pid')) continue;
    try {
      process.kill(Number(fs.readFileSync(path.join(log, f), 'utf8')), 'SIGKILL');
    } catch {}
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n`, { mode: 0o755 });

// Fake Claude Code: a judge unit (td-judge-*) hangs ("hang") or answers the agent once (continue-once); a turn unit
// logs the message it reads and hangs ("hang") or answers with a question of its own.
const fake = path.join(dir, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `import fs from 'node:fs';
import readline from 'node:readline';
const unit = process.env.FAKE_UNIT, L = process.env.FAKE_LOG;
const judge = unit.startsWith('td-judge-');
const turnMode = () => fs.readFileSync(L + '/turn-mode', 'utf8').trim();
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const sid = 's-' + unit;
const result = (text) => ({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1, num_turns: 1, usage: {}, modelUsage: {}, permission_denials: [], uuid: 'r-' + Math.random() });
let started = false;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [], models: [], account: {}, output_style: 'default', available_output_styles: [] } } });
  } else if (m.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
  } else if (m.type === 'user' && started && !judge) {
    // Buffer follow-ups without acknowledging them before the service exits.
    fs.appendFileSync(L + '/' + unit + '.buffered', JSON.stringify(m.message.content) + '\\n');
  } else if (m.type === 'user' && !started) {
    started = true;
    fs.appendFileSync(L + '/' + unit + '.events', (judge ? 'judge' : 'turn') + '\\n');
    out({ type: 'system', subtype: 'init', session_id: sid, mcp_servers: [], tools: [], model: 'x', cwd: process.cwd(), permissionMode: 'bypassPermissions', apiKeySource: 'none', slash_commands: [], output_style: 'default', uuid: 'i-' + unit });
    if (!judge) {
      fs.appendFileSync(L + '/' + unit + '.msgs', JSON.stringify(m.message?.content) + '\\n');
      out({ ...m, session_id: sid, isReplay: true });
      // "hang": the agent is still at work when the service ends.
      if (turnMode() === 'hang') return;
      const reply = 'The old database is 40 GB. Shall I delete it now?';
      out({ type: 'assistant', message: { id: 'm-1', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: reply }], stop_reason: null, usage: {} }, parent_tool_use_id: null, session_id: sid, uuid: 'a-' + Math.random() });
      out(result(reply));
      return;
    }
    const mode = fs.readFileSync(L + '/judge-mode', 'utf8').trim();
    // continue-once: the orchestrator answers the agent's question once, then leaves it to the person.
    const once = L + '/judge-continued';
    const decision = mode === 'continue-once' && !fs.existsSync(once)
      ? (fs.writeFileSync(once, '1'), { action: 'continue', message: 'Yes, delete it.', reason: 'The agent asked whether to go on.' })
      : { action: 'escalate', message: '', reason: 'Sam decides.' };
    if (mode !== 'hang') {
      setTimeout(() => out(result(JSON.stringify(decision))), 50);
      setTimeout(() => process.exit(0), 150);
    }
  }
}).on('close', () => { if (!judge) process.exit(0); });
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
echo $$ > "$L/$unit.pid"
FAKE_UNIT=$unit FAKE_LOG=$L exec '${process.execPath}' '${fake}'
`,
  { mode: 0o755 },
);

// A computer (one person: Claude Code runs as the service's user) or a server with people (the run-as wrapper).
const server = process.env.TASKDESK_MODE === 'server';
// The computer's Claude Code: the orchestrator's one-shot keeps no session, the turn does.
fs.writeFileSync(
  path.join(dir, 'claude'),
  `#!/bin/bash
L='${log}'
case " $* " in *" --no-session-persistence "*) unit=td-judge-$$ ;; *) unit=turn ;; esac
echo $$ > "$L/$unit.pid"
FAKE_UNIT=$unit FAKE_LOG=$L exec '${process.execPath}' '${fake}'
`,
  { mode: 0o755 },
);
const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: true, git: { name, email: `${id}@example.com` }, gateway: { port: 1 }, accountOrder: [], allowAgentWake: 'notify' });
if (server) fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('sam', 'Sam')] }));
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ name: 'Sam' }));

const env: Record<string, string | undefined> = {
  ...process.env,
  TASKDESK_DATA: data,
  HOME: dir,
  TASKDESK_PEOPLE_HOME: log,
  TASKDESK_MODE: server ? 'server' : '',
  TASKDESK_MOBILE: '0',
  TASKDESK_ACCOUNT_USAGE: 'off',
  TASKDESK_ACCOUNT_TEST_TOKEN: 'tok-test-123',
  TASKDESK_ACCOUNT_TEST_EMAIL: 'team@example.com',
  TASKDESK_ACCOUNT_TEST_SHARED: '*',
  TASKDESK_JUDGE_TIMEOUT_MS: '60000',
  TASKDESK_RUNAS_SUDO: path.join(dir, 'sudo'),
  TASKDESK_RUNAS_WRAPPER: path.join(dir, 'taskdesk-as'),
  TASKDESK_CLAUDE: path.join(dir, server ? 'taskdesk-as' : 'claude'),
};
delete env.TASKDESK_SOCKET;
delete env.TASKDESK_ADMIN_SOCKET;

function runChild(code: string) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: process.cwd(), env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 25_000 });
  assert.equal(r.status, 0, `child failed (status=${r.status}, signal=${r.signal}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  return r.stdout.trim().split('\n').at(-1) ?? '';
}

test('a "question only" message whose turn a restart cut off stays question only: no orchestrator after the answer', () => {
  fs.writeFileSync(path.join(log, 'judge-mode'), 'hang');
  fs.writeFileSync(path.join(log, 'turn-mode'), 'hang');
  // Service 1: Sam asks a question only (mode wait) on a chat whose agent is between turns; the agent works on the
  // answer when the service ends.
  const task = runChild(`
    import fs from 'node:fs';
    import path from 'node:path';
    import { until } from './server/testuntil.ts';
    import * as store from './server/store.ts';
    import { send } from './server/runner.ts';
    import { unitForTask } from './server/runas.ts';
    const L = ${JSON.stringify(log)};
    const t = store.createTask({ prompt: 'Clean up the old database', cwd: ${JSON.stringify(work)}, model: 'opus', ...(${server} ? { owner: 'sam', createdBy: { kind: 'person', person: 'sam' } } : {}) });
    store.updateTask(t.id, { status: 'input', busy: false, pending: 'reply', sessionId: 's-before' });
    void send(t.id, 'How big is the old database?', 'wait', 'person', undefined, { person: ${server} ? 'sam' : null });
    const msgs = path.join(L, (${server} ? unitForTask(t.id) : 'turn') + '.msgs');
    await until('the agent works on the answer', () => fs.existsSync(msgs) && store.getTask(t.id)?.busy === true, 8000);
    if (store.getTask(t.id).lastMode !== 'wait') throw new Error('expected a question-only turn: ' + JSON.stringify(store.getTask(t.id)));
    store.flushTasks();
    console.log(t.id);
    process.exit(0);
  `);

  // Service 2: recover() resumes the cut-off turn; the agent answers and asks whether to go on.
  fs.writeFileSync(path.join(log, 'judge-mode'), 'continue-once');
  fs.writeFileSync(path.join(log, 'turn-mode'), 'answer');
  const judgesBefore = fs.readdirSync(log).filter((f) => f.startsWith('td-judge-') && f.endsWith('.events')).length;
  const got = runChild(`
    import { until } from './server/testuntil.ts';
    import * as store from './server/store.ts';
    import { recover, isRunning } from './server/runner.ts';
    const taskId = ${JSON.stringify(task)};
    recover();
    await until('the resumed turn answered and the chat settled', () => store.getEvents(taskId).some((e) => e.kind === 'assistant') && store.getTask(taskId)?.status === 'input' && !isRunning(taskId), 15_000);
    // allow: negative check that no orchestrator turn follows the answer
    await new Promise((r) => setTimeout(r, 800));
    await until('settled', () => store.getTask(taskId)?.status === 'input' && !isRunning(taskId), 15_000);
    const evs = store.getEvents(taskId);
    console.log(JSON.stringify({
      lastMode: store.getTask(taskId).lastMode,
      resumeMode: evs.filter((e) => e.kind === 'user' && e.by === 'system').map((e) => e.mode),
      orchestrator: evs.filter((e) => e.kind === 'user' && e.by === 'orchestrator').map((e) => e.text),
      answers: evs.filter((e) => e.kind === 'assistant').length,
    }));
    process.exit(0);
  `);
  const judges = fs.readdirSync(log).filter((f) => f.startsWith('td-judge-') && f.endsWith('.events')).length - judgesBefore;
  const r = JSON.parse(got) as { lastMode: string; resumeMode: string[]; orchestrator: string[]; answers: number };
  assert.deepEqual(r.orchestrator, [], `after Sam's question only, the orchestrator sent the agent on: ${got}, judges after the restart: ${judges}`);
  assert.equal(judges, 0, `the orchestrator decided after an answer to a question only: ${got}`);
  assert.equal(r.lastMode, 'wait', `the chat is no longer "question only" after the restart: ${got}`);
});

test('an order sent during a question turn, then a restart: the resumed turn is no question turn any more', () => {
  fs.rmSync(path.join(log, 'turn.msgs'), { force: true });
  fs.rmSync(path.join(log, 'judge-continued'), { force: true });
  fs.writeFileSync(path.join(log, 'judge-mode'), 'hang');
  fs.writeFileSync(path.join(log, 'turn-mode'), 'hang');
  const s1 = JSON.parse(runChild(`
    import fs from 'node:fs';
    import path from 'node:path';
    import { until } from './server/testuntil.ts';
    import * as store from './server/store.ts';
    import { send } from './server/runner.ts';
    import { unitForTask } from './server/runas.ts';
    const L = ${JSON.stringify(log)};
    const t = store.createTask({ prompt: 'Order chat', cwd: ${JSON.stringify(work)}, model: 'opus', ...(${server} ? { owner: 'sam', createdBy: { kind: 'person', person: 'sam' } } : {}) });
    store.updateTask(t.id, { status: 'input', busy: false, pending: 'reply', sessionId: 's-before' });
    void send(t.id, 'How big is the old database?', 'wait', 'person', undefined, { person: ${server} ? 'sam' : null });
    const msgs = path.join(L, (${server} ? unitForTask(t.id) : 'turn') + '.msgs');
    await until('the agent works on the answer', () => fs.existsSync(msgs) && store.getTask(t.id)?.busy === true, 8000);
    await send(t.id, 'Delete it and set up the new one.', 'continue', 'person', undefined, { person: ${server} ? 'sam' : null });
    store.flushTasks();
    console.log(JSON.stringify({ id: t.id }));
    process.exit(0);
  `)) as { id: string };
  fs.writeFileSync(path.join(log, 'judge-mode'), 'continue-once');
  fs.writeFileSync(path.join(log, 'turn-mode'), 'answer');
  const got = runChild(`
    import { until } from './server/testuntil.ts';
    import * as store from './server/store.ts';
    import { recover, isRunning } from './server/runner.ts';
    const taskId = ${JSON.stringify(s1.id)};
    recover();
    await until('the resumed turn answered and the chat settled', () => store.getEvents(taskId).some((e) => e.kind === 'assistant') && store.getTask(taskId)?.status === 'input' && !isRunning(taskId), 15_000);
    const t = store.getTask(taskId);
    console.log(JSON.stringify({ lastMode: t.lastMode, orchestrator: store.getEvents(taskId).filter((e) => e.kind === 'user' && e.by === 'orchestrator').length }));
    process.exit(0);
  `);
  const r = JSON.parse(got) as { lastMode: string; orchestrator: number };
  assert.equal(r.lastMode, 'continue', `after the restart the chat is "question only" again: ${got}`);
  assert.equal(r.orchestrator, 1, `no orchestrator decided after the restart: ${got}`);
});

test('an abrupt restart delivers two buffered follow-ups once, in order, and clears Queued (#5971)', () => {
  fs.writeFileSync(path.join(log, 'turn-mode'), 'hang');
  fs.writeFileSync(path.join(log, 'judge-mode'), 'escalate');
  const { id, file } = JSON.parse(runChild(`
    import fs from 'node:fs';
    import { until } from './server/testuntil.ts';
    import * as store from './server/store.ts';
    import { send } from './server/runner.ts';
    import { unitForTask } from './server/runas.ts';
    const person = ${server} ? 'sam' : null;
    const t = store.createTask({ prompt: 'Draft a report', cwd: ${JSON.stringify(work)}, model: 'opus', owner: person });
    store.updateTask(t.id, { status: 'input', pending: 'reply', sessionId: 'report' });
    const file = ${JSON.stringify(log)} + '/' + (person ? unitForTask(t.id) : 'turn');
    const post = (text) => send(t.id, text, 'continue', 'person', undefined, { person });
    void post('Draft a report');
    await until('the opening prompt', () => fs.existsSync(file + '.msgs') && fs.readFileSync(file + '.msgs', 'utf8').includes('Draft a report'));
    await post('Keep the draft');
    await post('Add the appendix');
    await until('both buffered', () => fs.existsSync(file + '.buffered') && /Keep the draft.*Add the appendix/s.test(fs.readFileSync(file + '.buffered', 'utf8')));
    const rows = store.getEvents(t.id).filter(e => e.kind === 'user' && e.queued);
    if (rows.length !== 2 || t.queue.length || t.relay) throw new Error('Expected only two Queued rows');
    store.flushTasks();
    console.log(JSON.stringify({ id: t.id, file }));
    process.exit(0); // No drain or relay snapshot.
  `));
  fs.writeFileSync(path.join(log, 'turn-mode'), 'answer');
  fs.rmSync(file + '.msgs'); // Count all prompts the new service sends.
  const queued = runChild(`
    import { until } from './server/testuntil.ts';
    import * as store from './server/store.ts';
    import { recover, isRunning } from './server/runner.ts';
    const id = ${JSON.stringify(id)};
    recover();
    await until('the resumed turn answered', () => !isRunning(id) && store.getEvents(id).some(e => e.kind === 'assistant'), 15_000);
    console.log(JSON.stringify(store.getEvents(id).filter(e => e.kind === 'user' && e.queued).map(e => e.text)));
    process.exit(0);
  `);
  const resumed = fs.readFileSync(file + '.msgs', 'utf8');
  assert.deepEqual(resumed.match(/Keep the draft|Add the appendix/g), ['Keep the draft', 'Add the appendix']);
  assert.deepEqual(JSON.parse(queued), []);
});
