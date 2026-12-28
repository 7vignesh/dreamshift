import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockedSite, cookiesForSite, normSite, onSite, registrable, siteOf, sitesOf, storageForSite, type Cookie } from './sitefilter.ts';

test('siteOf: an IPv6 address stays whole, a port goes', () => {
  assert.equal(siteOf('fe80::1'), 'fe80::1');
  assert.equal(siteOf('[::1]'), '[::1]');
  assert.equal(siteOf('[::1]:8080'), '[::1]');
  assert.equal(siteOf('localhost:5270'), 'localhost');
  assert.equal(siteOf('app.stripe.com:443'), 'stripe.com');
  assert.ok(!onSite('fe80::1', 'fe80::2'), 'two addresses are two sites');
});

test('siteOf: the registrable site of a host', () => {
  assert.equal(siteOf('.app.stripe.com'), 'stripe.com');
  assert.equal(siteOf('dashboard.stripe.com'), 'stripe.com');
  assert.equal(siteOf('a.b.example.co.uk'), 'example.co.uk');
  assert.equal(siteOf('www.example.com.au'), 'example.com.au');
  assert.equal(siteOf('alice.github.io'), 'alice.github.io');
  assert.equal(siteOf('preview-123.myapp.vercel.app'), 'myapp.vercel.app');
  assert.equal(siteOf('localhost'), 'localhost');
  assert.equal(siteOf('127.0.0.1'), '127.0.0.1');
});

test('registrable: null where siteOf gives the host back', () => {
  assert.equal(registrable('Dashboard.Stripe.com.'), 'stripe.com');
  assert.equal(registrable('alice.github.io'), 'alice.github.io');
  for (const h of ['localhost', '127.0.0.1', 'github.io', 'co.uk']) {
    assert.equal(registrable(h), null, h);
    assert.equal(siteOf(h), h, h);
  }
});

test('siteOf: two apps on a shared host are two sites', () => {
  for (const suffix of ['europe-west1.run.app', 'a.run.app', 'gitlab.io', 'up.railway.app', 'hf.space']) {
    const site = `alice.${suffix}`;
    assert.equal(siteOf(`www.${site}`), site);
    assert.equal(siteOf(site), site);
    const jar = [site, `bob.${suffix}`].map((domain) => ({ name: 'sid', value: 'x', domain }));
    assert.deepEqual(cookiesForSite(jar, normSite(site)!).map((c) => c.domain), [site]);
  }
});

test('normSite: what the person types', () => {
  assert.equal(normSite('https://Dashboard.Stripe.com/login?x=1'), 'stripe.com');
  assert.equal(normSite('stripe.com'), 'stripe.com');
  assert.equal(normSite(' app.linear.app/team '), 'linear.app');
  assert.equal(normSite(''), null);
  assert.equal(normSite('no spaces.com x'), null);
  assert.equal(normSite('localhost'), null);
  for (const suffix of ['github.io', 'github.io..', 'https://github.io/alice', 'a.run.app', 'co.uk']) assert.equal(normSite(suffix), null, suffix);
  assert.equal(normSite('alice.github.io'), 'alice.github.io');
  assert.equal(normSite('127.0.0.1'), '127.0.0.1');
  assert.equal(normSite('müller.de'), 'xn--mller-kva.de');
  assert.equal(normSite('https://müller.de'), 'xn--mller-kva.de');
  assert.equal(normSite('Müller.DE/login'), 'xn--mller-kva.de');
  assert.equal(normSite('сбербанк.рф'), 'xn--80abap1arsf.xn--p1ai');
});

test('onSite: the site and its subdomains, nothing that only ends the same', () => {
  assert.equal(onSite('.stripe.com', 'stripe.com'), true);
  assert.equal(onSite('api.stripe.com', 'stripe.com'), true);
  assert.equal(onSite('notstripe.com', 'stripe.com'), false);
  assert.equal(onSite('stripe.com.evil.example', 'stripe.com'), false);
});

const JAR: Cookie[] = [
  { name: 'sid', value: 'secret-1', domain: '.stripe.com', path: '/', httpOnly: true, secure: true, session: false, expires: 2_000_000_000, sameSite: 'Lax' },
  { name: 'csrf', value: 'secret-2', domain: 'dashboard.stripe.com', path: '/', secure: true, session: true, expires: -1 },
  { name: 'gmail', value: 'never', domain: '.google.com', path: '/', httpOnly: true },
  { name: 'bank', value: 'never', domain: 'online.bank.example', path: '/' },
  { name: 'lookalike', value: 'never', domain: 'stripe.com.evil.example', path: '/' },
  { name: 'partitioned', value: 'never', domain: '.stripe.com', path: '/', partitionKey: { topLevelSite: 'https://other.example', hasCrossSiteAncestor: false } },
];

test('cookiesForSite keeps only the site (Storage.getCookies returns the whole profile)', () => {
  const out = cookiesForSite(JAR, 'stripe.com');
  assert.deepEqual(out.map((c) => c.name), ['sid', 'csrf']);
  assert.equal(out[0].expires, 2_000_000_000);
  assert.equal(out[1].expires, undefined, 'a session cookie stays a session cookie');
  assert.equal(out[0].httpOnly, true);
  assert.equal(cookiesForSite(JAR, 'example.org').length, 0);
});

test('sitesOf lists sites with counts; account and email logins are marked', () => {
  const s = sitesOf(JAR);
  assert.deepEqual(s[0], { site: 'stripe.com', cookies: 3, blocked: null });
  assert.ok(s.find((x) => x.site === 'google.com')?.blocked);
  assert.ok(blockedSite('mail.google.com'));
  assert.ok(blockedSite('icloud.com'));
  assert.equal(blockedSite('stripe.com'), null);
});

test('blockedSite: Google, Gmail and YouTube are blocked under any country suffix', () => {
  for (const site of ['google.de', 'accounts.google.co.uk', 'mail.google.com.br', 'youtube.com.br', 'gmail.de', 'youtube.co.uk']) assert.ok(blockedSite(site), site);
  for (const site of ['notgoogle.com', 'google-analytics.com', 'googleapis.com', 'google.github.io', 'google.evil.example', 'stripe.de']) assert.equal(blockedSite(site), null, site);
});

test('blockedSite: other mail providers are blocked, under any country suffix too; look-alikes are not', () => {
  for (const site of ['aol.com', 'login.aol.com', 'yahoo.co.jp', 'login.yahoo.de', 'gmx.com', 'gmx.ch', 'accounts.zoho.eu', 'zoho.in', 'passport.yandex.ru', 'yandex.com.tr', 'tutanota.de', 'mail.ru', 'tuta.com', 'naver.com', 'qq.com', '163.com']) assert.ok(blockedSite(site), site);
  for (const site of ['notaol.com', 'aol.com.evil.example', 'yahoo.evil.example', 'mygmx.de', 'stripe.com']) assert.equal(blockedSite(site), null, site);
});

test('storageForSite: https origins of the site only', () => {
  const out = storageForSite(
    [
      { origin: 'https://dashboard.stripe.com', items: [['a', '1']] },
      { origin: 'http://stripe.com', items: [['b', '2']] },
      { origin: 'https://evil.example', items: [['c', '3']] },
      { origin: 'https://stripe.com/path', items: [['d', '4']] },
    ],
    'stripe.com',
  );
  assert.deepEqual(out, [{ origin: 'https://dashboard.stripe.com', items: [['a', '1']] }]);
});
