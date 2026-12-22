// Model prices for Settings › AI cost: what a call's tokens cost at the provider's list price, for every model (Claude,
// and the models of OpenRouter, Codex with a key, custom endpoints). The list comes from OpenRouter's public model API
// (no key; it lists Anthropic's own prices for Claude too, with the cache prices and the long-prompt surcharges),
// fetched at start and every 12 hours, kept in `<data>/usage/prices.json` so a restart without network still has it.
// A built-in table for the Claude models is the fallback while no list was fetched. Pure parts tested in
// prices.test.ts.
import fs from 'node:fs';
import path from 'node:path';

/** $ per million tokens: new input, output, cache read, cache write (5 min), cache write (1 h). */
export type Price = { i: number; o: number; cr: number; cw: number; c1: number };
/** A model's price, and a higher one from `min` prompt tokens on (OpenRouter's `overrides`). */
export type ModelPrice = Price & { over?: Price & { min: number } };
export type PriceList = { fetched: number; source: string; models: Record<string, ModelPrice> };

export const SOURCE = 'https://openrouter.ai/api/v1/models';
const REFRESH_MS = 12 * 3_600_000;

const p = (i: number, o: number, cr: number, cw: number, c1: number): Price => ({ i, o, cr, cw, c1 });
/** Fallback for Claude while no list was fetched (Anthropic's list prices, December 2026). */
const BUILTIN: [RegExp, Price][] = [
  [/fable-5-2|mythos-5-2/, p(8, 40, 0.2, 10, 16)],
  [/fable|mythos/, p(10, 50, 1, 12.5, 20)],
  [/opus-5-[56]/, p(4, 20, 0.2, 5, 8)],
  [/opus/, p(5, 25, 0.5, 6.25, 10)],
  [/sonnet-5-[56]/, p(2, 10, 0.1, 2.5, 4)],
  [/sonnet-5/, p(2, 10, 0.2, 2.5, 4)],
  [/sonnet/, p(3, 15, 0.3, 3.75, 6)],
  [/haiku-5-5/, p(0.1, 0.5, 0.01, 0.125, 0.2)],
  [/haiku/, p(1, 5, 0.1, 1.25, 2)],
];

export const isClaude = (m: string) => /claude|^(opus|sonnet|haiku|fable|mythos)\b/i.test(m.trim());

type OrPricing = { prompt?: string; completion?: string; input_cache_read?: string; input_cache_write?: string; input_cache_write_1h?: string; overrides?: (OrPricing & { min_prompt_tokens?: number })[] };

const perM = (x: string | undefined) => (x && Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) * 1e6 : 0);
function fromOr(q: OrPricing): Price {
  const i = perM(q.prompt);
  // No cache prices listed: a cache read or write is billed as plain input.
  const cr = q.input_cache_read ? perM(q.input_cache_read) : i;
  const cw = q.input_cache_write ? perM(q.input_cache_write) : i;
  return { i, o: perM(q.completion), cr, cw, c1: q.input_cache_write_1h ? perM(q.input_cache_write_1h) : cw };
}

/** OpenRouter's /api/v1/models answer → our list. Batch variants (`:batch`) and models without a price are left out. */
export function parseOpenRouter(body: unknown, now = Date.now()): PriceList {
  const models: Record<string, ModelPrice> = {};
  const data = (body as { data?: { id?: string; pricing?: OrPricing }[] })?.data;
  if (!Array.isArray(data)) throw new Error('no model list');
  for (const m of data) {
    if (!m?.id || !m.pricing || m.id.includes(':')) continue;
    const base = fromOr(m.pricing);
    if (base.i <= 0 && base.o <= 0) continue;
    const ov = m.pricing.overrides?.find((x) => typeof x.min_prompt_tokens === 'number');
    models[m.id.replace(/^~/, '')] = ov ? { ...base, over: { ...fromOr({ ...m.pricing, ...ov }), min: ov.min_prompt_tokens! } } : base;
  }
  return { fetched: now, source: SOURCE, models };
}

/**
 * The names a row's model may have in the list: `claude-opus-5-5` → `anthropic/claude-opus-5.5`; a dated id
 * (`claude-haiku-4-5-20251001`) without its date; an OpenRouter id as it is, also without a `:variant`.
 */
export function candidates(model: string): string[] {
  const m = model.trim().toLowerCase().replace(/\[1m\]$/, '');
  const out: string[] = [];
  const add = (x: string) => !out.includes(x) && out.push(x);
  const bare = m.replace(/:[\w-]+$/, '');
  add(bare);
  if (!bare.includes('/') && isClaude(bare)) {
    const undated = bare.replace(/-\d{8}$/, '');
    const dotted = undated.replace(/-(\d+)-(\d+)$/, '-$1.$2');
    for (const x of [dotted, undated]) add(`anthropic/${x.startsWith('claude-') ? x : `claude-${x}`}`);
  }
  return out;
}

/** OpenRouter's `:free` ids are models of their own that cost nothing. The other variants (`:nitro`, `:floor`) only
 *  choose where the same model runs, so those take the plain id's price. */
const FREE: ModelPrice = p(0, 0, 0, 0, 0);
const isFree = (model: string) => /:free$/i.test(model.trim());

/** The price of a model: from the list, else (Claude only) the built-in table; null when nobody lists it. */
export function priceIn(list: PriceList | null, model: string): ModelPrice | null {
  if (!model) return null;
  // Usage pages and the Bots list price tens of thousands of rows with a handful of models: look each model up once
  // per list (a new list is a new object, so a refresh starts over).
  let memo = lookups.get(list ?? NO_LIST);
  if (!memo) lookups.set(list ?? NO_LIST, (memo = new Map()));
  if (memo.has(model)) return memo.get(model)!;
  const hit = lookup(list, model);
  memo.set(model, hit);
  return hit;
}
const NO_LIST = {};
const lookups = new WeakMap<object, Map<string, ModelPrice | null>>();

function lookup(list: PriceList | null, model: string): ModelPrice | null {
  if (isFree(model)) return FREE;
  for (const c of candidates(model)) {
    const hit = list?.models[c];
    if (hit) return hit;
  }
  const normalized = model.trim().toLowerCase().replace(/\[1m\]$/, '');
  if (!isClaude(normalized)) {
    // An OpenRouter id the list names under its vendor only (`kimi-k3.1-pro` for `moonshotai/kimi-k3.1-pro`).
    const tail = normalized.replace(/:[\w-]+$/, '');
    const key = list && !tail.includes('/') ? Object.keys(list.models).find((k) => k.endsWith(`/${tail}`)) : undefined;
    return key ? list!.models[key] : null;
  }
  return BUILTIN.find(([re]) => re.test(normalized))?.[1] ?? null;
}

/** The price that applies to one call: the long-prompt price once the prompt reaches its threshold. */
export function priceFor(mp: ModelPrice, promptTokens: number): Price {
  return mp.over && promptTokens >= mp.over.min ? mp.over : mp;
}

// ---- the list on disk and its refresh ----

let cached: PriceList | null | undefined;
let refreshing: Promise<void> | null = null;
const fileOf = (dataDir: string) => path.join(dataDir, 'usage', 'prices.json');
let dataDir = '';

/** The list in use (loaded once from disk). */
export function priceList(): PriceList | null {
  if (cached === undefined) {
    try {
      cached = dataDir ? (JSON.parse(fs.readFileSync(fileOf(dataDir), 'utf8')) as PriceList) : null;
    } catch {
      cached = null;
    }
  }
  return cached;
}

/** Tests: use this list instead of the one on disk. */
export function setPriceList(list: PriceList | null): void {
  cached = list;
}

/** Fetches the list now (once at a time); a failure keeps the old one. */
export async function refreshPrices(fetcher: typeof fetch = fetch): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const r = await fetcher(SOURCE, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const list = parseOpenRouter(await r.json());
      if (Object.keys(list.models).length < 20) throw new Error('too few models');
      cached = list;
      if (dataDir) {
        fs.mkdirSync(path.dirname(fileOf(dataDir)), { recursive: true });
        const tmp = `${fileOf(dataDir)}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(list));
        fs.renameSync(tmp, fileOf(dataDir));
      }
    } catch (e) {
      console.error(`[prices] could not fetch the price list: ${(e as Error).message}`);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Loads the list from `<dir>/usage/prices.json` and keeps it fresh (fetched again once it is 12 h old; checked hourly). */
export function startPrices(dir: string): void {
  dataDir = dir;
  cached = undefined;
  if (process.env.TASKDESK_PRICES === 'off') return;
  const due = () => Date.now() - (priceList()?.fetched ?? 0) >= REFRESH_MS && void refreshPrices();
  setTimeout(due, 5_000).unref();
  setInterval(due, 3_600_000).unref();
}
