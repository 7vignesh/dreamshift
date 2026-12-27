// Subscription fees for Settings › AI cost: what each subscription costs a month, so "actually paid" counts them too,
// spread evenly over the days shown (a month = 365/12 days). Three vendors: Claude (the Claude accounts), OpenAI (a
// ChatGPT plan behind Codex) and Google (a Google AI plan behind Antigravity).
//
// Dreamshift keeps no price list of its own. Each vendor's prices come from the vendor's own public source, fetched
// every 12 h (US prices in USD): Claude from claude.com/pricing (its `data-plan="<plan>_monthly"` marks,
// `parsePricingPage`), OpenAI from the JSON ChatGPT's pricing page loads (`checkout_pricing_config/configs/US`,
// `parseOpenAIPricing`), Google from the feed Google One's plans page loads (`about/feeds/pricing_<date>.json`, its
// name read from the page's script, `parseGoogleFeed`). A source never read (or whose page
// changed before any read) shows as broken and that vendor counts no subscription until an update fixes it. A list older
// than 3 days (every refresh failed) is kept and flagged stale: its last prices still count, with a warning.
//
// The plan of each subscription comes from the vendor where it says it: Claude from /api/oauth/profile (a token with
// the profile scope; `claude setup-token` tokens are refused, so those stay unknown until someone picks the plan on
// the Usage page: kept with who and when in `<data>/usage/plans-set.json`, shown as set by hand and maybe out of
// date), OpenAI from Codex's own rate-limit answer (`planType`, `codexPlan` in providers.ts), Google from the
// person's Antigravity sign-in (`taskdesk plans`, kit/lib/plans.mjs). Discounts and vouchers are not known: the fee
// is the list price. Pure parts tested in fees.test.ts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DAYS_A_MONTH = 365 / 12;
export const PRICING_URL = 'https://claude.com/pricing';
export const OPENAI_PRICING_URL = 'https://chatgpt.com/backend-anon/checkout_pricing_config/configs/US';
export const GOOGLE_PLANS_URL = 'https://one.google.com/about/google-ai-plans/';
const REFRESH_MS = 12 * 3_600_000;
/** A list older than this (every refresh failed) is kept and flagged stale. */
const STALE_MS = 3 * 86_400_000;
/** The most a price page may be, in bytes; a bigger answer counts as a failed refresh (the Claude page is about 1.5 MB). */
export const MAX_PAGE_BYTES = 5_000_000;

/** One plan as the pricing page lists it: `id` from its data-plan mark (`max_5x`, `team_premium`), USD a month. */
export type Plan = { id: string; name: string; monthly: number };
export type PlanList = { plans: Plan[]; fetched: number };
export type Vendor = 'claude' | 'openai' | 'google';
export const VENDORS: Vendor[] = ['claude', 'openai', 'google'];
/** Where each vendor's prices come from, as the Usage page names it. */
export const SOURCES: Record<Vendor, string> = { claude: 'claude.com/pricing', openai: 'chatgpt.com/pricing', google: 'one.google.com' };
/** A plan picked by hand on the Usage page. */
export type PlanPick = { plan: string; at: number; by: string };
export type Picks = Record<string, PlanPick>;

/** One account on the Usage page. `source`: where its plan comes from (`api`: Anthropic said so; `manual`: picked by
 *  hand); `monthly`: its list price (null: plan unknown or prices unavailable). */
export type FeeRow = {
  id: string;
  ids?: string[];
  vendor: Vendor;
  label: string;
  owner?: string;
  plan: string | null;
  planName: string | null;
  source: 'api' | 'manual' | null;
  setAt?: number;
  setBy?: string;
  monthly: number | null;
  inPeriod: number;
};

/** The part of a monthly fee that falls into `days` days. */
export const feeFor = (monthly: number, days: number) => (monthly * days) / DAYS_A_MONTH;

const decode = (s: string) =>
  s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

/** The monthly plan prices on Anthropic's pricing page: every `data-plan="<id>_monthly[_per_seat]"` price, named by
 *  the plan heading (and seat name) before it. Empty when the page has none (changed: the caller shows it broken). */
export function parsePricingPage(html: string): Plan[] {
  const out: Plan[] = [];
  const re = /data-plan="([a-z0-9_]+?)_monthly(_per_seat)?"[^>]*>\s*(?:US)?\$([0-9][0-9,]*(?:\.[0-9]+)?)\s*</g;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const id = m[1];
    if (out.some((p) => p.id === id)) continue;
    const before = html.slice(Math.max(0, m.index - 6000), m.index);
    const last = (cls: string) => {
      const all = [...before.matchAll(new RegExp(`class="[^"]*__${cls}\\b[^"]*"[^>]*>([\\s\\S]{1,80}?)</`, 'g'))];
      const hit = all.at(-1);
      return hit ? { text: decode(hit[1]), at: hit.index ?? 0 } : null;
    };
    const plan = last('planName');
    const seat = last('seatName');
    const name = plan && seat && seat.at > plan.at ? `${plan.text} · ${seat.text}` : (plan?.text ?? id.replace(/_/g, ' '));
    const monthly = Number(m[3].replace(/,/g, ''));
    if (name && Number.isFinite(monthly) && monthly > 0) out.push({ id, name, monthly });
  }
  return out;
}

/** The plan an OAuth profile (/api/oauth/profile) names, as a pricing-page id; null when it does not say or is a plan
 *  the page has no price for (Enterprise, free). */
export function planFromProfile(j: unknown): string | null {
  const o = (j as { organization?: { organization_type?: unknown; rate_limit_tier?: unknown } } | null)?.organization;
  const type = typeof o?.organization_type === 'string' ? o.organization_type : '';
  const tier = typeof o?.rate_limit_tier === 'string' ? o.rate_limit_tier : '';
  const team = /team/i.test(type);
  if (/max_20x/i.test(tier)) return team ? null : 'max_20x';
  if (/max_5x/i.test(tier)) return team ? 'team_premium' : 'max_5x';
  if (team) return 'team';
  if (/claude_max/i.test(type)) return 'max_5x';
  if (/claude_pro/i.test(type)) return 'pro';
  return null;
}

/** OpenAI's pricing config (`checkout_pricing_config/configs/US`) → its monthly plans in USD (`plus`, `pro`,
 *  `prolite`, …: the ids Codex's `planType` uses). Empty when it is not that shape. Pure, tested. */
export function parseOpenAIPricing(j: unknown): Plan[] {
  const c = (j as { currency_config?: Record<string, unknown> } | null)?.currency_config;
  if (!c || (c.symbol_code !== undefined && c.symbol_code !== 'USD')) return [];
  const names: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', promax: 'Pro Max', business: 'Business' };
  const out: Plan[] = [];
  for (const [id, v] of Object.entries(c)) {
    const amount = (v as { month?: { amount?: unknown } } | null)?.month?.amount;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) continue;
    const name = names[id] ?? id.replace(/_/g, ' ').replace(/\b\w/g, (x) => x.toUpperCase());
    out.push({ id, name: `ChatGPT ${name}`, monthly: amount });
  }
  return out;
}

/** Codex's `planType` ids for the two ChatGPT Business seats, under the ids OpenAI's pricing config gives them:
 *  `team` is the plan OpenAI renamed to Business, and the premium seat is `self_serve_business_prolite` there and
 *  `business_prolite` in the price list. Other plan ids match the price list as they are. */
const OPENAI_PLAN_ALIAS: Record<string, string> = { team: 'business', self_serve_business_prolite: 'business_prolite' };

/** Google One's price feed → the Google AI plans as Antigravity's `paidTier` ids name them. Empty when it is not that
 *  shape (or not in USD). Pure, tested. */
export function parseGoogleFeed(j: unknown): Plan[] {
  const f = j as Record<string, unknown> | null;
  if (!f || f.CURRENCY_CODE !== 'USD') return [];
  const tiers: [string, string, string][] = [
    ['free-tier', 'PRICE_FREE', 'Free'],
    ['g1-plus-tier', 'PRICE_GEN_AI_PLUS_MONTHLY', 'Google AI Plus'],
    ['g1-pro-tier', 'PRICE_GEN_AI_PRO_MONTHLY', 'Google AI Pro'],
    ['g1-ultra-lite-tier', 'PRICE_GEN_AI_ULTRA_100_MONTHLY', 'Google AI Ultra (lite)'],
    ['g1-ultra-tier', 'PRICE_GEN_AI_ULTRA_200_MONTHLY', 'Google AI Ultra'],
  ];
  const out: Plan[] = [];
  for (const [id, key, name] of tiers) {
    const v = f[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out.push({ id, name, monthly: v });
  }
  return out.some((p) => p.monthly > 0) ? out : [];
}

/** The name of Google One's current price feed in one of its page's scripts (`pricing_2026_11_16.json`). */
export const googleFeedName = (script: string): string | null => /\bpricing_\d{4}_\d{2}_\d{2}\.json\b/.exec(script)?.[0] ?? null;

/** One subscription on the Usage page: a Claude account, or a person's ChatGPT or Google AI plan. `plan` set means
 *  the vendor said it (`planName`: its own name for it); else a pick by hand counts (Claude only). */
export type Sub = { id: string; ids?: string[]; vendor?: Vendor; label: string; owner?: string; plan?: string | null; planName?: string | null };

/** The rows of the Usage page: per subscription its plan (automatic, else picked), its price and the part in `days`
 *  days. A vendor whose prices are unavailable (null) counts nothing. */
export function feeRows(subs: Sub[], detected: Record<string, string | null>, picks: Picks, plans: Partial<Record<Vendor, Plan[] | null>>, days: number): FeeRow[] {
  return subs.map((a) => {
    const vendor = a.vendor ?? 'claude';
    const auto = a.plan ?? detected[a.id] ?? null;
    const pick = auto || vendor !== 'claude' ? undefined : picks[a.id];
    const planId = auto ?? pick?.plan ?? null;
    const listedId = planId && vendor === 'openai' ? (OPENAI_PLAN_ALIAS[planId] ?? planId) : planId;
    const p = listedId ? plans[vendor]?.find((x) => x.id === listedId) : undefined;
    const monthly = p ? p.monthly : null;
    return {
      id: a.id,
      ...(a.ids ? { ids: a.ids } : {}),
      vendor,
      label: a.label,
      ...(a.owner ? { owner: a.owner } : {}),
      plan: planId,
      planName: a.planName ?? p?.name ?? null,
      source: auto ? 'api' : pick ? 'manual' : null,
      ...(pick ? { setAt: pick.at, setBy: pick.by } : {}),
      monthly,
      inPeriod: monthly ? feeFor(monthly, days) : 0,
    };
  });
}

// ---- Files ----

const pricesFile = (dataDir: string) => path.join(dataDir, 'usage', 'plan-prices.json');
const picksFile = (dataDir: string) => path.join(dataDir, 'usage', 'plans-set.json');

function writeJson(file: string, v: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(v, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

export function loadPicks(dataDir: string): Picks {
  try {
    const raw = JSON.parse(fs.readFileSync(picksFile(dataDir), 'utf8')) as Record<string, Partial<PlanPick>>;
    const out: Picks = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v?.plan === 'string' && typeof v.at === 'number') out[k] = { plan: v.plan, at: v.at, by: String(v.by ?? '') };
    return out;
  } catch {
    return {};
  }
}

/** Picks (or with null clears) one account's plan. */
export function savePick(dataDir: string, id: string, plan: string | null, by: string, now = Date.now()): Picks {
  const picks = loadPicks(dataDir);
  if (plan === null) delete picks[id];
  else picks[id] = { plan, at: now, by };
  writeJson(picksFile(dataDir), picks);
  return picks;
}

// ---- The price lists: fetched, kept, broken ----

const UA = { 'user-agent': 'Mozilla/5.0 (compatible; Dreamshift)', 'accept-language': 'en-US' };
let dataDir: string | null = null;
let lists: Partial<Record<Vendor, PlanList>> | undefined;
const lastError: Partial<Record<Vendor, string>> = {};

function loadLists(): Partial<Record<Vendor, PlanList>> {
  if (lists) return lists;
  lists = {};
  if (!dataDir) return lists;
  try {
    const raw = JSON.parse(fs.readFileSync(pricesFile(dataDir), 'utf8')) as Record<string, PlanList> & PlanList;
    const ok = (l: PlanList | undefined): l is PlanList => !!l && Array.isArray(l.plans) && l.plans.length > 0 && typeof l.fetched === 'number';
    if (ok(raw)) lists.claude = raw; // the file before there were other vendors
    for (const v of VENDORS) if (ok(raw[v])) lists[v] = raw[v];
  } catch {
    // none yet
  }
  return lists;
}

/** One vendor's plan prices now: `plans` null when they are unavailable (never fetched); `error` says why. A list
 *  older than 3 days is still returned, flagged `stale` (its `fetched` date says how old), with no error. */
export function planPrices(vendor: Vendor = 'claude', now = Date.now()): { plans: Plan[] | null; fetched: number | null; error: string | null; stale?: true } {
  const l = loadLists()[vendor];
  if (!l) return { plans: null, fetched: null, error: lastError[vendor] ?? 'Not fetched yet.' };
  if (now - l.fetched > STALE_MS) return { plans: l.plans, fetched: l.fetched, error: null, stale: true };
  return { plans: l.plans, fetched: l.fetched, error: null };
}

async function getText(fetcher: typeof fetch, url: string): Promise<string> {
  const host = new URL(url).host;
  const r = await fetcher(url, { headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${host} answered ${r.status}.`);
  const tooBig = () => new Error(`${host} sent more than ${MAX_PAGE_BYTES / 1_000_000} MB.`);
  if (Number(r.headers.get('content-length')) > MAX_PAGE_BYTES) throw tooBig();
  const reader = r.body?.getReader();
  if (!reader) return r.text();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > MAX_PAGE_BYTES) {
      void reader.cancel().catch(() => {});
      throw tooBig();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** Each vendor's own way to its price list. */
const FETCHERS: Record<Vendor, (fetcher: typeof fetch) => Promise<Plan[]>> = {
  claude: async (f) => parsePricingPage(await getText(f, PRICING_URL)),
  openai: async (f) => parseOpenAIPricing(JSON.parse(await getText(f, OPENAI_PRICING_URL))),
  google: async (f) => {
    const page = await getText(f, GOOGLE_PLANS_URL);
    let name = googleFeedName(page);
    for (const src of name ? [] : [...page.matchAll(/src="(\/about\/assets\/[^"]+\.js)"/g)].map((m) => m[1]).slice(0, 20)) {
      name = googleFeedName(await getText(f, new URL(src, GOOGLE_PLANS_URL).toString()).catch(() => ''));
      if (name) break;
    }
    if (!name) throw new Error("Google One's plans page no longer names its price feed the way Dreamshift reads it.");
    return parseGoogleFeed(JSON.parse(await getText(f, `https://one.google.com/intl/ALL_us/about/feeds/${name}`)));
  },
};

/** Fetches one vendor's prices and keeps them; a source without plans is an error (it changed). */
export async function refreshPlanPrices(fetcher: typeof fetch = fetch, now = Date.now(), vendor: Vendor = 'claude'): Promise<boolean> {
  try {
    const plans = await FETCHERS[vendor](fetcher);
    if (!plans.length) throw new Error(`${SOURCES[vendor]} no longer lists its plans the way Dreamshift reads them.`);
    loadLists()[vendor] = { plans, fetched: now };
    delete lastError[vendor];
    if (dataDir) writeJson(pricesFile(dataDir), loadLists());
    return true;
  } catch (e) {
    lastError[vendor] = (e as Error).message;
    return false;
  }
}

/** For tests: forget the lists and the errors. */
export function resetPlanPrices(dir: string | null = null) {
  dataDir = dir;
  lists = undefined;
  for (const v of VENDORS) delete lastError[v];
}

export function startPlanPrices(dir: string): void {
  resetPlanPrices(dir);
  if (process.env.TASKDESK_PRICES === 'off') return;
  const due = () => {
    for (const v of VENDORS) if (Date.now() - (loadLists()[v]?.fetched ?? 0) >= REFRESH_MS) void refreshPlanPrices(fetch, Date.now(), v);
  };
  setTimeout(due, 6_000).unref();
  setInterval(due, 3_600_000).unref();
}

// ---- Google's plan: the person's Antigravity sign-in (kit/lib/plans.mjs, run as them) ----

const googleCache = new Map<string, { plan: { id: string; name: string } | null; at: number }>();

/** The person's Google AI plan from their own Antigravity sign-in, through `taskdesk plans` (run as them on a shared
 *  server; `read` does it). Cached 6 h; a failed read keeps the last answer. */
export async function googlePlanOf(key: string, read: () => Promise<{ id: string; name: string } | null>, now = Date.now()): Promise<{ id: string; name: string } | null> {
  const c = googleCache.get(key);
  if (c && now - c.at < 6 * 3_600_000) return c.plan;
  try {
    const plan = await read();
    googleCache.set(key, { plan, at: now });
    return plan;
  } catch {
    return c?.plan ?? null;
  }
}

// ---- Plans Anthropic tells: the profile of a token that may read it ----

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const detectedCache = new Map<string, { plan: string | null; at: number; ok: boolean; h: string | null }>();
const hashOf = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/** The plan of the account behind `token`, from its OAuth profile; null when the token may not read it (401, 403). Cached
 *  a day per account and token; after a network error or any other failed answer (a 5xx, a 429) the last plan stays and
 *  the profile is read again in an hour. A new token reads the profile again. Never logs the token. */
export async function detectPlan(id: string, token: string | null, fetcher: typeof fetch = fetch, now = Date.now()): Promise<string | null> {
  const c = detectedCache.get(id);
  const h = token ? hashOf(token) : null;
  if (c && (!h || c.h === h) && now - c.at < (c.ok ? 86_400_000 : 3_600_000)) return c.plan;
  if (!token) return null;
  const kept = c && c.h === h ? c.plan : null;
  try {
    const r = await fetcher(PROFILE_URL, { headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' }, signal: AbortSignal.timeout(5_000) });
    const sure = r.ok || r.status === 401 || r.status === 403;
    const plan = r.ok ? planFromProfile(await r.json()) : sure ? null : kept;
    detectedCache.set(id, { plan, at: now, ok: sure, h });
    return plan;
  } catch {
    detectedCache.set(id, { plan: kept, at: now, ok: false, h });
    return kept;
  }
}

export const forgetDetected = () => (detectedCache.clear(), googleCache.clear());
