// The AI clean-up of a transcript through a model the person already set up, whatever subscription they use: Claude
// (a small call on their Claude login), Codex (ChatGPT) and Antigravity (Gemini) as a read-only one-shot on their fast
// model, or an Anthropic-compatible endpoint (OpenRouter, Ollama, LM Studio, a custom endpoint) asked directly. ACP
// agents are whole agents without a quick call, so they are not offered.
import { KINDS, accountOf, modelName, listProviders, providerModels, readKeyFor, tierModelsFor, type Provider } from '../providers.ts';
import { isMultiplayer } from '../people.ts';
import { defaultProvider, looksReady, subscriptionsFor } from '../modelready.ts';
import { providerRank } from '../../web/vendors.ts';
import { openModel } from '../openmodels.ts';

const QUICK_KINDS = new Set(['claude', 'openrouter', 'ollama', 'lmstudio', 'anthropic', 'codex', 'antigravity']);
/** Subscriptions whose models come from their own catalog: the clean-up asks them through a one-shot (runner.ts). */
const AGENT_KINDS = new Set(['codex', 'antigravity']);

type Tiers = (p: Provider) => Promise<{ strong: string; fast: string }>;
const tiersOf = (person: string | null | undefined): Tiers => (p) => tierModelsFor(p, person ?? null).catch(() => ({ strong: '', fast: '' }));

/** The providers (and their models) the clean-up can use: Claude's Haiku and Sonnet, a subscription's fast and strong
 *  model (Codex, Antigravity), every model of an endpoint. Only providers that are ready to use (`looksReady`: signed
 *  in, key stored), in the model picker's vendor order (`providerRank`: Claude, OpenAI, Google, xAI, the rest), each
 *  model with its display name (`labels`: "Haiku 5.5", "Kimi K3.1 Pro"), so every app shows the same words. */
export async function cleanupChoices(
  person?: string | null,
  providers: Provider[] = listProviders(),
  tiers: Tiers = tiersOf(person),
  ready: (p: Provider) => boolean = (p) => looksReady(p, person ?? null),
  names: (p: Provider) => Promise<Record<string, string>> = (p) => listedNames(p, person),
): Promise<{ provider: string; name: string; kind: string; models: string[]; labels: Record<string, string> }[]> {
  const shown = providers
    // One entry per subscription: its further accounts (`codex-2`) are the same models.
    .filter((p) => QUICK_KINDS.has(p.kind) && !accountOf(p) && ready(p))
    .map((p, i) => ({ p, i }))
    .sort((a, b) => providerRank(a.p) - providerRank(b.p) || a.i - b.i)
    .map(({ p }) => p);
  const out = await Promise.all(
    shown.map(async (p) => {
      let models: string[];
      if (p.kind === 'claude') models = ['haiku', 'sonnet'];
      else if (AGENT_KINDS.has(p.kind)) {
        const t = await tiers(p);
        models = [...new Set([t.fast, t.strong].filter(Boolean))];
      } else models = p.models.filter(Boolean);
      const listed = await names(p).catch(() => ({}) as Record<string, string>);
      const labels = Object.fromEntries(models.map((m) => [m, listed[m] || modelName(m)]));
      return { provider: p.id, name: p.name, kind: p.kind, models, labels };
    }),
  );
  return out.filter((c) => c.models.length);
}

/** The names the provider's own model list gives its models (Codex's "GPT-6.3 Astra", Antigravity's Gemini names,
 *  OpenRouter's "Kimi K3.1 Pro"; the list is cached, and reading OpenRouter's keeps its names, modelnames.ts); Claude
 *  and the other endpoints are named by `modelName`. */
async function listedNames(p: Provider, person: string | null | undefined): Promise<Record<string, string>> {
  if (!AGENT_KINDS.has(p.kind) && p.kind !== 'openrouter') return {};
  const list = await providerModels(p, person ?? null);
  return Object.fromEntries(list.filter((m) => m.id && m.label && m.label !== m.id).map((m) => [m.id, m.label]));
}

/** The request's per-model part. Claude refuses `temperature` from 4.7 on. Claude 5 thinks by default and the thinking
 *  would take the whole short budget, so it is off; Opus and Sonnet 5.5 and later, Fable and Mythos refuse that (400):
 *  there the lowest effort, with room for the little it still thinks. */
export function cleanupParams(model: string, maxTokens: number) {
  if (!/claude/i.test(model)) return { max_tokens: maxTokens, temperature: 0 };
  if (/(opus|sonnet)-5[.-][5-9]|fable|mythos/i.test(model)) return { max_tokens: maxTokens + 1024, output_config: { effort: 'low' } };
  return { max_tokens: maxTokens, thinking: { type: 'disabled' } };
}

async function anthropicCompatible(p: Provider, model: string, system: string, user: string, person: string | null | undefined, maxTokens: number): Promise<string> {
  const base = (p.baseUrl || KINDS[p.kind as keyof typeof KINDS]?.baseUrl || '').replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (!base) throw new Error(`${p.name} has no address`);
  const key = p.key ? readKeyFor(p.key, person ?? null) : null;
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(key ? { authorization: `Bearer ${key}`, 'x-api-key': key } : {}) },
    body: JSON.stringify({ model, ...cleanupParams(model, maxTokens), system, messages: [{ role: 'user', content: user }] }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${p.name} ${res.status}: ${(await res.text()).slice(0, 160)}`);
  const body = (await res.json()) as { content?: { type: string; text?: string }[] };
  return (body.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
}

/** The clean-up's model when the person picked none: a cheap model of their main provider (the default for new tasks,
 *  `defaultProvider`): Haiku on Claude, the fast model of a Codex or Antigravity subscription, the cheap open model on
 *  OpenRouter, the chosen model of a local or custom endpoint. null: the main provider has no quick call (an ACP agent)
 *  or no model is known yet, then the older automatic path runs. */
export async function mainCleanupModel(person: string | null | undefined, providers: Provider[] = listProviders(), cheapOpen = () => openModel('cheap'), tiers: Tiers = tiersOf(person)): Promise<{ provider: string; model: string } | null> {
  const use = defaultProvider(person ?? null, providers);
  const p = providers.find((x) => x.id === use.provider);
  if (!p || !QUICK_KINDS.has(p.kind)) return null;
  if (p.kind === 'claude') return { provider: p.id, model: 'haiku' };
  if (AGENT_KINDS.has(p.kind)) {
    const fast = (await tiers(p)).fast;
    return fast ? { provider: p.id, model: fast } : null;
  }
  if (p.kind === 'openrouter') return { provider: p.id, model: cheapOpen() };
  const model = use.model || p.models.find(Boolean);
  return model ? { provider: p.id, model } : null;
}

/** The cheap model of one provider for the clean-up: Haiku on Claude, a subscription's fast model, OpenRouter's cheap
 *  open model, an endpoint's first model. null: no quick call or no model known. */
async function cheapModelOf(p: Provider, tiers: Tiers, cheapOpen: () => string): Promise<string | null> {
  if (!QUICK_KINDS.has(p.kind)) return null;
  if (p.kind === 'claude') return 'haiku';
  if (AGENT_KINDS.has(p.kind)) return (await tiers(p)).fast || null;
  if (p.kind === 'openrouter') return cheapOpen();
  return p.models.find(Boolean) ?? null;
}

/** Automatic (no pick): the models the clean-up tries in turn, at most `max`. First the main provider's cheap model
 *  (`mainCleanupModel`), then the cheap model of each other provider the person lets Dreamshift switch to automatically
 *  (`subscriptionsFor`: switch mode `auto`, subscriptions by default; Settings › AI providers order), ready ones only.
 *  So a Claude that is out of quota hands the clean-up to Codex or Antigravity, as it hands over chats; a provider
 *  paid per use with its default ask-first mode (OpenRouter, an API key) only when it is the main provider or the
 *  person set it to switch automatically. */
export async function autoCleanupModels(
  person: string | null | undefined,
  providers: Provider[] = listProviders(),
  cheapOpen = () => openModel('cheap'),
  tiers: Tiers = tiersOf(person),
  ready: (p: Provider) => boolean = (p) => looksReady(p, person ?? null),
  subs: () => Provider[] = () => subscriptionsFor(person ?? null, providers),
  max = 3,
): Promise<{ provider: string; model: string }[]> {
  const out: { provider: string; model: string }[] = [];
  const main = await mainCleanupModel(person, providers, cheapOpen, tiers);
  if (main) out.push(main);
  for (const p of subs()) {
    if (out.length >= max) break;
    if (accountOf(p) || out.some((c) => c.provider === p.id) || !ready(p)) continue;
    const model = await cheapModelOf(p, tiers, cheapOpen).catch(() => null);
    if (model) out.push({ provider: p.id, model });
  }
  return out;
}

/** One clean-up through the chosen provider and model. `context`: what follows the transcript in the message (the box's
 *  text around the cursor, `boxContext` in dictate.ts). Throws when it cannot run (the caller keeps the raw text). */
export async function providerCleanup(choice: { provider: string; model: string }, system: string, text: string, person: string | null | undefined, context = ''): Promise<string> {
  const p = listProviders().find((x) => x.id === choice.provider);
  if (!p || !QUICK_KINDS.has(p.kind)) throw new Error('The clean-up model is not set up any more');
  const maxTokens = Math.min(4096, Math.round(text.length / 2) + 128);
  const user = `<transcript>\n${text}\n</transcript>${context ? `\n\n${context}` : ''}`;
  let out: string;
  if (p.kind === 'claude' && !(person && isMultiplayer())) {
    // Imported here: runner.ts imports this module's callers.
    const { askSmall } = await import('../runner.ts');
    out = await askSmall(system, user, undefined, { model: choice.model || 'haiku', person });
  } else if (p.kind === 'claude' || AGENT_KINDS.has(p.kind)) {
    const { askProviderOnce } = await import('../runner.ts');
    out = await askProviderOnce(p.id, choice.model, system, user, person);
  } else out = await anthropicCompatible(p, choice.model || p.models.find(Boolean) || '', system, user, person, maxTokens);
  return out.replace(/<\/?transcript>/g, '').trim();
}
