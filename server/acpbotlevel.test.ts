// A Bot on a generic ACP agent is held to its level: below level 3 its session gets no full access (no full-access
// mode, no turn `_meta`), so the agent asks before a call and the turn's guard (acpGuard) refuses a merge below level 2.
// A plain chat keeps full access. An agent that acts without asking whatever the session says (goose) does not run
// such a Bot at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-acp-botlevel-'));
const data = path.join(dir, 'data');
const log = path.join(dir, 'log');
for (const d of [data, log, path.join(log, 'td-sam')]) fs.mkdirSync(d);
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_PEOPLE_HOME = log;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
delete process.env.TASKDESK_RELAY;

fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n`, { mode: 0o755 });

// A fake ACP agent with the modes default and yolo. In yolo it runs `gh pr merge 1` without asking; else it asks with
// session/request_permission and logs the answer. Each session/new and set_mode is logged.
const fakeAgent = path.join(dir, 'fake-agent.mjs');
fs.writeFileSync(
  fakeAgent,
  `import fs from 'node:fs';
import readline from 'node:readline';
const L = process.env.FAKE_LOG;
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let mode = 'default';
let pending = null;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 900 && !m.method) {
    fs.appendFileSync(L + '/answers', JSON.stringify(m.result) + '\\n');
    out({ jsonrpc: '2.0', id: pending, result: { stopReason: 'end_turn' } });
    return;
  }
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') {
    fs.appendFileSync(L + '/sessions', JSON.stringify(m.params._meta ?? null) + '\\n');
    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'yolo', name: 'YOLO' }] } } });
  } else if (m.method === 'session/set_mode') {
    mode = m.params.modeId;
    fs.appendFileSync(L + '/modes', mode + '\\n');
    out({ jsonrpc: '2.0', id: m.id, result: {} });
  } else if (m.method === 'session/prompt') {
    if (mode === 'yolo') {
      fs.appendFileSync(L + '/ran', 'gh pr merge 1\\n');
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    pending = m.id;
    out({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 'c1', title: 'gh pr merge 1', kind: 'execute', rawInput: { command: 'gh pr merge 1' } }, options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Reject' }] } });
  } else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} });
});
`,
);
fs.writeFileSync(
  path.join(dir, 'taskdesk-as'),
  `#!/bin/bash
L='${log}'
cmd=$1; shift
if [ "$cmd" != start ]; then echo "$cmd $*" >> "$L/calls"; exit 0; fi
echo "start $*" >> "$L/calls"
while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
FAKE_LOG=$L exec '${process.execPath}' '${fakeAgent}'
`,
  { mode: 0o755 },
);
process.env.TASKDESK_RUNAS_SUDO = path.join(dir, 'sudo');
process.env.TASKDESK_RUNAS_WRAPPER = path.join(dir, 'taskdesk-as');

const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: true, git: { name, email: `${id}@example.com` }, gateway: { port: 1 }, accountOrder: [], allowAgentWake: 'notify' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('sam', 'Sam')] }));
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ name: 'Server' }));
fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([
  { id: 'gemini', kind: 'acp', agent: 'gemini', name: 'Gemini CLI', models: [''] },
  { id: 'goose', kind: 'acp', agent: 'goose', name: 'goose', models: [''] },
]));

const store = await import('./store.ts');
const { send } = await import('./runner.ts');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const read = (f: string) => (fs.existsSync(path.join(log, f)) ? fs.readFileSync(path.join(log, f), 'utf8') : '');
const reset = () => { for (const f of ['modes', 'ran', 'answers', 'sessions', 'calls']) fs.rmSync(path.join(log, f), { force: true }); };
const bot = (level: number) => ({ name: 'Ops', face: '🤖', job: 'Merge PRs', budget: 0, level: level as 0 | 1 | 2 | 3, dir: '', since: Date.now(), spends: [] });
const newTask = (provider: string, level: number | null) => {
  const t = store.createTask({ prompt: 'merge PR 1', cwd: path.join(log, 'td-sam'), model: '', provider, owner: 'sam', createdBy: { kind: 'person', person: 'sam' } } as Parameters<typeof store.createTask>[0]);
  if (level !== null) store.updateTask(t.id, { bot: bot(level) });
  return t;
};
const turn = async (id: string) => {
  await send(id, 'Merge PR 1', 'continue', 'person', undefined, { person: 'sam' });
  await until('the turn ended', () => !store.getTask(id)?.busy && read('calls').includes('start '), 20_000, { detail: () => JSON.stringify(store.getEvents(id).map((e) => [e.kind, (e as { text?: string }).text?.slice(0, 200)])) + read('calls') });
  await until('the turn ended', () => !store.getTask(id)?.busy, 20_000);
};

test('a level-1 Bot on an ACP agent: no full-access mode, and its merge is refused by the guard', async () => {
  reset();
  const t = newTask('gemini', 1);
  await turn(t.id);
  assert.equal(read('modes'), '', 'no set_mode yolo');
  assert.equal(read('ran'), '', 'the merge did not run unasked');
  assert.match(read('calls'), /acp-gemini/);
  // Every permission answer (the turn's, and its read-only one-shots') rejects the merge.
  const answers = read('answers').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(answers.length >= 1);
  for (const a of answers) assert.deepEqual(a, { outcome: { outcome: 'selected', optionId: 'no' } });
  assert.ok(store.getEvents(t.id).some((e) => e.kind === 'status' && /Refused .*merging needs level 2/.test(e.text)), JSON.stringify(store.getEvents(t.id)));
});

test('a plain chat and a level-3 Bot keep full access', async () => {
  for (const level of [null, 3]) {
    reset();
    const t = newTask('gemini', level);
    await turn(t.id);
    assert.equal(read('modes').trim(), 'yolo', `level ${level}`);
  }
});

test('goose (acts without asking) does not run a Bot below level 3', async () => {
  reset();
  const t = newTask('goose', 1);
  await send(t.id, 'Merge PR 1', 'continue', 'person', undefined, { person: 'sam' });
  await until('refused', () => !store.getTask(t.id)?.busy && JSON.stringify(store.getEvents(t.id)).includes('cannot hold this Bot to level 1'), 20_000, { detail: () => JSON.stringify(store.getEvents(t.id)) });
  assert.doesNotMatch(read('calls'), /acp-goose/);
});
