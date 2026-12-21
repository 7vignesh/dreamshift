import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { SUB_KEYS, SUB_SUMMARY_MAX, stepSubOf, subMeta, subMetaText, type StepSub } from './stepsub.ts';
import { DE } from '../../web/i18n/de.ts';

const en = (k: string, v?: Record<string, string | number>) => k.replace(/\{(\w+)\}/g, (m, x: string) => (v && x in v ? String(v[x]) : m));

test('stepsub.cases.json: the meta line of each case', () => {
  const { cases } = JSON.parse(readFileSync(new URL('./stepsub.cases.json', import.meta.url), 'utf8')) as { cases: { name: string; sub: StepSub | null; now: number; en: string }[] };
  assert.ok(cases.length >= 10);
  for (const c of cases) assert.equal(subMetaText(c.sub, c.now, en), c.en, c.name);
});

test('every key of the meta line has German on the web, iOS and Android', () => {
  const phone = (dir: string, prefix: string) => Object.assign({}, ...readdirSync(new URL(`../../${dir}`, import.meta.url)).filter((f) => f.startsWith(prefix)).map((f) => JSON.parse(readFileSync(new URL(`../../${dir}/${f}`, import.meta.url), 'utf8')))) as Record<string, string>;
  for (const [where, dict] of [['web', DE], ['ios', phone('ios/Dreamshift/i18n', 'i18n-de-')], ['android', phone('android/app/src/main/assets/i18n', 'de-')]] as const)
    for (const k of SUB_KEYS) {
      assert.ok(k in dict, `${where}: ${k}`);
      assert.equal(dict[k], DE[k], `${where}: the web's German for ${k}`);
    }
  assert.equal(subMetaText({ status: 'running', toolUses: 3, startedAt: 1 }, 2001, (k, v) => en(DE[k] ?? k, v)), 'Läuft · 3 Werkzeugaufrufe · 2s');
});

test('stepSubOf keeps what a step shows and cuts the summary', () => {
  const s = stepSubOf({ status: 'completed', toolUses: 2, summary: `  ${'x'.repeat(1000)}  `, startedAt: 1, endedAt: 2 });
  assert.equal(s.summary?.length, SUB_SUMMARY_MAX);
  assert.deepEqual(stepSubOf({ status: 'running', startedAt: 5 }), { status: 'running', startedAt: 5 });
  assert.deepEqual(stepSubOf({ status: 'failed', summary: '   ' }), { status: 'failed' });
});

test('fuzz: subMeta never throws and never shows NaN, a minus or an empty part', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const nums = [undefined, null, 0, -1, 1, 2.5, NaN, Infinity, -Infinity, 1e15, 'x', 1000, 60000];
  for (let i = 0; i < 5000; i++) {
    const sub = { status: pick(['running', 'completed', 'failed', 'stopped', 'x', undefined, 3]), toolUses: pick(nums), startedAt: pick(nums), endedAt: pick(nums) } as unknown as StepSub;
    const now = pick([0, 1000, 1e13, NaN]) as number;
    const text = subMetaText(pick([sub, null, undefined, 'x' as unknown as StepSub]), now, en);
    assert.ok(!/NaN|Infinity|-\d|undefined|null|· ·|^ ·|· $/.test(text), `${JSON.stringify(sub)} ${now}: ${text}`);
    for (const p of subMeta(sub, now)) assert.ok('text' in p ? p.text.length > 0 : SUB_KEYS.includes(p.key));
  }
});

test('stepSubOf keeps a long summary whole at its 400-character limit', () => {
  const s = stepSubOf({ status: 'completed', summary: `${'s'.repeat(399)}\u{1F600}tail` });
  assert.equal(s.summary, 's'.repeat(399));
  assert.ok(!/[\uD800-\uDBFF]$/.test(s.summary ?? ''));
});
