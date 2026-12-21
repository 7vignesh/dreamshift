// The chat canary's rules (chat-canary-lib.mjs): the catalog check, which card is open, the step checks, when a failure
// is only a used-up plan, the contract check on real events and the report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { inflateSync } from 'node:zlib';
import {
  agentText,
  capacityReason,
  catalogProblems,
  contractProblems,
  eventSignature,
  expectProblems,
  fill,
  fixtureFiles,
  gateDecision,
  lastDone,
  messageWith,
  nextEngine,
  noCapacity,
  openAsk,
  openStack,
  parseEngines,
  parseNdjson,
  rawEngineOf,
  report,
  solidPng,
  streamDiff,
  verdict,
} from './chat-canary-lib.mjs';

const catalog = JSON.parse(fs.readFileSync(new URL('./chat-canary.scenarios.json', import.meta.url), 'utf8'));

test('the shipped catalog is valid and covers the core of a chat', () => {
  assert.deepEqual(catalogProblems(catalog), []);
  const ids = catalog.scenarios.map((s) => s.id);
  for (const id of ['text', 'image-in', 'file-in', 'ask-single', 'ask-multi', 'ask-input', 'ask-explain', 'ask-fields', 'ask-commands', 'decisions-stack', 'done-next', 'media-out', 'handover']) assert.ok(ids.includes(id), id);
});

test('a broken catalog says what is wrong', () => {
  assert.deepEqual(catalogProblems({}), ['no scenarios']);
  const p = catalogProblems({
    scenarios: [
      { id: 'A b', title: '', steps: [{ pick: 'x' }] },
      { id: 'x', title: 'X', steps: [{ send: 'hi', attach: ['nope.png'] }, { expect: { says: ['a'], wat: 1 } }, { frobnicate: 1 }] },
      { id: 'x', title: 'X again', steps: [{ send: 'hi', note: 'n' }] },
    ],
  });
  const has = (re) => assert.ok(p.some((l) => re.test(l)), `${re} in ${p.join(' | ')}`);
  has(/A b: id must be/);
  has(/A b: no title/);
  has(/A b: the first step must be a send/);
  has(/pick needs an expect after it/);
  has(/no fixture nope\.png/);
  has(/expect takes no wat/);
  has(/unknown step/);
  has(/scenario x: id used twice/);
  has(/send takes no note/);
});

const ask = (id, extra = {}) => ({ id, kind: 'ask', question: 'Q?', options: [{ label: 'A' }, { label: 'B' }], links: [], commands: [], ...extra });
const user = (id, extra = {}) => ({ id, kind: 'user', text: 'hi', by: 'person', mode: 'continue', ...extra });
const done = (id, extra = {}) => ({ id, kind: 'done', summary: 'All done', links: [], ...extra });

test('the open card: the apps rule; a question on the card keeps it open, an answer or a newer message closes it', () => {
  assert.equal(openAsk([user('u'), ask('a')])?.id, 'a');
  assert.equal(openAsk([ask('a'), user('q', { cardQ: { card: 'a', q: 'q1' } })])?.id, 'a', 'a question on the card');
  assert.equal(openAsk([ask('a', { answered: true })]), null);
  assert.equal(openAsk([ask('a', { closed: 'Replaced by a newer card.' })]), null);
  assert.equal(openAsk([ask('a', { deciding: true })]), null, 'still with the orchestrator');
  assert.equal(openAsk([ask('a', { proposal: { kind: 'merge' } })]), null, 'a merge card is not the agent’s question');
  assert.equal(openAsk([ask('a', { answered: true }), ask('b')])?.id, 'b');
});

test('the done card counts until the next message, not past a question on a card', () => {
  assert.equal(lastDone([user('u'), done('d')])?.id, 'd');
  assert.equal(lastDone([done('d'), user('u')]), null);
  assert.equal(lastDone([done('d'), user('q', { explain: true })])?.id, 'd');
  assert.equal(lastDone([done('d', { hidden: 'rewound' })]), null);
});

test('what the agent said: text, card questions, summaries and card answers', () => {
  const t = agentText([{ id: '1', kind: 'assistant', text: 'Hello' }, ask('a', { qa: [{ id: 'q', q: '?', at: 1, a: 'It is EXPLAIN-OK' }] }), done('d', { summary: 'Picked Pear' }), user('u', { text: 'NOT-THE-AGENT' })]);
  for (const w of ['Hello', 'Q?', 'EXPLAIN-OK', 'Picked Pear']) assert.ok(t.includes(w), w);
  assert.ok(!t.includes('NOT-THE-AGENT'));
});

test('step checks: cards, words, card answers, errors', () => {
  const evs = [user('u'), { id: 't', kind: 'assistant', text: 'the color is RED' }, done('d', { nextSteps: [{ label: 'Go', kind: 'here' }], media: ['/x.png'] })];
  assert.deepEqual(expectProblems({ done: true, says: ['red'] }, evs), [], 'case-insensitive');
  assert.deepEqual(expectProblems({ done: { nextSteps: 1, media: 1 } }, evs), []);
  assert.deepEqual(expectProblems({ done: { nextSteps: 2 } }, evs), ['the done card has 1 next steps, not 2']);
  assert.deepEqual(expectProblems({ says: ['blue'] }, evs), ['the agent did not say "blue"']);
  assert.deepEqual(expectProblems({ ask: { options: 2 } }, evs), ['no open question card']);
  assert.deepEqual(expectProblems({ done: true }, [ask('a')]), ['no done card']);
  const card = [ask('a', { multi: true, input: { placeholder: 'Code' } })];
  assert.deepEqual(expectProblems({ ask: { options: 2, multi: true, input: true } }, card), []);
  assert.deepEqual(expectProblems({ ask: { options: 3, multi: true } }, [ask('a')]), ['the card has 2 options, not 3', 'the card does not allow several picks']);
  const qa = [ask('a', { qa: [{ id: 'q', q: 'What?', at: 1, a: 'It is EXPLAIN-OK-62.' }] })];
  assert.deepEqual(expectProblems({ answered: ['EXPLAIN-OK-62'] }, [], qa), [], 'an answer on a card that changed in place');
  assert.deepEqual(expectProblems({ answered: ['NOPE'] }, [], qa), ['no card answer with "NOPE"']);
  const fieldsCard = [ask('af', { options: [], fields: [{ label: 'Workspace' }, { label: 'Code', kind: 'code' }] })];
  assert.deepEqual(expectProblems({ ask: { fields: 2 } }, fieldsCard), []);
  assert.deepEqual(expectProblems({ ask: { fields: 3 } }, fieldsCard), ['the card has 2 fields, not 3']);
  const cmdCard = [ask('ac', { options: [], commands: [{ label: 'Echo', command: 'echo ok' }] })];
  assert.deepEqual(expectProblems({ ask: { commands: 1 } }, cmdCard), []);
  assert.deepEqual(expectProblems({ ask: { commands: 2 } }, cmdCard), ['the card has 1 commands, not 2']);
  const stackEv = {
    id: 'st1',
    kind: 'stack',
    title: 'Canary stack',
    cards: [
      { id: 'pr-1', rev: 1, state: 'open', question: 'Merge PR #1?', options: [{ label: 'Merge' }] },
      { id: 'pr-2', rev: 1, state: 'open', question: 'Merge PR #2?', options: [{ label: 'Hold' }] },
    ],
  };
  assert.equal(openStack([stackEv])?.id, 'st1');
  assert.deepEqual(expectProblems({ stack: { cards: 2 } }, [stackEv]), []);
  assert.deepEqual(expectProblems({ stack: { cards: 3 } }, [stackEv]), ['the stack has 2 cards, not 3']);
  assert.deepEqual(expectProblems({ stack: { cards: 2 } }, []), ['no open decision stack']);
  assert.deepEqual(expectProblems({}, [{ id: 'e', kind: 'error', text: 'Claude Code exited 1' }]), ['error: Claude Code exited 1']);
});

test('a canary word must stand on its own in chat and on cards', () => {
  const check = (word, summary) => expectProblems({ says: [word] }, [done('d', { summary })]);
  assert.deepEqual(check('red', 'The square is colored blue.'), ['the agent did not say "red"']);
  assert.deepEqual(check('ORCA-5150', 'ORCA-51500'), ['the agent did not say "ORCA-5150"']);
  assert.deepEqual(check('red', 'Colored **RED**.'), []);
  assert.deepEqual(check('ORCA-5150', 'Remembered: `orca-5150`.'), []);

  const qa = [ask('a', { qa: [{ id: 'q', q: 'What?', at: 1, a: 'EXPLAIN-OK-620' }] })];
  assert.deepEqual(expectProblems({ answered: ['EXPLAIN-OK-62'] }, [], qa), ['no card answer with "EXPLAIN-OK-62"']);
});

test('a used-up plan is a skip, any other failure is red', () => {
  assert.match(capacityReason({ pending: 'limit' }, [], 'claude'), /usage limit/);
  assert.match(capacityReason({ limitNoModel: true }, [], 'claude'), /no model/);
  assert.match(capacityReason({ limitFailed: 'weekly' }, [], 'claude'), /limit: weekly/);
  assert.match(capacityReason({ providerRetryAt: Date.now() + 60_000 }, [], 'codex'), /limited/);
  assert.match(capacityReason({ provider: 'claude' }, [], 'codex'), /moved the chat to claude/);
  assert.equal(capacityReason({ provider: 'codex-3' }, [], 'codex'), null, 'another account of the same provider is fine');
  assert.match(capacityReason({}, [{ id: 'e', kind: 'error', text: "You've hit your usage limit. Resets at 3pm." }], 'codex'), /usage limit/);
  assert.match(capacityReason({}, [{ id: 'e', kind: 'error', text: 'Antigravity: quota reached for this model' }], 'antigravity'), /quota/);
  assert.equal(capacityReason({}, [{ id: 'e', kind: 'error', text: 'TypeError: outcome.shellCalls.add is not a function' }], 'codex'), null);
  assert.equal(capacityReason({}, [{ id: 'e', kind: 'error', text: 'listen on port 4290 failed' }], 'codex'), null, 'a number is not a 429');
});

test('a busy provider does not skip the rest of the canary', () => {
  const reason = (text) => capacityReason({}, [{ id: 'e', kind: 'error', text }], 'claude');
  assert.equal(reason('API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited'), null);
  assert.equal(reason('429 Too Many Requests'), null);
  assert.match(reason("You've hit your session limit · resets 3pm"), /session limit/);
  assert.match(reason('Weekly limit reached'), /Weekly limit/);
  assert.match(reason('Error 429: Individual quota reached. Resets in 4h.'), /quota reached/);
});

test('no capacity before the run: every account used up, or limited until a reset', () => {
  assert.equal(noCapacity({ usage: [{ window: '5h', pct: 34 }, { window: 'week', pct: 80 }] }), null);
  assert.match(noCapacity({ usage: [{ window: 'week', pct: 100 }] }), /100%/);
  assert.equal(noCapacity({ accounts: [{ usage: [{ pct: 100 }] }, { usage: [{ pct: 20 }] }] }), null, 'one account left is enough');
  assert.match(noCapacity({ limitedUntil: Date.now() + 1000 }), /limited/);
  assert.equal(noCapacity(null), null);
});

test('a message with files is the same text the composer sends', () => {
  assert.equal(messageWith('hi', []), 'hi');
  assert.equal(
    messageWith('[image #1] look', [{ path: '/up/red.png' }, { path: '/up/word.txt' }]),
    '[image #1] look\n\nAttached files (open them with the Read tool):\n- /up/red.png (image #1)\n- /up/word.txt',
  );
});

test('engines, the handover target, placeholders', () => {
  assert.deepEqual(parseEngines('claude:sonnet, codex,openrouter:moonshotai/kimi-k2'), [
    { id: 'claude:sonnet', provider: 'claude', model: 'sonnet' },
    { id: 'codex', provider: 'codex', model: '' },
    { id: 'openrouter:moonshotai/kimi-k2', provider: 'openrouter', model: 'moonshotai/kimi-k2' },
  ]);
  const es = parseEngines('claude,codex,antigravity');
  assert.equal(nextEngine(es, 'claude').id, 'codex');
  assert.equal(nextEngine(es, 'claude', (e) => e.id !== 'codex').id, 'antigravity', 'skips unavailable engines');
  assert.equal(nextEngine(es, 'claude', () => false), null);
  assert.equal(nextEngine(es, 'antigravity').id, 'claude', 'the last hands over to the first');
  assert.equal(nextEngine(parseEngines('claude'), 'claude'), null);
  assert.equal(fill('run {run} on {engine} {x}', { run: 7, engine: 'codex' }), 'run 7 on codex {x}');
});

test('the contract check on real events names the row and the field', () => {
  const ok = { id: 'r1', kind: 'assistant', text: 'hi', item: { id: 'r1', type: 'assistant_message', at: 1, status: 'completed', text: 'hi' } };
  assert.deepEqual(contractProblems([ok, user('u')]), []);
  const bad = { id: 'r2', kind: 'assistant', text: 'hi', item: { id: 'r2', type: 'assistant_message', at: 1, status: 'done', text: 'hi' } };
  const p = contractProblems([bad]);
  assert.equal(p.length, 1);
  assert.match(p[0], /^assistant r2: .*status/);
  assert.match(contractProblems([{ id: 'r3', kind: 'x', item: { type: 'nope' } }])[0], /unknown type/);
});

test('the verdict and report: skips are never red', () => {
  const engines = parseEngines('claude,codex');
  const scenarios = [{ id: 'text', title: 'Text' }, { id: 'ask', title: 'Ask' }];
  const results = [
    { engine: 'claude', scenario: 'text', state: 'pass' },
    { engine: 'claude', scenario: 'ask', state: 'pass' },
    { engine: 'codex', scenario: 'text', state: 'skip', why: 'no capacity: every account used 100% of its plan' },
    { engine: 'codex', scenario: 'ask', state: 'skip', why: 'no capacity: every account used 100% of its plan' },
  ];
  assert.deepEqual(verdict(results), { pass: 2, fail: 0, skip: 2, ok: true });
  const md = report({ run: 'r1', commit: 'abc1234', engines, scenarios, results, started: 0, ended: 5000 });
  assert.match(md, /^# Chat canary r1\n\nGreen: 2 passed, 0 failed, 2 skipped\. Commit abc1234/);
  assert.match(md, /\| Text \| ✅ \| ⏭️ \|/);
  assert.match(md, /⏭️ \*\*codex\*\* · text: no capacity/);
  const red = verdict([...results, { engine: 'codex', scenario: 'x', state: 'fail', why: 'no done card' }]);
  assert.equal(red.ok, false);
});

test('the nightly gate skips green runs with no open issue and wakes on red, stale, missing or open issues', () => {
  const now = 1_800_000_000_000;
  const freshGreen = { ended: now - 3600_000, verdict: { ok: true, pass: 20, fail: 0, skip: 0 } };
  assert.equal(gateDecision({ result: freshGreen, now, openIssues: 0 }).run, false);
  assert.equal(gateDecision({ result: freshGreen, now, openIssues: 1 }).run, true);
  assert.equal(gateDecision({ result: { ended: now - 30 * 3600_000, verdict: { ok: true } }, now, openIssues: 0 }).run, true);
  assert.equal(gateDecision({ result: { ended: now - 3600_000, verdict: { ok: false, fail: 2 } }, now, openIssues: 0 }).run, true);
  assert.equal(gateDecision({ result: { ended: now - 3600_000, verdict: { ok: true }, streamDrift: [{ engine: 'codex', unknown: ['item/started:newWidget'] }] }, now, openIssues: 0 }).run, true);
  assert.equal(gateDecision({ result: null, now, openIssues: 0 }).run, true);
});

test('raw stream signatures and fixture drift detect new provider event types', () => {
  assert.equal(rawEngineOf('claude'), 'claude');
  assert.equal(rawEngineOf('codex-9'), 'codex');
  assert.equal(rawEngineOf('antigravity'), 'acp');
  assert.equal(rawEngineOf('openrouter'), 'loop');
  assert.equal(eventSignature('claude', { type: 'system', subtype: 'init' }), 'system:init');
  assert.equal(eventSignature('claude', { type: 'stream_event', event: { type: 'content_block_delta' } }), 'stream_event:content_block_delta');
  assert.equal(eventSignature('codex', { method: 'item/started', params: { item: { type: 'mcpToolCall' } } }), 'item/started:mcpToolCall');
  assert.equal(eventSignature('codex', { id: 1, result: {} }), 'rpc:result');
  assert.equal(eventSignature('acp', { method: 'session/update', params: { update: { sessionUpdate: 'tool_call' } } }), 'sessionUpdate:tool_call');
  assert.equal(eventSignature('acp', { sessionUpdate: 'plan' }), 'sessionUpdate:plan');
  assert.equal(eventSignature('loop', { type: 'tool.start' }), 'tool.start');

  const fixtures = parseNdjson('{"type":"text"}\n{"type":"tool.start"}\nnot json\n');
  const live = parseNdjson('{"type":"text"}\n{"type":"tool.start"}\n{"type":"brand_new_event"}\n{"type":"brand_new_event"}\n');
  const diff = streamDiff('loop', live, fixtures);
  assert.equal(diff.total, 4);
  assert.deepEqual(diff.unknown, ['brand_new_event']);
  assert.equal(diff.counts.brand_new_event, 2);

  const md = report({
    run: 'r2',
    commit: 'abc1234',
    engines: parseEngines('codex'),
    scenarios: [{ id: 'text', title: 'Text' }],
    results: [{ engine: 'codex', scenario: 'text', state: 'pass' }],
    started: 0,
    ended: 1000,
    streamDrift: [diff],
  });
  assert.match(md, /## Stream drift vs fixtures/);
  assert.match(md, /`brand_new_event` \(2×\)/);
});

test('the fixtures: a real PNG of one color, and the code word file', () => {
  const png = solidPng(4, 2, [220, 20, 20]);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), 4);
  assert.equal(png.readUInt32BE(20), 2);
  const len = png.readUInt32BE(33);
  const raw = inflateSync(png.subarray(41, 41 + len));
  assert.equal(raw.length, 2 * (1 + 4 * 3));
  assert.deepEqual([...raw.subarray(1, 4)], [220, 20, 20]);
  const f = fixtureFiles();
  assert.deepEqual(Object.keys(f).sort(), ['canary.png', 'red.png', 'word.txt']);
  assert.match(f['word.txt'].toString(), /ZEBRA-4417/);
});
