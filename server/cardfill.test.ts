// Credit cards from 1Password (docs/logins.md, "Credit cards"): parsing (no secret in the meta), always on request,
// one approval = one fill, the Mac's dialog text, and the fill itself in a real Chrome: a payment form whose card
// fields live in a cross-origin iframe (a stand-in for Stripe Elements on js.stripe.com), a field that only takes real
// typing, the pay button only with submit, a lookalike top page gets nothing, and an agent reading the field gets
// the number scrubbed. Fake card numbers only (test numbers), fake 1Password.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createECDH } from 'node:crypto';
import { _setLang } from './macprompt.ts';

// The Touch ID sheet's words follow the computer's language; these tests read the English ones.
_setLang('en');

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cards-'));
process.env.TASKDESK_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cards-secrets-'));
const sl = await import('./sitelogins.ts');
const sealed = await import('./sealed.ts');
const op = await import('./onepass.ts');
const flow = await import('./loginflow.ts');
const cf = await import('./cardfill.ts');
const macEnd = await import('./loginsmac.ts');
const { chromeBin, withChrome } = await import('./testchrome.ts');
const { until } = await import('./testuntil.ts');

const keep = setInterval(() => {}, 1000);
after(() => clearInterval(keep));

const NUMBER = '4242424242424242';
const CVC = '737';
/** The code as a value of its own: random base64 (sealed tokens, signatures) can hold "737" by chance. */
const hasCvc = (s: string) => /(?<![A-Za-z0-9+/])737(?![A-Za-z0-9+/=])/.test(s);
const TOKEN = `ops_${'C'.repeat(60)}`;
const VAULT = 'Server Prod (Freigabe)';
const SLUG = sl.slugOf(VAULT);
const CARD = 'eeeeeeeeeecard0001';
const cardJson = (id = CARD, number = NUMBER) =>
  JSON.stringify({
    id,
    title: 'Company card',
    category: 'CREDIT_CARD',
    fields: [
      { id: 'cardholder', type: 'STRING', label: 'cardholder name', value: 'Ann Example' },
      { id: 'type', type: 'CREDIT_CARD_TYPE', label: 'type', value: 'visa' },
      { id: 'ccnum', type: 'CREDIT_CARD_NUMBER', label: 'number', value: number.replace(/(\d{4})/g, '$1 ').trim() },
      { id: 'cvv', type: 'CONCEALED', label: 'verification number', value: CVC },
      { id: 'expiry', type: 'MONTH_YEAR', label: 'expiry date', value: '202712' },
      { id: 'zip', type: 'STRING', label: 'ZIP code', value: '10115' },
    ],
  });
const opCalls: string[][] = [];
const fakeOp: import('./onepass.ts').OpRunner = async (token, args) => {
  opCalls.push(args);
  if (token !== TOKEN) throw new Error("1Password: You don't have access to this vault.");
  if (args[0] === 'item' && args[1] === 'get' && args[2] === CARD) return cardJson();
  throw new Error('unexpected op call');
};
const phone = (() => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return { pub: e.getPublicKey().toString('base64'), priv: e.getPrivateKey() };
})();
const aad = sealed.aadFor('release', 'alice', SLUG);
function setup() {
  sl._reset();
  opCalls.length = 0;
  sl.setPhoneKey('alice', phone.pub, undefined);
  sl.putVault('alice', { name: VAULT, account: 'x', tier: 'request', sealed: sealed.seal(phone.pub, TOKEN, aad), tokenHash: sl.tokenHashOf(TOKEN), index: [], cards: [{ id: CARD, title: 'Company card', last4: '4242', exp: '12/2027' }] });
}
const phoneApprove = (id: string) => sl.approveLogin('alice', id, { [SLUG]: sealed.open(phone.priv, phone.pub, sl.vaultsOf('alice')[0].sealed!, aad) }, 1, fakeOp);
const ctx = { person: 'alice', taskId: 't1', taskTitle: 'Upgrade', name: 'Ann' };

test('payment processor hosts: exact hosts only (Zuora too), never a whole parent domain', () => {
  assert.ok(cf.isProcessor('www.zuora.com'));
  assert.ok(cf.frameAllowed('https://www.zuora.com/apps/PublicHostedPageLite.do?method=requestPage', 'github.com'));
  assert.ok(!cf.isProcessor('evil.zuora.com'));
  assert.ok(!cf.frameAllowed('http://www.zuora.com/apps/PublicHostedPageLite.do', 'github.com'));
  assert.ok(cf.isProcessor('js.stripe.com'));
});

test('1Password card items: the meta has only title, last 4 and expiry; the secrets parse (MM/YY, spaces)', () => {
  const { meta, secrets } = op.parseCard(cardJson());
  assert.deepEqual(meta, { id: CARD, title: 'Company card', last4: '4242', exp: '12/2027' });
  assert.deepEqual(secrets, { number: NUMBER, name: 'Ann Example', expMonth: '12', expYear: '2027', cvc: CVC, zip: '10115' });
  assert.deepEqual(op.parseExpiry('3/28'), { month: '03', year: '2028' });
  assert.deepEqual(op.parseExpiry('2031/10'), { month: '10', year: '2031' });
  // The op CLI path finds the expiry like the SDK path: an empty or filled "valid from" first is not the expiry, a
  // field a person added ("Gültig bis", text) is; the item's change time comes along (not secret).
  const de = op.parseCard(JSON.stringify({ id: CARD, title: 'Company card', category: 'CREDIT_CARD', updated_at: '2026-11-28T20:22:22Z', fields: [
    { id: 'ccnum', type: 'CREDIT_CARD_NUMBER', label: 'Nummer', value: NUMBER },
    { id: 'validFrom', type: 'MONTH_YEAR', label: 'Gültig ab', value: '202110' },
    { id: 'expiry', type: 'MONTH_YEAR', label: 'Ablaufdatum', value: '' },
    { id: 'x1', type: 'STRING', label: 'Gültig bis', value: '10/31' },
  ] }));
  assert.equal(de.meta?.exp, '10/2031');
  assert.equal(de.secrets?.changedAt, '2026-11-28T20:22:22.000Z');
  assert.equal(op.parseExpiry('13/28'), null);
  assert.equal(op.parseCard(JSON.stringify({ id: CARD, category: 'LOGIN' })).meta, null);
  const list = op.parseCardList(JSON.stringify([{ id: CARD, title: 'Company card', category: 'CREDIT_CARD', additional_information: '•••• 4242' }, { id: 'x', category: 'LOGIN' }]));
  assert.deepEqual(list, [{ id: CARD, title: 'Company card', last4: '4242' }]);
  // The index the server keeps: nothing secret survives cleaning.
  setup();
  sl.setIndex('alice', { name: VAULT, cards: [{ id: CARD, title: 'Company card', last4: '4242', exp: '12/2027', number: NUMBER, cvc: CVC } as never, { id: 'bad', last4: '42' } as never] });
  assert.deepEqual(sl.vaultsOf('alice')[0].cards, [{ id: CARD, title: 'Company card', last4: '4242', exp: '12/2027' }]);
  assert.ok(!fs.readFileSync(sl._file, 'utf8').includes(NUMBER));
});

test('a card whose expiry the SDK gives as "Unsupported" with no value: read through a secret reference (Mac and iPhone)', async () => {
  const require = (await import('node:module')).createRequire(import.meta.url);
  const ops = require('./vaultops.cjs');
  const VID = 'vvvvvvvvvvvvvvvvvvvvvvvvvv';
  // The shape 1Password's SDK (0.5.0, 0.6.0) returns for a German card: expiry "Unsupported", no value, sectionId null.
  const item = {
    id: 'quoqeqwdu2g3gaggkd5etctrz4',
    title: 'X Card',
    category: 'CreditCard',
    vaultId: VID,
    updatedAt: '2026-11-28T20:22:22Z',
    fields: [
      { id: 'cardholder', title: 'Karteninhaber', fieldType: 'Text', value: 'Ann Example', sectionId: '' },
      { id: 'type', title: 'Typ', fieldType: 'CreditCardType', value: 'mc', sectionId: '' },
      { id: 'ccnum', title: 'Kartennummer', fieldType: 'CreditCardNumber', value: NUMBER, sectionId: '' },
      { id: 'cvv', title: 'Kartenprüfnummer', fieldType: 'Concealed', value: CVC, sectionId: '' },
      { id: 'expiry', title: 'Gültigkeitsdatum', fieldType: 'Unsupported', value: '', details: null, sectionId: null },
      { id: 'validFrom', title: 'Gültig ab', fieldType: 'MonthYear', value: '', sectionId: '' },
      { id: 'pin', title: 'PIN', fieldType: 'Concealed', value: '1234', sectionId: 'details' },
    ],
  };
  // The parser alone finds nothing (and says why, shapes only).
  const plain = ops.cardOf(item);
  assert.equal(plain.meta.exp, undefined);
  assert.match(plain.meta.expHint, /Gültigkeitsdatum \(Unsupported\): empty/);
  const refs: string[] = [];
  const client = {
    secrets: { resolve: async (ref: string) => (refs.push(ref), ref === `op://${VID}/${item.id}/expiry` ? '10/2031' : Promise.reject(new Error('unable to read value from field'))) },
    items: { get: async () => item, getAll: async (_v: string, ids: string[]) => ({ individualResponses: ids.map(() => ({ content: item })) }) },
  };
  const r = await ops.read(client, VID, item.id);
  assert.equal(r.meta.exp, '10/2031');
  assert.equal(r.meta.expHint, undefined);
  assert.equal(r.secrets.expMonth, '10');
  assert.equal(r.secrets.expYear, '2031');
  assert.deepEqual(refs, [`op://${VID}/${item.id}/expiry`], 'only the expiry field, never "Gültig ab"');
  assert.ok(!JSON.stringify(r.meta).includes(NUMBER) && !hasCvc(JSON.stringify(r.meta)), 'no secret in the meta');
  // The list (Mac and iPhone sync) reads it the same way; the record carries the new reader version.
  const list = await ops.listing({ ...client, items: { ...client.items, list: async () => [item] } }, VID, {});
  assert.deepEqual(list.cards, [{ id: item.id, title: 'X Card', last4: '4242', exp: '10/2031' }]);
  // A card the old reader saw (reader 2, no expiry) is read again although the item did not change.
  const stale = { [item.id]: { version: new Date(item.updatedAt).getTime(), meta: plain.meta, kind: 'card', reader: 2 } };
  assert.equal((await ops.listing({ ...client, items: { ...client.items, list: async () => [item] } }, VID, stale)).cards[0].exp, '10/2031');
  // A resolve that fails too keeps the hint; a client without secrets (an old fake) changes nothing.
  const failing = { ...client, secrets: { resolve: async () => Promise.reject(new Error('unable to read value from field')) } };
  assert.match((await ops.read(failing, VID, item.id)).meta.expHint, /Unsupported/);
  assert.equal((await ops.read({ items: client.items }, VID, item.id)).meta.exp, undefined);
  // An expiry the parser finds asks nothing more.
  refs.length = 0;
  const good = { ...item, fields: item.fields.map((f) => (f.id === 'expiry' ? { ...f, fieldType: 'MonthYear', value: '203110' } : f)) };
  assert.equal((await ops.read({ ...client, items: { ...client.items, get: async () => good } }, VID, item.id)).meta.exp, '10/2031');
  assert.deepEqual(refs, []);
  // And the server shows it.
  setup();
  sl.setIndex('alice', { name: VAULT, cards: list.cards });
  assert.match(flow.cardList(ctx).text, /X Card •••• 4242, expires 10\/2031/);
});

test('card_fill: always asks, one approval = one fill, then it asks again; never from a free vault', async () => {
  setup();
  const fills: import('./cardfill.ts').CardRequest[] = [];
  const deps: import('./loginflow.ts').FlowDeps = {
    tab: async () => ({ profile: 'alice', targetId: 'T1', url: 'https://portal.example.com/upgrade', title: 'Upgrade' }),
    fill: async () => ({}) as never,
    fillCard: async (_p, _t, req) => (fills.push(req), { ok: true, host: 'portal.example.com', filled: ['number', 'exp', 'cvc'], frames: ['js.stripe.com'], submitted: false }),
    run: fakeOp,
    waitMs: 3_000,
  };
  assert.match(flow.cardList(ctx).text, /Company card •••• 4242, expires 12\/2027 · Server Prod/);
  assert.ok(!flow.cardList(ctx).text.includes(NUMBER));
  assert.match((await flow.cardFill(ctx, {}, deps)).text, /reason/);
  const p = flow.cardFill(ctx, { reason: 'Upgrade the account', amount: '$20.00' }, deps);
  await new Promise((r) => setTimeout(r, 30));
  const g = sl.loginGrantsOf('alice')[0];
  assert.equal(g.kind, 'card');
  assert.equal(g.amount, '$20.00');
  assert.deepEqual(g.sites, ['example.com']);
  assert.equal(g.submit, false);
  // The phone sees the card's title and last 4, never more.
  const view = JSON.stringify(sl.phoneView('alice'));
  assert.ok(view.includes('Company card •••• 4242') && !view.includes(NUMBER) && !hasCvc(view));
  // The Mac's dialog says what it is.
  const a = sl.macAskOf(g);
  assert.equal(a, null, 'no Mac added: only the iPhone');
  const r0 = await phoneApprove(g.id);
  assert.equal(r0.state, 'active');
  assert.deepEqual(opCalls.map((c) => c.slice(0, 3)), [['item', 'get', CARD]]);
  const r = await p;
  assert.ok(!r.isError, r.text);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].values.number, NUMBER);
  assert.equal(fills[0].submit, false);
  assert.ok(!r.text.includes(NUMBER) && !r.text.includes(CVC));
  // Used up: the next payment asks again.
  assert.equal(sl.getLoginGrant(g.id)!.state, 'ended');
  assert.equal(sl.getLoginGrant(g.id)!.endedBy, 'used');
  const again = await flow.cardFill(ctx, { reason: 'again' }, { ...deps, waitMs: 10 });
  assert.ok(again.waiting, again.text);
  assert.equal(fills.length, 1);
  // A login request of the same task never joins a card request (and the other way round).
  const login = sl.requestLogin({ person: 'alice', taskId: 't1', taskTitle: 'x', reason: 'sign in', site: 'example.com', host: 'portal.example.com', vaults: [SLUG] });
  assert.equal(login.joined, false);
  // A card in a free vault never fills.
  sl.putVault('alice', { name: 'Server', account: 'x', tier: 'free', token: `ops_${'F'.repeat(60)}`, cards: [{ id: 'ffffffffffcard0001', title: 'Free card', last4: '1111' }] });
  assert.match((await flow.cardFill({ ...ctx, taskId: 't9' }, { reason: 'x pay', item_id: 'ffffffffffcard0001' }, deps)).text, /free vault/);
  // Not https, or a lookalike tab after the approval: nothing.
  assert.match((await flow.cardFill({ ...ctx, taskId: 't8' }, { reason: 'pay' }, { ...deps, tab: async () => ({ profile: 'alice', targetId: 'T1', url: 'http://portal.example.com/', title: '' }) })).text, /not on https/);
});

test('submit only when asked and approved; a deny is final; the approval page names the amount on the Mac', async () => {
  setup();
  const fills: import('./cardfill.ts').CardRequest[] = [];
  const deps: import('./loginflow.ts').FlowDeps = {
    tab: async () => ({ profile: 'alice', targetId: 'T1', url: 'https://portal.example.com/upgrade', title: '' }),
    fill: async () => ({}) as never,
    fillCard: async (_p, _t, req) => (fills.push(req), { ok: true, host: 'portal.example.com', filled: ['number', 'exp', 'cvc'], frames: [], submitted: req.submit }),
    run: fakeOp,
    waitMs: 3_000,
  };
  const p = flow.cardFill(ctx, { reason: 'Upgrade', amount: '$20', submit: true }, deps);
  await new Promise((r) => setTimeout(r, 30));
  const g = sl.loginGrantsOf('alice')[0];
  assert.equal(g.submit, true);
  const t = macEnd.askText({ id: g.id, rev: 1, person: 'alice', taskTitle: g.taskTitle, reason: g.reason, sites: g.sites, items: [{ title: g.items[0].title, host: 'portal.example.com', vault: VAULT }], minutes: g.minutes, sealed: {}, vaultNames: { [SLUG]: VAULT }, kind: 'card', amount: '$20', submit: true });
  assert.equal(t.title, 'Dreamshift: pay $20 on example.com?');
  assert.match(t.info, /One payment, Dreamshift presses pay/);
  await phoneApprove(g.id);
  const r = await p;
  assert.match(r.text, /pay button was pressed/);
  assert.equal(fills[0].submit, true);
  const q = flow.cardFill({ ...ctx, taskId: 't2' }, { reason: 'Other' }, deps);
  await new Promise((r2) => setTimeout(r2, 30));
  sl.denyLogin('alice', sl.loginGrantsOf('alice')[0].id);
  assert.match((await q).text, /denied/);
  assert.equal(fills.length, 1);
});

test('a late approval pays only what it showed: a new card_fill replaces the open request; another amount or submit asks again', async () => {
  setup();
  const fills: import('./cardfill.ts').CardRequest[] = [];
  const deps: import('./loginflow.ts').FlowDeps = {
    tab: async () => ({ profile: 'alice', targetId: 'T1', url: 'https://portal.example.com/upgrade', title: '' }),
    fill: async () => ({}) as never,
    fillCard: async (_p, _t, req) => (fills.push(req), { ok: true, host: 'portal.example.com', filled: ['number', 'exp', 'cvc'], frames: [], submitted: req.submit }),
    run: fakeOp,
    waitMs: 10,
  };
  const c = { ...ctx, taskId: 't5' };
  assert.ok((await flow.cardFill(c, { reason: 'Plan A', amount: '$20' }, deps)).waiting);
  const first = sl.loginGrantsOf('alice').find((g) => g.taskId === 't5' && g.state === 'pending')!;
  assert.ok((await flow.cardFill(c, { reason: 'Plan B', amount: '$50' }, deps)).waiting);
  assert.equal(sl.getLoginGrant(first.id)!.state, 'expired');
  assert.equal(sl.getLoginGrant(first.id)!.endedBy, 'replaced');
  const open = sl.loginGrantsOf('alice').filter((g) => g.taskId === 't5' && g.state === 'pending');
  assert.equal(open.length, 1, 'one open card request for the site');
  assert.equal(open[0].amount, '$50');
  await assert.rejects(phoneApprove(first.id), /expired already/);
  assert.equal((await phoneApprove(open[0].id)).state, 'active');
  // Another amount, or pressing pay when the approval did not: not filled, a new request instead.
  assert.ok((await flow.cardFill(c, { reason: 'Plan B', amount: '$20' }, deps)).waiting);
  assert.ok((await flow.cardFill(c, { reason: 'Plan B', amount: '$50', submit: true }, deps)).waiting);
  assert.equal(fills.length, 0);
  assert.equal(sl.getLoginGrant(open[0].id)!.state, 'active', 'kept for the payment it showed');
  // The approved payment: filled.
  const r = await flow.cardFill(c, { reason: 'Plan B', amount: '$50' }, deps);
  assert.ok(!r.isError && !r.waiting, r.text);
  assert.equal(fills.length, 1);
});

test('card_fill says plainly what the item lacks (no expiry date) and never presses pay then', async () => {
  setup();
  sl.putVault('alice', { ...sl.vaultsOf('alice')[0], cards: [{ id: CARD, title: 'Company card', last4: '4242' }] });
  assert.match(flow.cardList(ctx).text, /Company card •••• 4242, no expiry date in the password manager/);
  // A hint about the fields (shapes only) shows; one with a real digit is dropped by the server.
  sl.setIndex('alice', { name: VAULT, cards: [{ id: CARD, title: 'Company card', last4: '4242', expHint: 'Ablaufdatum (MonthYear): 999999' }] });
  assert.match(flow.cardList(ctx).text, /no expiry date in the password manager \(fields that could hold it: Ablaufdatum \(MonthYear\): 999999\)/);
  sl.setIndex('alice', { name: VAULT, cards: [{ id: CARD, title: 'Company card', last4: '4242', expHint: 'Gültigkeitsdatum (Unsupported): empty' }] });
  assert.match(flow.cardList(ctx).text, /fields that could hold it: Gültigkeitsdatum \(Unsupported\): empty\)/);
  assert.doesNotMatch(flow.cardList(ctx).text, /types the expiry|Gültig bis/, 'no advice to retype the expiry: Dreamshift reads it itself');
  sl.setIndex('alice', { name: VAULT, cards: [{ id: CARD, title: 'Company card', last4: '4242', expHint: 'Notes (Text): 4242' }] });
  assert.equal(sl.vaultsOf('alice')[0].cards?.[0].expHint, undefined);
  sl.putVault('alice', { ...sl.vaultsOf('alice')[0], cards: [{ id: CARD, title: 'Company card', last4: '4242' }] });
  const deps: import('./loginflow.ts').FlowDeps = {
    tab: async () => ({ profile: 'alice', targetId: 'T1', url: 'https://checkout.example.com/pay', title: '' }),
    fill: async () => ({}) as never,
    fillCard: async () => ({ ok: true, host: 'checkout.example.com', filled: ['number', 'cvc'], frames: ['js.stripe.com'], submitted: false, error: 'incomplete', missing: ['exp'], lacking: ['exp'] }),
    run: fakeOp,
    waitMs: 3_000,
  };
  const p = flow.cardFill(ctx, { reason: 'Pay the plan', submit: true }, deps);
  await new Promise((r) => setTimeout(r, 30));
  await phoneApprove(sl.loginGrantsOf('alice')[0].id);
  const r = await p;
  assert.match(r.text, /^Filled card number, security code/);
  assert.match(r.text, /the card item in the password manager has no expiry date: ask Ann to add it/);
  assert.match(r.text, /type it yourself if Ann gave it to you/);
  assert.match(r.text, /pay button was not pressed because the form is not complete/);
  assert.doesNotMatch(r.text, /Not filled: expiry/, 'said once, not twice');
  // Which device read the card and when: a stale read or an edit of another copy of the card shows.
  assert.match(r.text, /Ann's phone read the card live from the password manager at \d{4}-\d\d-\d\d \d\d:\d\d UTC \(vault [^,]+, item_id /);
  const g = { by: 'mac' as const, decidedAt: Date.parse('2026-12-04T12:52:45Z'), cardChangedAt: '2026-11-28T20:22:22.000Z', card: { vault: SLUG, id: CARD, title: 'Company card', last4: '4242' }, vaults: [SLUG] };
  const note = flow.readNote(g, ctx);
  assert.match(note, /^Ann's computer read the card live from the password manager at 2026-12-04 12:52 UTC \(vault .+, item_id .+, item last changed in the password manager 2026-11-28 20:22 UTC\)\./);
  assert.match(note, /An edit made after 2026-11-28 20:22 UTC is not in this item/);
  assert.match(flow.cardLackingText(['exp'], 'Ann', note), /has no expiry date: .* Ann's computer read the card/);
  assert.equal(flow.cardLackingText([], 'Ann'), '');
  assert.match(flow.cardLackingText(['zip', 'country', 'exp'], 'Ann'), /billing ZIP \/ postal code, billing country and expiry date/);
});

// ---------- the fill in a real Chrome ----------

/** Waits until this tab's page and its own card iframe have loaded (on a busy machine that takes seconds; another
 * tab's iframe never counts). */
async function formReady(cdp: import('./cdpmux.ts').CdpCaller, tab: string) {
  const loaded = async (targetId: string) => {
    const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    try {
      const v = await cdp.call<{ result: { value: boolean } }>('Runtime.evaluate', { expression: `document.readyState === 'complete' && document.querySelectorAll('input').length > 0`, returnByValue: true }, sessionId);
      return v.result.value === true;
    } finally {
      await cdp.call('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };
  for (let i = 0; i < 150; i++) {
    const { targetInfos } = await cdp.call<{ targetInfos: { targetId: string; type: string; url: string; parentId?: string }[] }>('Target.getTargets');
    const frame = targetInfos.find((t) => t.type === 'iframe' && t.parentId === tab && t.url.includes('/elements'));
    if (frame && (await loaded(tab).catch(() => false)) && (await loaded(frame.targetId).catch(() => false))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the payment form did not load in 15 s');
}


test('a payment form with its fields in a cross-origin iframe: filled, masked, scrubbed; a lookalike page gets nothing', { skip: !chromeBin && 'needs Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cardchrome-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=test'], { stdio: 'ignore' });
  let paid = 0;
  const top = (port: number) => `<!doctype html><title>Upgrade</title>
    <form onsubmit="event.preventDefault(); fetch('/paid')">
      <input name="cardholder-name" autocomplete="cc-name" placeholder="Name on card">
      <input name="phone_number" autocomplete="tel" placeholder="Phone number" id="phone">
      <input name="vat_number" placeholder="VAT number" id="vat">
      <iframe src="https://js.stripe.com:${port}/elements" style="width:400px;height:200px" name="__privateStripeFrame"></iframe>
      <button type="submit">Pay $20.00</button>
    </form>`;
  const frame = `<!doctype html><title>card</title>
    <input name="cardnumber" autocomplete="cc-number" placeholder="Card number">
    <input name="exp-date" autocomplete="cc-exp" placeholder="MM / YY">
    <input name="cvc" autocomplete="cc-csc" placeholder="CVC" id="cvc">
    <input name="postal" autocomplete="postal-code" placeholder="ZIP">
    <script>
      const n = document.querySelector('[name=cardnumber]');
      // Formats itself, like Stripe: groups of four.
      n.addEventListener('input', () => { n.value = n.value.replace(/\\D/g, '').replace(/(\\d{4})(?=\\d)/g, '$1 '); });
      // Takes only real typing (untrusted input is thrown away).
      const c = document.getElementById('cvc');
      c.addEventListener('input', (e) => { if (!e.isTrusted) c.value = ''; });
    </script>`;
  const srv = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (req, res) => {
    const port = (srv.address() as { port: number }).port;
    if (req.url === '/paid') paid++;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.headers.host?.startsWith('js.stripe.com') ? frame : top(port));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  try {
    await withChrome(['--ignore-certificate-errors', '--site-per-process', '--host-resolver-rules=MAP portal.example.com 127.0.0.1, MAP js.stripe.com 127.0.0.1, MAP portal.example.org 127.0.0.1'], async ({ cdp, mux }) => {
      paid = 0;
      const open = async (url: string) => {
        const { targetId } = await cdp.call<{ targetId: string }>('Target.createTarget', { url });
        await formReady(cdp, targetId);
        return targetId;
      };
      const values = { number: NUMBER, name: 'Ann Example', expMonth: '12', expYear: '2027', cvc: CVC, zip: '10115' };
      // A lookalike top page (portal.example.org) for the site example.com: nothing.
      const evil = await open(`https://portal.example.org:${port}/`);
      const bad = await cf.fillCardTab(cdp, evil, { values, site: 'example.com', submit: true });
      assert.equal(bad.error, 'host');
      assert.equal(paid, 0);

      const tab = await open(`https://portal.example.com:${port}/`);
      mux.redact([NUMBER, NUMBER.replace(/(\d{4})(?=\d)/g, '$1 ')], 60_000);
      mux.redactShort([CVC], 60_000);
      const r = await cf.fillCardTab(cdp, tab, { values, site: 'example.com', submit: false });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(new Set(r.filled), new Set(['name', 'number', 'exp', 'cvc', 'zip']));
      assert.deepEqual(r.frames.sort(), ['js.stripe.com', 'portal.example.com'].sort());
      assert.equal(r.submitted, false);
      assert.equal(r.error, undefined, JSON.stringify(r.missing));
      assert.ok(!JSON.stringify(r).includes(NUMBER) && !JSON.stringify(r).includes(`"${CVC}"`));
      // What the page has now (read by Dreamshift itself, inside the iframe's own target).
      const { targetInfos } = await cdp.call<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
      const iframe = (targetInfos as { targetId: string; type: string; url: string; parentId?: string }[]).find((t) => t.type === 'iframe' && t.parentId === tab)!;
      assert.ok(iframe, 'the card fields are in an out-of-process iframe');
      const read = async (c: typeof cdp, expr: string) => {
        const { sessionId } = await c.call<{ sessionId: string }>('Target.attachToTarget', { targetId: iframe.targetId, flatten: true });
        const v = await c.call<{ result: { value: string } }>('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId);
        await c.call('Target.detachFromTarget', { sessionId }).catch(() => {});
        return v.result.value;
      };
      assert.equal(await read(cdp, `JSON.stringify([...document.querySelectorAll('input')].map((e) => e.value))`), JSON.stringify(['4242 4242 4242 4242', '12 / 27', CVC, '10115']));
      assert.equal(await read(cdp, `getComputedStyle(document.querySelector('[name=cardnumber]')).webkitTextSecurity`), 'disc', 'shown as dots');
      // An agent reading the same fields gets the number and the code scrubbed.
      const { cdp: agent } = await mux.caller('agent');
      const seen = await read(agent, `JSON.stringify({ n: document.querySelector('[name=cardnumber]').value, c: document.getElementById('cvc').value })`);
      assert.ok(!seen.includes('4242 4242') && !seen.includes(`"${CVC}"`) && !seen.includes(`\\"${CVC}\\"`), seen);
      // Other number fields of the merchant's page get nothing.
      const { sessionId: ts } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: tab, flatten: true });
      const others = await cdp.call<{ result: { value: string } }>('Runtime.evaluate', { expression: `document.getElementById('phone').value + '|' + document.getElementById('vat').value`, returnByValue: true }, ts);
      assert.equal(others.result.value, '|');
      // The scrub itself: any separators (Amex 4-6-5 too), and request bodies while a card was filled.
      const scrub = (t: string) => mux.redactor.scrub(t);
      mux.redactDigits('378282246310005', 60_000);
      assert.ok(!scrub('{"v":"3782 822463 10005"}').includes('822463'));
      assert.ok(!scrub('{"v":"3782-8224-6310-005"}').includes('8224'));
      assert.ok(!scrub(JSON.stringify({ params: { request: { postData: `card[number]=x&card[cvc]=${CVC}` } } })).includes(`cvc]=${CVC}`));
      assert.equal(JSON.parse(scrub('{"a":"order 123456"}')).a, 'order 123456', 'other text stays');
      // With submit: the pay button.
      const tab2 = await open(`https://portal.example.com:${port}/`);
      const r2 = await cf.fillCardTab(cdp, tab2, { values, site: 'example.com', submit: true });
      assert.equal(r2.submitted, true);
      await new Promise((res) => setTimeout(res, 300));
      assert.equal(paid, 1);
    });
  } finally {
    srv.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Chrome's helpers may still write for a moment
    }
  }
});

test('no expiry in the item: number and code only, the form says so; a billing address block (country select, address combobox) is filled with the focus in the field', { skip: !chromeBin && 'needs Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cardaddr-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=test'], { stdio: 'ignore' });
  let paid = 0;
  // Like x.com's checkout: the card in Stripe's iframe, a billing address block on the page with a country select and
  // an address search combobox that drops untrusted input, and keyboard shortcuts on the page.
  const top = (port: number) => `<!doctype html><title>Checkout</title>
    <form onsubmit="event.preventDefault(); fetch('/paid')">
      <iframe src="https://js.stripe.com:${port}/elements" style="width:400px;height:160px"></iframe>
      <input autocomplete="billing name" placeholder="Full name">
      <select autocomplete="billing country" id="country"><option value="">Country</option><option value="US">United States</option><option value="DE">Germany</option></select>
      <input autocomplete="billing address-line1" role="combobox" aria-autocomplete="list" placeholder="Address" id="addr">
      <input autocomplete="billing postal-code" placeholder="ZIP">
      <input type="password" placeholder="Password" id="pw">
      <input type="password" autocomplete="off" placeholder="Verification code" id="otp">
      <button type="submit">Subscribe</button>
    </form>
    <script>
      window.shortcuts = 0;
      document.addEventListener('keydown', (e) => { if (!(e.target instanceof HTMLInputElement)) window.shortcuts++; });
      const a = document.getElementById('addr');
      a.addEventListener('input', (e) => { if (!e.isTrusted) a.value = ''; });
    </script>`;
  const frame = `<!doctype html><title>card</title>
    <input name="cardnumber" autocomplete="cc-number" placeholder="Card number">
    <input name="exp-date" autocomplete="cc-exp" placeholder="MM / YY">
    <label for="sc">Security code</label><input id="sc" type="password" autocomplete="off" placeholder="CVV / CVC">`;
  const srv = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (req, res) => {
    const port = (srv.address() as { port: number }).port;
    if (req.url === '/paid') paid++;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.headers.host?.startsWith('js.stripe.com') ? frame : top(port));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  try {
    await withChrome(['--ignore-certificate-errors', '--site-per-process', '--host-resolver-rules=MAP checkout.example.com 127.0.0.1, MAP js.stripe.com 127.0.0.1'], async ({ cdp, mux }) => {
      paid = 0;
      const { targetId: tab } = await cdp.call<{ targetId: string }>('Target.createTarget', { url: `https://checkout.example.com:${port}/` });
      await formReady(cdp, tab);
      const values = { number: NUMBER, cvc: CVC, name: 'Ann Example', country: 'de', address: 'Example Street 1', zip: '10115' };
      const r = await cf.fillCardTab(cdp, tab, { values, site: 'example.com', submit: true });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(new Set(r.filled), new Set(['number', 'cvc', 'name', 'country', 'address', 'zip']));
      assert.deepEqual(r.lacking, ['exp']);
      assert.deepEqual(r.missing, ['exp']);
      assert.equal(r.unfilled, undefined, 'the combobox kept the retyped address');
      assert.equal(r.submitted, false, 'no pay on an incomplete form');
      const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: tab, flatten: true });
      const v = await cdp.call<{ result: { value: string } }>('Runtime.evaluate', { expression: `JSON.stringify({ c: document.getElementById('country').value, a: document.getElementById('addr').value, s: window.shortcuts, p: document.getElementById('pw').value + document.getElementById('otp').value })`, returnByValue: true }, sessionId);
      assert.deepEqual(JSON.parse(v.result.value), { c: 'DE', a: 'Example Street 1', s: 0, p: '' }, 'a password-type security code is filled, a login password is not');
      await new Promise((res) => setTimeout(res, 200));
      assert.equal(paid, 0);
    });
  } finally {
    srv.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Chrome's helpers may still write for a moment
    }
  }
});

test("Stripe's Payment Element and Address Element in two iframes: each field gets only its own value, a filled name is replaced", { skip: !chromeBin && 'needs Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cardstripe2-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=test'], { stdio: 'ignore' });
  // Shaped like a billing page with Stripe's Payment Element (card tab) and a separate Address Element: each its own
  // iframe on js.stripe.com, the fields with Stripe's ids, names and autocomplete tokens.
  const top = (port: number) => `<!doctype html><title>Billing</title>
    <form onsubmit="event.preventDefault()">
      <iframe src="https://js.stripe.com:${port}/v3/elements-inner-payment-test.html" style="width:400px;height:220px" name="__privateStripeFrame1"></iframe>
      <iframe src="https://js.stripe.com:${port}/v3/elements-inner-address-test.html" style="width:400px;height:420px" name="__privateStripeFrame2"></iframe>
      <button type="submit">Add payment method</button>
    </form>`;
  const payment = `<!doctype html><title>payment</title>
    <label for="Field-numberInput">Card number</label><input id="Field-numberInput" name="number" autocomplete="billing cc-number" inputmode="numeric" placeholder="1234 1234 1234 1234">
    <label for="Field-expiryInput">Expiration date</label><input id="Field-expiryInput" name="expiry" autocomplete="billing cc-exp" placeholder="MM / YY">
    <label for="Field-cvcInput">Security code</label><input id="Field-cvcInput" name="cvc" autocomplete="billing cc-csc" placeholder="CVC">`;
  // The name field of a controlled input: script-set values are thrown away, and on focus the caret goes to the start
  // (a re-render), so text typed without replacing lands in front of the old value.
  const address = `<!doctype html><title>address</title>
    <label for="Field-nameInput">Full name</label><input id="Field-nameInput" name="name" autocomplete="billing name" value="Example Company GmbH">
    <label for="Field-countryInput">Country or region</label><select id="Field-countryInput" name="country" autocomplete="billing country"><option value="US">United States</option><option value="DE">Germany</option></select>
    <label for="Field-addressLine1Input">Address line 1</label><input id="Field-addressLine1Input" name="addressLine1" autocomplete="billing address-line1" placeholder="Street address">
    <label for="Field-addressLine2Input">Address line 2</label><input id="Field-addressLine2Input" name="addressLine2" autocomplete="billing address-line2" placeholder="Apt., suite, unit number, etc. (optional)">
    <label for="Field-localityInput">City</label><input id="Field-localityInput" name="locality" autocomplete="billing address-level2">
    <label for="Field-postalCodeInput">Postal code</label><input id="Field-postalCodeInput" name="postalCode" autocomplete="billing postal-code">
    <label for="Field-administrativeAreaInput">State</label><input id="Field-administrativeAreaInput" name="administrativeArea" autocomplete="billing address-level1">
    <label for="Field-phoneNumberInput">Phone number</label><input id="Field-phoneNumberInput" name="phone" autocomplete="billing tel" placeholder="(201) 555-0123">
    <script>
      const n = document.getElementById('Field-nameInput');
      let last = n.value;
      n.addEventListener('input', (e) => { if (!e.isTrusted) n.value = last; else last = n.value; });
      n.addEventListener('focus', () => setTimeout(() => n.setSelectionRange(0, 0), 0));
    </script>`;
  const srv = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (req, res) => {
    const port = (srv.address() as { port: number }).port;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.headers.host?.split(':')[0] !== 'js.stripe.com' ? top(port) : req.url?.includes('address') ? address : payment);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  try {
    await withChrome(['--ignore-certificate-errors', '--site-per-process', '--host-resolver-rules=MAP cloud.example.com 127.0.0.1, MAP js.stripe.com 127.0.0.1'], async ({ cdp }) => {
      const { targetId: tab } = await cdp.call<{ targetId: string }>('Target.createTarget', { url: `https://cloud.example.com:${port}/billing` });
      const frameOf = async (part: string) => {
        const { targetInfos } = await cdp.call<{ targetInfos: { targetId: string; type: string; url: string; parentId?: string }[] }>('Target.getTargets');
        return targetInfos.find((t) => t.type === 'iframe' && t.parentId === tab && t.url.includes(part));
      };
      const read = async (targetId: string, expr: string) => {
        const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
        try {
          return (await cdp.call<{ result: { value: string } }>('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result.value;
        } finally {
          await cdp.call('Target.detachFromTarget', { sessionId }).catch(() => {});
        }
      };
      const ready = `String(document.readyState === 'complete' && document.querySelectorAll('input').length > 0)`;
      let pay: Awaited<ReturnType<typeof frameOf>>;
      let addr: Awaited<ReturnType<typeof frameOf>>;
      await until('both Stripe iframes loaded', async () => {
        pay = await frameOf('inner-payment');
        addr = await frameOf('inner-address');
        return !!pay && !!addr && (await read(pay.targetId, ready).catch(() => '')) === 'true' && (await read(addr.targetId, ready).catch(() => '')) === 'true';
      }, 15_000);
      const values = { number: NUMBER, cvc: CVC, expMonth: '12', expYear: '2027', name: 'Ann Example', address: 'Example Street 1', city: 'Berlin', zip: '10115', country: 'de' };
      // Another tab in front: the form's tab has no focus (as on a busy machine), and the name still gets typed.
      await cdp.call('Target.createTarget', { url: 'about:blank' });
      const r = await cf.fillCardTab(cdp, tab, { values, site: 'example.com', submit: false });
      assert.equal(r.ok, true, JSON.stringify(r));
      const nameNow = await read(addr!.targetId, `document.getElementById('Field-nameInput').value.length + ' chars'`);
      assert.deepEqual(new Set(r.filled), new Set(['number', 'exp', 'cvc', 'name', 'country', 'address', 'city', 'zip']), `${JSON.stringify(r)} name field: ${nameNow}`);
      assert.equal(r.error, undefined, JSON.stringify(r));
      assert.equal(r.unfilled, undefined, JSON.stringify(r));
      const cardSide = JSON.parse(await read(pay!.targetId, `JSON.stringify([...document.querySelectorAll('input')].map((e) => e.value))`));
      assert.deepEqual(cardSide, [NUMBER, '12 / 27', CVC]);
      const addrSide = JSON.parse(await read(addr!.targetId, `JSON.stringify(Object.fromEntries([...document.querySelectorAll('input, select')].map((e) => [e.name, e.value + (getComputedStyle(e).webkitTextSecurity === 'disc' ? ' (dots)' : '')])))`));
      assert.deepEqual(addrSide, { name: 'Ann Example', country: 'DE', addressLine1: 'Example Street 1', addressLine2: '', locality: 'Berlin', postalCode: '10115', administrativeArea: '', phone: '' }, 'the address values only, the name replaced, not appended');
      const all = JSON.stringify(addrSide);
      assert.ok(!all.includes('4242') && !hasCvc(all), 'only address values in the address iframe');
    });
  } finally {
    srv.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Chrome's helpers may still write for a moment
    }
  }
});

test('1Password login and card titles, card holder and address fields cut at their limit keep whole characters', () => {
  const title = `${'t'.repeat(119)}\u{1F600}tail`;
  const long = (c: string) => `${c.repeat(199)}\u{1F600}tail`;
  const login = op.parseList(JSON.stringify([{ id: 'l1', title, category: 'LOGIN', urls: [{ href: 'https://example.com' }] }]));
  assert.equal(login[0].title, 't'.repeat(119));
  const item = op.parseItem(JSON.stringify({ id: 'l1', title, urls: [{ href: 'https://example.com' }], fields: [] }));
  assert.equal(item.meta?.title, 't'.repeat(119));
  const cards = op.parseCardList(JSON.stringify([{ id: 'c1', title, category: 'CREDIT_CARD', additional_information: '4242' }]));
  assert.equal(cards[0].title, 't'.repeat(119));
  const card = op.parseCard(JSON.stringify({
    id: 'c1',
    title,
    category: 'CREDIT_CARD',
    fields: [
      { id: 'ccnum', type: 'CREDIT_CARD_NUMBER', label: 'number', value: NUMBER },
      { id: 'cardholder', type: 'STRING', label: 'cardholder name', value: title },
      { id: 'addr', type: 'ADDRESS', label: 'address', value: { zip: long('z'), street: long('a'), city: long('c'), country: long('o') } },
    ],
  }));
  assert.equal(card.meta?.title, 't'.repeat(119));
  assert.equal(card.secrets?.name, 't'.repeat(119));
  assert.equal(card.secrets?.zip, 'z'.repeat(199));
  assert.equal(card.secrets?.address, 'a'.repeat(199));
  assert.equal(card.secrets?.city, 'c'.repeat(199));
  assert.equal(card.secrets?.country, 'o'.repeat(199));
});
