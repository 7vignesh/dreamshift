import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressOrSearch, bare, HISTORY_MAX, siteEntries, inlineFor, looksLikeUrl, matches, recordVisit, setTitle, suggestions, type HistEntry } from './omnibox.ts';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const e = (url: string, title = '', visits = 1, typed = 0, ago = 0): HistEntry => ({ url, title, visits, typed, last: NOW - ago * DAY });

test('a visit is remembered once per page, newest first, typed visits counted', () => {
  let h: HistEntry[] = [];
  h = recordVisit(h, 'https://github.com/', 'GitHub', NOW - 10);
  h = recordVisit(h, 'https://example.com/a', 'A', NOW - 5);
  h = recordVisit(h, 'https://github.com/#top', '', NOW, true);
  assert.deepEqual(h.map((x) => x.url), ['https://github.com/', 'https://example.com/a']);
  assert.equal(h[0].visits, 2);
  assert.equal(h[0].typed, 1);
  assert.equal(h[0].title, 'GitHub', 'an empty title keeps the old one');
});

test('blank tabs, settings and data pages are not remembered', () => {
  for (const u of ['about:blank', 'chrome://newtab/', 'data:text/html,x', 'javascript:alert(1)', 'file:///etc/passwd']) assert.deepEqual(recordVisit([], u, '', NOW), [], u);
});

test('a full history drops its least useful page', () => {
  const full = Array.from({ length: HISTORY_MAX }, (_, i) => e(`https://s${i}.example.com/`, '', 5, 0, 1));
  full[777] = e('https://old.example.com/', '', 1, 0, 400);
  const h = recordVisit(full, 'https://new.example.com/', '', NOW);
  assert.equal(h.length, HISTORY_MAX);
  assert.ok(!h.some((x) => x.url === 'https://old.example.com/'));
  assert.equal(h[0].url, 'https://new.example.com/');
});

test('the title comes later', () => {
  const h = setTitle([e('https://a.example.com/x')], 'https://a.example.com/x#y', 'Hello');
  assert.equal(h[0].title, 'Hello');
});

test('every word must be in the address or the title; typed and recent pages rank first', () => {
  const h = [e('https://docs.example.com/guide', 'User guide', 1, 0, 60), e('https://github.com/dreamshiftdev/dreamshift', 'taskdesk repo', 3, 2, 1), e('https://news.example.com/', 'News', 9, 0, 0)];
  assert.deepEqual(matches(h, 'git task', NOW).map((x) => x.url), ['https://github.com/dreamshiftdev/dreamshift']);
  assert.deepEqual(matches(h, 'guide user', NOW).map((x) => x.url), ['https://docs.example.com/guide']);
  assert.deepEqual(matches(h, 'zzz', NOW), []);
  const two = [e('https://a.example.com/', 'Example A', 1, 0, 100), e('https://b.example.com/', 'Example B', 2, 3, 1)];
  assert.equal(matches(two, 'example', NOW)[0].url, 'https://b.example.com/');
});

test('the address that starts with the input completes inline; titles never do', () => {
  const top = e('https://www.github.com/dreamshiftdev', 'GitHub');
  assert.equal(inlineFor(top, 'git'), 'github.com/dreamshiftdev');
  assert.equal(inlineFor(top, 'GIT'), 'GIThub.com/dreamshiftdev', 'the typed letters keep their case');
  assert.equal(inlineFor(top, 'hub'), '');
  assert.equal(inlineFor(top, 'git '), '', 'a space: words, no completion');
  assert.equal(inlineFor(top, 'github.com/dreamshiftdev'), '', 'nothing left to add');
  assert.equal(inlineFor(undefined, 'git'), '');
  assert.equal(bare('https://www.example.com/'), 'example.com');
});

test('an address opens, words search', () => {
  for (const u of ['example.com', 'https://x.y', 'localhost:5173', 'a.b.c/d?e', '10.0.0.1:80', '[::1]:5173', '[::1]/a', 'localhost:3000?tab=1', 'localhost:5173#/x', 'localhost?a=1', '[::1]:3000?tab=1']) assert.ok(looksLikeUrl(u), u);
  for (const w of ['hello world', 'taskdesk', 'what is 1.5', 'localhosting', 'localhost:abc', '192.0.2.10:abc', '192.0.2.10:8080foo']) assert.ok(!looksLikeUrl(w), w);
  // A number or a version is searched: a site's last label has a letter (3.14 is no address, 10.0.0.1 is).
  for (const w of ['3.14', '1.2.3', 'v1.2.3', '2.0.1-beta.4', '1.2.3.4.5', '3.14/2']) assert.ok(!looksLikeUrl(w), w);
  assert.equal(addressOrSearch('3.14'), 'https://www.google.com/search?q=3.14');
  assert.equal(addressOrSearch('192.168.1.1:8080/x'), 'http://192.168.1.1:8080/x');
});

test('rows: what was typed first, then open tabs, then history without the tabs again', () => {
  const h = [e('https://github.com/a', 'Repo A', 2), e('https://github.com/b', 'Repo B', 1)];
  const tabs = [{ id: 't1', url: 'https://github.com/a', title: 'Repo A' }, { id: 't2', url: 'about:blank', title: '' }];
  const rows = suggestions('github', matches(h, 'github', NOW), tabs, NOW);
  assert.deepEqual(rows.map((r) => [r.kind, r.url]), [['search', 'github'], ['tab', 'https://github.com/a'], ['history', 'https://github.com/'], ['history', 'https://github.com/b']]);
  assert.equal(rows[1].tab, 't1');
  assert.equal(suggestions('github.com/b', h, [], NOW)[0].kind, 'url');
  assert.deepEqual(suggestions('  ', h, tabs, NOW), []);
});

test('a site whose name starts with the input comes first, with its visits added up', () => {
  const h = [e('https://github.com/a/b/settings', 'Settings', 3, 1), e('https://github.com/login', 'Sign in', 2, 0), e('https://gitlab.example.com/x', 'X', 1)];
  const top = matches(h, 'git', NOW)[0];
  assert.equal(top.url, 'https://github.com/');
  assert.equal(top.visits, 5);
  assert.equal(inlineFor(top, 'git'), 'github.com');
  assert.deepEqual(siteEntries(h, 'git hub'), [], 'words: no site entry');
  assert.deepEqual(siteEntries(h, 'github.com/a'), [], 'a path: no site entry');
});

test('an address typed with www. or its scheme finds the page and completes as typed', () => {
  const h = [e('https://www.example.com/', 'Example', 3, 1), e('https://news.example.org/item?id=1', 'News item')];
  for (const q of ['www.exa', 'https://exa', 'https://www.exa', 'HTTPS://www.exa']) assert.equal(matches(h, q, NOW)[0]?.url, 'https://www.example.com/', q);
  assert.deepEqual(matches(h, 'https://news.example.org/it', NOW).map((x) => x.url), ['https://news.example.org/item?id=1']);
  assert.ok(suggestions('www.exa', [], [{ id: 't', url: 'https://www.example.com/', title: '' }], NOW).some((r) => r.tab === 't'), 'an open tab too');
  assert.equal(inlineFor(h[0], 'www.exa'), 'www.example.com');
  assert.equal(inlineFor(h[0], 'https://www.exa'), 'https://www.example.com');
  // The completion is the address the page has: never another scheme, or a www. it does not have.
  assert.equal(inlineFor(h[0], 'http://www.exa'), '');
  assert.equal(inlineFor(h[1], 'www.news'), '');
  // The prefix alone fits every page, so it offers none.
  for (const q of ['www.', 'https://', 'https://www.']) assert.deepEqual(matches(h, q, NOW), [], q);
});

test('www, apex, http and https of one site are one site entry', () => {
  // bare() calls scheme and www. "the parts people never type", so they must not split the site:
  // two start-page rows for github.com, each with half the visits, is one row too many.
  const h = [e('https://www.github.com/a', 'A', 3, 1), e('https://github.com/b', 'B', 2), e('http://github.com/c', 'C', 1), e('https://github.com', 'GitHub', 4)];
  const rows = matches(h, 'git', NOW);
  assert.equal(rows[0].url, 'https://github.com/');
  assert.equal(rows[0].visits, 10, 'every variant added up');
  assert.equal(rows[0].title, 'GitHub', 'the start page keeps its title, slash or not');
  assert.deepEqual(rows.slice(1).map((x) => x.url).sort(), ['http://github.com/c', 'https://github.com/b', 'https://www.github.com/a']);
});

test('the preview bar opens an address, else searches Google for the words', () => {
  assert.equal(addressOrSearch('example.com'), 'https://example.com');
  // A host with letters of any script is an address too.
  assert.equal(addressOrSearch('müller.de/kontakt'), 'https://müller.de/kontakt');
  assert.equal(addressOrSearch('пример.рф'), 'https://пример.рф');
  assert.equal(addressOrSearch('größe 1.5'), 'https://www.google.com/search?q=gr%C3%B6%C3%9Fe%201.5');
  assert.equal(addressOrSearch('localhost:5173'), 'http://localhost:5173');
  assert.equal(addressOrSearch('localhost'), 'http://localhost');
  assert.equal(addressOrSearch('[::1]:5173/a'), 'http://[::1]:5173/a');
  // A subdomain of localhost is this computer too (a dev server's app.localhost), so it opens over http.
  assert.equal(addressOrSearch('app.localhost:5173'), 'http://app.localhost:5173');
  assert.equal(addressOrSearch('api.app.localhost/x'), 'http://api.app.localhost/x');
  // A site whose name only starts with "localhost" is a site like any other.
  assert.equal(addressOrSearch('localhost.run'), 'https://localhost.run');
  assert.equal(addressOrSearch('localhosting.com:8443'), 'https://localhosting.com:8443');
  assert.equal(addressOrSearch('10.0.0.1:80/x'), 'http://10.0.0.1:80/x');
  assert.equal(addressOrSearch('https://x.y/z'), 'https://x.y/z');
  assert.equal(addressOrSearch('what is 1.5'), 'https://www.google.com/search?q=what%20is%201.5');
  assert.equal(addressOrSearch(' taskdesk '), 'https://www.google.com/search?q=taskdesk');
});

test('rows preserve ranked history without recreating a removed start page', () => {
  const deep = e('https://example.com/guide', 'Guide', 5);
  assert.deepEqual(suggestions('example', [deep], [], NOW).filter((row) => row.kind === 'history').map((row) => row.url), [deep.url]);
});

test('matches keeps a hidden site root out even when it is present in list', () => {
  const h = [e('https://github.com/', 'GitHub', 5, 2), e('https://github.com/org/repo', 'Repo', 2)];
  assert.deepEqual(matches(h, 'git', NOW, 8, new Set(['https://github.com/'])).map((x) => x.url), ['https://github.com/org/repo']);
});
