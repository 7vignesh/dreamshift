// The phones' item-only chat page (`?item=1`, phoneitems.ts): every kind of row goes once, as its item plus what the
// item does not carry, and an app that fills the older fields from the item (iOS ItemFields.swift, Android
// ItemFields.kt; `fill` below is the same rule) gets exactly the rows of the older shape. Builds without the flag keep
// the older shape. shared/items/itemonly.cases.json holds both shapes of each row for the phone apps' tests; this test
// fails when it is stale (`TASKDESK_WRITE_CASES=1 node --test server/phoneitems.test.ts` writes it again).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-itemonly-'));
process.env.TASKDESK_DATA = dir;
const { slimEvents, mobileHandler, mobileToken } = await import('./mobile.ts');
const { itemOnlyEvents, SAME } = await import('./phoneitems.ts');
const store = await import('./store.ts');
type ChatEvent = import('./store.ts').ChatEvent;
type Wire = Record<string, unknown> & { item?: Record<string, unknown> };
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

const CASES = path.join(import.meta.dirname, '../shared/items/itemonly.cases.json');
const json = (x: unknown) => JSON.stringify(x);
const big = (s: string, n: number) => Array.from({ length: n }, (_, i) => `${s} ${i}`).join('\n');

/** One stored event of each kind of row the phones draw (name → event). */
const corpus: [string, Record<string, unknown>][] = [
  ['a shell command with its output and exit code', { kind: 'tool', name: 'Bash', summary: 'pnpm test', input: json({ command: 'pnpm test', description: 'Run the tests' }), result: `Exit code 1\n${big('fail', 250)}`, isError: true, exitCode: 1 }],
  ['a shell command still running', { kind: 'tool', name: 'Bash', summary: 'sleep 5', input: json({ command: 'sleep 5', timeout: 10000 }) }],
  ['a file read', { kind: 'tool', name: 'Read', summary: 'web/App.tsx', input: json({ file_path: '/home/td-alice/web/App.tsx', limit: 40 }), result: '1\timport x\n2\t' }],
  ['an edit with its lines', { kind: 'tool', name: 'Edit', summary: 'web/App.tsx', input: json({ file_path: '/home/td-alice/web/App.tsx', old_string: 'a', new_string: 'b\nc' }), result: 'ok', added: 2, removed: 1, file: '/home/td-alice/web/App.tsx' }],
  ['a new file', { kind: 'tool', name: 'Write', summary: 'notes.md', input: json({ file_path: '/home/td-alice/notes.md', content: '# Notes\n' }), result: 'File created', added: 1 }],
  ['a search with its output', { kind: 'tool', name: 'Grep', summary: 'TODO', input: json({ pattern: 'TODO', path: 'web' }), result: 'web/a.ts:1: TODO' }],
  ['a web fetch', { kind: 'tool', name: 'WebFetch', summary: 'example.com', input: json({ url: 'https://example.com', prompt: 'title?' }), result: 'Example Domain' }],
  ['a browser step', { kind: 'tool', name: 'mcp__browser__navigate_page', summary: '', input: json({ url: 'https://example.com' }), result: 'ok' }],
  ['a computer step', { kind: 'tool', name: 'mcp__cua__click', summary: '', input: json({ app: 'Finder', x: 3, y: 4 }), result: 'clicked' }],
  ['an integration tool with a command argument', { kind: 'tool', name: 'mcp__runner__exec', summary: '', input: json({ command: 'ls -la', cwd: '/tmp' }), result: 'total 0' }],
  ['a subagent that runs', { kind: 'tool', name: 'Task', summary: 'Review', input: json({ description: 'Review the diff', prompt: 'Look at it', subagent_type: 'general-purpose' }), sub: { status: 'running', toolUses: 3, tokens: 1200, startedAt: 1_700_000_000_100, summary: 'Reading files' } }],
  ['a step list update', { kind: 'tool', name: 'TodoWrite', summary: '', input: json({ todos: [{ content: 'Write tests', status: 'in_progress', activeForm: 'Writing tests' }] }), result: 'Todos updated' }],
  ['a thought', { kind: 'tool', name: 'Thinking', summary: '', input: json({ ms: 1200 }), result: big('Hmm', 30) }],
  ['a message of the person', { kind: 'user', text: 'Please fix the login', by: 'person', mode: 'continue', uuid: 'u-1', sessionId: 's-1', parentUuid: null }],
  ['a wake-up of a Bot', { kind: 'user', text: `[Dreamshift: a scheduled run of the Bot]\n${big('Check the pull requests.', 8)}`, by: 'system', mode: 'continue', origin: { kind: 'automation', jobId: 'j1' } }],
  ['an agent message', { kind: 'assistant', text: 'Done: the login works again.', phase: 'final_answer', uuid: 'u-2' }],
  ['a status line', { kind: 'status', text: "You've hit your limit Switch the account or provider (⇧A) to go on.", labelKey: '{text} Switch the account or provider (⇧A) to go on.', labelVars: { text: "You've hit your limit" }, icon: 'warn', tone: 'warn' }],
  ['an error', { kind: 'error', text: 'API Error: 500' }],
  ['an orchestrator note', { kind: 'orchestrator', action: 'continue', text: 'Told the agent to go on', reason: 'It asked whether to go on' }],
  ['an activity with its task', { kind: 'activity', act: 'overlap', text: 'Note from another chat: all green', ref: { id: 't2', title: 'Other chat' }, icon: 'merge', labelKey: 'Note from another chat: {note}', labelVars: { note: 'all green' } }],
  ['a page the agent opened', { kind: 'activity', act: 'page', text: 'Opened example.com', url: 'https://example.com', title: 'Example', where: 'preview' }],
  ['a compaction', { kind: 'compact', before: 367885, after: 38445, trigger: 'auto', labelKey: 'Auto-compacted', icon: 'compact', sizeKey: '{before} → {after} tokens', sizeVars: { before: '368k', after: '38k' }, summary: big('The chat so far', 8) }],
  ['a command the person ran from a card', { kind: 'command', label: 'Run', command: 'pnpm build', exitCode: 0, output: 'built', askId: 'a1', index: 0, approvedBy: 'td-alice' }],
  ['a question card', { kind: 'ask', question: 'Merge it?', context: 'Checks are green.', options: [{ label: 'Merge', reply: 'Merge it' }], links: [], commands: [], answered: true }],
  ['a closed question card', { kind: 'ask', question: 'Still needed?', options: [], links: [], commands: [], closed: 'No longer applies' }],
  ['a done card', { kind: 'done', summary: 'The login works again.', links: [], nextSteps: [{ label: 'Ship it', kind: 'here' }] }],
  ['a decision stack', { kind: 'stack', title: 'PR round', cards: [{ id: 'c1', question: 'Merge PR 1?', options: [{ label: 'Merge' }], rev: 1, state: 'open' }] }],
];

const events = (): ChatEvent[] => corpus.map(([, e], i) => ({ id: `e${i + 1}`, at: 1_700_000_000_000 + i * 1000, ...e }) as unknown as ChatEvent);
// As the phone reads them: through JSON (an undefined field is no field).
const onWire = (x: unknown) => JSON.parse(JSON.stringify(x)) as Wire[];
const old = () => onWire(slimEvents(events()));
const wire = () => onWire(itemOnlyEvents(slimEvents(events(), {}, true)));

const TOOL_FIELDS: [string, (it: Record<string, unknown>) => unknown][] = [
  ['label', (it) => it.label],
  ['labelKey', (it) => it.labelKey],
  ['labelVars', (it) => it.vars],
  ['labelSub', (it) => (it.subs as Record<string, unknown> | undefined)?.sub],
  ['icon', (it) => it.icon],
  ['act', (it) => it.act],
  ['source', (it) => it.source],
  ['kv', (it) => it.args],
  ['cmd', (it) => it.cmd ?? (it.type === 'command' && it.command !== '' ? it.command : undefined)],
  ['result', (it) => (it.type === 'reasoning' ? it.text : it.output)],
  ['added', (it) => (it.type === 'file_change' ? it.added : undefined)],
  ['removed', (it) => (it.type === 'file_change' ? it.removed : undefined)],
];

/** What the phone apps do with a decoded event (ItemFields.swift / ItemFields.kt): each older field the event leaves
 *  out is read from the item; a tool step only when it has no label of its own (the older shape always has one). */
function fill(e: Wire): Wire {
  const it = e.item;
  if (!it) return e;
  const out: Wire = { ...e };
  if (e.kind === 'tool') {
    if (e.label === undefined && e.labelKey === undefined) for (const [k, get] of TOOL_FIELDS) if (out[k] === undefined && get(it) !== undefined) out[k] = get(it);
    return out;
  }
  for (const [ek, ik] of SAME[String(e.kind)] ?? []) {
    const v = it[ik];
    if (out[ek] === undefined && v !== undefined && v !== '') out[ek] = v;
  }
  return out;
}

/** The fields the phone apps read: everything but the item, `args` (a step list's input, loaded on demand now) and the
 *  fields no phone app decodes. */
const phoneFields = (e: Wire) => {
  const { item: _item, args: _args, sessionId: _s, parentUuid: _p, freshSession: _f, origin: _o, ...rest } = e;
  return rest;
};

/** An old stored activity or compaction row without a label of its own: the item has the label the server worked out
 *  (shared/items/activityitem.ts, stepnote.ts, the same rules the apps fall back to), and the app shows that one. */
const GAINED: Record<string, string[]> = { activity: ['icon', 'labelKey', 'labelVars', 'labelSubs', 'whoKey', 'whoVars'], compact: ['labelKey', 'icon', 'sizeKey', 'sizeVars'] };
const withGains = (e: Wire) => {
  const out: Wire = { ...e };
  const pairs = new Map(SAME[String(e.kind)] ?? []);
  for (const k of GAINED[String(e.kind)] ?? []) if (out[k] === undefined && e.item?.[pairs.get(k)!] !== undefined) out[k] = e.item[pairs.get(k)!];
  return out;
};

test('each row filled from its item is the row of the older shape', () => {
  const a = old();
  const b = wire();
  assert.equal(b.length, a.length);
  for (const [i, e] of b.entries()) {
    assert.deepEqual(phoneFields(fill(e)), phoneFields(withGains(a[i])), corpus[i][0]);
    // The older shape needs nothing but an old row's label.
    assert.deepEqual(fill(a[i]), withGains(a[i]), `${corpus[i][0]}: the older shape needs nothing`);
  }
  assert.ok(a.some((e, i) => json(withGains(e)) !== json(e) && b[i]), 'a case of an old row without its label');
});

test('no field goes twice: a tool step keeps only what its item cannot say, a message its text only in the item', () => {
  const rows = wire();
  for (const [i, e] of rows.entries()) {
    if (e.kind === 'tool') {
      for (const k of ['label', 'labelKey', 'labelVars', 'labelSub', 'icon', 'act', 'source', 'kv', 'cmd', 'result', 'args']) assert.equal(e[k], undefined, `${corpus[i][0]}: ${k}`);
    }
    for (const [ek, ik] of SAME[String(e.kind)] ?? []) {
      const v = e.item?.[ik];
      if (v !== undefined && v !== '') assert.notDeepEqual(e[ek], v, `${corpus[i][0]}: ${ek} twice`);
    }
  }
  const bash = rows[0];
  assert.deepEqual(Object.keys(bash).sort(), ['at', 'id', 'isError', 'item', 'kind', 'name', 'summary']);
  assert.equal(bash.item?.command, 'pnpm test');
  assert.equal(bash.item?.exitCode, 1);
  assert.match(String(bash.item?.output), /^Exit code 1/);
  const user = rows.find((e) => e.kind === 'user')!;
  assert.equal(user.text, undefined);
  assert.equal(user.item?.text, 'Please fix the login');
  assert.equal(user.sessionId, undefined);
  assert.equal(user.uuid, 'u-1', 'the phones read uuid (rewind checkpoints)');
  // Smaller than the older shape, by about the tool steps' second copy.
  const size = (x: unknown) => JSON.stringify(x).length;
  assert.ok(size(rows) < size(old()) * 0.8, `${size(rows)} vs ${size(old())}`);
});

test('the case file for the phone apps is current', () => {
  const a = old();
  const b = wire();
  const cases = corpus.map(([name], i) => ({ name, old: a[i], wire: b[i], filled: phoneFields(fill(b[i])) }));
  const text = `${JSON.stringify({ about: 'Both shapes of each kind of chat row on the phones\' events page: `old` without `?item=1`, `wire` with it (server/phoneitems.ts). An app fills the older fields it reads from the item (iOS ItemFields.swift, Android ItemFields.kt): both shapes then read as `filled` (compared without `item` and `args`): the fields of `old`, plus the label of an old activity or compaction row that has none of its own. Written by server/phoneitems.test.ts.', cases }, null, 1)}\n`;
  if (process.env.TASKDESK_WRITE_CASES === '1') fs.writeFileSync(CASES, text);
  assert.equal(fs.readFileSync(CASES, 'utf8'), text, 'run TASKDESK_WRITE_CASES=1 node --test server/phoneitems.test.ts');
});

test('the route: `item=1` answers the item-only shape with its own ETag, pages and folds alike; no flag keeps the older shape', async (t) => {
  const server = http.createServer(mobileHandler(async () => {}, () => {}));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); store.flushTasks(); });
  const task = store.createTask({ prompt: 'p', cwd: dir, model: 'opus' });
  for (let turn = 0; turn < 3; turn++) {
    store.addEvent(task.id, { kind: 'user', text: `turn ${turn}`, by: 'person', mode: 'continue' } as never);
    store.addEvent(task.id, { kind: 'tool', name: 'Bash', summary: 'ls', input: json({ command: `ls ${turn}` }), result: 'a\nb' } as never);
    store.addEvent(task.id, { kind: 'assistant', text: `answer ${turn}` } as never);
  }
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tasks/${task.id}/events`;
  const get = async (q: string, etag?: string) => {
    const r = await fetch(`${base}?${q}`, { headers: { authorization: `Bearer ${mobileToken()}`, ...(etag ? { 'if-none-match': etag } : {}) } });
    const body = r.status === 200 ? await r.json() : undefined;
    return { status: r.status, etag: r.headers.get('etag') ?? undefined, events: (Array.isArray(body) ? body : body?.events) as Wire[] | undefined, body };
  };
  for (const q of ['', 'folded=1', 'limit=4', 'limit=4&folded=1']) {
    const plain = await get(q);
    const only = await get(`${q}${q ? '&' : ''}item=1`);
    assert.notEqual(only.etag, plain.etag, `${q}: the flag is part of the ETag`);
    assert.equal((await get(`${q}${q ? '&' : ''}item=1`, only.etag)).status, 304);
    assert.deepEqual(only.events!.map((e) => e.id), plain.events!.map((e) => e.id), `${q}: the same rows`);
    assert.deepEqual(only.events!.map((e) => phoneFields(fill(e))), plain.events!.map((e) => phoneFields(e)), `${q}: the same rows once filled`);
    if (only.body && !Array.isArray(only.body)) assert.deepEqual([only.body.older, only.body.from], [plain.body.older, plain.body.from]);
    const tool = only.events!.find((e) => e.kind === 'tool');
    if (tool) assert.equal(tool.label, undefined, `${q}: a step goes as its item`);
    const msg = plain.events!.find((e) => e.kind === 'user');
    if (msg) assert.equal(msg.text !== undefined && msg.item?.text === undefined, true, `${q}: without the flag the text stays on the event`);
  }
  // A folded turn opens the same way, and the page before an event too.
  const stub = (await get('folded=1&item=1')).events!.find((e) => e.kind === 'fold')!;
  assert.ok(stub, 'a finished turn folds');
  const steps = await get(`fold=${stub.foldId}&item=1`);
  const stepsOld = await get(`fold=${stub.foldId}`);
  assert.deepEqual(steps.events!.map((e) => phoneFields(fill(e))), stepsOld.events!.map((e) => phoneFields(e)));
  assert.ok(steps.events!.some((e) => e.kind === 'tool' && e.label === undefined));
  const end = await get('limit=3&item=1');
  const before = await get(`limit=3&before=${end.body.from}&item=1`);
  const beforeOld = await get(`limit=3&before=${end.body.from}`);
  assert.deepEqual(before.events!.map((e) => phoneFields(fill(e))), beforeOld.events!.map((e) => phoneFields(e)));
});
