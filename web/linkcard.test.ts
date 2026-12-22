import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { CARD_KEYS, CARD_TITLE_MAX, cardText, linkCardOf, type CardEvent } from './linkcard.ts';
import { DE } from './i18n/de.ts';

const fill = (k: string, v?: Record<string, string>) => k.replace(/\{(\w+)\}/g, (m, x: string) => (v && x in v ? v[x] : m));
const en = (k: string, v?: Record<string, string>) => fill(k, v);
const de = (k: string, v?: Record<string, string>) => fill(DE[k] ?? k, v);

type Case = { name: string; event: CardEvent | null; card: { kind: string; title: { en: string; de: string }; sub: { en: string; de: string }; url: string | null } | null };

test('linkcard.cases.json: the card of each event in English and German', () => {
  const { cases } = JSON.parse(readFileSync(new URL('./linkcard.cases.json', import.meta.url), 'utf8')) as { cases: Case[] };
  assert.ok(cases.length >= 10);
  for (const c of cases) {
    const card = linkCardOf(c.event);
    assert.deepEqual(card && { kind: card.kind, title: { en: cardText(card.title, en), de: cardText(card.title, de) }, sub: { en: cardText(card.sub, en), de: cardText(card.sub, de) }, url: card.url }, c.card, c.name);
  }
});

test('every key of a card has German on the web, iOS and Android', () => {
  const phone = (dir: string, prefix: string) => Object.assign({}, ...readdirSync(new URL(`../${dir}`, import.meta.url)).filter((f) => f.startsWith(prefix)).map((f) => JSON.parse(readFileSync(new URL(`../${dir}/${f}`, import.meta.url), 'utf8')))) as Record<string, string>;
  for (const [where, dict] of [['web', DE], ['ios', phone('ios/Dreamshift/i18n', 'i18n-de-')], ['android', phone('android/app/src/main/assets/i18n', 'de-')]] as const)
    for (const k of CARD_KEYS) {
      assert.ok(k in dict, `${where}: ${k}`);
      assert.equal(dict[k], DE[k], `${where}: the web's German for ${k}`);
    }
});

test('fuzz: linkCardOf never throws and never gives an address that is not a web page or the task preview', () => {
  let seed = 5;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const vals = [undefined, null, '', ' ', 3, {}, [], 'https://example.com', 'http://a', 'https://', 'javascript:alert(1)', 'data:text/html,x', '/preview/t/w', '/etc/passwd', '//evil.example', 'https://a b.com', 'HTTPS://EXAMPLE.COM/X', 'x'.repeat(300), 'mailto:a@example.com', 'https://ex\u0000ample.com'];
  for (let i = 0; i < 5000; i++) {
    const ev = { kind: pick(['activity', 'activity', 'tool', undefined]), act: pick(['page', 'widget', 'rename', undefined]), url: pick(vals), label: pick(vals), title: pick(vals), where: pick(['browser', 'preview', undefined, 3]) } as CardEvent;
    const c = linkCardOf(ev);
    if (!c) continue;
    if (c.url !== null) assert.ok(/^https?:\/\/[^\s/?#]+/i.test(c.url) || c.url.startsWith('/local-browser/') || c.url.startsWith('/preview/'), `${JSON.stringify(ev)}: ${c.url}`);
    if (c.kind === 'page') assert.ok(c.url, 'a page card always has its address');
    const title = cardText(c.title, en);
    assert.ok(title.length > 0 && Array.from(title).length <= CARD_TITLE_MAX, title);
    assert.ok(!/undefined|null|\[object/.test(title + cardText(c.sub, en)), title);
  }
});
