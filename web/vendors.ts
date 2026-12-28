// The providers on the Models page and ⇧A, grouped by who makes the models: Claude (its own list of accounts),
// Google, OpenAI, the makers of the ACP agents (Amazon, Meta, Cursor, GitHub, xAI, Alibaba, Cognition) and open source; Claude first,
// then the rest as equals (`vendorOrder`). One rule for both lists; pure, tested in vendors.test.ts.
import type { ProviderKind, ProviderStatus } from './api.ts';

export type Vendor = 'google' | 'openai' | 'amazon' | 'meta' | 'cursor' | 'github' | 'xai' | 'alibaba' | 'cognition' | 'open';

export const VENDORS: { id: Vendor; label: string }[] = [
  { id: 'google', label: 'Google' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'amazon', label: 'Amazon' }, // i18n-ignore: a brand name
  { id: 'meta', label: 'Meta' }, // i18n-ignore: a brand name
  { id: 'cursor', label: 'Cursor' }, // i18n-ignore: a brand name
  { id: 'github', label: 'GitHub' },
  { id: 'xai', label: 'xAI' }, // i18n-ignore: a brand name
  { id: 'alibaba', label: 'Alibaba' }, // i18n-ignore: a brand name
  { id: 'cognition', label: 'Cognition' }, // i18n-ignore: a brand name
  { id: 'open', label: 'Open source' }, // i18n-ignore: translated where shown
];

/** Who makes each ACP agent (kind `acp`; the same as server/acpagents.ts AGENTS, acpagents.test.ts checks it). */
export const AGENT_VENDOR: Record<string, Vendor> = {
  kiro: 'amazon',
  opencode: 'open',
  cursor: 'cursor',
  gemini: 'google',
  'github-copilot-cli': 'github',
  'muse-code': 'meta',
  goose: 'open',
  'qwen-code': 'alibaba',
  'grok-build': 'xai',
  devin: 'cognition',
};

/** `agent`: an ACP agent's id (kind `acp`); an unknown agent counts as open source. */
export const vendorOf = (kind: ProviderKind, agent?: string): Vendor =>
  kind === 'antigravity' ? 'google' : kind === 'codex' ? 'openai' : kind === 'acp' ? (AGENT_VENDOR[agent ?? ''] ?? 'open') : 'open';

/** The providers other than the Claude accounts (which have a list of their own) in sections, each in the order they were added; empty sections left out. */
export function byVendor<P extends Pick<ProviderStatus, 'kind'> & { agent?: string }>(providers: P[]): { vendor: (typeof VENDORS)[number]; providers: P[] }[] {
  return VENDORS.map((vendor) => ({ vendor, providers: providers.filter((p) => vendorOf(p.kind, p.agent) === vendor.id) })).filter((s) => s.providers.length);
}

/** One section of the Models page or ⇧A: the Claude accounts (`claude`) or a vendor of providers. */
export type Section = { id: 'claude' | Vendor; label: string; ready: boolean };

/** The name a section sorts by: lower case, no spaces, so every platform sorts the same ("OpenAI" before "Open source"). */
export const nameKey = (label: string) => label.toLowerCase().replace(/\s+/g, '');

/** The fixed order of the big vendors, everywhere (Settings, the model picker, the phone apps): Claude, OpenAI, Google,
 * Grok (xAI), then the rest by name. */
export const VENDOR_FIRST: string[] = ['claude', 'openai', 'google', 'xai'];
const firstRank = (id: string) => {
  const i = VENDOR_FIRST.indexOf(id);
  return i < 0 ? VENDOR_FIRST.length : i;
};

/** The vendor rank of a provider (Claude's own kind counts as `claude`), for ordering the model picker's rail. */
export const providerRank = (p: { kind: ProviderKind; agent?: string }): number => firstRank(p.kind === 'claude' ? 'claude' : vendorOf(p.kind, p.agent));

/** The order of the sections: Claude always first (ready or not), then sections with something ready to use, then
 * the rest; inside each part Claude, OpenAI, Google and Grok (xAI) come first, the others by name. A section with
 * nothing in it is not shown at all (the caller leaves it out). */
export function vendorOrder<S extends Section>(sections: S[]): S[] {
  const rank = (s: S) => (s.id === 'claude' ? 0 : s.ready ? 1 : 2);
  return [...sections].sort(
    (a, b) => rank(a) - rank(b) || firstRank(a.id) - firstRank(b.id) || (nameKey(a.label) < nameKey(b.label) ? -1 : nameKey(a.label) > nameKey(b.label) ? 1 : 0),
  );
}

/** The text a list shows while no AI provider is set up: every provider named, none first. */
export const NO_PROVIDER = 'No AI provider yet. Add one: Claude, Google Antigravity, OpenAI Codex, OpenRouter, Ollama, LM Studio or any endpoint.';

/** Minutes until a reset as a bar shows it: "2h 10m", "2h", "45m". */
export const minutesText = (mins: number) => {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h ? `${h}h` : ''}${h && m ? ' ' : ''}${m || !h ? `${m}m` : ''}`;
};

/** A plan window as the usage bar shows it: `name` "5 h", "day", "week" or "month", with the model group when flattened;
 *  `long` for a week or month window (the second bar of LimitBars), short ones (5 h, day) are the first. */
export type Win = { name: string; pct: number; resetsAt: number | null; long?: boolean };

/** One model group's usage windows (e.g. Antigravity's Gemini vs Claude and GPT), with whether it is at its limit. */
export type UsageGroup = { group: string; wins: Win[]; limited: boolean; limitedUntil: number | null };

export type ProviderUsageWindow = NonNullable<ProviderStatus['usage']>[number];

const WINDOW_LABELS: Record<ProviderUsageWindow['window'], string> = { '5h': '5 h', day: 'day', week: 'week', month: 'month' };
export const windowLabel = (w: ProviderUsageWindow['window']) => WINDOW_LABELS[w] ?? w;

export function providerWins(usage: ProviderStatus['usage']): Win[] {
  if (!usage?.length) return [];
  const groups = new Set(usage.map((u) => u.group)).size;
  return usage.map((u) => ({ name: `${groups > 1 ? `${u.group} ` : ''}${windowLabel(u.window)}`, pct: u.pct, resetsAt: u.resetsAt, long: u.window === 'week' || u.window === 'month' }));
}

/** The provider's usage grouped by model group (preserving order), each with its limit state and reset time. */
export function providerGroups(usage: ProviderStatus['usage'], now = Date.now()): UsageGroup[] {
  if (!usage?.length) return [];
  const order: string[] = [];
  const byGroup = new Map<string, Win[]>();
  for (const u of usage) {
    let list = byGroup.get(u.group);
    if (!list) {
      list = [];
      byGroup.set(u.group, list);
      order.push(u.group);
    }
    list.push({ name: windowLabel(u.window), pct: u.pct, resetsAt: u.resetsAt });
  }
  return order.map((group) => {
    const wins = byGroup.get(group)!;
    const full = wins.filter((w) => w.pct >= 100 && (w.resetsAt === null || w.resetsAt > now));
    const resets = full.map((w) => w.resetsAt).filter((t): t is number => t !== null && t > now);
    return { group, wins, limited: full.length > 0, limitedUntil: resets.length ? Math.max(...resets) : null };
  });
}

/** Whether the provider as a whole is limited now (runtime LimitBook, or every reported usage group at 100 %), and when it returns. */
export function providerLimit(p: Pick<ProviderStatus, 'usage' | 'limitedUntil'>, now = Date.now()): { resetsAt: number | null } | null {
  if (p.limitedUntil && p.limitedUntil > now) return { resetsAt: p.limitedUntil };
  const groups = providerGroups(p.usage, now);
  if (!groups.length || !groups.every((g) => g.limited)) return null;
  const resets = groups.map((g) => g.limitedUntil).filter((t): t is number => t !== null && t > now);
  return { resetsAt: resets.length === groups.length ? Math.min(...resets) : null };
}

/** The window that limits now: the fullest one (ties: the first). */
export const fullest = (wins: Win[]): Win | null => wins.reduce<Win | null>((best, w) => (!best || w.pct > best.pct ? w : best), null);
