import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allRoutes, applyWebRtcPolicy, browserExits, browserNetworkArgs, browserTimeZone, carefulSites, loadSiteRoutes, normalSite, proxyPac, proxyRoutes, proxySites, saveSiteRoute, siteOfUrl } from './browsernet.ts';

test('a proxy routes the browser and keeps local and the Dreamshift network direct', () => {
  const a = browserNetworkArgs({ TASKDESK_BROWSER_PROXY: 'socks5://127.0.0.1:25344' });
  assert.equal(a[0], '--proxy-server=socks5://127.0.0.1:25344');
  assert.match(a[1], /<-loopback>/);
  assert.doesNotMatch(a[1], /ts\.net/);
  assert.match(a[1], /100\.64\.0\.0\/10/);
});

test('nothing set, or a bad value: no flags', () => {
  assert.deepEqual(browserNetworkArgs({}), []);
  assert.deepEqual(browserNetworkArgs({ TASKDESK_BROWSER_PROXY: 'socks5://x:1 --no-sandbox' }), []);
  assert.deepEqual(browserNetworkArgs({ TASKDESK_BROWSER_PROXY: 'file:///etc/passwd' }), []);
});

test('language and time zone', () => {
  assert.deepEqual(browserNetworkArgs({ TASKDESK_BROWSER_LANG: 'en-US' }), ['--lang=en-US', '--accept-lang=en-US,en']);
  assert.equal(browserTimeZone({ TASKDESK_BROWSER_TZ: 'America/New_York' }), 'America/New_York');
  assert.equal(browserTimeZone({ TASKDESK_BROWSER_TZ: '../../etc' }), null);
  assert.equal(browserTimeZone({}), null);
});

test('routes or named exits alone (no default proxy) get the WebRTC policy too', () => {
  for (const env of [
    { TASKDESK_BROWSER_EXITS: 'careful=http://127.0.0.1:25346' },
    { TASKDESK_BROWSER_PROXY_ROUTES: 'socks5://127.0.0.1:25344=openai.com' },
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-webrtc-'));
    const policy = () => JSON.parse(fs.readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8')).webrtc.ip_handling_policy;
    try {
      assert.equal(applyWebRtcPolicy(dir, env), true);
      assert.equal(policy(), 'disable_non_proxied_udp');
      assert.equal(applyWebRtcPolicy(dir, env), false, 'set already');
      assert.equal(applyWebRtcPolicy(dir, {}), true, 'no exit any more: it goes again');
      assert.equal(policy(), undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('with a proxy the profile gets the WebRTC policy; without one it goes again; other prefs stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-webrtc-'));
  const file = path.join(dir, 'Default', 'Preferences');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    const proxy = { TASKDESK_BROWSER_PROXY: 'socks5://127.0.0.1:25344' };
    assert.equal(applyWebRtcPolicy(dir, {}), false);
    assert.equal(fs.existsSync(file), false);
    assert.equal(applyWebRtcPolicy(dir, proxy), true);
    assert.equal(read().webrtc.ip_handling_policy, 'disable_non_proxied_udp');
    fs.writeFileSync(file, JSON.stringify({ ...read(), profile: { name: 'x' } }));
    assert.equal(applyWebRtcPolicy(dir, proxy), false);
    assert.equal(applyWebRtcPolicy(dir, {}), true);
    assert.equal(read().webrtc.ip_handling_policy, undefined);
    assert.equal(read().profile.name, 'x');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('with a site list only those sites use the proxy (PAC), the rest goes direct', () => {
  const env = { TASKDESK_BROWSER_PROXY: 'socks5://127.0.0.1:25344', TASKDESK_BROWSER_PROXY_SITES: 'OpenAI.com, *.ipinfo.io bad_host "x";alert(1) openai.com' };
  assert.deepEqual(proxySites(env), ['openai.com', 'ipinfo.io']);
  const a = browserNetworkArgs(env);
  assert.equal(a.length, 1);
  assert.match(a[0], /^--proxy-pac-url=data:application\/x-ns-proxy-autoconfig;base64,/);
  const pac = Buffer.from(a[0].split('base64,')[1], 'base64').toString();
  const find = new Function('dnsDomainIs', `${pac}; return FindProxyForURL;`)((h: string, d: string) => h.endsWith(d)) as (u: string, h: string) => string;
  assert.equal(find('https://platform.openai.com/', 'platform.openai.com'), 'SOCKS5 127.0.0.1:25344');
  assert.equal(find('https://ipinfo.io/json', 'ipinfo.io'), 'SOCKS5 127.0.0.1:25344');
  assert.equal(find('https://notopenai.com/', 'notopenai.com'), 'DIRECT');
  assert.equal(find('https://github.com/', 'github.com'), 'DIRECT');
  assert.match(proxyPac('http://10.0.0.1:8080', ['a.com']), /"PROXY 10\.0\.0\.1:8080"/);
  assert.match(proxyPac('https://192.0.2.1:8443', ['a.com']), /"HTTPS 192\.0\.2\.1:8443"/);
});

test('a site list with non-Latin domains: the punycode hosts, typed in either form; a bad xn-- label is left out', () => {
  assert.deepEqual(proxySites({ TASKDESK_BROWSER_PROXY_SITES: 'сбербанк.рф, *.xn--c1aapkosapc.xn--p1ai gov.cn.xn--fiqs8s a.xn-- localhost рф' }), ['xn--80abap1arsf.xn--p1ai', 'xn--c1aapkosapc.xn--p1ai', 'gov.cn.xn--fiqs8s']);
});

test('an empty or invalid site list keeps the proxy for every site', () => {
  const a = browserNetworkArgs({ TASKDESK_BROWSER_PROXY: 'socks5://127.0.0.1:25344', TASKDESK_BROWSER_PROXY_SITES: ' ,bad_host' });
  assert.equal(a[0], '--proxy-server=socks5://127.0.0.1:25344');
});

test('routes: listed sites use their own exit, local hosts go direct, everything else the default proxy', () => {
  const env = {
    TASKDESK_BROWSER_PROXY: 'socks5://127.0.0.1:25345',
    TASKDESK_BROWSER_PROXY_SITES: 'ignored.com',
    TASKDESK_BROWSER_PROXY_ROUTES: 'socks5://127.0.0.1:25344=OpenAI.com, ipinfo.io;bad proxy=x.com;http://10.0.0.1:8080=example.fr',
  };
  assert.deepEqual(proxyRoutes(env), [
    { proxy: 'socks5://127.0.0.1:25344', sites: ['openai.com', 'ipinfo.io'] },
    { proxy: 'http://10.0.0.1:8080', sites: ['example.fr'] },
  ]);
  const a = browserNetworkArgs(env);
  assert.equal(a.length, 1);
  const pac = Buffer.from(a[0].split('base64,')[1], 'base64').toString();
  const find = new Function('dnsDomainIs', `${pac}; return FindProxyForURL;`)((h: string, d: string) => h.endsWith(d)) as (u: string, h: string) => string;
  assert.equal(find('https://chat.openai.com/', 'chat.openai.com'), 'SOCKS5 127.0.0.1:25344');
  assert.equal(find('https://example.fr/', 'example.fr'), 'PROXY 10.0.0.1:8080');
  assert.equal(find('https://www.miles-and-more.com/', 'www.miles-and-more.com'), 'SOCKS5 127.0.0.1:25345');
  assert.equal(find('https://ignored.com/', 'ignored.com'), 'SOCKS5 127.0.0.1:25345');
  assert.equal(find('http://localhost:3000/', 'localhost'), 'DIRECT');
  // Any name under .localhost is loopback too (RFC 6761), as browserproxy.ts isLocalHost already says.
  assert.equal(find('http://app.localhost:3000/', 'app.localhost'), 'DIRECT');
  assert.equal(find('https://mylocalhost.com/', 'mylocalhost.com'), 'SOCKS5 127.0.0.1:25345');
  assert.equal(find('http://100.64.0.12/', '100.64.0.12'), 'DIRECT');
  assert.equal(find('http://127.0.0.1:8080/', '127.0.0.1'), 'DIRECT');
  assert.equal(find('https://10.example.com/', '10.example.com'), 'SOCKS5 127.0.0.1:25345');
  const direct = Buffer.from(browserNetworkArgs({ TASKDESK_BROWSER_PROXY_ROUTES: env.TASKDESK_BROWSER_PROXY_ROUTES })[0].split('base64,')[1], 'base64').toString();
  assert.match(direct, /return "DIRECT";\n}$/);
});

test('named exits and sites moved to them at run time', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-routes-'));
  const env = {
    TASKDESK_DATA: data,
    TASKDESK_BROWSER_PROXY: 'socks5://127.0.0.1:25345',
    TASKDESK_BROWSER_PROXY_ROUTES: 'socks5://127.0.0.1:25344=openai.com,example.org',
    TASKDESK_BROWSER_EXITS: 'careful=http://127.0.0.1:25346;us=socks5://127.0.0.1:25344;bad=ftp://x:1',
  };
  assert.deepEqual(browserExits(env), { careful: 'http://127.0.0.1:25346', us: 'socks5://127.0.0.1:25344' });
  assert.deepEqual(loadSiteRoutes(env), {});
  saveSiteRoute('https://www.Miles-and-More.com/de/login', 'careful', env);
  saveSiteRoute('example.org', 'careful', env);
  assert.throws(() => saveSiteRoute('x.com', 'nowhere', env), /No exit named/);
  assert.throws(() => saveSiteRoute('not a site', 'careful', env), /Not a site/);
  assert.deepEqual(loadSiteRoutes(env), { 'miles-and-more.com': 'careful', 'example.org': 'careful' });
  // example.org moved from the US route to careful; the US route keeps openai.com.
  assert.deepEqual(allRoutes(env, loadSiteRoutes(env)), [
    { proxy: 'socks5://127.0.0.1:25344', sites: ['openai.com'] },
    { proxy: 'http://127.0.0.1:25346', sites: ['miles-and-more.com', 'example.org'] },
  ]);
  assert.deepEqual(carefulSites(env), ['miles-and-more.com', 'example.org']);
  const pac = Buffer.from(browserNetworkArgs(env)[0].split('base64,')[1], 'base64').toString();
  assert.match(pac, /PROXY 127\.0\.0\.1:25346/);
  assert.match(pac, /return "SOCKS5 127\.0\.0\.1:25345";\n\}$/, 'the default exit stays');
  saveSiteRoute('example.org', null, env);
  assert.deepEqual(carefulSites(env), ['miles-and-more.com']);
  saveSiteRoute('https://госуслуги.рф/', 'us', env);
  assert.deepEqual(loadSiteRoutes(env), { 'miles-and-more.com': 'careful', 'xn--c1aapkosapc.xn--p1ai': 'us' });
  fs.rmSync(data, { recursive: true, force: true });
});

test('sites from addresses', () => {
  assert.equal(normalSite('https://account.miles-and-more.com/web?x=1'), 'account.miles-and-more.com');
  assert.equal(normalSite('www.lufthansa.com'), 'lufthansa.com');
  assert.equal(normalSite('*.example.org'), 'example.org');
  assert.equal(normalSite('localhost'), null);
  // Non-Latin domains (.рф, .中国, .भारत): the punycode host Chrome uses, typed with or without https://.
  assert.equal(normalSite('https://www.сбербанк.рф/login'), 'xn--80abap1arsf.xn--p1ai');
  assert.equal(normalSite('госуслуги.рф'), 'xn--c1aapkosapc.xn--p1ai');
  assert.equal(normalSite('*.Сбербанк.РФ'), 'xn--80abap1arsf.xn--p1ai');
  assert.equal(normalSite('www.gov.cn.xn--fiqs8s'), 'gov.cn.xn--fiqs8s');
  assert.equal(normalSite('https://xn--h2brj9c.xn--h2brj9c:8443/'), 'xn--h2brj9c.xn--h2brj9c');
  for (const bad of ['not a site', 'рф', 'xn--p1ai', 'a.xn--', 'a.xn--p1ai-', '10.0.0.1']) assert.equal(normalSite(bad), null, bad);
  assert.equal(siteOfUrl('https://online.xn--80abap1arsf.xn--p1ai/', [normalSite('сбербанк.рф')!]), 'xn--80abap1arsf.xn--p1ai');
  assert.equal(siteOfUrl('https://account.miles-and-more.com/login', ['miles-and-more.com']), 'miles-and-more.com');
  assert.equal(siteOfUrl('https://evilmiles-and-more.com/', ['miles-and-more.com']), null);
  assert.equal(siteOfUrl('about:blank', ['miles-and-more.com']), null);
});
