// Model prices (prices.ts): OpenRouter's list parsed, a row's model found in it, the long-prompt price, the fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { candidates, parseOpenRouter, priceFor, priceIn, refreshPrices, priceList, setPriceList, startPrices } from './prices.ts';

const sample = {
  data: [
    { id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002', input_cache_write: '0.000005', input_cache_write_1h: '0.000008' } },
    { id: 'anthropic/claude-opus-5.5:batch', pricing: { prompt: '0.000002', completion: '0.00001' } },
    { id: 'anthropic/claude-haiku-5.5', pricing: { prompt: '0.0000001', completion: '0.0000005', input_cache_read: '0.00000001', input_cache_write: '0.000000125', input_cache_write_1h: '0.0000002', overrides: [{ min_prompt_tokens: 100000, prompt: '0.0000005', completion: '0.0000025', input_cache_read: '0.00000005', input_cache_write: '0.000000625', input_cache_write_1h: '0.000001' }] } },
    { id: 'moonshotai/kimi-k3.1-pro', pricing: { prompt: '0.000000253', completion: '0.0000081', input_cache_read: '0.00000018' } },
    { id: '~anthropic/claude-sonnet-latest', pricing: { prompt: '0.000002', completion: '0.00001' } },
    { id: 'openrouter/free-thing', pricing: { prompt: '0', completion: '0' } },
  ],
};
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

test('parses OpenRouter: $/M, cache prices, overrides; no batch variants, no free entries', () => {
  const l = parseOpenRouter(sample, 1);
  assert.deepEqual(Object.keys(l.models).sort(), ['anthropic/claude-haiku-5.5', 'anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-latest', 'moonshotai/kimi-k3.1-pro']);
  const o = l.models['anthropic/claude-opus-5.5'];
  close(o.i, 4), close(o.o, 20), close(o.cr, 0.2), close(o.cw, 5), close(o.c1, 8);
  // No cache write price listed: a write costs what plain input costs.
  close(l.models['moonshotai/kimi-k3.1-pro'].cw, 0.253);
  assert.equal(l.models['anthropic/claude-haiku-5.5'].over?.min, 100000);
  assert.throws(() => parseOpenRouter({ nope: 1 }));
});

test('a row model finds its list entry: Claude Code ids, dated ids, OpenRouter ids and variants', () => {
  assert.ok(candidates('claude-opus-5-5').includes('anthropic/claude-opus-5.5'));
  assert.ok(candidates('claude-haiku-4-5-20251001').includes('anthropic/claude-haiku-4.5'));
  assert.deepEqual(candidates('moonshotai/kimi-k3.1-pro:nitro'), ['moonshotai/kimi-k3.1-pro']);
  const l = parseOpenRouter(sample);
  close(priceIn(l, 'claude-opus-5-5')!.o, 20);
  close(priceIn(l, 'moonshotai/kimi-k3.1-pro')!.i, 0.253);
  close(priceIn(l, 'kimi-k3.1-pro')!.i, 0.253);
  close(priceIn(l, ' kimi-k3.1-pro[1m] ')!.i, 0.253);
  assert.equal(priceIn(l, 'abliterated-model'), null);
});

test('an OpenRouter :free model costs nothing, also when the paid model of the same name is listed', () => {
  const l = parseOpenRouter(sample);
  for (const list of [l, null]) assert.deepEqual(priceIn(list, 'moonshotai/kimi-k3.1-pro:free'), { i: 0, o: 0, cr: 0, cw: 0, c1: 0 });
  assert.equal(priceIn(l, 'kimi-k3.1-pro:free')!.o, 0, 'under the model name alone too');
  close(priceIn(l, 'moonshotai/kimi-k3.1-pro:nitro')!.i, 0.253);
  close(priceIn(l, 'moonshotai/kimi-k3.1-pro')!.i, 0.253);
});

test('long prompts: the override price from its threshold on', () => {
  const h = priceIn(parseOpenRouter(sample), 'claude-haiku-5-5')!;
  close(priceFor(h, 99_999).i, 0.1);
  close(priceFor(h, 100_000).i, 0.5);
});

test('without a list: built-in Claude prices, nothing for other models', () => {
  close(priceIn(null, 'claude-fable-5-2')!.o, 40);
  close(priceIn(null, 'Claude-Opus-5-5')!.o, 20);
  close(priceIn(null, 'claude-sonnet-5-5')!.cr, 0.1);
  assert.equal(priceIn(null, 'deepseek/deepseek-v4-pro'), null);
});

test('refresh: saved to disk and loaded again; a failed fetch keeps the old list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-prices-'));
  process.env.TASKDESK_PRICES = 'off';
  try {
    startPrices(dir);
    assert.equal(priceList(), null);
    const many = { data: Array.from({ length: 25 }, (_, n) => ({ id: `v/m${n}`, pricing: { prompt: '0.000001', completion: '0.000002' } })) };
    await refreshPrices((async () => new Response(JSON.stringify(many))) as typeof fetch);
    assert.equal(Object.keys(priceList()!.models).length, 25);
    setPriceList(undefined as never);
    startPrices(dir);
    assert.equal(Object.keys(priceList()!.models).length, 25, 'read back from prices.json');
    await refreshPrices((async () => new Response('', { status: 500 })) as typeof fetch);
    assert.equal(Object.keys(priceList()!.models).length, 25);
  } finally {
    delete process.env.TASKDESK_PRICES;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
