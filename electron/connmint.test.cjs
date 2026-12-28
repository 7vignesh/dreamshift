// A sealed sign-in's refresh at the provider (connmint.cjs refresh) by the shared retry rule (tokenretry.cjs): a
// provider's blip is tried again, a refused sign-in is not, and the words say which it was.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readMint, refresh, rotate, claimedMint, clearRotate, CLAIM_MINT_COMPAT_UNTIL } = require('./connmint.cjs');
const cases = require('../web/connmint.cases.json');

const mint = { kind: 'oauth', tokenUrl: 'https://oauth2.example.com/token', clientId: 'cid', refreshToken: 'RT-1' };
const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
/** A provider that answers in turn and counts the requests; `slept` the waits in between (none really waited). */
function provider(...answers) {
  const p = { calls: 0, slept: [] };
  p.fetch = async () => {
    const a = answers[Math.min(p.calls++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return a();
  };
  p.sleep = async (ms) => void p.slept.push(ms);
  return p;
}

test("Google's internal_failure once: tried again, the approval works", async () => {
  const p = provider(() => answer(500, { error: 'internal_failure' }), () => answer(200, { access_token: 'AT-1', expires_in: 3600 }));
  const got = await refresh(mint, { fetch: p.fetch, sleep: p.sleep, now: 1000 });
  assert.equal(got.accessToken, 'AT-1');
  assert.equal(p.calls, 2);
  assert.deepEqual(p.slept, [500]);
});

test('a lasting outage: three tries, then words that say it was the provider for a moment', async () => {
  const p = provider(() => answer(503, { error: 'temporarily_unavailable' }));
  await assert.rejects(refresh(mint, { fetch: p.fetch, sleep: p.sleep }), { message: 'The provider had a temporary problem (temporarily_unavailable). Try again in a moment.' });
  assert.equal(p.calls, 3);
  assert.deepEqual(p.slept, [500, 2000]);
});

test('no answer at all is a temporary problem too', async () => {
  const p = provider(new TypeError('fetch failed'));
  await assert.rejects(refresh(mint, { fetch: p.fetch, sleep: p.sleep }), { message: 'The provider had a temporary problem (no answer). Try again in a moment.' });
  assert.equal(p.calls, 3);
});

test('an ended sign-in and a refusal are never tried again', async () => {
  const gone = provider(() => answer(400, { error: 'invalid_grant' }));
  await assert.rejects(refresh(mint, { fetch: gone.fetch, sleep: gone.sleep }), /sign the connector in again/);
  assert.equal(gone.calls, 1);
  const refused = provider(() => answer(401, { error: 'invalid_client' }));
  await assert.rejects(refresh(mint, { fetch: refused.fetch, sleep: refused.sleep }), { message: 'The provider refused the refresh (invalid_client).' });
  assert.equal(refused.calls, 1);
});

test('a Retry-After the person would not wait for ends the tries at once', async () => {
  const p = provider(() => answer(429, {}, { 'retry-after': '60' }));
  await assert.rejects(refresh(mint, { fetch: p.fetch, sleep: p.sleep }), /temporary problem \(429\)/);
  assert.equal(p.calls, 1);
});

test('a mint request name cut at 120 keeps a whole emoji', () => {
  const box = { v: 2, epk: 'epk', box: 'sealed' };
  const got = readMint({ vault: 'work', item: 'a'.repeat(26), box, keep: box, name: `${'n'.repeat(119)}📅tail` });
  assert.equal(got.name, `${'n'.repeat(119)}📅`);
});

// The cases the phones run too (web/connmint.cases.json): file contents compare as JSON.
const asJson = (b) => ({ ...b, files: (b.files ?? []).map((f) => ({ ...f, content: JSON.parse(f.content) })) });
test('connmint cases: the compat date and clearRotate', () => {
  assert.equal(CLAIM_MINT_COMPAT_UNTIL, Date.parse(cases.compatUntil));
  for (const c of cases.clearRotate) assert.equal(clearRotate(c.oldServer, Date.parse(c.at)), c.expect, c.name);
});
test('connmint cases: rotate', () => {
  for (const c of cases.rotate) assert.deepEqual(asJson(rotate(c.bundle, { refreshToken: c.refreshToken }, c.clear)), asJson(c.expect), c.name);
});
test('connmint cases: claimed', () => {
  for (const c of cases.claimed) {
    const shown = readMint(c.shown);
    if (c.expect === null) assert.throws(() => claimedMint(shown, c.fresh), /changed since it was shown/, c.name);
    else {
      const at = claimedMint(shown, c.fresh);
      assert.deepEqual({ vault: at.mint.vault, item: at.mint.item, moved: at.moved }, c.expect, c.name);
    }
  }
});
