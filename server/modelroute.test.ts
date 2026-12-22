// Automatic model and effort routing: the start pick, moving up to Opus, effort bounds per mode, scheduled runs and the orchestrator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampEffort, combinePicks, failSafePick, isAuto, judgeModel, parsePick, parsePickIn, pickText, routePrompt, runModelFor, runModelOf, stepUpEffort, upgradeReason, upText, wantsOpus } from './modelroute.ts';

test('parsePick: Sonnet or Opus and low/medium/high effort from the small model, Opus + Medium when unclear', () => {
  assert.deepEqual(parsePick('{"model":"sonnet","effort":"low","reason":"A copy change."}'), { model: 'sonnet', effort: 'low', reason: 'A copy change.' });
  assert.deepEqual(parsePick('{"model":"sonnet","reason":"A copy change."}'), { model: 'sonnet', effort: 'medium', reason: 'A copy change.' });
  assert.deepEqual(parsePick('Sure! {"model": "opus", "effort": "high", "reason": "Migration"} done'), { model: 'opus', effort: 'high', reason: 'Migration' });
  assert.equal(parsePick('').model, 'opus');
  assert.equal(parsePick('').effort, 'medium');
  assert.equal(parsePick('sonnet').model, 'opus');
  assert.equal(parsePick('{"model":"haiku","effort":"max"}').model, 'opus');
  assert.equal(parsePick('{"model":"haiku","effort":"max"}').effort, 'medium');
  assert.equal(parsePick('{"model":"claude-fable-5-2"}').model, 'opus', 'never Fable');
  assert.ok(parsePick(`{"model":"sonnet","reason":"${'x'.repeat(400)}"}`).reason.length <= 160);
});

test('routePrompt: folder and a cut task text', () => {
  const p = routePrompt({ prompt: 'y'.repeat(9000), cwd: '/home/a/Source/app' });
  assert.ok(p.includes('/home/a/Source/app'));
  assert.ok(p.includes('Which model and effort?'));
  assert.ok(p.length < 5300);
  assert.ok(routePrompt({ prompt: 'hi', cwd: '/x' }, 'quality').includes('Which effort?'));
});

test('routePrompt and earlyPrompt: a cut never leaves half an emoji', async () => {
  const { earlyPrompt, parseEarly } = await import('./modelroute.ts');
  const half = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  // One text of emoji and the same one character later: every cut falls inside a pair in one of them.
  for (const lead of ['', 'x']) {
    const text = lead + '😀'.repeat(9000);
    assert.doesNotMatch(routePrompt({ prompt: text, cwd: '/x' }), half, `start call, lead "${lead}"`);
    assert.doesNotMatch(earlyPrompt({ prompt: text, cwd: '/x' }, 'short'), half, `early check, task, lead "${lead}"`);
    assert.doesNotMatch(earlyPrompt({ prompt: 'short', cwd: '/x' }, text + lead), half, `early check, conversation, lead "${lead}"`);
    assert.doesNotMatch(earlyPrompt({ prompt: 'short', cwd: '/x' }, `${text}y`), half, `early check, conversation and one more, lead "${lead}"`);
    const answer = (model: string) => JSON.stringify({ model, reason: text });
    assert.doesNotMatch(parsePick(answer('fast')).reason, half, `reason of the start call, lead "${lead}"`);
    assert.doesNotMatch(parseEarly(answer('strong')).reason, half, `reason of the early check, lead "${lead}"`);
  }
});

test('wantsOpus: the person asks for Opus', () => {
  for (const t of ['use opus', 'Please switch to Opus for this.', 'nimm Opus', 'try claude opus', 'Opus!']) assert.ok(wantsOpus(t), t);
  for (const t of ['Opus 5.5 is expensive, right?', 'the magnum opus of CSS', 'use sonnet']) assert.ok(!wantsOpus(t), t);
});

test('upgradeReason: only routed Sonnet tasks move up', () => {
  const sonnet = { pick: 'sonnet' as const };
  assert.equal(upgradeReason(sonnet, { personText: 'use opus' }), 'you asked for Opus');
  assert.equal(upgradeReason(sonnet, { errors: 1 }), null);
  assert.match(upgradeReason(sonnet, { errors: 2 }) ?? '', /2 errors/);
  assert.match(upgradeReason(sonnet, { stuck: true }) ?? '', /stuck/);
  assert.equal(upgradeReason({ pick: 'opus' }, { personText: 'use opus', stuck: true, errors: 5 }), null);
  assert.equal(upgradeReason({ pick: 'pending' }, { stuck: true }), null);
  assert.equal(upgradeReason(null, { stuck: true }), null, 'a model picked by hand stays');
});

test('runModelOf: scheduled runs default to Sonnet, the job model wins', () => {
  assert.equal(runModelOf({ fresh: true }, false), 'sonnet');
  assert.equal(runModelOf({ fresh: true, model: 'haiku' }, false), 'haiku');
  assert.equal(runModelOf({}, true), null, 'a run in the session of a routed task keeps its model (prompt cache)');
  assert.equal(runModelOf({}, false), null, 'a hand-picked model stays for runs in the task session');
});

test('judgeModel: the orchestrator runs on Sonnet on Claude', () => {
  assert.equal(judgeModel('claude', 'opus'), 'sonnet');
  assert.equal(judgeModel('claude', 'claude-fable-5-2'), 'sonnet');
  assert.equal(judgeModel('openrouter', 'z-ai/glm-5.4'), 'z-ai/glm-5.4');
  // Other providers: their fast model when known, like Sonnet on Claude.
  assert.equal(judgeModel('codex', 'gpt-5.5', 'gpt-5.5-mini'), 'gpt-5.5-mini');
  assert.equal(judgeModel('claude', 'opus', 'x'), 'sonnet');
});

test('isAuto and the activity rows (with and without effort)', () => {
  assert.ok(isAuto({ provider: 'auto' }));
  assert.ok(isAuto({ model: 'auto' }));
  assert.ok(!isAuto({ provider: 'claude', model: 'opus' }));
  // An agent's own model named auto (Kiro, Cursor) stays on that agent.
  assert.ok(!isAuto({ provider: 'kiro', model: 'auto' }));
  assert.ok(!isAuto({ provider: 'cursor', model: 'auto' }));
  assert.ok(isAuto({ provider: 'claude', model: 'auto' }));
  assert.ok(isAuto({ provider: 'auto', model: 'auto' }));
  assert.ok(!isAuto(null));
  assert.equal(pickText('Claude', 'sonnet', 'A UI tweak'), 'Automatic: Claude · Sonnet 5.5 · A UI tweak.');
  assert.equal(pickText('Claude', 'sonnet', 'A UI tweak', 'low'), 'Automatic: Claude · Sonnet 5.5 · Low · A UI tweak.');
  assert.equal(pickText('OpenAI Codex', 'gpt-6.2-astra', 'Hard work', 'high'), 'Automatic: OpenAI Codex · gpt-6.2-astra · High · Hard work.');
  assert.equal(pickText('Google Antigravity', '', 'x', 'medium'), 'Automatic: Google Antigravity · default model · Medium · x.');
  assert.equal(upText('Claude', 'opus', 'you asked for Opus'), 'Automatic: moved up to Claude · Opus 5.5 · You asked for Opus.');
  assert.equal(upText('Claude', 'opus', 'you asked for Opus', 'high'), 'Automatic: moved up to Claude · Opus 5.5 · High · You asked for Opus.');
});

test('combinePicks: Sonnet only when both say Sonnet; low/high symmetric and disagreement settles on medium', () => {
  const sLow = { model: 'sonnet' as const, effort: 'low' as const, reason: 'Small.' };
  const sMed = { model: 'sonnet' as const, effort: 'medium' as const, reason: 'Standard.' };
  const sHigh = { model: 'sonnet' as const, effort: 'high' as const, reason: 'Tricky.' };
  const oLow = { model: 'opus' as const, effort: 'low' as const, reason: 'Broad.' };
  const oHigh = { model: 'opus' as const, effort: 'high' as const, reason: 'Hard.' };
  assert.deepEqual(combinePicks(sLow, sLow), sLow);
  assert.deepEqual(combinePicks(sHigh, sHigh), sHigh);
  assert.deepEqual(combinePicks(oHigh, oHigh), oHigh);
  assert.equal(combinePicks(sLow, sMed).effort, 'medium');
  assert.equal(combinePicks(sHigh, sMed).effort, 'medium');
  assert.equal(combinePicks(sLow, sHigh).effort, 'medium', 'low vs high settles symmetrically on medium');
  assert.equal(combinePicks(oLow, oHigh).effort, 'medium');
  assert.equal(combinePicks(sLow, oHigh).model, 'opus');
  assert.equal(combinePicks(sLow, oHigh).effort, 'medium');
  assert.equal(combinePicks(oHigh, sHigh).model, 'opus');
  assert.equal(combinePicks(oHigh, sHigh).effort, 'high');
});

test('route modes: effort windows, clamping, equal splits and fail-safes per mode', async () => {
  const m = await import('./modelroute.ts');
  assert.equal(m.routeModeOf(undefined), 'balanced');
  assert.equal(m.routeModeOf('nonsense'), 'balanced');
  assert.equal(m.routeModeOf('quality'), 'quality');
  assert.deepEqual(m.ROUTE_MODES.map(m.routeCalls), [1, 2, 1]);
  assert.match(m.routeSystemFor('economy'), /in doubt on model, pick "fast"/);
  assert.match(m.routeSystemFor('economy'), /equal split between "low" and "medium"/);
  assert.match(m.routeSystemFor('balanced'), /Prefer "medium" as the default for standard tasks/);
  assert.match(m.routeSystemFor('balanced'), /Give "low" and "high" equal preference/);
  assert.match(m.routeSystemFor('quality'), /equal split between "medium" and "high"/);

  // Clamping & step-up bounds
  assert.equal(clampEffort('economy', 'high'), 'medium', 'Economy forbids high');
  assert.equal(clampEffort('economy', 'low'), 'low');
  assert.equal(clampEffort('quality', 'low'), 'medium', 'Quality forbids low');
  assert.equal(clampEffort('quality', 'high'), 'high');
  assert.equal(clampEffort('balanced', 'low'), 'low');
  assert.equal(clampEffort('balanced', 'high'), 'high');
  assert.equal(stepUpEffort('economy', 'low'), 'medium');
  assert.equal(stepUpEffort('economy', 'medium'), 'medium', 'Economy upgrade stays at medium');
  assert.equal(stepUpEffort('balanced', 'low'), 'medium');
  assert.equal(stepUpEffort('balanced', 'medium'), 'high');
  assert.equal(stepUpEffort('quality', 'medium'), 'high');
  assert.equal(failSafePick('economy', 't').effort, 'medium');
  assert.equal(failSafePick('balanced', 't').effort, 'medium');
  assert.equal(failSafePick('quality', 't').effort, 'high');

  // Economy parsing: only low / medium
  assert.deepEqual(parsePickIn('economy', '{"model":"fast","effort":"low","reason":"Docs."}'), { model: 'sonnet', effort: 'low', reason: 'Docs.' });
  assert.deepEqual(parsePickIn('economy', '{"model":"strong","effort":"high","reason":"Auth."}'), { model: 'opus', effort: 'medium', reason: 'Auth.' });
  assert.deepEqual(parsePickIn('economy', 'no idea'), { model: 'sonnet', effort: 'low', reason: 'The router gave no clear answer; Economy runs it on the fast model.' });
  assert.equal(parsePickIn('economy', '{"model":"opus","reason":"Migration."}').effort, 'medium');

  // Balanced parsing: low / medium / high
  assert.deepEqual(parsePickIn('balanced', '{"model":"fast","effort":"low","reason":"Lookup."}'), { model: 'sonnet', effort: 'low', reason: 'Lookup.' });
  assert.deepEqual(parsePickIn('balanced', '{"model":"strong","effort":"high","reason":"Race."}'), { model: 'opus', effort: 'high', reason: 'Race.' });
  assert.deepEqual(parsePickIn('balanced', 'no idea'), { model: 'opus', effort: 'medium', reason: 'The router gave no clear answer, so the chat runs on the strong model.' });

  // Quality parsing: always Opus, only medium / high
  assert.deepEqual(parsePickIn('quality', '{"effort":"medium","reason":"Routine UI."}'), { model: 'opus', effort: 'medium', reason: 'Routine UI.' });
  assert.deepEqual(parsePickIn('quality', '{"effort":"high","reason":"DB migration."}'), { model: 'opus', effort: 'high', reason: 'DB migration.' });
  assert.deepEqual(parsePickIn('quality', '{"model":"fast","effort":"low","reason":"Greeting."}'), { model: 'opus', effort: 'medium', reason: 'Greeting.' });
  assert.deepEqual(parsePickIn('quality', 'no idea'), { model: 'opus', effort: 'high', reason: 'The router gave no clear answer; Quality runs it at high effort.' });
});

test('early check: once, after two Sonnet turns; Opus only on a clear answer', async () => {
  const m = await import('./modelroute.ts');
  assert.equal(m.earlyCheckDue({ pick: 'sonnet' }, 1), false);
  assert.equal(m.earlyCheckDue({ pick: 'sonnet' }, 2), true);
  assert.equal(m.earlyCheckDue({ pick: 'sonnet', checked: true }, 3), false, 'only once');
  assert.equal(m.earlyCheckDue({ pick: 'opus' }, 2), false);
  assert.equal(m.earlyCheckDue(null, 5), false);
  assert.deepEqual(m.parseEarly('{"model":"opus","reason":"It touches the billing database."}'), { up: true, reason: 'It touches the billing database.' });
  assert.equal(m.parseEarly('{"model":"sonnet"}').up, false);
  assert.equal(m.parseEarly('').up, false, 'no answer keeps Sonnet');
  const p = m.earlyPrompt({ prompt: 'p'.repeat(5000), cwd: '/x' }, 't'.repeat(30000));
  assert.ok(p.length < 16000 && p.includes('older part cut'));
});

test('Explore on Haiku: Claude sessions, not in Quality mode; read-only', async () => {
  const m = await import('./modelroute.ts');
  assert.equal(m.EXPLORE_AGENT.model, 'haiku');
  assert.ok(m.EXPLORE_AGENT.disallowedTools.includes('Edit') && m.EXPLORE_AGENT.disallowedTools.includes('Write'));
  assert.equal(m.exploreOnHaiku('claude', 'balanced'), false, "Balanced keeps Claude Code's own Explore");
  assert.equal(m.exploreOnHaiku('claude', 'economy'), true);
  assert.equal(m.exploreOnHaiku('claude', 'quality'), false);
  assert.equal(m.exploreOnHaiku('openrouter', 'balanced'), false, 'no Haiku on other providers');
});

test('sessionOptions: effort, agents and fallback per mode', async () => {
  const m = await import('./modelroute.ts');
  const b = m.sessionOptions('claude', 'balanced', 'opus');
  assert.equal(b.effort, undefined, 'Non-routed Balanced keeps the default effort');
  assert.equal(b.agents, undefined, "Balanced: Claude Code's own subagents");
  assert.equal(b.fallbackModel, 'sonnet');
  assert.equal(m.sessionOptions('claude', 'balanced', 'sonnet').fallbackModel, undefined, 'no fallback to itself');
  assert.equal(m.sessionOptions('claude', 'balanced', 'sonnet', true, 'low').effort, 'low');
  assert.equal(m.sessionOptions('claude', 'balanced', 'opus', true, 'high').effort, 'high');
  assert.equal(m.sessionOptions('claude', 'economy', 'opus', true, 'high').effort, 'medium', 'clamped in Economy');
  assert.equal(m.sessionOptions('claude', 'quality', 'opus', true, 'medium').effort, 'medium');
  assert.equal(m.sessionOptions('claude', 'quality', 'opus', true, 'low').effort, 'medium', 'clamped in Quality');
  const q = m.sessionOptions('claude', 'quality', 'opus');
  assert.equal(q.effort, 'high', 'legacy Quality without routeEffort still defaults to high');
  assert.equal(q.agents, undefined, 'Quality: subagents keep the main model');
  assert.deepEqual(Object.keys(m.sessionOptions('claude', 'economy', 'sonnet').agents ?? {}).sort(), ['Explore', 'general-purpose']);
  assert.deepEqual(m.sessionOptions('openrouter', 'quality', 'kimi'), {});
  assert.equal(m.EXPLORE_AGENT.effort, 'low');
  assert.equal(m.sessionOptions('claude', 'balanced', 'sonnet', true).advisorModel, 'opus', 'routed Sonnet: Opus advisor');
  assert.equal(m.sessionOptions('claude', 'balanced', 'sonnet', false).advisorModel, undefined, 'a hand pick: none');
  assert.equal(m.sessionOptions('claude', 'economy', 'sonnet', true).advisorModel, undefined);
  assert.equal(m.sessionOptions('claude', 'balanced', 'opus', true).advisorModel, undefined);
});

test('runModelFor: a scheduled run on another provider runs on its fast model', () => {
  assert.equal(runModelFor('claude', 'sonnet'), 'sonnet');
  assert.equal(runModelFor('claude', 'haiku'), 'haiku');
  assert.equal(runModelFor('codex', 'sonnet', 'gpt-5.5-mini'), 'gpt-5.5-mini');
  assert.equal(runModelFor('antigravity', 'sonnet', ''), null, 'no fast model known: the task keeps its own');
  assert.equal(runModelFor('codex', 'haiku', 'gpt-5.5-mini'), 'gpt-5.5-mini', 'simple triage: the fast model there too');
  assert.equal(runModelFor('codex', 'opus', 'gpt-5.5-mini'), null, 'another Claude name means nothing elsewhere');
  assert.equal(runModelFor('codex', 'claude-opus-5-5', 'x'), null);
  assert.equal(runModelFor('codex', 'gpt-5.5-mini', 'x'), 'gpt-5.5-mini', "the provider's own model id stays");
  assert.equal(runModelFor('codex', null, 'x'), null);
});

test("taskRouteMode: a task's own mode wins over the person's setting", async () => {
  const { taskRouteMode } = await import('./modelroute.ts');
  assert.equal(taskRouteMode({ mode: 'quality' }, 'economy'), 'quality');
  assert.equal(taskRouteMode({}, 'economy'), 'economy');
  assert.equal(taskRouteMode(null, undefined), 'balanced');
  assert.equal(taskRouteMode({ mode: 'bogus' }, 'economy'), 'economy');
});

test('parsePick and parseEarly: braces in prose around the JSON do not hide the answer', async () => {
  const fast = '{"model":"fast","reason":"A small copy change."}';
  assert.equal(parsePick(`The task only edits the {title} placeholder.\n${fast}`).model, 'sonnet', 'brace before the JSON');
  assert.equal(parsePick(`${fast}\nNo change to {config} is needed.`).model, 'sonnet', 'brace after the JSON');
  assert.equal(parsePick('{"model":"fast","reason":"Only renames {title}."}').reason, 'Only renames {title}.', 'brace inside a string');
  assert.equal(parsePickIn('quality', 'Uses {env}. {"effort":"medium","reason":"Routine UI."}').effort, 'medium', 'quality reads past a brace too');
  assert.deepEqual(
    parsePickIn('economy', 'Ignoring "model":"fast" and "effort":"high". {"model":"unknown","effort":"weird"}'),
    { model: 'sonnet', effort: 'low', reason: 'The router gave no clear answer; Economy runs it on the fast model.' },
    'economy checks the parsed JSON object, not raw prose',
  );
  const m = await import('./modelroute.ts');
  assert.equal(m.parseEarly('{"model":"strong","reason":"It touches auth."} (see {session})').up, true);
});
