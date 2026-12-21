import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replacementsFor, kindOfRemoved, LimitBook, byRoom, cappedUntil, exhaustedUntil, overWindowCap, fallbackOf, firstLive, isSubscription, limitMarkOf, limitNote, orderSubscriptions, pickFallback, quotaText, rankFallbacks, resetsIn, roomOf, signedOutError, switchModeOf, tierModels, moveUpTarget, walkOrder } from './fallback.ts';

const c = (id: string, ready = true) => ({ id, ready });
const none = () => false;

test('pickFallback: the given order, never the limited provider itself', () => {
  const all = [c('agy'), c('claude'), c('codex')];
  assert.equal(pickFallback('claude', all, none), 'agy');
  assert.equal(pickFallback('agy', all, none), 'claude');
  assert.equal(pickFallback('agy', [c('claude', false), c('codex')], none), 'codex');
  assert.equal(pickFallback('codex', all, (id) => id === 'agy'), 'claude');
  assert.equal(pickFallback('agy', [c('agy'), c('claude', false)], none), null);
});

test('resetsIn reads Antigravity, Codex and general API reset durations', () => {
  assert.equal(resetsIn('Third-party quota reached. Resets in 4h55m16s.'), (4 * 3600 + 55 * 60 + 16) * 1000);
  assert.equal(resetsIn('resets in 30m'), 30 * 60_000);
  assert.equal(resetsIn('Rate limit reached. Please try again in 2 hours 15 minutes.'), (2 * 3600 + 15 * 60) * 1000);
  assert.equal(resetsIn('Too many requests, retry in 45s'), 45_000);
  assert.equal(resetsIn('Available again in 1 day 3 hrs'), (24 + 3) * 3600_000);
  assert.equal(resetsIn('quota reached'), null);
});

test("resetsIn reads Codex's clock time in the zone Codex runs in", () => {
  const now = Date.UTC(2026, 11, 21, 12, 0); // 12:00 UTC, 04:00 in Los Angeles
  const text = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:04 PM.";
  assert.equal(resetsIn(text, 'America/Los_Angeles', now), Date.UTC(2026, 11, 21, 23, 4) - now);
  assert.equal(resetsIn("You've hit your usage limit. … or try again at Dec 22nd, 2026 1:57 AM.", 'America/Los_Angeles', now), Date.UTC(2026, 11, 22, 9, 57) - now);
});

test('resetsIn reads milliseconds and decimal seconds, as OpenAI-compatible APIs word a short rate limit', () => {
  // "820ms" is not 820 minutes: the task would wait for 13.7 hours instead of a second.
  assert.equal(resetsIn('Rate limit reached for gpt-4o-mini on requests per min (RPM): Limit 3, Used 3, Requested 1. Please try again in 820ms.'), 820);
  assert.equal(resetsIn('Please try again in 1.5s.'), 1500);
  assert.equal(resetsIn('Please try again in 6m0s.'), 6 * 60_000);
});

test('resetsIn distinguishes spelled-out milliseconds from minutes', () => {
  assert.equal(resetsIn('Please try again in 820 milliseconds.'), 820);
  assert.equal(resetsIn('Retry in 1 millisecond'), 1);
  assert.equal(resetsIn('Resets in 1 minute 2 seconds 50 milliseconds'), 62_050);
  assert.equal(resetsIn('Retry in 1 month'), null);
});

test('quotaText: the short quota note counts, the agent work does not', () => {
  assert.equal(quotaText('⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h55m16s.'), true);
  assert.equal(quotaText('Now the App edits.'), false);
  assert.equal(quotaText(''), false);
  assert.equal(quotaText(`${'x'.repeat(600)} quota reached`), false);
});

test('limitNote: an agent\'s own error line counts, its answer about a quota does not', () => {
  const answer = "The upload failed: the bucket's quota exceeded its 5 GB.";
  const agy = '⚠ agent executor error: generating and executing: Error 429, Message: Individual quota reached. Resets in 4h55m16s., Status: RESOURCE_EXHAUSTED';
  const copilot = 'Error: 402 You have run out of credits.';
  const cursor = 'Error: T: [resource_exhausted] Error';
  const mark = (agent: string) => limitMarkOf('acp', agent);
  assert.equal(limitNote(agy, limitMarkOf('antigravity')), agy);
  assert.equal(limitNote(`I read the file.\n${agy}`, limitMarkOf('antigravity')), agy, 'only the error line, not the words before it');
  assert.equal(limitNote(copilot, mark('github-copilot-cli')), copilot);
  assert.equal(limitNote(`Let me read the comments:\n\n${cursor}`, mark('cursor')), cursor);
  for (const m of [limitMarkOf('antigravity'), mark('github-copilot-cli'), mark('cursor'), mark('grok-build'), limitMarkOf('codex'), limitMarkOf('loop'), limitMarkOf('claude')]) assert.equal(limitNote(answer, m), null, m);
  const log = `${'x'.repeat(600)}\nThe log says:\nError: Storage quota exceeded\nDelete old files or raise the limit.`;
  assert.equal(limitNote(log, mark('cursor')), null, 'an error the answer quotes is not its own: that one is the last line');
  // How Kiro ends a turn at a limit is not known: any short text with the words counts.
  assert.equal(limitNote('Quota exceeded.', mark('kiro')), 'Quota exceeded.');
});

test('LimitBook: per person and provider, until the time, and clearable', () => {
  const b = new LimitBook();
  b.mark('ann', 'agy', 1000);
  assert.equal(b.limited('ann', 'agy', 999), true);
  assert.equal(b.until('ann', 'agy', 999), 1000);
  assert.equal(b.limited('ann', 'agy', 1000), false);
  assert.equal(b.until('ann', 'agy', 1000), null);
  assert.equal(b.limited('bob', 'agy', 0), false);
  assert.equal(b.until('bob', 'agy', 0), null);
  b.clear('ann', 'agy');
  assert.equal(b.until('ann', 'agy', 0), null);
});

test('isSubscription: Claude, Antigravity and Codex on a plan; never pay per use or local models', () => {
  assert.equal(isSubscription({ kind: 'claude' }, false), true);
  assert.equal(isSubscription({ kind: 'antigravity' }, false), true);
  assert.equal(isSubscription({ kind: 'codex' }, false), true);
  assert.equal(isSubscription({ kind: 'codex' }, true), false);
  assert.equal(isSubscription({ kind: 'codex', baseUrl: 'https://example.com' }, false), false);
  assert.equal(isSubscription({ kind: 'openrouter' }, true), false);
  assert.equal(isSubscription({ kind: 'anthropic' }, false), false);
  assert.equal(isSubscription({ kind: 'ollama' }, false), false);
  // An ACP agent whose sign-in is a plan (Grok Build), only without an API key; other ACP agents never.
  assert.equal(isSubscription({ kind: 'acp', agent: 'grok-build' }, false), true);
  assert.equal(isSubscription({ kind: 'acp', agent: 'grok-build' }, true), false);
  assert.equal(isSubscription({ kind: 'acp', agent: 'kiro' }, false), false);
  assert.equal(isSubscription({ kind: 'lmstudio' }, false), false);
});

test('orderSubscriptions: saved order first, then Claude, OpenAI, Google, Grok, the rest by name (every kind alike)', () => {
  const all = [
    { id: 'or', name: 'OpenRouter', kind: 'openrouter' as const },
    { id: 'grok', name: 'Grok Build', kind: 'acp' as const, agent: 'grok-build' },
    { id: 'agy', name: 'Google Antigravity', kind: 'antigravity' as const },
    { id: 'codex', name: 'OpenAI Codex', kind: 'codex' as const },
    { id: 'claude', name: 'Claude', kind: 'claude' as const },
    { id: 'ollama', name: 'Ollama', kind: 'ollama' as const },
  ];
  assert.deepEqual(orderSubscriptions(all, []).map((s) => s.id), ['claude', 'codex', 'agy', 'grok', 'ollama', 'or']);
  assert.deepEqual(orderSubscriptions(all, ['or', 'agy']).map((s) => s.id), ['or', 'agy', 'claude', 'codex', 'grok', 'ollama']);
  assert.deepEqual(orderSubscriptions(all, ['gone', 'codex']).map((s) => s.id), ['codex', 'claude', 'agy', 'grok', 'ollama', 'or']);
});

test('fallbackOf keeps the per-provider switch modes and drops invalid ones', () => {
  assert.deepEqual(fallbackOf(undefined), { by: 'order', order: [], modes: {} });
  assert.deepEqual(fallbackOf({ by: 'room', order: ['a'], modes: { a: 'ask', b: 'auto', c: 'nope', ' ': 'ask' } }), { by: 'room', order: ['a'], modes: { a: 'ask', b: 'auto' } });
});

test('switchModeOf: subscriptions auto and everything else ask first by default; the person can flip either', () => {
  assert.equal(switchModeOf('codex', true, { modes: {} }), 'auto');
  assert.equal(switchModeOf('openrouter', false, { modes: {} }), 'ask');
  assert.equal(switchModeOf('openrouter', false, { modes: { openrouter: 'auto' } }), 'auto');
  assert.equal(switchModeOf('codex', true, { modes: { codex: 'ask' } }), 'ask');
});

test('walkOrder: down the one order through the auto providers, stop at the first usable one that asks first', () => {
  const c = (id: string, mode: 'auto' | 'ask', usable = true) => ({ id, mode, usable });
  const order = [c('a', 'auto'), c('b', 'auto', false), c('c', 'ask'), c('d', 'auto')];
  const r = walkOrder(order);
  assert.deepEqual(r.auto.map((x) => x.id), ['a']);
  assert.equal(r.stoppedAt?.id, 'c');
  // An ask provider that is not usable (limited, not ready) is skipped, not a stop.
  assert.deepEqual(walkOrder([c('a', 'auto'), c('c', 'ask', false), c('d', 'auto')]).auto.map((x) => x.id), ['a', 'd']);
  // Nothing asks: every usable one, in order.
  const none = walkOrder([c('a', 'auto'), c('b', 'auto')]);
  assert.deepEqual(none.auto.map((x) => x.id), ['a', 'b']);
  assert.equal(none.stoppedAt, null);
  // The first usable one asks: nothing is taken behind it.
  const first = walkOrder([c('x', 'ask'), c('y', 'auto')]);
  assert.deepEqual(first.auto, []);
  assert.equal(first.stoppedAt?.id, 'x');
});

test('walkOrder: every switch starts at the top, so a higher provider with room comes first again', () => {
  const c = (id: string, mode: 'auto' | 'ask', usable = true) => ({ id, mode, usable });
  // On d (in the middle), a has room again: back to a, not further down.
  assert.deepEqual(walkOrder([c('a', 'auto'), c('b', 'ask', false), c('c', 'auto'), c('d', 'auto', false), c('e', 'auto')]).auto.map((x) => x.id), ['a', 'c', 'e']);
  // An approved ask provider that runs out: from the top again, past it to the next auto one below.
  assert.deepEqual(walkOrder([c('a', 'auto', false), c('b', 'ask', false), c('c', 'auto')]).auto.map((x) => x.id), ['c']);
});

test('moveUpTarget: strictly from the top, up to the highest provider with room above the current one', () => {
  const order = ['a', 'b', 'c', 'd'];
  // The highest usable provider needs approval. Do not silently jump past it to b.
  assert.equal(moveUpTarget(order, 'c', () => true, (id) => id !== 'a'), null);
  assert.equal(moveUpTarget(order, 'c', (id) => id !== 'a', (id) => id !== 'a'), 'b');
  // On c after a ran out: b has room again, a not yet: up to b.
  assert.equal(moveUpTarget(order, 'c', (id) => id === 'b', () => true), 'b');
  // a has room again: straight to a, the top.
  assert.equal(moveUpTarget(order, 'c', (id) => id === 'a' || id === 'b', () => true), 'a');
  // Nothing above has room, d (below) does: it stays, never further down.
  assert.equal(moveUpTarget(order, 'c', (id) => id === 'd', () => true), null);
  // On the top one: nothing to move up to, also not to where it started below.
  assert.equal(moveUpTarget(order, 'a', () => true, () => true), null);
});

test('roomOf and byRoom: most room left first, unknown last, passed windows ignored', () => {
  assert.equal(roomOf([{ pct: 30, resetsAt: null }, { pct: 80, resetsAt: 2000 }], 1000), 20);
  assert.equal(roomOf([{ pct: 80, resetsAt: 500 }], 1000), 100);
  assert.equal(roomOf([], 1000), null);
  assert.equal(roomOf(null), null);
  assert.equal(roomOf([{ pct: 120 }]), 0);
  const room: Record<string, number | null> = { a: 10, b: null, c: 70, d: 70 };
  assert.deepEqual(byRoom(['a', 'b', 'c', 'd'], (id) => room[id]), ['c', 'd', 'a', 'b']);
});

test('fallbackOf: order by default, cleans the saved list', () => {
  assert.deepEqual(fallbackOf(undefined), { by: 'order', order: [], modes: {} });
  assert.deepEqual(fallbackOf({ by: 'room', order: ['a', 'a', 3, ' b '] }), { by: 'room', order: ['a', 'b'], modes: {} });
  assert.deepEqual(fallbackOf({ by: 'x' }), { by: 'order', order: [], modes: {} });
});

test('tierModels: strong and fast of each subscription from its own list', () => {
  assert.deepEqual(tierModels('claude', []), { strong: 'opus', fast: 'sonnet' });
  const codex = [
    { id: 'gpt-6.2-sol', description: 'Fast, go-to model for coding and everyday work.', isDefault: true },
    { id: 'gpt-6.2-astra', description: 'Our most capable model for complex coding and professional work.' },
    { id: 'gpt-6-astra', description: 'Previous generation model for complex coding and professional work.' },
    { id: 'gpt-6-luna', description: 'Fast and affordable model for easier tasks.' },
  ];
  assert.deepEqual(tierModels('codex', codex), { strong: 'gpt-6.2-astra', fast: 'gpt-6.2-sol' });
  const codexDefaultStrong = [
    { id: 'gpt-6.3-astra', description: 'Our most capable and intuitive model.', isDefault: true },
    { id: 'gpt-6.2-sol', description: 'Fast, go-to model for coding and everyday work.' },
    { id: 'gpt-6-luna', description: 'Fast and affordable model for easier tasks.' },
  ];
  assert.deepEqual(tierModels('codex', codexDefaultStrong), { strong: 'gpt-6.3-astra', fast: 'gpt-6.2-sol' });
  const gemini = [{ id: 'gemini-4-flash', label: 'Gemini 4 Flash' }, { id: 'gemini-4-pro', label: 'Gemini 4 Pro' }];
  assert.deepEqual(tierModels('antigravity', gemini), { strong: 'gemini-4-pro', fast: 'gemini-4-flash' });
  const gemini4 = [
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: true },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  ];
  assert.deepEqual(tierModels('antigravity', gemini4), { strong: 'gemini-4-neon', fast: 'gemini-4-carbon' });
  assert.deepEqual(tierModels('antigravity', [gemini4[1], gemini4[3]]), { strong: 'gemini-4-neon', fast: 'gemini-4-hydrogen' });
  const grok = [
    { id: 'grok-4.7', label: 'Grok 4.7', isDefault: true },
    { id: 'grok-4.7-build-fast', label: 'Grok 4.7 Fast' },
    { id: 'grok-4.6', label: 'Grok 4.6' },
  ];
  assert.deepEqual(tierModels('acp', grok), { strong: 'grok-4.7', fast: 'grok-4.7-build-fast' });
  assert.deepEqual(tierModels('codex', []), { strong: '', fast: '' });
  assert.deepEqual(tierModels('codex', [{ id: 'only', isDefault: true }]), { strong: 'only', fast: 'only' });
});

test('firstLive: skips a provider whose live check fails, throws or hangs', async () => {
  const seen: string[] = [];
  const pick = await firstLive(
    ['codex', 'agy', 'hang', 'ol'],
    (id) => {
      seen.push(id);
      if (id === 'codex') return false; // signed out
      if (id === 'agy') throw new Error('no agy');
      if (id === 'hang') return new Promise<boolean>(() => {});
      return true;
    },
    50,
  );
  assert.equal(pick, 'ol');
  assert.deepEqual(seen, ['codex', 'agy', 'hang', 'ol']);
  assert.equal(await firstLive(['a'], () => false, 50), null);
});

test('signedOutError: an expired Antigravity or Codex sign-in, not other errors', () => {
  assert.equal(signedOutError('Antigravity is not signed in for Tim: Tim signs in once (⇧A → Antigravity → Sign in), then send the message again.'), true);
  assert.equal(signedOutError('Codex is not signed in for Tim. Sign in with ChatGPT once (⇧A → Codex → S, or Settings › AI providers), or add an OpenAI API key; then send the message again.'), true);
  assert.equal(signedOutError('Claude Code process exited with code 1'), false);
  assert.equal(signedOutError(null), false);
});

test('exhaustedUntil: returns capped reset time only when a live window is at 100 %', () => {
  const now = 1_000_000;
  assert.equal(exhaustedUntil(null, now), null);
  assert.equal(exhaustedUntil([], now), null);
  assert.equal(exhaustedUntil([{ pct: 60, resetsAt: now + 60_000 }], now), null);
  assert.equal(exhaustedUntil([{ pct: 100, resetsAt: now - 1000 }], now), null);
  assert.equal(exhaustedUntil([{ pct: 100, resetsAt: now + 30_000 }], now, 180_000), now + 30_000);
  assert.equal(exhaustedUntil([{ pct: 100, resetsAt: now + 3_600_000 }], now, 180_000), now + 180_000);
  assert.equal(exhaustedUntil([{ pct: 100, resetsAt: null }], now, 180_000), now + 60_000);
  assert.equal(exhaustedUntil([{ pct: 100, resetsAt: now + 90_000 }, { pct: 100, resetsAt: now + 20_000 }], now, 180_000), now + 20_000);
});

test('overWindowCap and cappedUntil: a Codex/Antigravity account stops at its usage cap like a Claude account', () => {
  const now = 1_000_000;
  const w = [{ window: '5h', pct: 82, resetsAt: now + 3_600_000 }, { window: 'week', pct: 40, resetsAt: now + 86_400_000 }];
  assert.equal(overWindowCap(w, null, now), null);
  assert.equal(overWindowCap(w, { fiveHour: 90 }, now), null);
  assert.deepEqual(overWindowCap(w, { fiveHour: 80 }, now), { window: 'fiveHour', pct: 82, cap: 80, resetsAt: now + 3_600_000 });
  assert.equal(overWindowCap(w, { sevenDay: 40 }, now)?.window, 'sevenDay');
  assert.equal(overWindowCap([{ window: '5h', pct: 95, resetsAt: now - 1 }], { fiveHour: 80 }, now), null, 'a passed reset is not over');
  assert.equal(cappedUntil(w, { fiveHour: 50 }, now), now + 3 * 60_000, 'checked again within 3 min');
  assert.equal(cappedUntil([{ window: '5h', pct: 60, resetsAt: now + 30_000 }], { fiveHour: 50 }, now), now + 30_000);
  assert.equal(cappedUntil(w, { fiveHour: 90 }, now), null);
});

test('removed provider: the closest replacement, same kind first, then the same engine only where auto', () => {
  const kinds = { claude: { engine: 'claude' }, codex: { engine: 'codex' }, antigravity: { engine: 'antigravity' }, openrouter: { engine: 'claude' } };
  assert.equal(kindOfRemoved('codex', Object.keys(kinds)), 'codex');
  assert.equal(kindOfRemoved('codex-2', Object.keys(kinds)), 'codex');
  assert.equal(kindOfRemoved('my-endpoint', Object.keys(kinds)), null);
  const cs = [
    { id: 'claude', kind: 'claude', engine: 'claude', usable: true, auto: true },
    { id: 'codex-2', kind: 'codex', engine: 'codex', usable: true, auto: true },
    { id: 'codex-3', kind: 'codex', engine: 'codex', usable: false, auto: true },
    { id: 'or', kind: 'openrouter', engine: 'claude', usable: true, auto: false },
  ];
  assert.deepEqual(replacementsFor('codex', kinds, cs), ['codex-2'], 'the same kind; not-ready ones and other engines stay out');
  assert.deepEqual(replacementsFor('openrouter-9', kinds, cs), ['or', 'claude'], 'the same kind first, then the same engine where auto');
  assert.deepEqual(replacementsFor('claude-x', kinds, cs), [], 'an id of no known kind is the person\'s pick');
  assert.deepEqual(replacementsFor('antigravity', kinds, cs), [], 'another engine family is the person\'s pick');
  assert.deepEqual(replacementsFor('codex', kinds, cs.map((c) => ({ ...c, usable: c.kind !== 'codex' }))), [], 'no Codex left: nothing else is taken');
});
