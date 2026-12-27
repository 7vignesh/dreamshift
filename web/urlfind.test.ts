// Every finder of links in plain text ends an address at the punctuation of every script (urlChar in web/urlfind.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkify } from './mailview.ts';
import { urlsIn } from './inboxcalendar.ts';
import { linksIn } from './termlinks.ts';
import { URL_RE, trimLinkEnd } from './panellinks.ts';
import { pastedJoin } from './joinpaste.ts';
import { toSlackText } from './slackview.ts';

// Every punctuation sign outside ASCII, in every plane (ASCII punctuation is each finder's own rule).
const stops: string[] = [];
for (let c = 0x80; c <= 0x10ffff; c++) {
  const ch = String.fromCodePoint(c);
  if (/^\p{P}$/u.test(ch)) stops.push(ch);
}

test('the punctuation of every script counts, letters and symbols do not', () => {
  for (const c of ['，', '。', '：', '「', '』', '“', '«', '›', '።', '،', '؟', '۔', '।', '॥', '།', '։', '…', '¿']) assert.ok(stops.includes(c), c);
  for (const c of ['é', '路', 'ü', '№', '€', '😀']) assert.ok(!stops.includes(c), c);
});

test('letters, digits and symbols of every script stay in an address', () => {
  const url = 'https://example.com/路/é/ü/№5?x=€😀';
  assert.equal(linkify(`see ${url} next`).find((s) => s.href)?.href, url);
  assert.deepEqual(urlsIn(`see ${url} next`), [url]);
  assert.deepEqual(linksIn(`see ${url} next`), [url]);
  assert.deepEqual([...`see ${url} next`.matchAll(URL_RE)].map((m) => m[3]), [url]);
});

test('mail, calendar, terminal, chat links, invite links and Slack replies all end an address there', () => {
  const url = 'https://example.com/a/b?x=1';
  for (const c of stops) {
    const text = `see ${url}${c}next`;
    assert.equal(linkify(text).find((s) => s.href)?.href, url, `mail ${c}`);
    assert.deepEqual(urlsIn(text), [url], `calendar ${c}`);
    assert.deepEqual(linksIn(text), [url], `terminal ${c}`);
    assert.deepEqual([...text.matchAll(URL_RE)].map((m) => trimLinkEnd(m[2] ?? m[3])), [url], `chat ${c}`);
    assert.equal(pastedJoin(`dreamshift://join?key=abc${c}next`, 'join'), 'taskdesk://join?key=abc', `invite ${c}`);
    // A mention right after the address is still a mention, not part of the address.
    assert.equal(toSlackText(`${url}${c}@Ana`, [{ id: 'U1', name: 'Ana' } as never]), `${url}${c}<@U1>`, `slack ${c}`);
  }
});
