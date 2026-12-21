// Providers are equals, subscription or API key: Claude, ChatGPT (Codex), Google (Antigravity), xAI (Grok Build), OpenRouter,
// keys, custom endpoints, local models. One order the person sets (default: Claude, OpenAI, Google, Grok, the rest by
// name) and one switch per account: `auto` (Dreamshift may move a task there by itself) or `ask` (only after the person
// approved it). Subscriptions default to auto, everything paid per use or local to ask; both can be changed per account.
// When the provider a task runs on is out of quota (or signed out), the task walks down the order to the next auto
// provider with room (or the one with the most room left, the person's choice) and stops at the first provider that
// needs approval. Every switch walks from the top, so a provider higher up comes first again once it has room. A limited provider is skipped until its reset
// (or an hour). Pure, tested in fallback.test.ts.
import { agentSpec } from './acpagents.ts';
import type { Engine } from './engines.ts';
import type { Kind } from './providers.ts';
import { providerRank } from '../web/vendors.ts';
import { instantOf, wallOf } from '../web/wallclock.ts';

/** How the next provider is picked: the person's own order, or the one with the most room left. */
export type FallbackBy = 'order' | 'room';
/** Per account: `auto` = Dreamshift may move a task there by itself (at a limit, Automatic's start); `ask` = only after the
 *  person approved it (they pick it, or press its button on the limit banner). */
export type SwitchMode = 'auto' | 'ask';
export type FallbackSettings = { by: FallbackBy; order: string[]; modes: Record<string, SwitchMode> };
export const fallbackOf = (v: unknown): FallbackSettings => {
  const o = (v && typeof v === 'object' ? v : {}) as { by?: unknown; order?: unknown; modes?: unknown };
  const modes: Record<string, SwitchMode> = {};
  if (o.modes && typeof o.modes === 'object')
    for (const [k, m] of Object.entries(o.modes as Record<string, unknown>)) if (k.trim() && (m === 'auto' || m === 'ask')) modes[k.trim()] = m;
  return {
    by: o.by === 'room' ? 'room' : 'order',
    order: Array.isArray(o.order) ? [...new Set(o.order.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()))].slice(0, 200) : [],
    modes,
  };
};

/**
 * Whether Dreamshift may move a task to this provider by itself. The person's own setting per provider wins; the default
 * is the only difference between a subscription (auto) and everything paid per use or local (ask first, like an
 * OpenRouter key always was).
 */
export const switchModeOf = (id: string, subscription: boolean, fb: Pick<FallbackSettings, 'modes'>): SwitchMode => fb.modes?.[id] ?? (subscription ? 'auto' : 'ask');

/**
 * The automatic walk down the person's order (providers equal, only the order and each one's mode count): `ordered` are
 * every provider in the person's order, `usable` the ones that can take the task now (ready, not limited, fit the task,
 * not the one it leaves). Every switch walks from the top, so a provider higher up always comes first again once it has
 * room. The task goes to the first usable one if it is `auto`; when the first usable one is `ask`, Dreamshift stops there
 * and the person approves it (limit banner), so nothing further down is taken behind it.
 * Returns the auto providers Dreamshift may pick from now (in order) and the provider it stopped at, if any.
 */
export function walkOrder<T extends { id: string; mode: SwitchMode; usable: boolean }>(ordered: T[]): { auto: T[]; stoppedAt: T | null } {
  const usable = ordered.filter((c) => c.usable);
  const stop = usable.findIndex((c) => c.mode === 'ask');
  return stop < 0 ? { auto: usable, stoppedAt: null } : { auto: usable.slice(0, stop), stoppedAt: usable[stop]! };
}

/**
 * Where a task that moved because of a limit goes now (returnFromLimit), strictly from the top: the highest provider
 * above the one it is on (`current`) that fits the task and has room. If that first usable provider asks for
 * approval, stay put. Never skip past it to a lower automatic provider.
 * Null: it stays.
 */
export function moveUpTarget(order: string[], current: string, fits: (id: string) => boolean, automatic: (id: string) => boolean): string | null {
  const here = order.indexOf(current);
  const first = (here < 0 ? order : order.slice(0, here)).find(fits);
  return first && automatic(first) ? first : null;
}

/**
 * A subscription: a plan paid by the month, not per use. Claude (its accounts), Antigravity (a Google sign-in) and
 * Codex signed in with a ChatGPT plan (no API key, no own endpoint), and an ACP agent whose sign-in is a plan (Grok
 * Build with SuperGrok: its spec has `plan`) when it has no API key. `hasKey`: the provider has an API key.
 */
export function isSubscription(p: { kind: Kind; baseUrl?: string; agent?: string }, hasKey: boolean): boolean {
  if (p.kind === 'claude' || p.kind === 'antigravity') return true;
  if (p.kind === 'codex') return !hasKey && !p.baseUrl;
  if (p.kind === 'acp') return !hasKey && !!agentSpec(p.agent)?.plan;
  return false;
}

/**
 * The person's order of their providers: the saved order first, then the rest in the fixed default order (Claude, OpenAI,
 * Google, Grok, then by name; web/vendors.ts `providerRank`). The same order everywhere a list shows providers.
 */
export function orderSubscriptions<T extends { id: string; name: string; kind?: Kind; agent?: string }>(subs: T[], saved: string[]): T[] {
  const rank = (s: T) => {
    const i = saved.indexOf(s.id);
    return i >= 0 ? i : saved.length;
  };
  const key = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  const vendor = (s: T) => (s.kind ? providerRank({ kind: s.kind, agent: s.agent }) : 0);
  return [...subs].sort((a, b) => rank(a) - rank(b) || vendor(a) - vendor(b) || key(a.name).localeCompare(key(b.name)));
}

// Room left and the "most room left" order: one rule for the server and the Models page's live order (web/suborder.ts).
export { byRoom, roomOf } from '../web/suborder.ts';
import { roomOf } from '../web/suborder.ts';

/**
 * When a provider's live usage windows have no room left (`roomOf(windows, now) === 0`), returns the earliest reset
 * time (ms) among the full windows, capped at `now + maxMs` (or `now + min(60_000, maxMs)` when no reset time is
 * reported). Returns null when the provider still has room or usage is unknown.
 */
export function exhaustedUntil(windows: { pct: number; resetsAt?: number | null }[] | null | undefined, now = Date.now(), maxMs = 3 * 60_000): number | null {
  if (roomOf(windows, now) !== 0) return null;
  const resets = (windows ?? [])
    .filter((w) => typeof w.pct === 'number' && w.pct >= 100 && typeof w.resetsAt === 'number' && w.resetsAt > now)
    .map((w) => w.resetsAt as number);
  if (!resets.length) return now + Math.min(60_000, maxMs);
  return Math.min(Math.min(...resets), now + maxMs);
}

/** A usage cap per window (whole percents; serveraccounts.ts UsageCap): Dreamshift uses an account only up to it. */
export type WindowCap = { fiveHour?: number | null; sevenDay?: number | null };

/** The window of a Codex or Antigravity account whose use is at or past its cap now (like a Claude account's
 *  `overCap`): `5h` counts against `fiveHour`, `week` against `sevenDay`, the fullest model group of each. A window
 *  whose reset passed is over. Null without a cap, usage or a window at its cap. */
export function overWindowCap(windows: { window?: string; pct: number; resetsAt?: number | null }[] | null | undefined, cap: WindowCap | null | undefined, now = Date.now()): { window: 'fiveHour' | 'sevenDay'; pct: number; cap: number; resetsAt: number | null } | null {
  if (!cap || !windows?.length) return null;
  let hit: ReturnType<typeof overWindowCap> = null;
  for (const [key, name] of [['fiveHour', '5h'], ['sevenDay', 'week']] as const) {
    const c = cap[key];
    if (!c) continue;
    for (const w of windows) {
      if (w.window !== name || w.pct < c || (typeof w.resetsAt === 'number' && w.resetsAt <= now)) continue;
      const resetsAt = typeof w.resetsAt === 'number' ? w.resetsAt : null;
      if (!hit || (resetsAt ?? Infinity) > (hit.resetsAt ?? Infinity)) hit = { window: key, pct: w.pct, cap: c, resetsAt };
    }
  }
  return hit;
}

/** Until when an account at its cap is skipped (`exhaustedUntil` for a cap): its reset, at most `maxMs` ahead so a
 *  changed cap or a fresh check counts soon. Null while it has room under its cap. */
export function cappedUntil(windows: Parameters<typeof overWindowCap>[0], cap: WindowCap | null | undefined, now = Date.now(), maxMs = 3 * 60_000): number | null {
  const hit = overWindowCap(windows, cap, now);
  if (!hit) return null;
  return Math.min(hit.resetsAt ?? now + 60_000, now + maxMs);
}

export type Candidate = { id: string; ready: boolean };

/** The subscriptions a limited task may move to, in the given order: ready, not `from`, not limited. */
export function rankFallbacks(from: string, ordered: Candidate[], limited: (id: string) => boolean): string[] {
  return ordered.filter((c) => c.id !== from && c.ready && !limited(c.id)).map((c) => c.id);
}

/** The first of them. Null when none fits. */
export const pickFallback = (from: string, ordered: Candidate[], limited: (id: string) => boolean): string | null => rankFallbacks(from, ordered, limited)[0] ?? null;

/** A model as a provider lists it (Codex's model/list gives a description and its default). */
export type TierModel = { id: string; label?: string; description?: string; isDefault?: boolean };

/**
 * Automatic's two models of a subscription: `strong` for hard work, `fast` for the rest. Claude: Opus and Sonnet.
 * Others from their own model list: strong = the model that says it is the most capable (or a Pro/Ultra one), fast =
 * the provider's default (or a Flash/Mini one). Old generations ("previous", "legacy") never count. '' = the
 * provider's own default model.
 */
export function tierModels(kind: Kind, models: TierModel[]): { strong: string; fast: string } {
  if (kind === 'claude') return { strong: 'opus', fast: 'sonnet' };
  const all = models.filter((m) => m.id && !/previous|legacy|deprecated/i.test(m.description ?? ''));
  const nonOrch = all.filter((m) => !/orchestrator/i.test(m.id));
  const list = nonOrch.length ? nonOrch : all;
  const text = (m: TierModel) => `${m.id} ${m.label ?? ''} ${m.description ?? ''}`;
  const idLabel = (m: TierModel) => `${m.id} ${m.label ?? ''}`;
  const fastName = /flash|\bcarbon\b|\bmini\b|\blite\b|\bhydrogen\b|\bfast\b/i;
  const strong =
    list.find((m) => /most capable|strongest|complex/i.test(m.description ?? '')) ??
    list.find((m) => /\b(pro|ultra|neon|max)\b/i.test(text(m)) && !fastName.test(idLabel(m)));
  const def = list.find((m) => m.isDefault);
  const main = strong ?? (def && !fastName.test(idLabel(def)) ? def : undefined) ?? list.find((m) => !fastName.test(idLabel(m))) ?? def;
  const fast =
    (def && def.id !== main?.id ? def : undefined) ??
    list.find((m) => fastName.test(idLabel(m)) && m.id !== main?.id) ??
    list.find((m) => /\bfast\b/i.test(m.description ?? '') && m.id !== main?.id);
  return { strong: main?.id ?? '', fast: fast?.id ?? main?.id ?? '' };
}

/**
 * The first of the ranked providers whose live check passes (signed in, server running): `check` is the provider's
 * status (providerStatus); a check that throws or does not answer within `ms` counts as not ready.
 */
export async function firstLive(ids: string[], check: (id: string) => Promise<boolean> | boolean, ms = 40_000): Promise<string | null> {
  for (const id of ids) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ok = await Promise.race([
      Promise.resolve().then(() => check(id)).catch(() => false),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms))),
    ]);
    clearTimeout(timer);
    if (ok) return id;
  }
  return null;
}

/** "Resets in 4h55m16s" (Antigravity), "try again in 2 hours 15 minutes" (Codex / APIs) or "try again in 820ms" /
 *  "1.5s" (OpenAI-compatible APIs) → ms from now. `ms` is read before `m`: "820ms" is not 820 minutes. Codex with a
 *  ChatGPT sign-in says a clock time in its own zone `tz`: "try again at 3:04 PM" (today) or "try again at Dec 22nd,
 *  2026 1:57 AM"; a time not ahead of `now` is null. */
export function resetsIn(text: string, tz?: string, now = Date.now()): number | null {
  const at = text.match(/try again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([AP]M)\b/);
  if (at) {
    const [, mon, day, year, h, min, ampm] = at;
    const today = new Date(wallOf(now, tz));
    const month = mon ? 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(mon) / 3 : today.getUTCMonth();
    const wall = Date.UTC(year ? Number(year) : today.getUTCFullYear(), month, day ? Number(day) : today.getUTCDate(), (Number(h) % 12) + (ampm === 'PM' ? 12 : 0), Number(min));
    const t = instantOf(wall, now, tz);
    return t === null ? null : t - now;
  }
  // Allow a following digit (4h55m), but don't read the first letter of an unknown unit as a duration.
  const m = text.match(/(?:resets?|try again|retry|available(?: again)?)\s+in\s+((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|milliseconds?|ms|minutes?|mins?|seconds?|secs?|[dhms])(?![a-z])\s*)+)/i);
  if (!m) return null;
  let ms = 0;
  for (const [, n, u] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const unit = (/^(?:milliseconds?|ms)$/i.test(u) ? 'ms' : u[0].toLowerCase()) as 'ms' | 'd' | 'h' | 'm' | 's';
    ms += Number(n) * { ms: 1, d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }[unit];
  }
  return Math.round(ms) || null;
}

/** A short text that says a quota or the credits are gone. The same words can be an agent's answer about something else
 *  ("the bucket's quota exceeded its 5 GB"), so in a chat text only `limitNote` decides. */
export function quotaText(text: string | undefined): boolean {
  const t = (text ?? '').trim();
  return t.length > 0 && t.length < 500 && /quota (reached|exceeded|exhausted)|out of (credits|quota)|upgrade your (subscription|plan) to increase|RESOURCE_EXHAUSTED/i.test(t);
}

/**
 * How an agent's own limit shows in the chat when the turn ends without an error: never (`none`: it fails the turn),
 * on a last line that starts with the agent's mark ("⚠ Third-party quota reached. …", "Error: 402 You have run out of
 * credits."), or not known (`unmarked`: the whole last text counts).
 */
export type LimitMark = 'none' | 'unmarked' | '⚠ ' | 'Error: ';

/** Antigravity and some ACP agents (acpagents.ts) say it in the chat; Codex and the own loop fail the turn. */
export const limitMarkOf = (engine: Engine, agent?: string): LimitMark =>
  engine === 'antigravity' ? '⚠ ' : engine === 'acp' ? (agentSpec(agent)?.limitMark ?? 'unmarked') : 'none';

/** The agent's own words that its quota is gone, from the turn's last text. Null: the text is its answer. */
export function limitNote(lastText: string | undefined, mark: LimitMark): string | null {
  if (mark === 'none') return null;
  const t = (lastText ?? '').trim();
  if (mark === 'unmarked') return quotaText(t) ? t : null;
  const line = t.slice(t.lastIndexOf('\n') + 1);
  return line.startsWith(mark) && quotaText(line) ? line : null;
}

/**
 * The turn failed because the task's provider (Antigravity, Codex) is signed out for its owner (agySignedOut,
 * codexSignedOut in runner.ts). Like a quota hit, the task then moves on to the next ready subscription.
 */
export const signedOutError = (error: string | null | undefined): boolean => !!error && / is not signed in for /.test(error);

/** One limit of a LimitBook as it is kept on disk. */
export type LimitEntry = { person: string | null; provider: string; until: number };
/** Where a LimitBook keeps its limits across a restart (wakeups.ts `stateFile`). */
export type LimitStore = { read: () => unknown; write: (entries: LimitEntry[]) => void };

/** Providers that hit their limit, per person, until when (ms). With a store it survives a restart: read at its first
 *  use (limits that passed meanwhile are left out), written on every change. */
export class LimitBook {
  private map = new Map<string, number>();
  private loaded = false;
  private store?: LimitStore;
  constructor(store?: LimitStore) {
    this.store = store;
  }
  private key = (person: string | null, provider: string) => `${person ?? ''}\u0000${provider}`;
  private load() {
    if (this.loaded) return;
    this.loaded = true;
    const saved = this.store?.read();
    const now = Date.now();
    for (const e of Array.isArray(saved) ? (saved as Partial<LimitEntry>[]) : []) {
      const person = e?.person === null || typeof e?.person === 'string' ? e.person : undefined;
      if (person !== undefined && typeof e.provider === 'string' && typeof e.until === 'number' && Number.isFinite(e.until) && e.until > now) this.map.set(this.key(person, e.provider), e.until);
    }
  }
  private save() {
    if (!this.store) return;
    const now = Date.now();
    const entries: LimitEntry[] = [];
    for (const [k, until] of this.map) {
      if (until <= now) continue;
      const i = k.indexOf('\u0000');
      entries.push({ person: k.slice(0, i) || null, provider: k.slice(i + 1), until });
    }
    this.store.write(entries);
  }
  mark(person: string | null, provider: string, until: number) {
    this.load();
    if (this.map.get(this.key(person, provider)) === until) return;
    this.map.set(this.key(person, provider), until);
    this.save();
  }
  clear(person: string | null, provider: string) {
    this.load();
    if (this.map.delete(this.key(person, provider))) this.save();
  }
  until(person: string | null, provider: string, now = Date.now()): number | null {
    this.load();
    const u = this.map.get(this.key(person, provider));
    return u !== undefined && u > now ? u : null;
  }
  limited(person: string | null, provider: string, now = Date.now()): boolean {
    return this.until(person, provider, now) !== null;
  }
}

/** What a removed provider was, from its id alone (it is not in the list any more): `codex`, `codex-2` → `codex`. */
export function kindOfRemoved(id: string, kinds: readonly string[]): string | null {
  return kinds.find((k) => id === k || new RegExp(`^${k}-\\d+$`).test(id)) ?? null;
}

export type ReplacementCandidate = { id: string; kind: string; engine: string; usable: boolean; auto: boolean };

/**
 * The providers a task whose provider was removed may move to, closest first: another provider of the same kind (its
 * agent: Codex → another Codex account), then, only where the person lets Dreamshift switch by itself (`auto`), one of the
 * same engine. Never another engine family: that is the person's pick. `candidates` come in the person's own order.
 */
export function replacementsFor(removedId: string, kinds: Record<string, { engine: string }>, candidates: ReplacementCandidate[]): string[] {
  const kind = kindOfRemoved(removedId, Object.keys(kinds));
  if (!kind) return [];
  const same = candidates.filter((c) => c.usable && c.kind === kind);
  const near = candidates.filter((c) => c.usable && c.auto && c.kind !== kind && c.engine === kinds[kind].engine);
  return [...same, ...near].map((c) => c.id);
}
