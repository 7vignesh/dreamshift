// The welcome tour's AI account picker (web/TourModel.tsx; the phone apps' TourModel.swift / TourModel.kt run the same
// rule on web/tourmodel.cases.json): built from the provider catalog Settings' Add uses (GET /api/providers/catalog), so
// the names, logos and hints are the same everywhere. Two groups of cards ("With your plan", "Pay per use or on this
// computer") and every other agent the server can run under "More agents", the makers' agents first and
// open source last (vendorOrder). Pure, tested in tourmodel.test.ts.
import type { CatalogEntry } from './api.ts';
import { entryKey } from './providerwizard.ts';
import { nameKey, vendorOf, vendorOrder, VENDORS, type Vendor } from './vendors.ts';

/** "With your plan": the agents that sign in with a subscription. */
export const PLAN_KINDS = ['claude', 'codex', 'antigravity'] as const;
/** "Pay per use or on this computer": a key, a model on this machine, any endpoint. */
export const PAY_KINDS = ['openrouter', 'ollama', 'lmstudio', 'anthropic'] as const;

type Entry = Pick<CatalogEntry, 'kind' | 'agent' | 'label' | 'installed'> & { installable?: boolean; vendor?: string };

/** One part of the "More agents" list: the makers' agents (`vendors` names them), then open source. */
export type AgentPart<E extends Entry = Entry> = { open: boolean; vendors: string[]; entries: E[] };

export type TourChoices<E extends Entry = Entry> = { plan: E[]; pay: E[]; agents: AgentPart<E>[]; agentCount: number };

/** An agent the tour may offer: on this machine, or one Dreamshift can install (an older server says nothing: offer it). */
const offered = (e: Entry) => e.installed === true || e.installable !== false;

/** The tour's choices from the catalog's entries. */
export function tourChoices<E extends Entry>(entries: E[]): TourChoices<E> {
  const pick = (kinds: readonly string[]) => kinds.map((k) => entries.find((e) => e.kind === k)).filter((e): e is E => !!e);
  const agents = entries.filter((e) => e.kind === 'acp' && offered(e));
  const sections = vendorOrder(
    VENDORS.map((v) => ({ id: v.id, label: v.label, ready: false, entries: agents.filter((e) => vendorOf('acp', e.agent) === v.id) })).filter((s) => s.entries.length),
  );
  const sorted = (list: E[]) => [...list].sort((a, b) => (nameKey(a.label) < nameKey(b.label) ? -1 : nameKey(a.label) > nameKey(b.label) ? 1 : 0));
  const makers = sections.filter((s) => s.id !== 'open');
  const open = sections.filter((s) => s.id === 'open');
  const parts: AgentPart<E>[] = [];
  if (makers.length) parts.push({ open: false, vendors: makers.map((s) => s.label), entries: makers.flatMap((s) => sorted(s.entries)) });
  if (open.length) parts.push({ open: true, vendors: [], entries: sorted(open[0].entries) });
  return { plan: pick(PLAN_KINDS), pay: pick(PAY_KINDS), agents: parts, agentCount: agents.length };
}

/** Agents of a maker that now work with a key, not a sign-in (Gemini CLI: a Gemini API key; Qwen Code: a key from OpenRouter or another provider). */
export const KEY_AGENTS = ['gemini', 'qwen-code'];

/** What the footer's main button says: a sign-in names the provider; a key, a local model or an open agent goes on. */
export type TourGo = { kind: 'signin'; name: string } | { kind: 'continue' };
export function tourGo(e: Pick<Entry, 'kind' | 'agent' | 'label'>): TourGo {
  if (e.kind === 'claude') return { kind: 'signin', name: 'Claude' }; // i18n-ignore: a brand name
  if (e.kind === 'codex') return { kind: 'signin', name: 'ChatGPT' }; // i18n-ignore: a brand name
  if (e.kind === 'antigravity') return { kind: 'signin', name: 'Google' }; // i18n-ignore: a brand name
  if (e.kind === 'acp' && vendorOf('acp', e.agent) !== ('open' satisfies Vendor) && !KEY_AGENTS.includes(e.agent ?? '')) return { kind: 'signin', name: e.label };
  return { kind: 'continue' };
}

/** The id a choice goes by (`acp:<agent>` for an agent, the kind otherwise). */
export const tourKey = entryKey;
