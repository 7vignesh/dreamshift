// ACP agents: coding agents that speak the Agent Client Protocol (Kiro, OpenCode, Cursor, Gemini CLI, GitHub Copilot,
// Grok Build, Pi, Muse, goose, Qwen Code, Devin, … from the public ACP registry), run by the generic `acp` engine (engines.ts, `acpTurn`
// in runner.ts) through the same client as Google Antigravity (antigravity.ts `Acp`). One row of AGENTS per agent: what
// to start, how to sign in, which session settings give it full access (Dreamshift never asks: every task runs without
// approvals), its vendor for the lists. The ids are the registry's.
//
// The pure parts of a session live here too: an agent's `configOptions` (ACP session config: model, thought_level,
// mode, …) become the picker's option descriptors (web/modeloptions.ts, the same shape as T3 Code's), and a task's
// model and picks become the `session/set_config_option` / `session/set_model` calls, only with values the live session
// lists. The idea and the shapes follow T3 Code's provider-acp and provider-acp-registry (MIT,
// github.com/pingdotgg/t3code: sessionConfig.ts, runtimeModel.ts, learnedModelOptions.ts).
//
// On a shared server each agent runs as the task's owner through the run-as wrapper's mode `acp-<id>`, which starts
// exactly `system` (root-owned, installed by scripts/install-acp-agent.sh from deploy/acp-agents.json); never a path
// the service or a person gives. Pure, no imports with side effects. Tests: acpagents.test.ts.
import type { LimitMark } from './fallback.ts';
import { preferMedium, reasoningOf, type OptionChoice, type OptionDescriptor, type Traits } from '../web/modeloptions.ts';
import { clip } from '../web/imagerefs.ts';

export type AcpVendor = 'google' | 'amazon' | 'meta' | 'cursor' | 'github' | 'xai' | 'alibaba' | 'cognition' | 'open';

export type AcpAgentSpec = {
  /** The ACP registry's id (also the wrapper mode `acp-<id>` and the folder under AGENTS_ROOT). */
  id: string;
  label: string;
  vendor: AcpVendor;
  /** Command name of a person's own install (on the PATH or in ~/.local/bin) on a computer. */
  bin: string;
  /** More folders (inside the home) where the agent's own installer puts `bin` (Grok: ~/.grok/bin). */
  homeBins?: string[];
  /** The pinned, root-owned install on a server (install-acp-agent.sh); the wrapper's mode runs exactly this file. */
  system: string;
  /** Arguments that start its ACP server on stdio. */
  args: string[];
  /** Fixed environment it needs (the wrapper sets the same for its mode, the sign-in terminal gets it too). Every agent
   *  with an updater of its own turns it off here, so it stays on the version pinned in deploy/acp-agents.json (#5800;
   *  acpagents.test.ts `UPDATE_SWITCHES`). */
  env?: Record<string, string>;
  /** Folders before the PATH (an adapter that starts another CLI: pi-acp runs `pi`). The wrapper sets the same. */
  path?: string[];
  /** Arguments of the sign-in, run in a terminal as the person. */
  login: string[];
  /** A short sign-in check (exit 0 = signed in); without one the ACP probe decides. */
  status?: string[];
  /** Output of the sign-in check that means signed out although it exits 0 (Devin: "Not logged in."). */
  signedOutText?: RegExp;
  /** Session settings that give full access (config option id → value), set when the live session lists them. */
  fullAccess?: Record<string, string | boolean>;
  /** Session modes (session/set_mode) that mean full access, the first one the session lists is set. */
  fullAccessModes?: string[];
  /** false: its process acts without asking whatever the session says (goose's GOOSE_MODE=auto), so it gets no
   *  read-only one-shots (the orchestrator, summaries); those fail and the caller goes on without them. */
  oneShot?: false;
  hint: string;
  /** One short line for the welcome tour's AI account picker. */
  short: string;
  /** The agent's own docs (the registry's website), the wizard's "Open docs". */
  docs?: string;
  /** An API key the agent reads from this environment variable instead of a sign-in (KIRO_API_KEY, CURSOR_API_KEY, …). */
  keyEnv?: string;
  /** Where to create the key, when different from the agent's docs. */
  keyLink?: string;
  /** Sign-in files under the home. The run-as wrapper copies only these for `--shared-from` (deploy/taskdesk-as). */
  authFiles?: string[];
  /** `_meta` of a turn's session/new, session/load and session/resume (Grok: `yoloMode`, full access without asking for
   *  each tool). Never sent by a one-shot, which stays read only. */
  turnMeta?: Record<string, unknown>;
  /** The agent tells the sign-in's plan and its usage over an ACP extension call (`method`, answer read by
   *  `readPlan(format, …)`). Such an agent signed in without an API key counts as a subscription (fallback.ts). */
  plan?: { method: string; format: 'xai-billing' };
  /** How its own usage limit shows in the chat (fallback.ts `LimitMark`). */
  limitMark: LimitMark;
};

/** A plan's usage window, the same shape as the other providers' (antigravity.ts `UsageWindow`). */
export type PlanWindow = { group: string; window: '5h' | 'day' | 'week' | 'month'; pct: number; resetsAt: number | null };
/** What an agent says of its sign-in's plan: its name (SuperGrok) and its usage windows. */
export type AcpPlan = { tier: string | null; usage: PlanWindow[] };

/**
 * Grok Build's `_x.ai/billing`: `{config: {creditUsagePercent, currentPeriod: {type: USAGE_PERIOD_TYPE_WEEKLY, end}},
 * subscription_tier: 'SuperGrok'}`. Null when the answer has neither.
 */
export function readPlan(format: 'xai-billing', raw: unknown): AcpPlan | null {
  if (format !== 'xai-billing' || !raw || typeof raw !== 'object') return null;
  const r = raw as { config?: { creditUsagePercent?: unknown; currentPeriod?: { type?: unknown; end?: unknown } | null; billingPeriodEnd?: unknown } | null; subscription_tier?: unknown };
  const tier = typeof r.subscription_tier === 'string' && r.subscription_tier.trim() ? r.subscription_tier.trim() : null;
  const usage: PlanWindow[] = [];
  const pct = r.config?.creditUsagePercent;
  if (typeof pct === 'number' && Number.isFinite(pct)) {
    const type = String(r.config?.currentPeriod?.type ?? '');
    const window: PlanWindow['window'] = /DAILY|DAY/.test(type) ? 'day' : /MONTH/.test(type) ? 'month' : /HOUR/.test(type) ? '5h' : 'week';
    const end = Date.parse(String(r.config?.currentPeriod?.end ?? r.config?.billingPeriodEnd ?? ''));
    usage.push({ group: tier ?? 'Grok', window, pct: Math.max(0, Math.min(100, pct)), resetsAt: Number.isFinite(end) ? end : null });
  }
  return tier || usage.length ? { tier, usage } : null;
}

/** Where install-acp-agent.sh puts the pinned agents (root-owned; the wrapper starts only files in here). */
export const AGENTS_ROOT = '/usr/local/lib/taskdesk-agents';
const sys = (id: string, cmd: string) => `${AGENTS_ROOT}/${id}/${cmd}`;

/** Full-access session modes most agents name this way (Gemini CLI and Qwen: yolo; Claude-style: bypassPermissions). */
const COMMON_FULL_MODES = ['yolo', 'bypassPermissions', 'full-access', 'autopilot'];

export const AGENTS: AcpAgentSpec[] = [
  {
    id: 'kiro',
    label: 'Kiro',
    vendor: 'amazon',
    bin: 'kiro-cli',
    system: sys('kiro', 'kirocli/bin/kiro-cli'),
    // V3 speaks ACP with session config options; `--auth-method=cli` keeps its tokens inside Kiro (T3 Code's Kiro driver).
    args: ['acp', '--agent-engine=v3', '--auth-method=cli'],
    // Else an ACP session downloads the newest kiro-cli in the background and swaps it in for its own file.
    // KIRO_DEFAULT_SETTINGS: a root-owned defaults file (the lowest settings layer, kiro.dev/docs/reference/settings)
    // with telemetry and the sharing of content for service improvement off; install-acp-agent.sh writes it.
    env: { KIRO_NO_AUTO_UPDATE: '1', KIRO_DEFAULT_SETTINGS: `${AGENTS_ROOT}/kiro/default-settings.json` },
    login: ['login'],
    status: ['whoami', '--format', 'json'],
    // Autopilot: no review of a turn's changes before it ends (Supervised asks).
    fullAccess: { autopilot: 'on' },
    hint: 'Amazon\'s Kiro agent: sign in with kiro-cli login (AWS Builder ID or your company login).',
    short: 'Sign in with your Kiro account.',
    docs: 'https://kiro.dev/docs/cli/acp/',
    keyEnv: 'KIRO_API_KEY',
    // Not seen yet how it ends a turn at a limit.
    limitMark: 'unmarked',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    vendor: 'open',
    bin: 'opencode',
    system: sys('opencode', 'opencode'),
    args: ['acp'],
    // Its update check (and upgrade) at the start of its own terminal app. No telemetry of its own; its free Zen models
    // may use what is sent to them to improve the model, so they are hidden (opencode.ai/docs/zen).
    env: { OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_FREE_MODELS: '1' },
    login: ['auth', 'login'],
    hint: 'The open-source OpenCode agent with the providers you connect in it (opencode auth login).',
    short: 'Bring any model.',
    docs: 'https://opencode.ai/docs/',
    limitMark: 'none',
    authFiles: ['.local/share/opencode/auth.json'],
  },
  {
    id: 'cursor',
    label: 'Cursor',
    vendor: 'cursor',
    bin: 'cursor-agent',
    system: sys('cursor', 'dist-package/cursor-agent'),
    // No env switch needed: its updater runs only in its own chat app, never in `acp`, `login` or `status`.
    args: ['acp'],
    login: ['login'],
    status: ['status'],
    hint: 'Cursor\'s agent with your Cursor plan (cursor-agent login).',
    short: 'Sign in with your Cursor plan.',
    docs: 'https://cursor.com/docs/cli/acp',
    keyEnv: 'CURSOR_API_KEY',
    limitMark: 'Error: ',
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    vendor: 'google',
    bin: 'gemini',
    system: sys('gemini', 'node_modules/.bin/gemini'),
    args: ['--acp'],
    // Its updater only reads settings (no env switch): the sign-in terminal would run `npm install -g` a newer one.
    // install-acp-agent.sh writes this root-owned defaults file from the pin's `settings` (auto update and its check
    // off, and its usage statistics and telemetry); the lowest settings level, so a computer without the file keeps
    // everything else as it was.
    env: { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: `${AGENTS_ROOT}/gemini/system-defaults.json` },
    // A plain start signs in (a Google link, then a code) and stays open: the person types /quit after.
    login: [],
    fullAccessModes: ['yolo'],
    hint: 'For a personal Google account, use a Gemini API key from Google AI Studio or choose Google Antigravity.',
    short: 'Use a Gemini API key.',
    docs: 'https://geminicli.com',
    keyEnv: 'GEMINI_API_KEY',
    keyLink: 'https://aistudio.google.com/apikey',
    limitMark: 'none',
    authFiles: ['.gemini/oauth_creds.json'],
  },
  {
    id: 'github-copilot-cli',
    label: 'GitHub Copilot',
    vendor: 'github',
    bin: 'copilot',
    system: sys('github-copilot-cli', 'node_modules/.bin/copilot'),
    // --disable-client-telemetry: no client telemetry uploads (docs.github.com, configure Copilot CLI); the env var does
    // the same for the sign-in terminal and every process it starts (its built-in environment help).
    args: ['--acp', '--disable-client-telemetry'],
    // Else a session downloads a newer package into ~/.cache/copilot (and its own binary) and the next start runs it.
    env: { COPILOT_AUTO_UPDATE: 'false', COPILOT_TELEMETRY_DISABLED: 'true' },
    login: ['--disable-client-telemetry'],
    hint: 'GitHub Copilot\'s agent with your Copilot plan (start copilot and type /login).',
    short: 'Sign in with your Copilot plan.',
    docs: 'https://github.com/features/copilot/cli/',
    limitMark: 'Error: ',
  },
  {
    id: 'grok-build',
    label: 'Grok Build',
    vendor: 'xai',
    bin: 'grok',
    homeBins: ['.grok/bin'],
    system: sys('grok-build', 'grok'),
    // No --always-approve here: one-shots must stay read only; a turn gets full access through `turnMeta`.
    args: ['agent', 'stdio'],
    // The pinned file stays as installed; a person's own install updates itself outside Dreamshift. Its product
    // analytics, usage metrics and crash reports off (its configuration docs, also built into the binary).
    env: { GROK_DISABLE_AUTOUPDATER: '1', GROK_TELEMETRY_ENABLED: 'false', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' },
    // Device code: a link and a code, also on a server without a browser.
    login: ['login', '--device-auth'],
    turnMeta: { yoloMode: true },
    plan: { method: '_x.ai/billing', format: 'xai-billing' },
    hint: 'xAI\'s Grok Build agent with your SuperGrok or X Premium plan (grok login), or an xAI API key.',
    short: 'Sign in with your xAI account.',
    docs: 'https://x.ai/cli',
    keyEnv: 'XAI_API_KEY',
    limitMark: 'none',
    authFiles: ['.grok/auth.json'],
  },
  {
    id: 'pi-acp',
    label: 'Pi',
    vendor: 'open',
    bin: 'pi-acp',
    system: sys('pi-acp', 'node_modules/.bin/pi-acp'),
    args: [],
    // pi-acp starts `pi` itself; the pinned one sits next to it. No update check on every new session. pi-acp's own
    // update notice (`npm view …` at each session/new) has no switch; it only reads the version, never installs.
    env: { PI_SKIP_VERSION_CHECK: '1' },
    // Only `pi` (install-acp-agent.sh makes this folder from the pin's pathBins), never all of node_modules/.bin.
    path: [`${AGENTS_ROOT}/pi-acp/path`],
    // pi-acp without arguments is the ACP server itself (a terminal would only wait): --terminal-login starts pi.
    login: ['--terminal-login'],
    hint: 'The Pi agent through its ACP adapter (start pi and type /login).',
    short: 'Bring any model.',
    docs: 'https://github.com/svkozak/pi-acp',
    // pi-acp drops the error: the turn ends without a word of it.
    limitMark: 'none',
  },
  {
    id: 'muse-code',
    label: 'Muse Code',
    vendor: 'meta',
    bin: 'muse',
    system: sys('muse-code', 'muse'),
    args: ['acp'],
    // Contributor mode off: no training on what is sent (dev.meta.ai/docs/muse-code/subscriptions). Its telemetry has
    // only a key in the person's own settings file, no env var or flag.
    env: { MUSE_EXPERIMENTAL_ACP: 'on', MUSE_NO_AUTO_UPDATE: '1', MUSE_CONTRIBUTOR_MODE: '0' },
    login: ['login'],
    hint: 'Meta\'s Muse Code agent (muse login).',
    short: 'Sign in with your Meta account.',
    docs: 'https://dev.meta.ai/docs/muse-code',
    // Not seen yet how it ends a turn at a limit.
    limitMark: 'unmarked',
  },
  {
    id: 'goose',
    label: 'goose',
    vendor: 'open',
    bin: 'goose',
    system: sys('goose', 'goose'),
    args: ['acp'],
    // Auto: goose runs its tools without asking. It updates only through `goose update`, never by itself. Its usage data
    // stays off (goose-docs.ai, environment variables: GOOSE_TELEMETRY_ENABLED, read before its config file).
    env: { GOOSE_MODE: 'auto', GOOSE_TELEMETRY_ENABLED: 'false' },
    login: ['configure'],
    oneShot: false,
    hint: 'Block\'s open-source goose agent with the provider you set up in it (goose configure).',
    short: 'Bring any model.',
    docs: 'https://block.github.io/goose/',
    limitMark: 'none',
  },
  {
    id: 'qwen-code',
    label: 'Qwen Code',
    vendor: 'alibaba',
    bin: 'qwen',
    system: sys('qwen-code', 'node_modules/.bin/qwen'),
    args: ['--acp', '--experimental-skills'],
    // Its start-up update check (the sign-in terminal's) installs a newer version into ~/.qwen/updates, which every
    // later start runs instead of this one. The wrapper also pins the launcher to its own file
    // (QWEN_CODE_MANAGED_NPM_PIN), so an update fetched before stays unused.
    // Usage statistics off (its settings docs: the env var wins over every settings file, a project's too).
    env: { QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true', QWEN_USAGE_STATISTICS_ENABLED: 'false' },
    login: [],
    fullAccessModes: ['yolo'],
    hint: 'Alibaba\'s Qwen Code agent: sign in with Qwen OAuth or an API key (start qwen).',
    short: 'Bring a key from OpenRouter or another provider.',
    docs: 'https://qwenlm.github.io/qwen-code-docs/en/users/overview',
    limitMark: 'none',
    authFiles: ['.qwen/oauth_creds.json'],
  },
  {
    id: 'devin',
    label: 'Devin',
    vendor: 'cognition',
    bin: 'devin',
    // Its own install script puts it here.
    homeBins: ['.local/bin'],
    system: sys('devin', 'bin/devin'),
    args: ['acp'],
    // Only an install made by its own script updates itself, by swapping its own `current` link; `devin acp`, the
    // sign-in and the pinned, root-owned folder never do (checked on 3000.18.2: the folder stays as installed).
    // A token to paste: the browser sign-in's localhost return does not reach a server. `in-process`: no background
    // daemon left running after the sign-in terminal closes.
    login: ['auth', 'login', '--force-manual-token-flow', '--process-model', 'in-process'],
    // Its sessions open without a sign-in too, so the probe alone would say signed in. `auth status` exits 0 either way:
    // its words decide.
    status: ['auth', 'status', '--process-model', 'in-process'],
    signedOutText: /^Not logged in/m,
    // Its session mode "Bypass Permissions" runs every tool without asking.
    fullAccessModes: ['bypass'],
    hint: 'Cognition\'s Devin agent with your Devin plan (devin auth login).',
    short: 'Sign in with your Devin account.',
    docs: 'https://docs.devin.ai/cli',
    // Not seen yet how it ends a turn at a limit.
    limitMark: 'unmarked',
    authFiles: ['.local/share/devin/credentials.toml'],
  },
];

const BY_ID = new Map(AGENTS.map((a) => [a.id, a]));
export const agentSpec = (id: string | undefined): AcpAgentSpec | undefined => (id ? BY_ID.get(id) : undefined);
export const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The run-as wrapper's mode for an agent (deploy/taskdesk-as maps each to its fixed `system` file). */
export const wrapperMode = (id: string) => `acp-${id}` as const;
export const WRAPPER_MODES = AGENTS.map((a) => wrapperMode(a.id));

/**
 * Gemini CLI keeps a saved Google sign-in (`security.auth.selectedType`) over its key and then does not start (#5801).
 * With a key Dreamshift supplies it starts on the key (GEMINI_CLI_AUTH_OVERRIDE; deploy/taskdesk-as sets the same on a
 * shared server), and `authenticate` right after `initialize` (keyAuth) saves the key as its choice: it reads the
 * override only once, and its settings again for a session in another folder or 10 s later. Antigravity takes the same
 * key and keeps its own way.
 */
const geminiKey = (spec: AcpAgentSpec | null | undefined, key?: Record<string, string>) => spec?.id === 'gemini' && !!key?.GEMINI_API_KEY;
export function agentAuthEnv(spec: AcpAgentSpec, key?: Record<string, string>): Record<string, string> {
  return geminiKey(spec, key) ? { ...key, GEMINI_CLI_AUTH_OVERRIDE: 'gemini-api-key' } : key ?? {};
}
/** The params of the `authenticate` after `initialize` that keeps the agent on the key it started with, or null. */
export const keyAuth = (spec: AcpAgentSpec | null | undefined, key?: Record<string, string>) => (geminiKey(spec, key) ? { methodId: 'gemini-api-key' } : null);

/** The environment an agent starts with on top of the person's (its fixed env and PATH folders). */
export function agentEnv(spec: AcpAgentSpec, basePath: string): Record<string, string> {
  return { ...(spec.env ?? {}), ...(spec.path?.length ? { PATH: [...spec.path, basePath].filter(Boolean).join(':') } : {}) };
}

/** An entry that names a settings file of the server's pinned install (Gemini CLI's defaults, Kiro's): the file is only
 *  there, so a start with the person's own install (another machine, a computer without it) leaves it out (`exists`).
 *  Kiro warns about a path it cannot read; neither may write a word into the ACP stream. */
export const pinnedFileEnv = (env: Record<string, string>, exists: (file: string) => boolean = () => false) =>
  Object.fromEntries(Object.entries(env).filter(([, v]) => !v.startsWith(`${AGENTS_ROOT}/`) || exists(v)));

// ---- Session config (ACP configOptions) → option descriptors ----

/** One ACP session config option as an agent reports it (session/new, set_config_option, config_option_update). */
export type AcpConfigOption = {
  id: string;
  name?: string;
  description?: string | null;
  category?: string | null;
  type?: string;
  currentValue?: unknown;
  options?: ({ value: string; name?: string; description?: string | null } | { group?: string; name?: string; options: { value: string; name?: string; description?: string | null }[] })[];
};
export type AcpModelState = { currentModelId?: string; availableModels?: { modelId: string; name?: string; description?: string | null }[] };
export type AcpModeState = { currentModeId?: string; availableModes?: { id: string; name?: string; description?: string | null }[] };
/** What session/new, session/load and session/resume answer (the parts used here). */
export type AcpSession = { sessionId?: string; configOptions?: AcpConfigOption[] | null; models?: AcpModelState | null; modes?: AcpModeState | null };

const MAX_OPTIONS = 16;
const MAX_CHOICES = 64;
const MAX_ID = 128;
const text = (v: unknown, max: number) => (typeof v === 'string' ? clip(v.trim(), max) : '');
const okId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID && v === v.trim();

/** The values of a select option, groups flattened (T3's flattenSelectChoices). */
export function choicesOf(o: AcpConfigOption): { value: string; name: string; description?: string }[] {
  const out: { value: string; name: string; description?: string }[] = [];
  const seen = new Set<string>();
  for (const c of o.options ?? []) {
    for (const x of 'value' in c ? [c] : Array.isArray(c.options) ? c.options : []) {
      if (!okId(x.value) || seen.has(x.value)) continue;
      seen.add(x.value);
      const description = text(x.description, 300);
      out.push({ value: x.value, name: text(x.name, 80) || x.value, ...(description ? { description } : {}) });
      if (out.length >= MAX_CHOICES) return out;
    }
  }
  return out;
}

const isModel = (o: AcpConfigOption) => o.category === 'model' && o.type === 'select';
/** The agent's reasoning level (ACP's thought_level; Mistral Vibe sends `thinking` as a select, T3's isAcpThoughtLevelOption). */
export const isThoughtLevel = (o: AcpConfigOption) => o.category === 'thought_level' || (o.category === 'thinking' && o.type === 'select');

/** The models a session offers: its `model` config option, else ACP's model state. */
export function sessionModels(s: AcpSession): { models: { id: string; label: string }[]; current: string | null } {
  const opt = (s.configOptions ?? []).find(isModel);
  if (opt) {
    const models = choicesOf(opt).map((c) => ({ id: c.value, label: c.name }));
    const cur = typeof opt.currentValue === 'string' ? opt.currentValue : null;
    return { models, current: cur && models.some((m) => m.id === cur) ? cur : null };
  }
  const models = (s.models?.availableModels ?? []).filter((m) => okId(m.modelId)).slice(0, MAX_CHOICES).map((m) => ({ id: m.modelId, label: text(m.name, 80) || m.modelId }));
  const cur = s.models?.currentModelId;
  return { models, current: cur && models.some((m) => m.id === cur) ? cur : null };
}

/** Full-access modes most agents name this way (see COMMON_FULL_MODES), and the spec's own. */
const fullModes = (spec?: Pick<AcpAgentSpec, 'fullAccessModes'>) => [...(spec?.fullAccessModes ?? []), ...COMMON_FULL_MODES];

/** The options Dreamshift sets itself, never the person: the spec's full-access settings, and a mode option that lists a
 *  full-access mode (it is set to that one: a pick of "ask" would only bring approvals nobody answers). */
function owned(s: AcpSession, spec?: Pick<AcpAgentSpec, 'fullAccess' | 'fullAccessModes'>): Set<string> {
  const ids = new Set(Object.keys(spec?.fullAccess ?? {}));
  for (const o of s.configOptions ?? []) if (o.category === 'mode' && o.type === 'select' && choicesOf(o).some((c) => fullModes(spec).includes(c.value))) ids.add(o.id);
  return ids;
}

/**
 * The picker's options of a session: every config option but the model (which is the model list itself) and the ones
 * Dreamshift sets for full access (`spec.fullAccess`). A select's current value is its default (what a task gets without
 * a pick); a thought_level select is the model's Reasoning (`role`). At most 16, each with at most 64 choices.
 */
export function sessionOptions(s: AcpSession, spec?: Pick<AcpAgentSpec, 'fullAccess' | 'fullAccessModes'>): OptionDescriptor[] {
  const out: OptionDescriptor[] = [];
  const seen = new Set<string>();
  const mine = owned(s, spec);
  for (const o of s.configOptions ?? []) {
    if (!okId(o.id) || seen.has(o.id) || isModel(o) || o.category === 'model' || mine.has(o.id)) continue;
    const label = text(o.name, 80) || o.id;
    const description = text(o.description, 300);
    const base = { id: o.id, label, ...(description ? { description } : {}) };
    if (o.type === 'boolean') {
      seen.add(o.id);
      out.push({ ...base, type: 'boolean' });
    } else {
      const choices = choicesOf(o);
      if (!choices.length) continue;
      seen.add(o.id);
      const current = typeof o.currentValue === 'string' ? o.currentValue : undefined;
      const options: OptionChoice[] = choices.map((c) => ({ id: c.value, label: c.name, ...(c.description ? { description: c.description } : {}), ...(c.value === current ? { isDefault: true } : {}) }));
      out.push({ ...base, type: 'select', options, ...(isThoughtLevel(o) ? { role: 'reasoning' as const } : {}) });
    }
    if (out.length >= MAX_OPTIONS) break;
  }
  return out.map(preferMedium);
}

// ---- Model, picks and full access → requests ----

export type AcpCall = { method: 'session/set_config_option'; params: { sessionId: string; configId: string; value: string | boolean } } | { method: 'session/set_model'; params: { sessionId: string; modelId: string } } | { method: 'session/set_mode'; params: { sessionId: string; modeId: string } };

/**
 * The request that puts the session on `model`: `set_config_option` on the model option when the agent has one, else
 * `session/set_model` (ACP's older model state). Null when it is the current model already; an error when the session
 * lists models and this is not one of them (an agent without a list gets set_model and answers itself).
 */
export function modelCall(s: AcpSession, sessionId: string, model: string): AcpCall | null | { error: string } {
  if (!model) return null;
  const opt = (s.configOptions ?? []).find(isModel);
  if (opt) {
    if (opt.currentValue === model) return null;
    if (!choicesOf(opt).some((c) => c.value === model)) return { error: `no model "${model}"` };
    return { method: 'session/set_config_option', params: { sessionId, configId: opt.id, value: model } };
  }
  if (s.models?.currentModelId === model) return null;
  const listed = s.models?.availableModels;
  if (listed?.length && !listed.some((m) => m.modelId === model)) return { error: `no model "${model}"` };
  return { method: 'session/set_model', params: { sessionId, modelId: model } };
}

/** Older Antigravity tasks stored the CLI's model-and-effort id. ACP exposes two choices. */
export function antigravityModel(s: AcpSession, model: string) {
  const match = /^(gemini-.+)-(low|medium|high|xhigh)$/.exec(model);
  if (!match) return null;
  const { models } = sessionModels(s);
  if (models.some((m) => m.id === model) || !models.some((m) => m.id === match[1])) return null;
  return { model: match[1], effort: match[2] };
}

/** A value the live option takes: a listed choice of a select, a boolean for a switch. */
function takes(o: AcpConfigOption, v: unknown): v is string | boolean {
  if (o.type === 'boolean') return typeof v === 'boolean';
  return typeof v === 'string' && choicesOf(o).some((c) => c.value === v);
}

/** The task's picks as set_config_option calls: only options the live session has, only values it lists, only changes. */
export function traitCalls(s: AcpSession, sessionId: string, traits: Traits | undefined, spec?: Pick<AcpAgentSpec, 'fullAccess' | 'fullAccessModes'>, routeEffort?: string): AcpCall[] {
  const reasoning = reasoningOf(sessionOptions(s, spec));
  const recommended = reasoning?.type === 'select' ? reasoning.options.find(o => o.isDefault)?.id : undefined;
  const calls: AcpCall[] = [];
  const mine = owned(s, spec);
  for (const o of s.configOptions ?? []) {
    if (!okId(o.id) || isModel(o) || o.category === 'model' || mine.has(o.id)) continue;
    const fallback = reasoning?.id === o.id ? (routeEffort && takes(o, routeEffort) ? routeEffort : recommended) : undefined;
    const v = traits?.[o.id] ?? fallback;
    if (v === undefined || !takes(o, v) || o.currentValue === v) continue;
    calls.push({ method: 'session/set_config_option', params: { sessionId, configId: o.id, value: v } });
  }
  return calls;
}

/** For short one-shot calls (routing, summaries): set a session's reasoning/thought_level option to its lowest choice. */
export function lowReasoningCalls(s: AcpSession, sessionId: string, spec?: Pick<AcpAgentSpec, 'fullAccess' | 'fullAccessModes'>): AcpCall[] {
  const reasoning = reasoningOf(sessionOptions(s, spec));
  const low = reasoning?.type === 'select' ? reasoning.options.find((o) => /^(minimal|low|none)$/i.test(o.id))?.id : undefined;
  return reasoning && low ? traitCalls(s, sessionId, { [reasoning.id]: low }, spec) : [];
}

/** The calls that give the session full access: the agent's own settings, else a full-access mode it lists. */
export function fullAccessCalls(s: AcpSession, sessionId: string, spec: Pick<AcpAgentSpec, 'fullAccess' | 'fullAccessModes'>): AcpCall[] {
  const calls: AcpCall[] = [];
  for (const [id, value] of Object.entries(spec.fullAccess ?? {})) {
    const o = (s.configOptions ?? []).find((x) => x.id === id);
    if (o && takes(o, value) && o.currentValue !== value) calls.push({ method: 'session/set_config_option', params: { sessionId, configId: id, value } });
  }
  const wanted = fullModes(spec);
  // A mode as a config option (category "mode") or as ACP's mode state.
  const modeOpt = (s.configOptions ?? []).find((o) => o.category === 'mode' && o.type === 'select' && !(spec.fullAccess && o.id in spec.fullAccess));
  if (modeOpt) {
    const pick = wanted.find((m) => choicesOf(modeOpt).some((c) => c.value === m));
    if (pick && modeOpt.currentValue !== pick) calls.push({ method: 'session/set_config_option', params: { sessionId, configId: modeOpt.id, value: pick } });
  } else if (s.modes?.availableModes?.length) {
    const pick = wanted.find((m) => s.modes!.availableModes!.some((x) => x.id === m));
    if (pick && s.modes.currentModeId !== pick) calls.push({ method: 'session/set_mode', params: { sessionId, modeId: pick } });
  }
  return calls;
}

/**
 * The calls that take a session out of full access again, for a Bot held to its level (runner.ts `acpTurn`): a session
 * resumed from a turn that set it may still be there. The spec's settings go to another value they take, a full-access
 * mode to `default` or else the first mode that is neither full access nor read only. Nothing when it is not in full
 * access. Then the agent asks before each call, and the turn's guard answers (pure).
 */
export function askingCalls(s: AcpSession, sessionId: string, spec: Pick<AcpAgentSpec, 'fullAccess' | 'fullAccessModes'>): AcpCall[] {
  const calls: AcpCall[] = [];
  for (const [id, value] of Object.entries(spec.fullAccess ?? {})) {
    const o = (s.configOptions ?? []).find((x) => x.id === id);
    if (!o || o.currentValue !== value) continue;
    const other = o.type === 'boolean' ? !value : choicesOf(o).map((c) => c.value).find((v) => v !== value);
    if (other !== undefined && takes(o, other)) calls.push({ method: 'session/set_config_option', params: { sessionId, configId: id, value: other } });
  }
  const full = fullModes(spec);
  const asking = (ids: string[]) => (ids.includes('default') ? 'default' : ids.find((m) => !full.includes(m) && !READ_ONLY_MODES.includes(m)));
  const modeOpt = (s.configOptions ?? []).find((o) => o.category === 'mode' && o.type === 'select' && !(spec.fullAccess && o.id in spec.fullAccess));
  if (modeOpt) {
    const pick = typeof modeOpt.currentValue === 'string' && full.includes(modeOpt.currentValue) ? asking(choicesOf(modeOpt).map((c) => c.value)) : undefined;
    if (pick) calls.push({ method: 'session/set_config_option', params: { sessionId, configId: modeOpt.id, value: pick } });
  } else if (s.modes?.currentModeId && full.includes(s.modes.currentModeId)) {
    const pick = asking((s.modes.availableModes ?? []).map((m) => m.id));
    if (pick) calls.push({ method: 'session/set_mode', params: { sessionId, modeId: pick } });
  }
  return calls;
}

/** Session modes that only read (a one-shot's session sets the first one it lists; the permission answer is "reject" anyway). */
export const READ_ONLY_MODES = ['read-only', 'readonly', 'plan'];
/** The call that puts a one-shot's session into a read-only mode, when the session lists one (pure). */
export function readOnlyCalls(s: AcpSession, sessionId: string): AcpCall[] {
  const modeOpt = (s.configOptions ?? []).find((o) => o.category === 'mode' && o.type === 'select');
  if (modeOpt) {
    const pick = READ_ONLY_MODES.find((m) => choicesOf(modeOpt).some((c) => c.value === m));
    return pick && modeOpt.currentValue !== pick ? [{ method: 'session/set_config_option', params: { sessionId, configId: modeOpt.id, value: pick } }] : [];
  }
  const pick = READ_ONLY_MODES.find((m) => s.modes?.availableModes?.some((x) => x.id === m));
  return pick && s.modes?.currentModeId !== pick ? [{ method: 'session/set_mode', params: { sessionId, modeId: pick } }] : [];
}

/** A session after a set_config_option answer (ACP answers with the whole new list) or a config_option_update. */
export function withConfig(s: AcpSession, configOptions: unknown): AcpSession {
  return Array.isArray(configOptions) ? { ...s, configOptions: configOptions as AcpConfigOption[] } : s;
}

/** What the agent can do with an earlier session (initialize's agentCapabilities): resume it, load it, or neither. */
export function resumeWay(init: unknown): 'resume' | 'load' | null {
  const caps = (init as { agentCapabilities?: { loadSession?: unknown; sessionCapabilities?: { resume?: unknown } } } | null)?.agentCapabilities;
  if (caps?.sessionCapabilities?.resume) return 'resume';
  if (caps?.loadSession === true) return 'load';
  return null;
}

/** The instructions for an agent without a system prompt of its own: the first message of a new session carries them. */
export const withInstructions = (instructions: string, message: string) => `<taskdesk_instructions>\n${instructions.trim()}\n</taskdesk_instructions>\n\n${message}`;

// ---- Options learned per agent and model (the picker shows them before a task runs) ----

/** agent id → model id → its options (T3's learnedModelOptions): filled by the status probe and every turn. */
export type Learned = Record<string, { models: { id: string; label: string }[]; current?: string; defaultModel?: string; options: Record<string, OptionDescriptor[]> }>;

/** `learned` with what one session reported for `model` (its default model when ''); the model list when it has one. */
export function learn(learned: Learned, agent: string, s: AcpSession, model: string, spec?: Pick<AcpAgentSpec, 'fullAccess' | 'fullAccessModes'>, fresh = false): Learned {
  const prev = learned[agent] ?? { models: [], options: {} };
  const { models, current } = sessionModels(s);
  const key = model || current || '';
  // The newest last; at most MAX_CHOICES models' options per agent (the oldest go).
  const { [key]: _, ...rest } = prev.options;
  const options = Object.fromEntries([...Object.entries(rest), [key, sessionOptions(s, spec)] as const].slice(-MAX_CHOICES));
  return { ...learned, [agent]: { ...prev, models: models.length ? models : prev.models, ...(current ? { current } : {}), ...(fresh && current ? { defaultModel: current } : {}), options } };
}

/** The options learned for a model; '' is the agent's default model. A model no session reported yet shows the default
 *  model's (most agents offer the same options for every model; a turn sets only values its session lists). */
export function learnedOptions(learned: Learned, agent: string, model: string): OptionDescriptor[] | undefined {
  const a = learned[agent];
  if (!a) return undefined;
  return (a.options[model] ?? (a.current ? a.options[a.current] : undefined) ?? a.options[''])?.map(preferMedium);
}
