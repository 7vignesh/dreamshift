// What a model lets the person set besides the model itself (T3 Code's option descriptors, the same shape): a select
// (Reasoning levels, Service tier, Context window) or a switch (Fast mode, Ultracode). Claude's come from the table
// below (copied from T3 Code's model manifest, MIT); Codex reports its own per model (`model/list`, providers.ts), ACP
// agents theirs as session config options (server/acpagents.ts `sessionOptions`).
// The picker (web/ModelPicker.tsx) shows Reasoning and the other selects in its right column and Speed and Ultracode in
// its bottom bar; a task keeps its picks in `Task.traits`. Shared with the server (runner.ts reads the picks). Tested.

/** `isDefault`: what a task gets without a pick (the provider's recommended level, shown with a Recommended badge). */
export type OptionChoice = { id: string; label: string; description?: string; isDefault?: boolean };
export type OptionDescriptor =
  | { id: string; label: string; description?: string; type: 'select'; options: OptionChoice[]; promptInjectedValues?: string[]; native?: string; role?: 'reasoning' }
  | { id: string; label: string; description?: string; type: 'boolean' };

/** A task's picks: descriptor id → choice id or on/off. A missing id means the model's default. */
export type Traits = Record<string, string | boolean>;

const LEVEL_LABEL: Record<string, string> = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra', persistent: 'Persistent', ultrathink: 'Ultrathink' };
export const levelLabel = (id: string) => LEVEL_LABEL[id] ?? id.charAt(0).toUpperCase() + id.slice(1);

/** The ids that are the model's reasoning control (Claude `effort`, Codex `reasoningEffort`, ACP `thought_level`, …). */
export const REASONING_IDS = ['effort', 'reasoningEffort', 'reasoning', 'thought_level', 'thinking_level', 'variant'];
/** Options the bottom bar shows; every other descriptor goes into the right column. */
export const BAR_IDS = ['serviceTier', 'fastMode', 'ultracode'];

const levels = (ids: string[], def: string): OptionChoice[] => ids.map((id) => ({ id, label: levelLabel(id), ...(id === def ? { isDefault: true } : {}) }));
/** Dreamshift's recommended Claude level: Medium wherever the model has it (Tim, 2026-12-10). `native` is the model's own
 *  default (T3's manifest): a task without a pick gets the recommended level sent when the two differ. */
export const CLAUDE_RECOMMENDED = 'medium';
const reasoning = (ids: string[], native: string, injected = true): OptionDescriptor => ({
  id: 'effort',
  native,
  label: 'Reasoning', // i18n-ignore: translated where shown
  type: 'select',
  options: [...levels(ids, ids.includes(CLAUDE_RECOMMENDED) ? CLAUDE_RECOMMENDED : native), ...(injected ? [{ id: 'ultrathink', label: 'Ultrathink' }] : [])], // i18n-ignore: translated where shown
  ...(injected ? { promptInjectedValues: ['ultrathink'] } : {}),
});
const FAST: OptionDescriptor = { id: 'fastMode', label: 'Fast Mode', type: 'boolean', description: 'Faster output, uses more of your limits' }; // i18n-ignore: translated where shown
const ULTRACODE: OptionDescriptor = { id: 'ultracode', label: 'Ultracode', type: 'boolean', description: 'Extra high effort plus multi-agent workflows' }; // i18n-ignore: translated where shown
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Claude's options per model (T3 Code's manifest profiles). Keys are Claude Code's model ids and aliases. */
const CLAUDE: Record<string, OptionDescriptor[]> = {
  // 5.6: effort starts at medium; no fast mode on Anthropic's own API yet (Claude Code 2.1.354 keeps fast sessions on 5.5).
  'opus-5-6': [reasoning(ALL, 'medium'), ULTRACODE],
  'sonnet-5-6': [reasoning(ALL, 'medium'), ULTRACODE],
  'opus-5-5': [reasoning(ALL, 'medium'), FAST, ULTRACODE],
  'fable-5-2': [reasoning(ALL, 'medium'), FAST, ULTRACODE],
  'fable-5': [reasoning(ALL, 'medium'), ULTRACODE],
  'opus-5': [reasoning(ALL, 'high'), FAST, ULTRACODE],
  'opus-4-8': [reasoning(ALL, 'high'), FAST, ULTRACODE],
  'opus-4-7': [reasoning(ALL, 'xhigh'), FAST],
  'opus-4-6': [reasoning(['low', 'medium', 'high', 'max'], 'high'), FAST],
  'opus-4-5': [reasoning(['low', 'medium', 'high', 'max'], 'high', false), FAST],
  'sonnet-5-5': [reasoning(ALL, 'high'), ULTRACODE],
  'sonnet-5': [reasoning(ALL, 'high')],
  'sonnet-4-6': [reasoning(['low', 'medium', 'high'], 'high')],
  'haiku-5-5': [reasoning(ALL, 'medium'), ULTRACODE],
  'haiku-4-5': [{ id: 'thinking', label: 'Thinking', type: 'boolean' }], // i18n-ignore: translated where shown
};
const ALIAS: Record<string, string> = { opus: 'opus-5-5', sonnet: 'sonnet-5-5', haiku: 'haiku-5-5', fable: 'fable-5-2', '': 'opus-5-5' };

/** Claude's options for a model id as Dreamshift stores it ('opus', 'claude-fable-5-2', 'claude-opus-4-7[1m]', …). */
export function claudeOptions(model: string | undefined): OptionDescriptor[] {
  const id = (model ?? '').replace(/\[.*\]$/, '').replace(/^claude-/, '').replace(/\./g, '-');
  return CLAUDE[ALIAS[id] ?? id] ?? CLAUDE[id.replace(/-\d{8}$/, '')] ?? [];
}

/** Codex's options from its `model/list` entry: reasoning levels and service tiers (T3 Code's CodexProvider). */
export function codexOptions(m: { supportedReasoningEfforts?: unknown; defaultReasoningEffort?: unknown; serviceTiers?: unknown; additionalSpeedTiers?: unknown }): OptionDescriptor[] {
  const out: OptionDescriptor[] = [];
  const effortIds = (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
    .map((e) => (typeof e === 'string' ? e : e && typeof e === 'object' && typeof (e as { reasoningEffort?: unknown }).reasoningEffort === 'string' ? (e as { reasoningEffort: string }).reasoningEffort : null))
    .filter((e): e is string => !!e);
  if (effortIds.length) {
    const def = typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : 'medium';
    out.push({ id: 'reasoningEffort', label: 'Reasoning', type: 'select', options: levels(effortIds, def) }); // i18n-ignore: translated where shown
  }
  const tiers = [...(Array.isArray(m.serviceTiers) ? m.serviceTiers : []), ...(Array.isArray(m.additionalSpeedTiers) ? m.additionalSpeedTiers : [])]
    .map((t) => (typeof t === 'string' ? t : t && typeof t === 'object' && typeof (t as { id?: unknown }).id === 'string' ? (t as { id: string }).id : null))
    .filter((t): t is string => !!t && t !== 'default' && t !== 'standard');
  if (tiers.length)
    out.push({ id: 'serviceTier', label: 'Service Tier', type: 'select', options: [{ id: 'default', label: 'Standard', isDefault: true }, ...[...new Set(tiers)].map((t) => ({ id: t, label: levelLabel(t) }))] }); // i18n-ignore: translated where shown
  return out.map(preferMedium);
}

/** Prefer Medium on reasoning controls that offer it, including previously saved ACP descriptors. */
export function preferMedium(d: OptionDescriptor): OptionDescriptor {
  if (d.type !== 'select' || !(d.role === 'reasoning' || REASONING_IDS.includes(d.id))) return d;
  const medium = d.options.find(o => o.id.toLowerCase() === 'medium' || o.label.toLowerCase() === 'medium');
  if (!medium) return d;
  return { ...d, options: d.options.map(o => ({ ...o, isDefault: o === medium })) };
}

/** The value in effect: the task's pick when the model offers it, else the model's default. */
export function currentValue(d: OptionDescriptor, traits: Traits | undefined): string | boolean {
  const v = traits?.[d.id];
  if (d.type === 'boolean') return v === true;
  if (typeof v === 'string' && d.options.some((o) => o.id === v)) return v;
  return d.options.find((o) => o.isDefault)?.id ?? d.options[0]?.id ?? '';
}

/** Only the picks this model offers (a model switch drops the rest). */
export function validTraits(options: OptionDescriptor[], traits: Traits | undefined): Traits {
  const out: Traits = {};
  for (const d of options) {
    const v = traits?.[d.id];
    if (d.type === 'boolean' ? typeof v === 'boolean' : typeof v === 'string' && d.options.some((o) => o.id === v)) out[d.id] = v as string | boolean;
  }
  return out;
}

/** The picks after setting one option: a select's default and a switch's off are "no pick" (the model's default).
 *  The picker on the web and on the phones (iOS ModelOptions.swift, Android ModelOptions.kt; web/modeloptions.cases.json). */
export function nextTraits(options: OptionDescriptor[], traits: Traits | undefined, id: string, v: string | boolean): Traits {
  const next: Traits = { ...validTraits(options, traits), [id]: v };
  const d = options.find((o) => o.id === id);
  if (d && d.type === 'select' && d.options.find((o) => o.isDefault)?.id === v) delete next[id];
  if (v === false) delete next[id];
  return next;
}

/** `role: 'reasoning'`: an ACP agent's thought_level option under its own id (Kiro's `effortLevel`). */
export const reasoningOf = (options: OptionDescriptor[]) => options.find((d) => d.type === 'select' && (d.role === 'reasoning' || REASONING_IDS.includes(d.id)));
export const columnOptions = (options: OptionDescriptor[]) => options.filter((d) => !BAR_IDS.includes(d.id));
export const barOptions = (options: OptionDescriptor[]) => options.filter((d) => BAR_IDS.includes(d.id));

/** The words after the model name on the trigger button: "Medium", "High · Fast", "Ultracode". */
export function triggerDetail(options: OptionDescriptor[], traits: Traits | undefined): string {
  const parts: string[] = [];
  const r = reasoningOf(options);
  if (traits?.ultracode === true && options.some((d) => d.id === 'ultracode')) parts.push('Ultracode');
  else if (r && r.type === 'select') parts.push(r.options.find((o) => o.id === currentValue(r, traits))?.label ?? '');
  const tier = options.find((d) => d.id === 'serviceTier');
  if (tier && tier.type === 'select') {
    const v = currentValue(tier, traits);
    if (v !== 'default') parts.push(tier.options.find((o) => o.id === v)?.label ?? String(v));
  }
  if (traits?.fastMode === true && options.some((d) => d.id === 'fastMode')) parts.push('Fast');
  return parts.filter(Boolean).join(' · ');
}

type Level = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** What a Claude turn gets from the picks (runner.ts): the SDK's `effort`, its `settings` flags and an "ultrathink"
 *  prefix for the message. */
export function claudeRun(model: string | undefined, traits: Traits | undefined): { effort?: Level; defaultEffort?: Level; settings: Record<string, boolean>; prefix: string } {
  const opts = claudeOptions(model);
  const picked = validTraits(opts, traits);
  const settings: Record<string, boolean> = {};
  if (picked.fastMode === true) settings.fastMode = true;
  if (picked.ultracode === true) settings.ultracode = true;
  if (picked.thinking === true) settings.alwaysThinkingEnabled = true;
  const e = typeof picked.effort === 'string' ? picked.effort : undefined;
  const effort = picked.ultracode === true ? 'xhigh' : e && e !== 'ultrathink' ? (e as 'low' | 'medium' | 'high' | 'xhigh' | 'max') : undefined;
  // No pick: the recommended level, when it is not what Claude Code uses by itself for this model anyway.
  const r = opts.find((d) => d.id === 'effort');
  const rec = r && r.type === 'select' ? r.options.find((o) => o.isDefault)?.id : undefined;
  const defaultEffort = !effort && !e && rec && r && r.type === 'select' && rec !== r.native ? (rec as Level) : undefined;
  return { ...(effort ? { effort } : {}), ...(defaultEffort ? { defaultEffort } : {}), settings, prefix: e === 'ultrathink' ? 'ultrathink: ' : '' };
}

/** A `traits` object from a request (the `traits` task action, `POST /api/tasks`): a plain object of at most 16 picks,
 *  each a string of at most 40 characters or a boolean. Null when it is not one. */
export function parseTraits(v: unknown): Traits | null {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > 16) return null;
  const out: Traits = {};
  for (const [k, x] of entries) {
    if (!k || k.length > 40) return null;
    if (typeof x === 'boolean' || (typeof x === 'string' && x.length <= 40)) out[k] = x;
    else return null;
  }
  return out;
}
