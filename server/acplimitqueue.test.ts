// A turn that ends normally but whose agent says on its last line, with its own mark, that its quota is gone
// (limitNote in server/fallback.ts) is at a limit like any other (settleTurn in runner.ts): a message the person sent
// while it worked waits with the chat and goes along to the next subscription; it never starts a new turn on the
// provider that just ran out. Runs against a fake Cursor agent (ACP) and a fake run-as wrapper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-acp-limitqueue-'));
const data = path.join(dir, 'data');
const log = path.join(dir, 'log');
const work = path.join(dir, 'work');
for (const d of [data, log, work]) fs.mkdirSync(d);
for (const k of ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'CURSOR_API_KEY']) delete process.env[k];
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_PEOPLE_HOME = log;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
process.env.TASKDESK_RELAY = 'off';
process.env.TASKDESK_CRASH_RETRIES = '1';
// Sam's Claude account, the other subscription.
process.env.TASKDESK_ACCOUNT_TEST_TOKEN = 'tok-test-123';
process.env.TASKDESK_ACCOUNT_TEST_EMAIL = 'team@example.com';
process.env.TASKDESK_ACCOUNT_TEST_SHARED = '*';

fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n`, { mode: 0o755 });

const prompts = path.join(log, 'agent.prompts');
const release = path.join(log, 'release');
// Fake Cursor agent: logs every prompt; works until the test lets it go, then names its used-up quota on its last line.
const fakeAgent = path.join(dir, 'fake-agent.mjs');
fs.writeFileSync(
  fakeAgent,
  `import fs from 'node:fs';
import readline from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
  else if (m.method === 'session/new') out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'cursor-1' } });
  else if (m.method === 'session/resume' || m.method === 'session/load') out({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId } });
  else if (m.method === 'session/prompt') {
    fs.appendFileSync(${JSON.stringify(prompts)}, JSON.stringify(m.params.prompt) + '\\n');
    const wait = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(release)})) return;
      clearInterval(wait);
      out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I checked the file.\\nError: Quota exceeded for your plan. Resets in 4h.' } } } });
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }, 20);
  } else if (m.method === 'session/close') out({ jsonrpc: '2.0', id: m.id, result: {} });
  else if (m.id !== undefined && m.method) out({ jsonrpc: '2.0', id: m.id, result: {} });
});
`,
);

// The run-as wrapper: the agent as the fake above; Claude Code fails (the error card) and counts its starts.
fs.writeFileSync(
  path.join(dir, 'taskdesk-as'),
  `#!/bin/bash
L='${log}'
cmd=$1; shift
[ "$cmd" = stop ] && exit 0
user=$1 mode=$2 unit=$3; shift 3
echo "$mode" >> "$L/$unit.starts"
if [ "$mode" = claude ]; then echo "claude fails here on purpose" >&2; exit 1; fi
while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
[ "$1" = -- ] && shift
[ "$mode" = pty ] && exec bash "$@"
exec '${process.execPath}' '${fakeAgent}'
`,
  { mode: 0o755 },
);
process.env.TASKDESK_RUNAS_SUDO = path.join(dir, 'sudo');
process.env.TASKDESK_RUNAS_WRAPPER = path.join(dir, 'taskdesk-as');
process.env.TASKDESK_CLAUDE = path.join(dir, 'taskdesk-as');

const person = { id: 'sam', name: 'Sam', logins: ['sam@example.com'], linuxUser: 'td-sam', admin: true, git: { name: 'Sam', email: 'sam@example.com' }, gateway: { port: 1 }, accountOrder: [], allowAgentWake: 'notify' };
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person] }));
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ name: 'Server' }));
fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([{ id: 'cursor', kind: 'acp', agent: 'cursor', name: 'Cursor', models: [] }]));

const store = await import('./store.ts');
const { send, stop } = await import('./runner.ts');
const { unitForTask } = await import('./runas.ts');

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const SAM = { person: 'sam' };
const prompted = () => (fs.existsSync(prompts) ? fs.readFileSync(prompts, 'utf8') : '');
const claudeStarts = (id: string) => {
  const file = path.join(log, `${unitForTask(id)}.starts`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l === 'claude').length : 0;
};

test('a quota the agent names on its last line holds a message sent meanwhile: it goes along with the chat, not into a new turn on the same provider', async () => {
  // Given: a Cursor turn that still works when the person sends a follow-up
  const t = store.createTask({ prompt: 'p', cwd: work, model: '', provider: 'cursor', owner: 'sam', createdBy: { kind: 'person', person: 'sam' } });
  store.updateTask(t.id, { sessionId: 'cursor-1', sessionProvider: 'cursor' });
  const turn = send(t.id, 'check the file', 'continue', 'person', undefined, SAM);
  await until('the agent works on it', () => prompted().includes('check the file'));
  await send(t.id, 'queued follow-up', 'continue', 'person', undefined, SAM);
  // When: the turn ends normally, with its quota note
  fs.writeFileSync(release, '');
  await turn;
  await until('the chat left Cursor', () => store.getTask(t.id)?.provider !== 'cursor');
  // Then: Cursor never got the follow-up; the move to the next subscription takes it
  assert.ok(!prompted().includes('queued follow-up'), 'Cursor never read the follow-up');
  await until('Claude ran', () => claudeStarts(t.id) === 1 && !store.getTask(t.id)!.busy);
  stop(t.id);
});
