// Subscription fees (fees.ts): the plan prices from Anthropic's pricing page, plans from the OAuth profile or picked by
// hand, the part of a month in the days shown, the files and the broken state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DAYS_A_MONTH, detectPlan, feeFor, feeRows, forgetDetected, googleFeedName, googlePlanOf, loadPicks, MAX_PAGE_BYTES, parseGoogleFeed, parseOpenAIPricing, parsePricingPage, planFromProfile, planPrices, refreshPlanPrices, resetPlanPrices, savePick } from './fees.ts';

// The shape of claude.com/pricing: a plan heading, then its price marked with data-plan; Team has seats.
const PAGE = `
<div><h3 class="PricingPage-module__x__planName text-headline">Pro</h3><p class="PricingPage-module__x__price" data-plan="pro_annual" data-plan-field="amount_per_month">$17</p>
<span data-plan="pro_monthly">$20</span> if billed monthly.</div>
<div><h3 class="PricingPage-module__x__planName">Max</h3><p class="PricingPage-module__x__price" data-plan="max_5x_monthly">$100</p></div>
<div><h3 class="PricingPage-module__x__planName">Ultra</h3><p class="PricingPage-module__x__price" data-plan="max_20x_monthly">$200</p></div>
<div><h3 class="PricingPage-module__x__planName">Team</h3>
<p class="PricingPage-module__x__seatName">Standard seat</p><p data-plan="team_annual_per_seat" data-plan-field="amount_per_month">$20</p><span data-plan="team_monthly_per_seat">$25</span>
<p class="PricingPage-module__x__seatName">Premium seat</p><p data-plan="team_premium_annual_per_seat" data-plan-field="amount_per_month">$100</p><span data-plan="team_premium_monthly_per_seat">$125</span></div>`;

test('the pricing page: monthly prices with the names the page gives them', () => {
  assert.deepEqual(parsePricingPage(PAGE), [
    { id: 'pro', name: 'Pro', monthly: 20 },
    { id: 'max_5x', name: 'Max', monthly: 100 },
    { id: 'max_20x', name: 'Ultra', monthly: 200 },
    { id: 'team', name: 'Team · Standard seat', monthly: 25 },
    { id: 'team_premium', name: 'Team · Premium seat', monthly: 125 },
  ]);
  assert.deepEqual(parsePricingPage('<html>redesigned</html>'), []);
});

test('the plan from an OAuth profile; null when it does not say', () => {
  assert.equal(planFromProfile({ organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' } }), 'max_20x');
  assert.equal(planFromProfile({ organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_5x' } }), 'max_5x');
  assert.equal(planFromProfile({ organization: { organization_type: 'claude_pro', rate_limit_tier: 'default_claude_ai' } }), 'pro');
  assert.equal(planFromProfile({ organization: { organization_type: 'claude_team', rate_limit_tier: 'default_claude_max_5x' } }), 'team_premium');
  assert.equal(planFromProfile({ organization: { organization_type: 'claude_team' } }), 'team');
  assert.equal(planFromProfile({ organization: { organization_type: 'claude_enterprise' } }), null);
  assert.equal(planFromProfile(null), null);
});

test('rows: Anthropic wins over a pick, a pick is flagged manual, unknown counts nothing, no prices count nothing', () => {
  const plans = parsePricingPage(PAGE);
  const accounts = [{ id: 'a', label: 'A', owner: 'alice' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }];
  const picks = { a: { plan: 'pro', at: 1, by: 'bob' }, b: { plan: 'max_20x', at: 5, by: 'bob' } };
  const rows = feeRows(accounts, { a: 'max_5x' }, picks, { claude: plans }, DAYS_A_MONTH);
  assert.deepEqual(rows[0], { id: 'a', vendor: 'claude', label: 'A', owner: 'alice', plan: 'max_5x', planName: 'Max', source: 'api', monthly: 100, inPeriod: 100 });
  assert.deepEqual(rows[1], { id: 'b', vendor: 'claude', label: 'B', plan: 'max_20x', planName: 'Ultra', source: 'manual', setAt: 5, setBy: 'bob', monthly: 200, inPeriod: 200 });
  assert.deepEqual(rows[2], { id: 'c', vendor: 'claude', label: 'C', plan: null, planName: null, source: null, monthly: null, inPeriod: 0 });
  assert.ok(feeRows(accounts, {}, picks, { claude: null }, 7).every((r) => r.monthly === null && r.inPeriod === 0));
  assert.ok(Math.abs(feeFor(200, 7) - (200 * 7 * 12) / 365) < 1e-9);
});

test('rows: a list kept after 3 days still counts its prices; no list counts nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-planprices-'));
  resetPlanPrices(dir);
  assert.equal(await refreshPlanPrices((async () => new Response(PAGE)) as unknown as typeof fetch, 1000), true);
  const picks = { a: { plan: 'max_20x', at: 1, by: 'bob' } };
  const old = planPrices('claude', 1000 + 4 * 86_400_000);
  assert.equal(old.stale, true);
  const kept = feeRows([{ id: 'a', label: 'A' }], {}, picks, { claude: old.plans }, DAYS_A_MONTH);
  assert.equal(kept[0]?.monthly, 200);
  assert.equal(kept[0]?.inPeriod, 200);
  resetPlanPrices(null);
  const none = planPrices('claude', 1000 + 4 * 86_400_000);
  assert.equal(none.plans, null);
  const nothing = feeRows([{ id: 'a', label: 'A' }], {}, picks, { claude: none.plans }, DAYS_A_MONTH);
  assert.equal(nothing[0]?.monthly, null);
  assert.equal(nothing[0]?.inPeriod, 0);
});

test('picks are kept with who and when; null clears', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-plans-'));
  savePick(dir, 'a', 'max_5x', 'alice', 10);
  savePick(dir, 'b', 'pro', 'bob', 11);
  savePick(dir, 'b', null, 'bob');
  assert.deepEqual(loadPicks(dir), { a: { plan: 'max_5x', at: 10, by: 'alice' } });
});

test('prices: fetched and kept; a changed page keeps the list; an old list is kept and flagged stale', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-planprices-'));
  resetPlanPrices(dir);
  assert.equal(planPrices().plans, null);
  const page = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
  assert.equal(await refreshPlanPrices(page(PAGE), 1000), true);
  assert.equal(planPrices('claude', 2000).plans?.length, 5);
  resetPlanPrices(dir); // read back from the file
  assert.equal(planPrices('claude', 2000).plans?.length, 5);
  assert.equal(await refreshPlanPrices(page('<html>new design</html>'), 3000), false);
  assert.equal(planPrices('claude', 4000).plans?.length, 5, 'one failed refresh keeps the list');
  const later = planPrices('claude', 1000 + 4 * 86_400_000);
  assert.equal(later.plans?.length, 5, 'an old list is kept, flagged stale');
  assert.equal(later.stale, true);
  assert.equal(later.fetched, 1000);
  assert.equal(later.error, null);
  resetPlanPrices(null);
});

test('detectPlan: the profile when the token may read it, else null; cached per account', async () => {
  forgetDetected();
  let calls = 0;
  const f = (status: number, body: unknown) => (async () => (calls++, new Response(JSON.stringify(body), { status }))) as unknown as typeof fetch;
  assert.equal(await detectPlan('x', 'tok', f(200, { organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' } }), 1), 'max_20x');
  assert.equal(await detectPlan('x', 'tok', f(200, {}), 2), 'max_20x');
  assert.equal(calls, 1);
  assert.equal(await detectPlan('y', 'tok', f(403, { error: { type: 'permission_error' } }), 1), null);
  assert.equal(await detectPlan('z', null), null);
  forgetDetected();
});

test('prices: an HTTP 500, a timeout and an oversized page fail the refresh and keep the list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-planprices-'));
  resetPlanPrices(dir);
  assert.equal(await refreshPlanPrices((async () => new Response(PAGE)) as unknown as typeof fetch, 1000), true);
  let signal: AbortSignal | null | undefined;
  const h500 = (async (_url: unknown, init?: RequestInit) => {
    signal = init?.signal;
    return new Response('oops', { status: 500 });
  }) as unknown as typeof fetch;
  const timeout = (async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }) as unknown as typeof fetch;
  const big = (async () => new Response('x'.repeat(MAX_PAGE_BYTES + 1))) as unknown as typeof fetch;
  assert.equal(await refreshPlanPrices(h500, 2000), false);
  assert.ok(signal, 'the request carries a timeout signal');
  assert.equal(await refreshPlanPrices(timeout, 3000), false);
  assert.equal(await refreshPlanPrices(big, 4000), false);
  assert.equal(planPrices('claude', 5000).plans?.length, 5, 'the list survives all three');
  resetPlanPrices(null);
  assert.equal(await refreshPlanPrices(h500, 1), false);
  assert.match(planPrices('claude', 2).error ?? '', /claude\.com answered 500/);
  assert.equal(await refreshPlanPrices(timeout, 1), false);
  assert.match(planPrices('claude', 2).error ?? '', /timeout/);
  assert.equal(await refreshPlanPrices(big, 1), false);
  assert.match(planPrices('claude', 2).error ?? '', /more than 5 MB/);
  resetPlanPrices(null);
});

test('detectPlan: a new token for the same account does not keep the old plan', async () => {
  forgetDetected();
  const max = { organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' } };
  const f = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  assert.equal(await detectPlan('x', 'old', f(max), 1), 'max_20x');
  assert.equal(await detectPlan('x', 'new', f({}), 2), null);
  forgetDetected();
});

test('detectPlan: a 5xx or a 429 keeps the last plan and asks again in an hour', async () => {
  forgetDetected();
  const max = { organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' } };
  const f = (status: number, body: unknown = {}) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const day = 86_400_000;
  assert.equal(await detectPlan('x', 'tok', f(200, max), 1), 'max_20x');
  assert.equal(await detectPlan('x', 'tok', f(503), 1 + day), 'max_20x');
  assert.equal(await detectPlan('x', 'tok', f(429), 1 + day + 3_600_000), 'max_20x');
  assert.equal(await detectPlan('x', 'tok', f(401), 1 + day + 7_200_000), null, 'a refused token still drops the plan');
  forgetDetected();
});

test('OpenAI: the monthly plans of its US pricing config, under the ids Codex reports', () => {
  const cfg = { country_code: 'US', currency_config: { free: { month: { amount: 0 } }, plus: { month: { amount: 20 }, year: { amount: 16.67 } }, prolite: { month: { amount: 100 } }, pro: { month: { amount: 200 } }, promos: { x: { amount: 1 } }, symbol_code: 'USD', amount_per_credit: 0.04 } };
  assert.deepEqual(parseOpenAIPricing(cfg), [
    { id: 'free', name: 'ChatGPT Free', monthly: 0 },
    { id: 'plus', name: 'ChatGPT Plus', monthly: 20 },
    { id: 'prolite', name: 'ChatGPT Pro Lite', monthly: 100 },
    { id: 'pro', name: 'ChatGPT Pro', monthly: 200 },
  ]);
  assert.deepEqual(parseOpenAIPricing({ currency_config: { symbol_code: 'EUR', plus: { month: { amount: 23 } } } }), []);
  assert.deepEqual(parseOpenAIPricing(null), []);
});

test("Google: the AI plans of Google One's feed under Antigravity's tier ids; the feed's name from a script", () => {
  const feed = { COUNTRY_CODE: 'US', CURRENCY_CODE: 'USD', PRICE_100_MONTHLY: 1.99, PRICE_GEN_AI_PRO_MONTHLY: 19.99, PRICE_GEN_AI_ULTRA_200_MONTHLY: 199.99, PRICE_FREE: 0, PRICE_GEN_AI_PLUS_MONTHLY: 4.99 };
  assert.deepEqual(parseGoogleFeed(feed), [
    { id: 'free-tier', name: 'Free', monthly: 0 },
    { id: 'g1-plus-tier', name: 'Google AI Plus', monthly: 4.99 },
    { id: 'g1-pro-tier', name: 'Google AI Pro', monthly: 19.99 },
    { id: 'g1-ultra-tier', name: 'Google AI Ultra', monthly: 199.99 },
  ]);
  assert.deepEqual(parseGoogleFeed({ ...feed, CURRENCY_CODE: 'EUR' }), []);
  assert.equal(googleFeedName('function s(e){let n=c()||`pricing_2026_11_16.json`,r=e'), 'pricing_2026_11_16.json');
  assert.equal(googleFeedName('nothing here'), null);
});

test('rows of other vendors: the plan the vendor said, its own name, no picks; Google free is $0', () => {
  const plans = { openai: parseOpenAIPricing({ currency_config: { plus: { month: { amount: 20 } } } }), google: parseGoogleFeed({ CURRENCY_CODE: 'USD', PRICE_FREE: 0, PRICE_GEN_AI_PRO_MONTHLY: 19.99 }) };
  const rows = feeRows(
    [
      { id: 'openai:alice', vendor: 'openai', label: 'Alice · Codex', owner: 'alice', plan: 'plus' },
      { id: 'google:alice', vendor: 'google', label: 'Alice · Antigravity', owner: 'alice', plan: 'free-tier', planName: 'Antigravity Starter Quota' },
      { id: 'openai:bob', vendor: 'openai', label: 'Bob · Codex', plan: 'enterprise' },
    ],
    {},
    { 'openai:bob': { plan: 'plus', at: 1, by: 'x' } },
    plans,
    DAYS_A_MONTH,
  );
  assert.deepEqual(rows.map((r) => [r.planName, r.source, r.monthly, r.inPeriod]), [
    ['ChatGPT Plus', 'api', 20, 20],
    ['Antigravity Starter Quota', 'api', 0, 0],
    [null, 'api', null, 0],
  ]);
});

test('Codex ChatGPT Business plans get the price OpenAI lists for them (team → business, self_serve_business_prolite → business_prolite)', () => {
  const plans = { openai: parseOpenAIPricing({ currency_config: { business: { month: { amount: 25 } }, business_prolite: { month: { amount: 125 } } } }) };
  const rows = feeRows(
    [
      { id: 'openai:alice', vendor: 'openai', label: 'Alice · Codex', owner: 'alice', plan: 'team' },
      { id: 'openai:bob', vendor: 'openai', label: 'Bob · Codex', owner: 'bob', plan: 'self_serve_business_prolite' },
    ],
    {},
    {},
    plans,
    DAYS_A_MONTH,
  );
  assert.deepEqual(rows.map((r) => [r.plan, r.planName, r.source, r.monthly, r.inPeriod]), [
    ['team', 'ChatGPT Business', 'api', 25, 25],
    ['self_serve_business_prolite', 'ChatGPT Business Prolite', 'api', 125, 125],
  ]);
});

test('googlePlanOf: cached per person; a failed read keeps the last answer', async () => {
  forgetDetected();
  let n = 0;
  assert.deepEqual(await googlePlanOf('alice', async () => (n++, { id: 'g1-pro-tier', name: 'Google AI Pro' }), 1), { id: 'g1-pro-tier', name: 'Google AI Pro' });
  assert.deepEqual(await googlePlanOf('alice', async () => (n++, null), 2), { id: 'g1-pro-tier', name: 'Google AI Pro' });
  assert.equal(n, 1);
  assert.deepEqual(await googlePlanOf('alice', async () => { throw new Error('kit too old'); }, 7 * 3_600_000), { id: 'g1-pro-tier', name: 'Google AI Pro' });
  forgetDetected();
});
