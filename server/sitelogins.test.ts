// Website logins from 1Password: tiers, host matching (anti-phishing), approvals per task + site, bundling, sealed
// tokens (ECIES with a fake phone key), the approval flow and that no secret reaches a log, a file or the agent.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH } from 'node:crypto';
import { until } from './testuntil.ts';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-logins-'));
process.env.TASKDESK_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-logins-secrets-'));
const sl = await import('./sitelogins.ts');
const sealed = await import('./sealed.ts');
const op = await import('./onepass.ts');
const flow = await import('./loginflow.ts');
const pw = await import('./pwstore.ts');
const { FILL_FN, sameSiteFrame } = await import('./loginfill.ts');
const { _personOf, _openRequests, _phoneOnly, _macGuards, _failedApprovals } = await import('./routes/sitelogins.ts');

// ---------- fakes ----------

const FREE_TOKEN = `ops_${'F'.repeat(60)}`;
const PROD_TOKEN = `ops_${'P'.repeat(60)}`;
const PRIV_TOKEN = `ops_${'Q'.repeat(60)}`;
const PASSWORD = ['fake', 'pass', 'one', '9'].join('-');
const PRIV_PASSWORD = ['fake', 'private', 'two', '7'].join('-');
const TOTP_URI = 'otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP&issuer=GitHub';

const ids = { github: 'aaaaaaaaaagithub01', gitlab: 'aaaaaaaaaagitlab01', prod: 'bbbbbbbbbbprodadm1', bank: 'ccccccccccbank0001', bank2: 'ccccccccccbank0002' };
const vaults: Record<string, { token: string; items: { id: string; title: string; url: string; user: string; password: string; otp?: string }[] }> = {
  Server: {
    token: FREE_TOKEN,
    items: [
      { id: ids.github, title: 'GitHub', url: 'https://github.com/login', user: 'bot@example.com', password: PASSWORD, otp: TOTP_URI },
      { id: ids.gitlab, title: 'GitLab', url: 'gitlab.com', user: 'bot2@example.com', password: PASSWORD },
    ],
  },
  'Server Prod (Freigabe)': { token: PROD_TOKEN, items: [{ id: ids.prod, title: 'Prod admin', url: 'https://admin.example.com', user: 'admin', password: PASSWORD }] },
  'Privat (auf Anfrage)': {
    token: PRIV_TOKEN,
    items: [
      { id: ids.bank, title: 'Bank', url: 'https://banking.mybank.de/login', user: 'me', password: PRIV_PASSWORD, otp: 'JBSWY3DPEHPK3PXP' },
      { id: ids.bank2, title: 'Bank (old)', url: 'https://mybank.de', user: 'me-old', password: 'x' },
    ],
  },
};
const opCalls: { token: string; args: string[] }[] = [];
const fakeOp: import('./onepass.ts').OpRunner = async (token, args) => {
  opCalls.push({ token, args });
  const vi = args.indexOf('--vault');
  const v = vaults[args[vi + 1]];
  if (!v || v.token !== token) throw new Error("1Password: You don't have access to this vault.");
  if (args[0] === 'item' && args[1] === 'list') return JSON.stringify(v.items.map((i) => ({ id: i.id, title: i.title, category: 'LOGIN', urls: [{ primary: true, href: i.url }], additional_information: i.user })));
  if (args[0] === 'item' && args[1] === 'get') {
    const i = v.items.find((x) => x.id === args[2]);
    if (!i) throw new Error('1Password: item not found');
    return JSON.stringify({
      id: i.id,
      title: i.title,
      category: 'LOGIN',
      urls: [{ primary: true, href: i.url }],
      fields: [
        { id: 'username', type: 'STRING', purpose: 'USERNAME', label: 'username', value: i.user },
        { id: 'password', type: 'CONCEALED', purpose: 'PASSWORD', label: 'password', value: i.password },
        ...(i.otp ? [{ id: 'otp', type: 'OTP', label: 'one-time password', value: i.otp, totp: '000000' }] : []),
      ],
    });
  }
  throw new Error('unexpected op call');
};

/** A fake phone: its own P-256 key pair; the private half stays in the test like in a Secure Enclave. */
const phone = (() => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return { pub: e.getPublicKey().toString('base64'), priv: e.getPrivateKey() };
})();

type Tab = { profile: string; targetId: string; url: string; title: string };
function browser(url: string) {
  const state = { tab: { profile: 'alice', targetId: 'T1', url, title: 'Sign in' } as Tab | null, fills: [] as import('./loginfill.ts').FillRequest[] };
  const deps: import('./loginflow.ts').FlowDeps = {
    tab: async () => state.tab,
    fill: async (_p, _t, req) => {
      state.fills.push(req);
      const host = new URL(state.tab!.url).hostname;
      const ok = req.hosts.some((h) => sl.hostMatch(h, host) > 0);
      return ok ? { ok: true, host, filled: req.password ? ['username', 'password'] : ['otp'], fields: { username: true, password: !!req.password, otp: !req.password }, submitted: req.submit } : { ok: false, host, filled: [], fields: { username: false, password: false, otp: false }, submitted: false, error: 'host' };
    },
    run: fakeOp,
    waitMs: 2_000,
  };
  return { state, deps };
}
const ctx = { person: 'alice', taskId: 't1', taskTitle: 'Deploy check', name: 'Alice' };

/** Everything the process wrote to the console during fn, and the files on disk after. */
async function captured<T>(fn: () => Promise<T>): Promise<{ out: T; logs: string }> {
  const logs: string[] = [];
  const keep = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  try {
    return { out: await fn(), logs: logs.join('\n') };
  } finally {
    Object.assign(console, keep);
  }
}
function filesText(): string {
  const all: string[] = [];
  const walk = (d: string) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) (f.isDirectory() ? walk(path.join(d, f.name)) : all.push(fs.readFileSync(path.join(d, f.name), 'utf8')));
  };
  walk(process.env.TASKDESK_DATA!);
  return all.join('\n');
}

async function setup() {
  sl._reset();
  opCalls.length = 0;
  sl.setPhoneKey('alice', phone.pub, undefined);
  sl.putVault('alice', { name: 'Server', account: 'biz.1password.eu', tier: 'free', token: FREE_TOKEN });
  for (const name of ['Server Prod (Freigabe)', 'Privat (auf Anfrage)']) {
    const slug = sl.slugOf(name);
    const index = op.parseList(await fakeOp(vaults[name].token, ['item', 'list', '--vault', name]));
    sl.putVault('alice', { name, account: 'x', tier: 'request', sealed: sealed.seal(phone.pub, vaults[name].token, sealed.aadFor('release', 'alice', slug)), tokenHash: sl.tokenHashOf(vaults[name].token), index });
  }
  opCalls.length = 0;
}

/** The fake phone approves: opens each sealed token of the request with its private key. */
function phoneApprove(grantId: string) {
  const view = sl.phoneView('alice').grants.find((g) => g.id === grantId)!;
  const tokens: Record<string, string> = {};
  for (const [slug, box] of Object.entries((view as unknown as { sealed: Record<string, import('./sealed.ts').Sealed> }).sealed)) tokens[slug] = sealed.open(phone.priv, phone.pub, box, sealed.aadFor('release', 'alice', slug));
  return sl.approveLogin('alice', grantId, tokens, view.rev, fakeOp);
}

// The waits for the phone use unref'd timers (they never hold the service open); the tests keep the loop alive.
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));

// ---------- tests ----------

test('ECIES: a token sealed to the phone key opens only with that key and that vault', () => {
  const s = sealed.seal(phone.pub, PROD_TOKEN, sealed.aadFor('release', 'alice', 'server-prod'));
  assert.equal(s.kid, sealed.keyCode(phone.pub));
  assert.ok(!JSON.stringify(s).includes(PROD_TOKEN));
  assert.equal(sealed.open(phone.priv, phone.pub, s, sealed.aadFor('release', 'alice', 'server-prod')), PROD_TOKEN);
  // Passed off as another vault's token, or another person's: refused.
  assert.throws(() => sealed.open(phone.priv, phone.pub, s, sealed.aadFor('release', 'alice', 'privat')));
  assert.throws(() => sealed.open(phone.priv, phone.pub, s, sealed.aadFor('release', 'bob', 'server-prod')));
  const other = createECDH('prime256v1');
  other.generateKeys();
  assert.throws(() => sealed.open(other.getPrivateKey(), phone.pub, s, sealed.aadFor('release', 'alice', 'server-prod')));
  assert.ok(sealed.isSealed(s, phone.pub));
  assert.ok(!sealed.isSealed(s, other.getPublicKey().toString('base64')));
  assert.throws(() => sealed.seal('AAAA', 'x', Buffer.alloc(0)));
});

test('Sign in with Google / Microsoft / Apple: the provider account login fits on its own sign-in page only', () => {
  // A Microsoft account saved for outlook.com fits Microsoft's sign-in pages; an iCloud one fits Apple's.
  assert.equal(sl.hostMatch('outlook.com', 'login.live.com'), 1);
  assert.equal(sl.hostMatch('microsoft.com', 'login.microsoftonline.com'), 1);
  assert.equal(sl.hostMatch('icloud.com', 'appleid.apple.com'), 1);
  assert.equal(sl.hostMatch('gmail.com', 'accounts.google.com'), 1);
  assert.equal(sl.hostMatch('google.com', 'accounts.google.com'), 2);
  // Only on the provider's fixed sign-in hosts: never on another page of its domains, never the other way round.
  assert.equal(sl.hostMatch('outlook.com', 'live.com'), 0);
  assert.equal(sl.hostMatch('outlook.com', 'login.live.com.evil.io'), 0);
  assert.equal(sl.hostMatch('login.live.com', 'outlook.com'), 0);
  assert.equal(sl.hostMatch('icloud.com', 'accounts.google.com'), 0);
  assert.equal(sl.hostMatch('example.com', 'accounts.google.com'), 0);
  assert.equal(sl.idpOf('ACCOUNTS.GOOGLE.COM.')?.id, 'google');
  assert.equal(sl.idpOf('google.com'), null);
  assert.equal(sl.fillAllowed('https://login.live.com/oauth20_authorize.srf', ['outlook.com']).ok, true);
  assert.equal(sl.fillAllowed('https://outlook.live.com/mail', ['outlook.com']).ok, false);
  // The hint when no item fits: the button on a site, the account chooser on the provider's page.
  assert.match(flow.noItemHint('Alex', 'app.example.com'), /Sign in with Google/);
  assert.match(flow.noItemHint('Alex', 'accounts.google.com'), /account chooser/);
});

test('host matching: same host, a subdomain of the item host, or the same registrable domain; never a lookalike', () => {
  assert.equal(sl.hostMatch('github.com', 'github.com'), 3);
  assert.equal(sl.hostMatch('www.github.com', 'github.com'), 3);
  assert.equal(sl.hostMatch('github.com', 'gist.github.com'), 2);
  // Siblings and parents on the same registrable domain fit too (the lowest tier).
  assert.equal(sl.hostMatch('gist.github.com', 'github.com'), 1);
  assert.equal(sl.hostMatch('dashboard.stripe.com', 'connect.stripe.com'), 1);
  assert.equal(sl.hostMatch('dashboard.stripe.com', 'stripe.com'), 1);
  assert.equal(sl.hostMatch('www.example.com', 'login.example.com'), 1);
  assert.equal(sl.hostMatch('a.example.co.uk', 'b.example.co.uk'), 1);
  // Never a lookalike, and never two apps on a shared host (private suffixes of the Public Suffix List).
  assert.equal(sl.hostMatch('github.com', 'github.com.evil.io'), 0);
  assert.equal(sl.hostMatch('github.com', 'evilgithub.com'), 0);
  assert.equal(sl.hostMatch('good.vercel.app', 'evil.vercel.app'), 0);
  assert.equal(sl.hostMatch('me.github.io', 'evil.github.io'), 0);
  assert.equal(sl.hostMatch('a.pages.dev', 'b.pages.dev'), 0);
  assert.equal(sl.hostMatch('example.co.uk', 'other.co.uk'), 0);
  assert.equal(sl.siteOf('banking.mybank.de'), 'mybank.de');
  assert.equal(sl.siteOf('www.example.co.uk'), 'example.co.uk');
  assert.equal(sl.siteOf('good.vercel.app'), 'good.vercel.app');
  const items = [
    { id: 'a', hosts: ['mybank.de'] },
    { id: 'b', hosts: ['banking.mybank.de'] },
  ];
  assert.deepEqual(sl.matchItems(items, 'banking.mybank.de').map((i) => i.id), ['b']);
  assert.deepEqual(sl.matchItems(items, 'www.mybank.de').map((i) => i.id), ['a']);
  assert.deepEqual(sl.matchItems(items, 'mybank.de.phish.io'), []);
  // The most specific login wins: staging's own login on the staging tab, prod's only when there is none.
  const env = [
    { id: 'prod', hosts: ['app.example.ai'] },
    { id: 'staging', hosts: ['staging.example.ai'] },
  ];
  assert.deepEqual(sl.matchItems(env, 'staging.example.ai').map((i) => i.id), ['staging']);
  assert.deepEqual(sl.matchItems(env, 'app.example.ai').map((i) => i.id), ['prod']);
  assert.deepEqual(sl.matchItems(env, 'docs.example.ai').map((i) => i.id).sort(), ['prod', 'staging'], 'neither fits better: the agent picks');
  assert.deepEqual(sl.matchItems([{ id: 's', hosts: ['dashboard.stripe.com'] }], 'connect.stripe.com').map((i) => i.id), ['s']);
  assert.equal(sl.fillAllowed('https://connect.stripe.com/login', ['dashboard.stripe.com']).ok, true);
  assert.equal(sl.fillAllowed('https://evil.vercel.app/', ['good.vercel.app']).ok, false);
  assert.equal(sl.fillAllowed('http://github.com/login', ['github.com']).ok, false);
  assert.equal(sl.fillAllowed('https://github.com.evil.io/login', ['github.com']).ok, false);
  assert.equal(sl.fillAllowed('https://github.com/login', ['github.com']).ok, true);
  // Never localhost or an IP (any local user can listen on a port).
  assert.equal(sl.fillAllowed('http://localhost:3000/', ['localhost']).ok, false);
  assert.equal(sl.fillAllowed('https://127.0.0.1/', ['127.0.0.1']).ok, false);
  assert.equal(sl.hostMatch('a.localhost', 'b.localhost'), 0);
  // An item saved for a public suffix itself fits nothing.
  assert.equal(sl.hostMatch('vercel.app', 'evil.vercel.app'), 0);
  assert.equal(sl.hostMatch('github.io', 'github.io'), 0);
  assert.equal(sl.hostMatch('co.uk', 'example.co.uk'), 0);
  assert.equal(sl.hostMatch('www.example.com', 'example.com'), 3);
  assert.equal(sl.hostMatch('example.com', 'www.example.com'), 3);
});

test('the page function checks its own address again and fills only login fields', () => {
  // A tiny fake DOM: enough for FILL_FN.
  const mk = (type: string, name: string, extra: Record<string, unknown> = {}) => {
    const el: Record<string, unknown> = { type, name, id: name, placeholder: '', autocomplete: '', disabled: false, readOnly: false, maxLength: -1, value: '', form: null, events: [] as string[], ...extra };
    el.getAttribute = () => null;
    el.getBoundingClientRect = () => ({ width: 100, height: 20 });
    el.focus = () => {};
    el.dispatchEvent = (e: { type: string }) => (el.events as string[]).push(e.type);
    el.compareDocumentPosition = (other: unknown) => (inputs.indexOf(other as never) > inputs.indexOf(el as never) ? 4 : 2);
    return el;
  };
  const inputs = [mk('email', 'login'), mk('password', 'password')];
  const run = (hostname: string, req: Record<string, unknown>) => {
    const proto = {};
    Object.defineProperty(proto, 'value', { set(this: { value: string }, v: string) { Object.defineProperty(this, 'value', { value: v, writable: true, configurable: true }); }, configurable: true });
    const fn = new Function('location', 'document', 'getComputedStyle', 'HTMLInputElement', 'Event', 'KeyboardEvent', `return (${FILL_FN})(arguments[6]);`);
    for (const i of inputs) Object.defineProperty(i, 'value', { value: '', writable: true, configurable: true });
    class Ev { type: string; constructor(t: string) { this.type = t; } }
    return fn({ hostname, protocol: 'https:' }, { querySelectorAll: () => inputs, querySelector: () => null }, () => ({ visibility: 'visible', display: 'block' }), { prototype: proto }, Ev, Ev, req);
  };
  const bad = run('github.com.evil.io', { hosts: ['github.com'], username: 'u', password: 'p', submit: false });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'host');
  assert.equal(inputs[1].value, '');
  assert.equal(run('connect.stripe.com', { hosts: ['dashboard.stripe.com'], username: 'u', password: 'p', submit: false }).error, 'host', 'without tabHost: only the item host rule');
  assert.equal(run('connect.stripe.com', { hosts: ['dashboard.stripe.com'], tabHost: 'connect.stripe.com', username: 'u', password: 'p', submit: false }).error, undefined, 'the host the server checked');
  assert.equal(run('evil.stripe.com', { hosts: ['dashboard.stripe.com'], tabHost: 'connect.stripe.com', username: 'u', password: 'p', submit: false }).error, 'host', 'moved to another host since the check');
  assert.equal(run('dashboard.stripe.com', { hosts: ['dashboard.stripe.com'], tabHost: 'connect.stripe.com', username: 'u', password: 'p', submit: false }).error, 'host', 'tabHost is exact');
  const ok = run('github.com', { hosts: ['github.com'], username: 'u', password: 'p', submit: false });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.filled, ['username', 'password']);
  assert.equal(inputs[0].value, 'u');
  assert.equal(inputs[1].value, 'p');
  assert.ok(!JSON.stringify(ok).includes('"p"'), 'the result never carries a value');
});

test('a child frame on the same registrable domain as the tab may get the login, nothing else (#1432)', () => {
  assert.equal(sameSiteFrame('https://idmsa.apple.com/appleauth/auth/signin', 'appstoreconnect.apple.com'), 'idmsa.apple.com', "Apple's widget in App Store Connect");
  assert.equal(sameSiteFrame('https://IDMSA.apple.com./x', 'AppStoreConnect.apple.com.'), 'idmsa.apple.com');
  assert.equal(sameSiteFrame('https://idmsa.apple.com/', 'developer.apple.com'), 'idmsa.apple.com');
  assert.equal(sameSiteFrame('https://accounts.example.com/', 'example.com'), 'accounts.example.com');
  assert.equal(sameSiteFrame('https://login.other-site.com/', 'app.example.com'), undefined, 'another registrable domain');
  assert.equal(sameSiteFrame('https://idmsa.apple.com/', 'evil.example'), undefined);
  assert.equal(sameSiteFrame('http://idmsa.apple.com/', 'appstoreconnect.apple.com'), undefined, 'the frame is not https');
  assert.equal(sameSiteFrame('https://apple.com.evil.io/', 'appstoreconnect.apple.com'), undefined, 'a lookalike');
  assert.equal(sameSiteFrame('https://bob.github.io/', 'alice.github.io'), undefined, 'two tenants of a public suffix are two sites');
  assert.equal(sameSiteFrame('https://evil.s3.amazonaws.com/', 'console.amazonaws.com'), undefined, 'a tenant under a deeper public suffix');
  assert.equal(sameSiteFrame('https://evil.vercel.app/', 'good.vercel.app'), undefined);
  assert.equal(sameSiteFrame('https://github.io/', 'github.io'), undefined, 'a public suffix itself is no site');
  assert.equal(sameSiteFrame('https://localhost/', 'localhost'), undefined);
  assert.equal(sameSiteFrame('https://192.0.2.1/', '192.0.2.1'), undefined);
  assert.equal(sameSiteFrame('about:blank', 'appstoreconnect.apple.com'), undefined);
  assert.equal(sameSiteFrame(undefined, 'appstoreconnect.apple.com'), undefined);
  assert.equal(sameSiteFrame('https://idmsa.apple.com/', undefined), undefined, 'no checked tab host: no frame');
  const mk = (type: string, name: string) => {
    const el: Record<string, unknown> = { type, name, id: name, placeholder: '', autocomplete: '', disabled: false, readOnly: false, maxLength: -1, form: null, labels: [] };
    el.getAttribute = () => null;
    el.getBoundingClientRect = () => ({ width: 100, height: 20 });
    el.focus = () => {};
    el.dispatchEvent = () => {};
    el.compareDocumentPosition = () => 4;
    return el;
  };
  // `top`: the frame is the tab's page itself; else a child frame under these ancestor origins (nearest first).
  const run = (opts: { top?: boolean; ancestors?: string[]; frameHost?: string; hostname?: string; tabSite?: string }) => {
    const inputs = [mk('email', 'accountName'), mk('password', 'password')];
    for (const i of inputs) Object.defineProperty(i, 'value', { value: '', writable: true, configurable: true });
    const proto = {};
    Object.defineProperty(proto, 'value', { set(this: { value: string }, v: string) { Object.defineProperty(this, 'value', { value: v, writable: true, configurable: true }); }, configurable: true });
    class Ev { type: string; constructor(t: string) { this.type = t; } }
    const win: Record<string, unknown> = {};
    win.top = opts.top ? win : {};
    const fn = new Function('location', 'document', 'getComputedStyle', 'HTMLInputElement', 'Event', 'KeyboardEvent', 'window', `return (${FILL_FN})(arguments[7]);`);
    const r = fn({ hostname: opts.hostname ?? 'idmsa.apple.com', protocol: 'https:', ancestorOrigins: opts.ancestors ?? ['https://appstoreconnect.apple.com'] }, { querySelectorAll: () => inputs, querySelector: () => null }, () => ({ visibility: 'visible', display: 'block' }), { prototype: proto }, Ev, Ev, win,
      { hosts: ['appstoreconnect.apple.com'], tabHost: 'appstoreconnect.apple.com', frameHost: 'frameHost' in opts ? opts.frameHost : 'idmsa.apple.com', tabSite: 'tabSite' in opts ? opts.tabSite : 'apple.com', username: 'u', password: 'p', submit: false });
    return { r, typed: inputs.map((i) => i.value) };
  };
  const ok = run({});
  assert.equal(ok.r.ok, true, "Apple's sign-in widget in App Store Connect is filled");
  assert.deepEqual(ok.typed, ['u', 'p']);
  const unlisted = run({ frameHost: undefined });
  assert.equal(unlisted.r.error, 'host', 'without the frame host the server allowed the frame stays refused');
  assert.equal(unlisted.r.frame, true);
  assert.equal(unlisted.r.fields.password, true, 'it says it has a password field');
  assert.deepEqual(unlisted.typed, ['', ''], 'nothing typed');
  assert.ok(!JSON.stringify(unlisted.r).includes('"p"'));
  assert.equal(run({ ancestors: ['https://evil.example'] }).r.error, 'host', 'the top page is not the checked tab host');
  assert.equal(run({ ancestors: ['https://idmsa.apple.com', 'http://appstoreconnect.apple.com'] }).r.error, 'host', 'the top page is not https');
  assert.equal(run({ ancestors: [] }).r.error, 'host', 'no ancestor origins: refused');
  assert.equal(run({ ancestors: ['https://appstoreconnect.apple.com:8443'] }).r.ok, true, 'the host counts, like the server check, not the port');
  assert.equal(run({ ancestors: ['https://appstoreconnect.apple.com.evil.io'] }).r.error, 'host', 'a lookalike top page');
  assert.equal(run({ top: true }).r.error, 'host', 'the widget opened as the tab itself is not the checked host');
  assert.equal(run({ top: true }).r.frame, undefined);
  assert.equal(run({ hostname: 'idmsa.apple.com.evil.io' }).r.error, 'host', 'a lookalike frame host');
  assert.equal(run({ hostname: 'login.apple.com' }).r.error, 'host', 'the frame moved to another host since the server allowed it');
  assert.equal(run({ ancestors: ['https://widgets.other-site.com', 'https://appstoreconnect.apple.com'] }).r.error, 'host', 'a frame of the site nested in a third-party frame');
  assert.equal(run({ ancestors: ['http://www.apple.com', 'https://appstoreconnect.apple.com'] }).r.error, 'host', 'a frame in between that is not https');
  assert.equal(run({ ancestors: ['https://www.apple.com', 'https://appstoreconnect.apple.com'] }).r.ok, true, 'frames in between on the same site');
  assert.equal(run({ tabSite: undefined }).r.error, 'host', 'without the site the server computed: refused');
  // A frame on the tab host itself follows the same rules as a frame of the site: never under a third-party frame.
  const tabHostFrame = (ancestors: string[]) => run({ hostname: 'appstoreconnect.apple.com', ancestors, frameHost: 'appstoreconnect.apple.com' });
  const nested = tabHostFrame(['https://widgets.other-site.com', 'https://appstoreconnect.apple.com']);
  assert.equal(nested.r.error, 'host', 'a frame on the tab host nested in a third-party frame');
  assert.deepEqual(nested.typed, ['', ''], 'nothing typed into it');
  assert.equal(tabHostFrame(['https://evil.example']).r.error, 'host', 'a frame on the tab host whose top page is another host');
  assert.equal(tabHostFrame(['http://appstoreconnect.apple.com']).r.error, 'host', 'a frame on the tab host under a top page that is not https');
  assert.equal(tabHostFrame(['https://appstoreconnect.apple.com']).r.ok, true, 'a frame on the tab host right under its own page');
  assert.equal(tabHostFrame(['https://www.apple.com', 'https://appstoreconnect.apple.com']).r.ok, true, 'a frame on the tab host with frames of the site in between');
  assert.equal(run({ top: true, hostname: 'appstoreconnect.apple.com' }).r.ok, true, 'the tab page itself');
});

/** Runs the page function on a page of these text inputs (a password one: `type`), without a window. */
function fillPage(fields: Record<string, unknown>[], req: Record<string, unknown>) {
  const inputs = fields.map((f) => ({ type: 'text', name: '', id: '', placeholder: '', autocomplete: '', disabled: false, readOnly: false, maxLength: -1, value: '', form: null, labels: [{ textContent: f.label ?? '' }], getAttribute: () => null, getBoundingClientRect: () => ({ width: 100, height: 20 }), focus: () => {}, dispatchEvent: () => {}, compareDocumentPosition: () => 4, ...f }));
  const proto = Object.defineProperty({}, 'value', { set(this: object, v: string) { Object.defineProperty(this, 'value', { value: v, writable: true, configurable: true }); } });
  const fn = new Function('location', 'document', 'getComputedStyle', 'HTMLInputElement', 'Event', 'KeyboardEvent', 'req', `return (${FILL_FN})(req);`);
  fn({ hostname: 'example.com', protocol: 'https:' }, { querySelectorAll: () => inputs, querySelector: () => null }, () => ({ visibility: 'visible', display: 'block' }), { prototype: proto }, class {}, class {}, { hosts: ['example.com'], submit: false, ...req });
  return inputs.map((i) => i.value);
}

test('a code goes one digit per box when only the first box says it is a code', () => {
  const box = (label: string, extra = {}) => ({ label, maxLength: 1, ...extra });
  const rest = [2, 3, 4, 5, 6].map((n) => box(`Digit ${n}`));
  const digits = ['1', '2', '3', '4', '5', '6'];
  assert.deepEqual(fillPage([box('Digit 1', { autocomplete: 'one-time-code' }), ...rest], { otp: '123456' }), digits);
  assert.deepEqual(fillPage([box('Verification code, digit 1'), ...rest], { otp: '123456' }), digits);
  // Only the boxes right after it: a one-character field before or after them gets nothing.
  assert.deepEqual(fillPage([box('Middle initial'), box('Verification code'), ...rest, box('Middle initial')], { otp: '123456' }), ['', ...digits, '']);
});

test('the page function sends the form only to https on the same site, else fills and leaves it', () => {
  const run = (action: string | null, formaction: string | null, req: Record<string, unknown> = {}) => {
    const sent = { submit: 0, click: 0 };
    const attr = (map: Record<string, string | null>) => (n: string) => map[n] ?? null;
    const form: Record<string, unknown> = { getAttribute: attr({ action }), requestSubmit: () => sent.submit++ };
    form.querySelector = () => btn;
    const el = (type: string, name: string): Record<string, unknown> => ({
      type, name, id: name, placeholder: '', autocomplete: '', disabled: false, readOnly: false, maxLength: -1, form, labels: [],
      getAttribute: () => null, getBoundingClientRect: () => ({ width: 100, height: 20 }), focus: () => {}, dispatchEvent: () => {},
      compareDocumentPosition: () => 4,
    });
    const inputs = [el('email', 'login'), el('password', 'password')];
    const btn = { form, disabled: false, getAttribute: attr({ formaction }), getBoundingClientRect: () => ({ width: 100, height: 20 }), click: () => sent.click++ };
    const proto = {};
    Object.defineProperty(proto, 'value', { set(this: { value: string }, v: string) { Object.defineProperty(this, 'value', { value: v, writable: true, configurable: true }); }, configurable: true });
    class Ev { type: string; constructor(t: string) { this.type = t; } }
    const fn = new Function('location', 'document', 'getComputedStyle', 'HTMLInputElement', 'Event', 'KeyboardEvent', `return (${FILL_FN})(arguments[6]);`);
    const href = 'https://login.example.com/signin';
    const r = fn({ hostname: 'login.example.com', protocol: 'https:', href }, { querySelectorAll: () => inputs, querySelector: () => btn, baseURI: href }, () => ({ visibility: 'visible', display: 'block' }), { prototype: proto }, Ev, Ev,
      { hosts: ['login.example.com'], tabHost: 'login.example.com', sites: ['example.com'], username: 'u', password: 'p', submit: true, ...req });
    return { r, sent };
  };
  const same = run('/session', null);
  assert.equal(same.r.submitted, true);
  assert.equal(same.sent.click, 1);
  assert.equal(run('https://auth.example.com/post', null).r.submitted, true, 'another host of the same registrable domain');
  const away = run('https://collect.evil.io/steal', null);
  assert.equal(away.r.ok, true, 'the fields are filled');
  assert.equal(away.r.submitted, false);
  assert.equal(away.sent.click + away.sent.submit, 0, 'nothing is sent');
  assert.equal(away.r.notSent, 'https://collect.evil.io');
  assert.equal(run('/session', 'https://collect.evil.io/x').r.submitted, false, "the button's formaction counts");
  assert.equal(run('http://login.example.com/session', null).r.notSent, 'http://login.example.com', 'not https');
  assert.equal(run('https://example.com.evil.io/', null).r.submitted, false, 'a lookalike');
  assert.equal(run('https://other.example.com/', null, { sites: undefined }).r.submitted, false, 'without sites: only the tab and item hosts');
});

test('the page function knows TAN fields (TK smsTAN, label text) and no lookalike words', () => {
  const mk = (name: string, label: string) => {
    const el: Record<string, unknown> = { type: 'text', name, id: name, placeholder: '', autocomplete: 'off', disabled: false, readOnly: false, maxLength: 2147483647, form: null, labels: [{ textContent: label }] };
    el.getAttribute = () => null;
    el.getBoundingClientRect = () => ({ width: 100, height: 20 });
    el.focus = () => {};
    el.dispatchEvent = () => {};
    el.compareDocumentPosition = () => 4;
    return el;
  };
  const run = (inputs: Record<string, unknown>[]) => {
    const proto = {};
    Object.defineProperty(proto, 'value', { set(this: { value: string }, v: string) { Object.defineProperty(this, 'value', { value: v, writable: true, configurable: true }); }, configurable: true });
    for (const i of inputs) Object.defineProperty(i, 'value', { value: '', writable: true, configurable: true });
    class Ev { type: string; constructor(t: string) { this.type = t; } }
    const fn = new Function('location', 'document', 'getComputedStyle', 'HTMLInputElement', 'Event', 'KeyboardEvent', `return (${FILL_FN})(arguments[6]);`);
    return fn({ hostname: 'www.tk.de', protocol: 'https:' }, { querySelectorAll: () => inputs, querySelector: () => null }, () => ({ visibility: 'visible', display: 'block' }), { prototype: proto }, Ev, Ev, { hosts: ['www.tk.de'], tabHost: 'www.tk.de', otp: '482913', submit: false });
  };
  const tk = mk('smstanEingabe:smstan', 'smsTAN*');
  const r = run([tk]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.filled, ['otp']);
  assert.equal(tk.value, '482913');
  assert.equal(run([mk('field1', 'Bestätigungscode')]).ok, true, 'German label');
  assert.equal(run([mk('pushtan', '')]).ok, true);
  for (const [n, l] of [['standort', 'Standort'], ['tank', 'Tankstelle'], ['city', 'Stadt']]) assert.equal(run([mk(n, l)]).ok, false, `${n} is no code field`);
  // Google's verification in a payments.google.com frame: a plain text field labelled "Enter code".
  assert.equal(run([mk('c1', 'Enter code')]).ok, true, 'Enter code');
  assert.equal(run([mk('c2', 'Enter the 6-digit code')]).ok, true, '6-digit code');
  assert.equal(run([mk('c3', 'Code eingeben')]).ok, true, 'Code eingeben');
  for (const l of ['Enter promo code', 'Postal code', 'ZIP code', 'Gutscheincode eingeben', 'Cost center code', 'Enter sort code', 'Enter invitation code', 'Enter activation code', 'Enter the code shown in the image']) assert.equal(run([mk('p', l)]).ok, false, `${l} is no code field`);
});

test('TOTP: RFC 6238 test vector and otpauth URIs', () => {
  const t = op.parseTotp('otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8');
  assert.equal(op.totpCode(t, 59_000), '94287082');
  assert.equal(op.totpCode(t, 1111111109_000), '07081804');
  assert.equal(op.totpCode(op.parseTotp('JBSWY3DPEHPK3PXP'), 0).length, 6);
  assert.throws(() => op.parseTotp('otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP'));
});

test('tier resolution: a free vault fills at once, nothing is asked', async () => {
  await setup();
  const b = browser('https://github.com/login');
  const r = await flow.loginFill(ctx, { reason: 'Check the deploy' }, 'login', b.deps);
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /Filled username and password of "GitHub" on github\.com/);
  assert.equal(b.state.fills.length, 1);
  assert.equal(b.state.fills[0].password, PASSWORD);
  assert.equal(b.state.fills[0].username, 'bot@example.com');
  assert.ok(b.state.fills[0].otp && /^\d{6}$/.test(b.state.fills[0].otp), 'the TOTP code goes along for a 2FA field on the page');
  assert.equal(sl.loginGrantsOf('alice').length, 0);
  // Only the free token was used, and only for the free vault.
  assert.ok(opCalls.every((c) => c.token === FREE_TOKEN));
  assert.ok(!r.text.includes(PASSWORD));
});

test('browser: login_fill asks for the browser named (server or computer), fills that tab, and says why a computer tab cannot be used', async () => {
  await setup();
  const b = browser('https://github.com/login');
  const wheres: (string | undefined)[] = [];
  const tabs: (import('./browser.ts').TaskTab | undefined)[] = [];
  const deps: import('./loginflow.ts').FlowDeps = {
    ...b.deps,
    tab: async (_p, _t, _h, where) => (wheres.push(where), b.state.tab && { ...b.state.tab, where: where ?? 'server', taskId: 't1' }),
    fill: async (p, t, req, tab) => (tabs.push(tab), b.deps.fill(p, t, req, tab)),
  };
  const r = await flow.loginFill(ctx, { reason: 'x', browser: 'computer' }, 'login', deps);
  assert.ok(!r.isError, r.text);
  assert.deepEqual(wheres, ['computer']);
  assert.equal(tabs[0]?.where, 'computer', 'the fill gets the tab, so it goes to the computer');
  assert.equal(b.state.fills[0].password, PASSWORD);
  // Without a choice: the flow leaves it to the browser (the tab used last).
  await flow.loginFill(ctx, { reason: 'x' }, 'login', deps);
  assert.equal(wheres[1], undefined);
  // No tab there: the text names the computer.
  const none = await flow.loginFill(ctx, { reason: 'x', browser: 'computer' }, 'login', { ...deps, tab: async () => null });
  assert.equal(none.isError, true);
  assert.match(none.text, /browser_mac/);
  // A reason the computer cannot be used (the tunnel profile) reaches the agent as it is; nothing is filled.
  const n = b.state.fills.length;
  const refused = await flow.loginFill(ctx, { reason: 'x', browser: 'computer' }, 'login', { ...deps, tab: async () => { throw new Error('cannot keep the password from agents'); } });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /cannot keep the password/);
  assert.equal(b.state.fills.length, n);
});

test('anti-phishing: a tab on a lookalike host gets nothing', async () => {
  await setup();
  const b = browser('https://github.com.login-check.io/session');
  const r = await flow.loginFill(ctx, { reason: 'x' }, 'login', b.deps);
  assert.equal(r.isError, true);
  assert.equal(b.state.fills.length, 0);
  // The tab moved after the server's check: the page's own check refuses.
  const c = browser('https://github.com/login');
  const deps = { ...c.deps, fill: async (...a: Parameters<typeof c.deps.fill>) => (c.state.tab!.url = 'https://evil.io/', c.deps.fill(...a)) };
  const r2 = await flow.loginFill(ctx, { reason: 'x' }, 'login', deps);
  assert.equal(r2.isError, true);
  assert.match(r2.text, /Nothing was filled/);
});

test('several items fit: the agent gets titles and ids, no secrets, and picks one', async () => {
  await setup();
  const b = browser('https://mybank.de/');
  const r = await flow.loginFill(ctx, { reason: 'Download the statement' }, 'login', { ...b.deps, waitMs: 10 });
  // mybank.de fits "Bank (old)" exactly and "Bank" not at all (banking.mybank.de is more specific than the tab).
  assert.match(r.text, /Waiting|Filled|approval/);
  const list = await flow.loginList(ctx, 'banking.mybank.de', b.deps);
  assert.match(list.text, /Bank .*on request/);
  assert.ok(!list.text.includes(PRIV_PASSWORD) && !list.text.includes('me-old'), 'no secrets, no usernames of on-request vaults');
});

test('an item saved for the parent domain stays pickable by item_id next to one for the exact host', async () => {
  await setup();
  const b = browser('https://banking.mybank.de/login');
  // "Bank (old)" is saved for mybank.de, "Bank" for banking.mybank.de: the exact one fills by itself, but the agent
  // may still pick the other one (e.g. a Google account saved for google.com on accounts.google.com).
  const r = await flow.loginFill(ctx, { reason: 'Old account', item_id: ids.bank2 }, 'login', { ...b.deps, waitMs: 10 });
  assert.doesNotMatch(r.text, /No login with item_id/);
  const wrong = await flow.loginFill(ctx, { reason: 'x', item_id: 'zzzzzzzzzzzzzzzzzz' }, 'login', { ...b.deps, waitMs: 10 });
  assert.match(wrong.text, /These do:[\s\S]*Bank \(old\)/, 'the list names every item that fits, the parent-domain one too');
});

test('on request: approval on the phone, the token fetches only the approved item and is gone; the grant covers task + site', async () => {
  await setup();
  const b = browser('https://banking.mybank.de/login');
  const pending = flow.loginFill(ctx, { reason: 'Download the November statement' }, 'login', { ...b.deps, waitMs: 5_000 });
  await new Promise((r) => setTimeout(r, 50));
  const g = sl.loginGrantsOf('alice')[0];
  assert.equal(g.state, 'pending');
  assert.deepEqual(g.sites, ['mybank.de']);
  assert.deepEqual(g.vaults, ['privat-auf-anfrage']);
  opCalls.length = 0;
  const { out, logs } = await captured(() => phoneApprove(g.id));
  assert.equal(out.state, 'active');
  // Exactly the approved item was fetched with the opened token: no list, no other item.
  assert.deepEqual(opCalls.map((c) => [c.token === PRIV_TOKEN, c.args[0], c.args[1], c.args[2]]), [[true, 'item', 'get', ids.bank]]);
  const r = await pending;
  assert.ok(!r.isError, r.text);
  assert.equal(b.state.fills[0].password, PRIV_PASSWORD);
  // A second fill on the same site in the same task: no new approval, no 1Password call (the token is gone).
  opCalls.length = 0;
  const r2 = await flow.loginFill(ctx, { reason: 'again' }, 'otp', b.deps);
  assert.ok(!r2.isError, r2.text);
  assert.ok(opCalls.every((c) => c.token !== PRIV_TOKEN), 'the opened token is not kept');
  assert.equal(sl.loginGrantsOf('alice').length, 1);
  assert.match(b.state.fills[1].otp ?? '', /^\d{6}$/);
  // Another task, same site: asks again.
  const other = await flow.loginFill({ ...ctx, taskId: 't2' }, { reason: 'other task' }, 'login', { ...b.deps, waitMs: 10 });
  assert.ok(other.waiting);
  // No secret in a log, an answer or a file.
  const files = filesText();
  for (const s of [PRIV_PASSWORD, PRIV_TOKEN, PROD_TOKEN, FREE_TOKEN, PASSWORD, 'JBSWY3DPEHPK3PXP']) {
    assert.ok(!logs.includes(s), `log has ${s.slice(0, 6)}`);
    assert.ok(!files.includes(s), `a data file has ${s.slice(0, 6)}`);
    assert.ok(!r.text.includes(s) && !r2.text.includes(s));
    assert.ok(!JSON.stringify(sl.phoneView('alice')).includes(s), 'the phone view has no secret');
  }
});

test('the free token lives only in the service-only secret store, 0600', async () => {
  await setup();
  const f = path.join(process.env.TASKDESK_SECRETS_DIR!, 'onepassword', 'alice', 'server');
  assert.equal(fs.readFileSync(f, 'utf8'), FREE_TOKEN);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.ok(!filesText().includes(FREE_TOKEN));
  assert.ok(!JSON.stringify(sl.overview('alice')).includes(FREE_TOKEN));
  // An on-request vault never takes a token in the clear.
  assert.throws(() => sl.putVault('alice', { name: 'Server Prod (Freigabe)', account: 'x', tier: 'request', sealed: sealed.seal(phone.pub, PROD_TOKEN, sealed.aadFor('release', 'alice', 'server-prod-freigabe')) }), /tokenHash/);
  assert.throws(() => sl.putVault('alice', { name: 'Privat (auf Anfrage)', account: 'x', tier: 'request', token: PRIV_TOKEN, sealed: sealed.seal(phone.pub, PRIV_TOKEN, sealed.aadFor('release', 'alice', 'privat-auf-anfrage')) }));
});

test("a password changed in Passwords is never typed from the approval's old copy: the next fill asks again", async () => {
  await setup();
  const v = pw.createVault('alice', { name: 'Bank', level: 'approval' });
  const it = pw.putItem('alice', v.slug, { title: 'Bank', urls: ['https://bank.example.com'], username: 'alice', password: 'old-pw' });
  const b = browser('https://bank.example.com/login');
  const first = flow.loginFill(ctx, { reason: 'Download the statement' }, 'login', b.deps);
  const grant = await until('login approval request', () => sl.loginGrantsOf('alice')[0]);
  await phoneApprove(grant.id);
  assert.ok(!(await first).isError);
  pw.putItem('alice', v.slug, { id: it.id, password: 'new-pw' });
  const again = await flow.loginFill(ctx, { reason: 'Try again' }, 'login', { ...b.deps, waitMs: 10 });
  assert.ok(again.waiting, again.text);
  assert.deepEqual(b.state.fills.map((f) => f.password), ['old-pw']);
});

test('a removed on-request vault: its running approval no longer fills', async () => {
  await setup();
  const b = browser('https://banking.mybank.de/login');
  const pending = flow.loginFill(ctx, { reason: 'Download the November statement' }, 'login', { ...b.deps, waitMs: 5_000 });
  const g = await until('login approval request', () => sl.loginGrantsOf('alice')[0]);
  assert.equal((await phoneApprove(g.id)).state, 'active');
  assert.ok(!(await pending).isError);
  assert.equal(b.state.fills.length, 1);
  assert.equal(sl.removeVault('alice', sl.slugOf('Privat (auf Anfrage)')), true);
  assert.equal(sl.getLoginGrant(g.id)?.state, 'ended');
  assert.equal(sl.getLoginGrant(g.id)?.endedBy, 'vault');
  await flow.loginFill(ctx, { reason: 'again' }, 'login', { ...b.deps, waitMs: 10 });
  assert.equal(b.state.fills.length, 1, 'a login of the removed vault was typed again');
});

test('a vault set from "Asks you" to "Never for agents": its running approval no longer fills', async () => {
  await setup();
  const v = pw.createVault('alice', { name: 'Bank never', level: 'approval' });
  pw.putItem('alice', v.slug, { title: 'Bank', urls: ['https://bank.example.com'], username: 'alice', password: 'pw' });
  const b = browser('https://bank.example.com/login');
  const first = flow.loginFill(ctx, { reason: 'Download the statement' }, 'login', b.deps);
  const grant = await until('login approval request', () => sl.loginGrantsOf('alice')[0]);
  await phoneApprove(grant.id);
  assert.ok(!(await first).isError);
  pw.setLevel('alice', v.slug, 'never');
  assert.equal(sl.getLoginGrant(grant.id)?.state, 'ended');
  assert.equal(sl.approvedItems(grant.taskId, grant.sites[0]).length, 0);
  await flow.loginFill(ctx, { reason: 'Try again' }, 'login', { ...b.deps, waitMs: 10 });
  assert.equal(b.state.fills.length, 1, 'a login of a "Never for agents" vault was typed');
});

test("a login moved to other websites is never typed from the approval's old copy: the next fill asks again", async () => {
  await setup();
  const v = pw.createVault('alice', { name: 'Bank moved', level: 'approval' });
  const it = pw.putItem('alice', v.slug, { title: 'Bank', urls: ['https://bank.example.com'], username: 'alice', password: 'pw' });
  const b = browser('https://bank.example.com/login');
  const first = flow.loginFill(ctx, { reason: 'Download the statement' }, 'login', b.deps);
  const grant = await until('login approval request', () => sl.loginGrantsOf('alice')[0]);
  await phoneApprove(grant.id);
  assert.ok(!(await first).isError);
  pw.putItem('alice', v.slug, { id: it.id, title: 'Bank (renamed)' });
  assert.equal(sl.approvedItems(grant.taskId, grant.sites[0]).length, 1, 'a new title keeps the copy');
  pw.putItem('alice', v.slug, { id: it.id, urls: ['https://other-bank.example.net'] });
  assert.equal(sl.approvedItems(grant.taskId, grant.sites[0]).length, 0);
  const again = await flow.loginFill(ctx, { reason: 'Try again' }, 'login', { ...b.deps, waitMs: 10 });
  assert.equal(b.state.fills.length, 1, again.text);
});

test('an approved card whose item changes or is deleted is not filled from the old copy', async () => {
  await setup();
  const v = pw.createVault('alice', { name: 'Cards held', level: 'approval' });
  const it = pw.putItem('alice', v.slug, { kind: 'card', title: 'Visa', card: { number: '4111 1111 1111 1111', expMonth: '7', expYear: '29', cvc: '123' } });
  const g = sl.requestCard({ person: 'alice', taskId: 'tcard', taskTitle: 'x', reason: 'pay the bill', site: 'shop.example', host: 'shop.example', card: { vault: v.slug, id: it.id, title: 'Visa', last4: '1111' }, amount: '$5', submit: false });
  assert.equal((await phoneApprove(g.id)).state, 'active');
  assert.ok(sl.cardSecretsOf(g.id));
  pw.deleteItem('alice', v.slug, it.id);
  assert.equal(sl.cardSecretsOf(g.id), null);
  assert.equal(sl.activeCard('tcard', 'shop.example', it.id, false, '$5'), undefined);
});

test('grant expiry: an approval ends after its minutes and its secrets are gone', async () => {
  await setup();
  const b = browser('https://admin.example.com/');
  const p = flow.loginFill(ctx, { reason: 'Check prod' }, 'login', { ...b.deps, waitMs: 5_000 });
  await new Promise((r) => setTimeout(r, 50));
  const g = sl.loginGrantsOf('alice')[0];
  await phoneApprove(g.id);
  await p;
  const until = sl.getLoginGrant(g.id)!.until!;
  assert.ok(Math.abs(until - Date.now() - sl.DEFAULT_MINUTES * 60_000) < 5_000);
  const key = `server-prod-freigabe/${ids.prod}`;
  assert.ok(sl.secretsOf(g.id, key));
  sl.sweep(until + 1);
  assert.equal(sl.getLoginGrant(g.id)!.state, 'ended');
  assert.equal(sl.secretsOf(g.id, key), null);
  assert.equal(sl.activeFor('t1', 'example.com'), undefined);
});

test('bundling: requests of one task within the window become one request; later ones a new one', async () => {
  await setup();
  const now = Date.now();
  const a = sl.requestLogin({ person: 'alice', taskId: 't9', taskTitle: 'x', reason: 'one', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'], item: { vault: 'privat-auf-anfrage', id: ids.bank, title: 'Bank' } }, now);
  const b = sl.requestLogin({ person: 'alice', taskId: 't9', taskTitle: 'x', reason: 'two', site: 'example.com', host: 'admin.example.com', vaults: ['server-prod-freigabe'], item: { vault: 'server-prod-freigabe', id: ids.prod, title: 'Prod admin' } }, now + 10_000);
  assert.equal(b.joined, true);
  assert.equal(b.grant.id, a.grant.id);
  assert.deepEqual(b.grant.sites, ['mybank.de', 'example.com']);
  assert.deepEqual(b.grant.vaults, ['privat-auf-anfrage', 'server-prod-freigabe']);
  // Another task: its own request.
  assert.notEqual(sl.requestLogin({ person: 'alice', taskId: 't8', taskTitle: 'y', reason: 'three', site: 'mybank.de', host: 'mybank.de', vaults: ['privat-auf-anfrage'] }, now + 11_000).grant.id, a.grant.id);
  // After the window, the same site again: the open request is reused (a new revision with the new reason), not a
  // second one; another site: a new request.
  const rev = a.grant.rev;
  const c = sl.requestLogin({ person: 'alice', taskId: 't9', taskTitle: 'x', reason: 'four', site: 'mybank.de', host: 'mybank.de', vaults: ['privat-auf-anfrage'] }, now + sl.BUNDLE_MS + 1);
  assert.equal(c.joined, true);
  assert.equal(c.grant.id, a.grant.id);
  assert.equal(c.grant.rev, rev + 1);
  assert.match(c.grant.reason, /four$/);
  // The same ask in other words: no new revision (an approval in progress still counts), the first reason stays.
  const c2 = sl.requestLogin({ person: 'alice', taskId: 't9', taskTitle: 'x', reason: 'four again', site: 'mybank.de', host: 'mybank.de', vaults: ['privat-auf-anfrage'] }, now + sl.BUNDLE_MS + 1);
  assert.equal(c2.grant.rev, rev + 1);
  assert.match(c2.grant.reason, /^one/);
  // A card asked again for the same payment waits for the open request; another amount replaces it.
  const card = { vault: 'privat-auf-anfrage', id: 'card1', title: 'Visa', last4: '4242' };
  const k1 = sl.requestCard({ person: 'alice', taskId: 't9c', taskTitle: 'x', reason: 'pay', site: 'shop.example', host: 'shop.example', card, amount: '$5', submit: false }, now);
  assert.equal(sl.requestCard({ person: 'alice', taskId: 't9c', taskTitle: 'x', reason: 'pay again', site: 'shop.example', host: 'shop.example', card, amount: ' $5 ', submit: false }, now + 1).id, k1.id);
  const k2 = sl.requestCard({ person: 'alice', taskId: 't9c', taskTitle: 'x', reason: 'pay', site: 'shop.example', host: 'shop.example', card, amount: '$6', submit: false }, now + 2);
  assert.notEqual(k2.id, k1.id);
  assert.equal(sl.getLoginGrant(k1.id)?.state, 'expired');
  sl.denyLogin('alice', k2.id);
  const d = sl.requestLogin({ person: 'alice', taskId: 't9', taskTitle: 'x', reason: 'five', site: 'other.de', host: 'other.de', vaults: ['privat-auf-anfrage'] }, now + sl.BUNDLE_MS + 2);
  assert.equal(d.joined, false);
  sl.denyLogin('alice', d.grant.id);
  // One approval opens both vaults and covers both sites.
  const out = await phoneApprove(a.grant.id);
  assert.equal(out.state, 'active');
  assert.ok(sl.activeFor('t9', 'mybank.de'));
  assert.ok(sl.activeFor('t9', 'example.com'));
});

test('open requests never run out, so a task keeps at most MAX_OPEN_PER_TASK: a new one closes the oldest', async () => {
  await setup();
  const base = Date.now();
  const ids: string[] = [];
  for (let i = 0; i <= sl.MAX_OPEN_PER_TASK; i++) ids.push(sl.requestLogin({ person: 'alice', taskId: 't31', taskTitle: 'x', reason: `reason ${i}`, site: `c${i}.de`, host: `c${i}.de`, vaults: ['privat-auf-anfrage'] }, base + i * 11 * 60_000).grant.id);
  assert.equal(sl.getLoginGrant(ids[0])!.state, 'expired');
  assert.equal(sl.getLoginGrant(ids[0])!.endedBy, 'replaced');
  assert.equal(ids.filter((id) => sl.getLoginGrant(id)!.state === 'pending').length, sl.MAX_OPEN_PER_TASK);
  for (const id of ids.slice(1)) sl.denyLogin('alice', id);
});

test('deny, a wrong token and a missing vault: nothing is filled', async () => {
  await setup();
  const b = browser('https://admin.example.com/');
  const p = flow.loginFill(ctx, { reason: 'Check prod' }, 'login', { ...b.deps, waitMs: 5_000 });
  await new Promise((r) => setTimeout(r, 50));
  sl.denyLogin('alice', sl.loginGrantsOf('alice')[0].id);
  assert.match((await p).text, /denied/);
  assert.equal(b.state.fills.length, 0);
  const q = sl.requestLogin({ person: 'alice', taskId: 't5', taskTitle: 'x', reason: 'wrong token', site: 'example.com', host: 'admin.example.com', vaults: ['server-prod-freigabe'], item: { vault: 'server-prod-freigabe', id: ids.prod, title: 'Prod admin' } });
  const r = await sl.approveLogin('alice', q.grant.id, { 'server-prod-freigabe': PRIV_TOKEN }, q.grant.rev, fakeOp);
  assert.equal(r.state, 'ended');
  assert.equal(r.endedBy, 'error');
  await assert.rejects(sl.approveLogin('bob', q.grant.id, {}, 1, fakeOp));
});

test('a site without a known item: the approval lists the vault once and fetches only that site\'s items', async () => {
  await setup();
  sl.vaultsOf('alice').find((v) => v.slug === 'privat-auf-anfrage')!.index = undefined;
  const q = sl.requestLogin({ person: 'alice', taskId: 't6', taskTitle: 'x', reason: 'bank', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'] });
  opCalls.length = 0;
  const r = await phoneApprove(q.grant.id);
  assert.equal(r.state, 'active');
  assert.deepEqual(opCalls.map((c) => c.args.slice(0, 3).join(' ')), ['item list --vault', `item get ${ids.bank}`]);
});

test('setup routes: the person or their own agent (a task tool), never another person\'s agent', () => {
  assert.equal(_personOf({ person: null, actor: { kind: 'system' } }), '');
  assert.equal(_personOf({ person: null, actor: { kind: 'system' }, via: 't1' }), '');
});

test('review fixes: the approval is the one the phone showed, a deny during the fetch wins, only the setup\'s token opens a vault', async () => {
  await setup();
  const q = sl.requestLogin({ person: 'alice', taskId: 't20', taskTitle: 'x', reason: 'github', site: 'example.com', host: 'admin.example.com', vaults: ['server-prod-freigabe'], item: { vault: 'server-prod-freigabe', id: ids.prod, title: 'Prod admin' } });
  const shown = q.grant.rev;
  // Another item joins while the person looks at the card.
  sl.requestLogin({ person: 'alice', taskId: 't20', taskTitle: 'x', reason: 'bank too', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'], item: { vault: 'privat-auf-anfrage', id: ids.bank, title: 'Bank' } });
  await assert.rejects(sl.approveLogin('alice', q.grant.id, { 'server-prod-freigabe': PROD_TOKEN, 'privat-auf-anfrage': PRIV_TOKEN }, shown, fakeOp), /changed/);
  assert.equal(sl.getLoginGrant(q.grant.id)!.state, 'pending');
  // Deny while Dreamshift fetches: no secrets stay.
  const slow: import('./onepass.ts').OpRunner = async (t, a) => (sl.denyLogin('alice', q.grant.id), fakeOp(t, a));
  const g = await sl.approveLogin('alice', q.grant.id, { 'server-prod-freigabe': PROD_TOKEN, 'privat-auf-anfrage': PRIV_TOKEN }, sl.getLoginGrant(q.grant.id)!.rev, slow);
  assert.equal(g.state, 'denied');
  assert.equal(sl.approvedItems('t20', 'example.com').length, 0);
  // Nothing joins an approval in progress; a token that is not the vault's own is refused before any fetch.
  const r = sl.requestLogin({ person: 'alice', taskId: 't21', taskTitle: 'x', reason: 'prod', site: 'example.com', host: 'admin.example.com', vaults: ['server-prod-freigabe'], item: { vault: 'server-prod-freigabe', id: ids.prod, title: 'Prod admin' } });
  opCalls.length = 0;
  const bad = await sl.approveLogin('alice', r.grant.id, { 'server-prod-freigabe': `ops_${'Z'.repeat(60)}` }, r.grant.rev, fakeOp);
  assert.equal(bad.state, 'ended');
  assert.equal(opCalls.length, 0);
});

test('review fixes: tier changes need a remove first; at most a few requests per task', async () => {
  await setup();
  assert.throws(() => sl.putVault('alice', { name: 'Privat (auf Anfrage)', account: 'x', tier: 'free', token: PRIV_TOKEN }), /remove it first/);
  const base = Date.now();
  for (let i = 0; i < sl.MAX_REQUESTS_10MIN; i++) sl.requestLogin({ person: 'alice', taskId: 't30', taskTitle: 'x', reason: `reason ${i}`, site: `s${i}.de`, host: `s${i}.de`, vaults: ['privat-auf-anfrage'] }, base + i * (sl.BUNDLE_MS + 1));
  assert.throws(() => sl.requestLogin({ person: 'alice', taskId: 't30', taskTitle: 'x', reason: 'again', site: 'x.de', host: 'x.de', vaults: ['privat-auf-anfrage'] }, base + 9 * 60_000 - 1), /times in 10 minutes/);
});

test('approved requests never count against the limit; denied ones do, and the error says when to ask again', async () => {
  await setup();
  const base = Date.now();
  const ask = (i: number, at: number) => sl.requestLogin({ person: 'alice', taskId: 't31', taskTitle: 'x', reason: `reason ${i}`, site: `a${i}.de`, host: `a${i}.de`, vaults: ['privat-auf-anfrage'] }, at);
  // A workflow that asks on every run and the person says yes each time (Touch ID): the approval ends with the run.
  for (let i = 0; i < sl.MAX_REQUESTS_10MIN + 2; i++) {
    const g = sl.getLoginGrant(ask(i, base + i * (sl.BUNDLE_MS + 1)).grant.id)!;
    Object.assign(g, { by: 'mac', state: 'ended', endedBy: 'used', decidedAt: base });
  }
  assert.equal(sl.recentAsks('t31', base + 9 * 60_000), 0);
  // Denied ones count: after the limit the task waits, and is told for how long when nothing is open.
  for (let i = 0; i < sl.MAX_REQUESTS_10MIN; i++) sl.denyLogin('alice', ask(10 + i, base + 20 * 60_000 + i * (sl.BUNDLE_MS + 1)).grant.id);
  assert.throws(() => ask(99, base + 29 * 60_000 + 1), /without an approval\. Ask again in 1 minute\./);
});

test('a vault whose name gives the id of another (Cyrillic, Japanese, …) is refused, never replaces it', async () => {
  await setup();
  const first = `ops_${'C'.repeat(60)}`;
  const second = `ops_${'D'.repeat(60)}`;
  const token = path.join(process.env.TASKDESK_SECRETS_DIR!, 'onepassword', 'alice', 'vault');
  sl.putVault('alice', { name: 'Личное', account: 'x', tier: 'free', token: first });
  assert.throws(() => sl.putVault('alice', { name: 'Работа', account: 'y', tier: 'free', token: second }), /"Личное" is set up already with the same id as "Работа"/);
  assert.equal(sl.vaultsOf('alice').find((v) => v.slug === 'vault')?.name, 'Личное');
  assert.equal(fs.readFileSync(token, 'utf8'), first, 'the first vault keeps its token');
  // The same vault set up again still replaces it.
  sl.putVault('alice', { name: 'Личное', account: 'x', tier: 'free', token: second });
  assert.equal(fs.readFileSync(token, 'utf8'), second);
});

test('the browser scrubs a filled password from everything agents get (evaluate, the sent form)', async () => {
  const { CdpMux } = await import('./cdpmux.ts');
  const { EventEmitter } = await import('node:events');
  const t = new EventEmitter() as InstanceType<typeof EventEmitter> & { send(s: string): void };
  const sent: string[] = [];
  t.send = (x: string) => {
    sent.push(x);
    const m = JSON.parse(x);
    if (m.method === 'Target.attachToBrowserTarget') queueMicrotask(() => t.emit('message', JSON.stringify({ id: m.id, result: { sessionId: `B${m.id}` } })));
    else queueMicrotask(() => t.emit('message', JSON.stringify({ id: m.id, result: { result: { value: PASSWORD } } })));
  };
  const mux = new CdpMux(t as never);
  const got: string[] = [];
  const agent = await mux.addClient('agent', (x) => got.push(x));
  const own: string[] = [];
  const internal = await mux.addClient('internal', (x) => own.push(x));
  mux.redact([PASSWORD], 60_000);
  agent.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.querySelector("[type=password]").value' } }));
  internal.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {} }));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(got.length && got.every((x) => !x.includes(PASSWORD)), 'the agent never gets it');
  assert.ok(got.some((x) => x.includes('[filled by Dreamshift]')));
  assert.ok(own.some((x) => x.includes(PASSWORD)), 'Dreamshift itself is not scrubbed');
  // The sent form: URL-encoded body text and its bytes.
  const form = `user=bot&password=${encodeURIComponent(PASSWORD)}`;
  t.emit('message', JSON.stringify({ method: 'Network.requestWillBeSent', sessionId: agent.browserSession, params: { request: { postData: form, postDataEntries: [{ bytes: Buffer.from(form).toString('base64') }] } } }));
  const last = got[got.length - 1];
  assert.ok(!last.includes(encodeURIComponent(PASSWORD)) && !last.includes('postDataEntries'));
});

test('setup routes refuse requests that start on the server itself (they act as nobody)', async () => {
  const { fromThisMachine } = await import('./identity.ts');
  const req = (xff?: string, unix = true) => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { server: { address: () => (unix ? '/run/taskdesk/http.sock' : { port: 1 }) } } }) as never;
  const mine = new Set(['100.64.0.34']);
  assert.equal(fromThisMachine(req('100.64.0.34'), mine), true);
  assert.equal(fromThisMachine(req(), mine), true);
  assert.equal(fromThisMachine(req('100.64.0.99'), mine), false);
  assert.equal(fromThisMachine(req('100.64.0.34', false), mine), false);
  // A local client's own header comes first; serve's address is last.
  assert.equal(fromThisMachine(req('100.64.0.99, 100.64.0.34'), mine), true);
});

test('login_list search: a site also lists logins on its subdomains, a bare TLD does not', async () => {
  const { listMatch } = await import('./loginflow.ts');
  const items = [{ id: 'a', hosts: ['dashboard.stripe.com'] }, { id: 'b', hosts: ['stripe.com'] }, { id: 'c', hosts: ['notstripe.com'] }, { id: 'd', hosts: ['github.com'] }];
  assert.deepEqual(listMatch(items, 'stripe.com').map((i) => i.id), ['b', 'a']);
  assert.deepEqual(listMatch(items, 'connect.stripe.com').map((i) => i.id), ['b', 'a']);
  assert.deepEqual(listMatch(items, 'dashboard.stripe.com').map((i) => i.id), ['a', 'b']);
  assert.deepEqual(listMatch(items, 'com').map((i) => i.id), []);
});

test("the app's approval card lists every kind of a task's approval: logins and cards (Mac or iPhone), protected accounts and SMS codes (iPhone only)", async () => {
  const vault = await import('./vault.ts');
  const sms = await import('./smscode.ts');
  const login = sl.requestLogin({ person: 'alice', taskId: 'card-t', taskTitle: 'Card check', reason: 'sign in', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'], item: { vault: 'privat-auf-anfrage', id: ids.bank, title: 'Bank' } }).grant;
  const acc = vault._addAccount('alice', 'google', 'alice@example.com');
  const prot = vault.request({ person: 'alice', taskId: 'card-t', taskTitle: 'Card check', account: acc, reason: 'read mails' });
  const code = sms.requestSms({ person: 'alice', taskId: 'card-t', taskTitle: 'Card check', reason: 'bank TAN', site: 'mybank.de', host: 'banking.mybank.de' }).req;
  const req = _openRequests('alice').find((r) => r.id === login.id)!;
  assert.equal(req.taskId, 'card-t', 'shown in that task\'s chat');
  assert.equal(req.onMac, false, 'no Mac here: only "Open on iPhone"');
  const only = _phoneOnly('alice').filter((r) => r.taskId === 'card-t');
  assert.deepEqual(only.map((r) => [r.kind, r.id]).sort(), [['protected', prot.id], ['sms', code.id]].sort());
  assert.match(only.find((r) => r.kind === 'protected')!.what, /^google-example \(alice@example\.com\) \(read only\)$/);
  assert.match(only.find((r) => r.kind === 'sms')!.what, /SMS code for mybank\.de/);
  sl.denyLogin('alice', login.id);
  vault.deny('alice', prot.id);
  sms.denySms('alice', code.id);
  assert.equal(_openRequests('alice').some((r) => r.id === login.id) || _phoneOnly('alice').some((r) => r.taskId === 'card-t'), false, 'decided: gone from the card');
});

test('a failed approval on the phone is not a denial: the agent learns why and may ask again; Try again makes a new request', async () => {
  await setup();
  const b = browser('https://admin.example.com/');
  const p = flow.loginFill(ctx, { reason: 'Check prod' }, 'login', { ...b.deps, waitMs: 5_000 });
  await new Promise((r) => setTimeout(r, 50));
  const g = sl.loginGrantsOf('alice')[0];
  const failed = sl.failLogin('alice', g.id, 'A JavaScript exception occurred');
  assert.equal(failed.state, 'ended');
  assert.equal(failed.endedBy, 'error');
  assert.equal(failed.failedOn, 'phone');
  assert.equal(failed.retry, true);
  assert.ok(_failedApprovals('alice').some((r) => r.id === g.id && r.error.length > 0), 'failed retryable approval shows on the web card');
  const r = await p;
  assert.ok(r.isError);
  assert.doesNotMatch(r.text, /denied the login|do not try another way/i);
  assert.match(r.text, /not a denial/);
  assert.match(r.text, /call login_fill again/);
  assert.match(r.text, /1Password reader stopped/);
  // A second fail or a deny after the failure changes nothing.
  assert.equal(sl.denyLogin('alice', g.id).state, 'ended');
  // Try again: the same request once more, a new id, pending; twice gives the same one.
  const again = sl.retryLogin('alice', g.id);
  assert.notEqual(again.id, g.id);
  assert.equal(again.state, 'pending');
  assert.deepEqual(again.items, g.items);
  assert.equal(again.retryOf, g.id);
  assert.equal(_failedApprovals('alice').some((r) => r.id === g.id), false, 'retried failure leaves the failed list');
  assert.equal(sl.retryLogin('alice', g.id).id, again.id);
  // Only a failed request can be tried again, and only by its person.
  assert.throws(() => sl.retryLogin('bob', g.id));
  sl.denyLogin('alice', again.id);
  assert.throws(() => sl.retryLogin('alice', again.id), /cannot be tried again/);
  assert.equal(b.state.fills.length, 0);
});

test('a failed approval marked non-retryable is hidden and refused by retryLogin', async () => {
  await setup();
  const q = sl.requestLogin({ person: 'alice', taskId: 't32', taskTitle: 'x', reason: 'bank', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'], item: { vault: 'privat-auf-anfrage', id: ids.bank, title: 'Bank' } });
  const failed = sl.failLogin('alice', q.grant.id, '1Password: item is not in an active state');
  assert.equal(failed.retry, false);
  assert.equal(_failedApprovals('alice').some((r) => r.id === failed.id), false, 'not offered in the failed list');
  assert.throws(() => sl.retryLogin('alice', failed.id), /cannot be tried again/);
  assert.equal(sl.loginGrantsOf('alice').filter((x) => x.retryOf === failed.id).length, 0);
});

test('a 1Password rate limit pauses the vault: login_fill and card_fill say so at once and ask nobody', async () => {
  await setup();
  const b = browser('https://admin.example.com/');
  const p = flow.loginFill(ctx, { reason: 'Check prod' }, 'login', { ...b.deps, waitMs: 5_000 });
  await new Promise((r) => setTimeout(r, 50));
  const g = sl.loginGrantsOf('alice')[0];
  const failed = sl.failLogin('alice', g.id, 'error: Too many requests');
  assert.equal(failed.retry, false);
  assert.match(failed.error ?? '', /1Password limits reads of “Server Prod \(Freigabe\)” right now; try again after \d\d:\d\d/);
  const r = await p;
  assert.match(r.text, /not a denial/);
  assert.match(r.text, /Do not ask again before the time/);
  assert.ok(sl.pausedUntil('alice', 'server-prod-freigabe') > Date.now() + 50 * 60_000);
  // Asked again while paused: refused at once, no new request, no push.
  const before = sl.loginGrantsOf('alice').length;
  const again = await flow.loginFill({ ...ctx, taskId: 't9' }, { reason: 'Check prod again' }, 'login', { ...b.deps, waitMs: 5_000 });
  assert.ok(again.isError);
  assert.match(again.text, /limits reads of “Server Prod \(Freigabe\)”.*Nobody was asked/);
  assert.equal(sl.loginGrantsOf('alice').length, before);
  assert.throws(() => sl.retryLogin('alice', g.id), /limits reads/);
  // Another vault is not paused.
  assert.equal(sl.pausedUntil('alice', 'privat-auf-anfrage'), 0);
  assert.equal(sl.pausedNote('alice', ['privat-auf-anfrage']), null);
  // The pause ends after an hour.
  assert.equal(sl.pausedNote('alice', ['server-prod-freigabe'], Date.now() + 61 * 60_000), null);
});

test('an open request never runs out: hours later and after a restart it is still open and the approval works', async () => {
  await setup();
  const t0 = Date.now();
  const { grant: g } = sl.requestLogin({ person: 'alice', taskId: 't5', taskTitle: 'x', reason: 'statement', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'], item: { vault: 'privat-auf-anfrage', id: ids.bank, title: 'Bank' } }, t0);
  sl.sweep(t0 + 12 * 3600_000);
  assert.equal(sl.getLoginGrant(g.id)!.state, 'pending');
  // The file holds the open request, never a secret; a restart keeps it open.
  assert.ok(!filesText().includes(PRIV_TOKEN));
  sl._restart();
  assert.equal(sl.getLoginGrant(g.id)!.state, 'pending');
  const out = await phoneApprove(g.id);
  assert.equal(out.state, 'active');
  assert.ok(sl.activeFor('t5', 'mybank.de'));
  // The approval itself ends with a restart (its secrets were in memory only).
  sl._restart();
  assert.equal(sl.getLoginGrant(g.id)!.state, 'ended');
  assert.equal(sl.getLoginGrant(g.id)!.endedBy, 'restart');
  assert.equal(sl.activeFor('t5', 'mybank.de'), undefined);
});

test('an approval being fetched when the service restarts is open again, as a new revision', async () => {
  await setup();
  const { grant: g } = sl.requestLogin({ person: 'alice', taskId: 't6', taskTitle: 'x', reason: 'statement', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'], item: { vault: 'privat-auf-anfrage', id: ids.bank, title: 'Bank' } });
  const rev = g.rev;
  g.state = 'approving';
  g.by = 'phone';
  sl.sweep();
  // save() runs on the next change; force one so the file has 'approving'.
  sl.setPhoneKey('alice', phone.pub, undefined);
  sl._restart();
  const after = sl.getLoginGrant(g.id)!;
  assert.equal(after.state, 'pending');
  assert.equal(after.rev, rev + 1);
  assert.equal(after.by, undefined);
  // The old revision the phone showed no longer approves; the new one does.
  await assert.rejects(sl.approveLogin('alice', g.id, {}, rev, fakeOp), /changed since it was shown/);
  assert.equal((await phoneApprove(g.id)).state, 'active');
});

test('archived, deleted or handed over: the task\'s open requests close and its approvals end', async () => {
  await setup();
  const { grant: open } = sl.requestLogin({ person: 'alice', taskId: 't7', taskTitle: 'x', reason: 'statement', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'], item: { vault: 'privat-auf-anfrage', id: ids.bank, title: 'Bank' } });
  const { grant: other } = sl.requestLogin({ person: 'alice', taskId: 't8', taskTitle: 'y', reason: 'statement', site: 'mybank.de', host: 'banking.mybank.de', vaults: ['privat-auf-anfrage'], item: { vault: 'privat-auf-anfrage', id: ids.bank, title: 'Bank' } });
  assert.equal(sl.endTaskLogins('t7'), 1);
  assert.equal(sl.getLoginGrant(open.id)!.state, 'expired');
  assert.equal(sl.getLoginGrant(open.id)!.endedBy, 'task');
  await assert.rejects(sl.approveLogin('alice', open.id, {}, open.rev, fakeOp), /expired already/);
  assert.equal(sl.getLoginGrant(other.id)!.state, 'pending', 'another task keeps its request');
});

test('free-vault fill history survives a service restart and subsequent saves', async () => {
  await setup();
  sl.logFreeFill('alice', 't9', 'Sign in to GitHub', 'work', { item: 'GitHub', site: 'github.com', kind: 'login', status: 'ok' });
  sl.logFreeFill('alice', 't9', 'Sign in to GitHub', 'work', { item: 'GitHub', site: 'github.com', kind: 'otp', status: 'ok' });
  assert.equal(sl.freeFillsOf('alice').length, 2);
  sl._restart();
  // A later save (e.g. updating a person setting) must not drop the reloaded fills.
  sl.setPhoneKey('alice', phone.pub, undefined);
  sl._restart();
  assert.equal(sl.freeFillsOf('alice').length, 2);
});

test('a site that locks server sign-ins (Meta): a warning card first, the fill only after the person chose Sign in anyway; the own browser is never warned', async () => {
  await setup();
  const store = await import('./store.ts');
  const task = store.createTask({ prompt: 'Post in Meta Business Suite', cwd: os.tmpdir(), model: 'sonnet' });
  const c = { ...ctx, taskId: task.id };
  const b = browser('https://business.facebook.com/login');
  const server: import('./loginflow.ts').FlowDeps = { ...b.deps, tab: async () => b.state.tab && { ...b.state.tab, where: 'server' as const } };
  type Ask = Extract<import('./store.ts').ChatEvent, { kind: 'ask' }>;
  const cards = () => store.getEvents(task.id).filter((e): e is Ask => e.kind === 'ask' && e.proposal?.kind === 'risky-login');

  const r = await flow.loginFill(c, { reason: 'Post the update' }, 'login', server);
  assert.ok(!r.isError);
  assert.match(r.text, /Not filled: Meta often locks/);
  assert.equal(b.state.fills.length, 0, 'nothing filled');
  assert.equal(opCalls.length, 0, 'not even the password manager was asked');
  assert.equal(cards().length, 1);
  assert.equal((cards()[0].proposal as { site?: string }).site, 'facebook.com');
  assert.deepEqual(cards()[0].options.map((o) => o.reply), ['risky-yes', 'risky-setup', 'risky-no']);

  // Asked again while the card is open: no second card.
  const again = await flow.loginFill(c, { reason: 'Post the update' }, 'login', server);
  assert.match(again.text, /still open/);
  assert.equal(cards().length, 1);

  // Not from the server: the card is answered but nothing is allowed.
  store.patchEvent(task.id, cards()[0].id, { answered: true, proposal: { ...cards()[0].proposal, ok: false } });
  await flow.loginFill(c, { reason: 'Post the update' }, 'login', server);
  assert.equal(cards().length, 2, 'a new warning; the no did not allow it');

  // Sign in anyway (the person's click, answerProposal): the flow goes on for that site in that task.
  store.patchEvent(task.id, cards()[1].id, { answered: true, proposal: { ...cards()[1].proposal, ok: true } });
  const go = await flow.loginFill(c, { reason: 'Post the update' }, 'login', server);
  assert.doesNotMatch(go.text, /Not filled: Meta/);
  assert.match(go.text, /No login for business\.facebook\.com/, 'it went on to the vaults');
  assert.equal(cards().length, 2);

  // The person's own Chrome (browser_mac) is no server: no warning there.
  const other = store.createTask({ prompt: 'x', cwd: os.tmpdir(), model: 'sonnet' });
  const computer: import('./loginflow.ts').FlowDeps = { ...b.deps, tab: async () => b.state.tab && { ...b.state.tab, where: 'computer' as const } };
  const own = await flow.loginFill({ ...ctx, taskId: other.id }, { reason: 'x', browser: 'computer' }, 'login', computer);
  assert.doesNotMatch(own.text, /Not filled: Meta/);
  assert.equal(store.getEvents(other.id).filter((e) => e.kind === 'ask').length, 0);

  // Other sites are not on the list.
  const { riskyOf } = await import('./hardsites.ts');
  assert.equal(riskyOf('github.com'), null);
  assert.equal(riskyOf('instagram.com'), 'Meta');
  assert.equal(riskyOf('linkedin.com'), 'LinkedIn');
  assert.equal(riskyOf('paypal.com'), 'PayPal');
  assert.equal(riskyOf('whatsapp.com'), null);

  // A server with a residential IP (here its own settings name the careful exit, like Dreamshift Cloud) never warns again.
  process.env.TASKDESK_BROWSER_EXITS = 'careful=http://127.0.0.1:9';
  try {
    const later = store.createTask({ prompt: 'x', cwd: os.tmpdir(), model: 'sonnet' });
    const lr = await flow.loginFill({ ...ctx, taskId: later.id }, { reason: 'x' }, 'login', server);
    assert.doesNotMatch(lr.text, /Not filled/);
    assert.equal(store.getEvents(later.id).filter((e) => e.kind === 'ask').length, 0);
  } finally {
    delete process.env.TASKDESK_BROWSER_EXITS;
  }
});
