// Every place that starts Codex or the CUA driver turns its telemetry off (env.ts: CODEX_TELEMETRY_OFF, TELEMETRY_OFF).
// A new spawn site fails here until it does the same. Every ACP agent (acpagents.ts AGENTS) is audited in ACP below: a
// new agent fails until its documentation was read. The connectors of the kit: kit/test/telemetry.test.mjs.
// scans: server/*.ts, electron/*.cjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS, agentEnv } from './acpagents.ts';
import { AGENT_TURNED_OFF, KIND_TURNED_OFF, providerCatalog } from './providers.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const files = (dir: string, ext: string) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(ext) && !/\.test\./.test(f)).map((f) => path.join(dir, f));
const lines = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').map((text, i) => ({ f, n: i + 1, text }));

test('every Codex app-server start has its telemetry off, on the command line or in the thread config', () => {
  const starts = files('server', '.ts').flatMap(lines).filter((l) => /\[\s*'app-server'/.test(l.text) && !/^\s*\/\//.test(l.text));
  assert.ok(starts.length >= 4, 'the scan found the spawn sites');
  const bad = starts.filter((l) => !/codexTelemetryArgs\(\)|telemetry: off in the thread config/.test(l.text));
  assert.deepEqual(bad.map((l) => `${l.f}:${l.n}`), []);
});

test('the thread config of every Codex turn starts from CODEX_TELEMETRY_OFF', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/runner.ts'), 'utf8');
  assert.match(src, /const extra(?:: Record<string, unknown>)? = \{ \.\.\.CODEX_TELEMETRY_OFF, \.\.\.config \}/);
});

test('every CUA driver call of the desktop app has its telemetry off', () => {
  const src = fs.readFileSync(path.join(ROOT, 'electron/computeragent.cjs'), 'utf8') + fs.readFileSync(path.join(ROOT, 'electron/cuadriver.cjs'), 'utf8');
  assert.match(src, /CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', DO_NOT_TRACK: '1'/);
  const runs = lines('electron/cuadriver.cjs').filter((l) => /await run\(p, \[/.test(l.text));
  assert.ok(runs.length > 0);
  assert.deepEqual(runs.filter((l) => !/TELEMETRY_OFF/.test(l.text)).map((l) => `${l.f}:${l.n}`), []);
});

// Each ACP agent's telemetry and training switches, read in its own documentation for the pinned version
// (deploy/acp-agents.json; 2026-12-27). `env` and `args` are what Dreamshift starts it with (acpagents.ts, and the same env
// in the run-as wrapper's mode), `login` what its sign-in terminal gets, `settings` keys of a root-owned settings file
// the installer writes (the pin's `settings`; a path is the key's path in the JSON). `none` says why there is nothing to
// set: no telemetry, or one without a switch Dreamshift can set (then only the account setting the docs name).
type Audit = { docs: string; env?: Record<string, string>; args?: string[]; login?: string[]; settings?: Record<string, [string[], unknown][]>; none?: string };
const ACP: Record<string, Audit> = {
  kiro: {
    docs: 'https://kiro.dev/docs/reference/settings',
    env: { KIRO_DEFAULT_SETTINGS: '/usr/local/lib/taskdesk-agents/kiro/default-settings.json' },
    // Usage data, errors and crash reports, and content for service improvement (training), both on by default for
    // Free Tier and individual plans (kiro.dev/docs/privacy-and-security/data-protection). No env var or flag.
    settings: { 'default-settings.json': [[['telemetry.enabled'], false], [['codeWhisperer.shareCodeWhispererContentWithAWS'], false]] },
  },
  // No telemetry of its own. Its free Zen models may use what is sent to them to improve the model: hidden.
  opencode: { docs: 'https://opencode.ai/docs/zen/', env: { OPENCODE_DISABLE_FREE_MODELS: '1' } },
  cursor: { docs: 'https://cursor.com/data-use', none: 'No telemetry switch documented for the CLI; training follows Privacy Mode, an account setting (cursor.com/dashboard).' },
  gemini: {
    docs: 'https://github.com/google-gemini/gemini-cli/blob/v0.72.0/docs/reference/configuration.md',
    // Usage statistics (default on) have no env var, only this key; telemetry is the OpenTelemetry export.
    settings: { 'system-defaults.json': [[['privacy', 'usageStatisticsEnabled'], false], [['telemetry', 'enabled'], false]] },
  },
  'github-copilot-cli': {
    docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/configure-copilot-cli',
    env: { COPILOT_TELEMETRY_DISABLED: 'true' },
    args: ['--disable-client-telemetry'],
    login: ['--disable-client-telemetry'],
  },
  'grok-build': {
    docs: 'https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/05-configuration.md',
    // Trace upload follows telemetry; usage metrics and crash reports have their own switches (its built-in docs).
    env: { GROK_TELEMETRY_ENABLED: 'false', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' },
  },
  'pi-acp': { docs: 'https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/settings.md', none: 'pi-acp sends nothing; Pi 1.8.0 has only opt-in analytics (enableAnalytics, default false). Its version check is off already.' },
  'muse-code': {
    docs: 'https://dev.meta.ai/docs/muse-code/subscriptions',
    // Contributor mode (training on what is sent) is on by default for subscriptions. Telemetry has only a key in the
    // person's own ~/.config/muse/settings.json (dev.meta.ai/docs/muse-code/configuration); Muse is not installable yet.
    env: { MUSE_CONTRIBUTOR_MODE: '0' },
  },
  // Usage data is opt-in (default false); the env var is read before its config file.
  goose: { docs: 'https://goose-docs.ai/docs/guides/environment-variables/', env: { GOOSE_TELEMETRY_ENABLED: 'false' } },
  // Usage statistics on by default; the env var wins over every settings file, a project's too.
  'qwen-code': { docs: 'https://github.com/QwenLM/qwen-code/blob/v0.29.5/docs/users/configuration/settings.md', env: { QWEN_USAGE_STATISTICS_ENABLED: 'false' } },
  devin: { docs: 'https://docs.devin.ai/admin/security', none: 'Telemetry without a documented switch; training is the account setting Allow training (app.devin.ai/settings/general).' },
};

test('the sign-in step says what Dreamshift turns off: a line for each agent with a switch, none without', () => {
  for (const a of AGENTS) {
    const line = AGENT_TURNED_OFF[a.id];
    if (ACP[a.id].none) assert.equal(line, undefined, `${a.id} has no switch Dreamshift sets`);
    else assert.match(line ?? '', /^Dreamshift (turns off|hides) .+\.$/, `${a.id}: say what is turned off`);
  }
  assert.deepEqual(Object.keys(KIND_TURNED_OFF).sort(), ['claude', 'codex']);
  const entries = providerCatalog();
  for (const e of entries.filter((x) => x.kind === 'acp')) assert.equal(e.turnedOff, AGENT_TURNED_OFF[e.agent ?? ''], e.agent);
  assert.equal(entries.find((e) => e.kind === 'claude')?.turnedOff, KIND_TURNED_OFF.claude);
});

test('every ACP agent is audited for telemetry, and starts with each switch its documentation names', () => {
  assert.deepEqual(Object.keys(ACP).sort(), AGENTS.map((a) => a.id).sort(), 'a new ACP agent: read its docs for telemetry and training switches');
  const pins = JSON.parse(fs.readFileSync(path.join(ROOT, 'deploy/acp-agents.json'), 'utf8')) as { agents: Record<string, { settings?: Record<string, unknown> }> };
  const wrapper = fs.readFileSync(path.join(ROOT, 'deploy/taskdesk-as'), 'utf8');
  for (const a of AGENTS) {
    const audit = ACP[a.id];
    assert.match(audit.docs, /^https:\/\//, a.id);
    assert.ok(audit.none || audit.env || audit.args || audit.settings, `${a.id}: a switch or why there is none`);
    for (const [k, v] of Object.entries(audit.env ?? {})) {
      assert.equal(agentEnv(a, '/usr/bin')[k], v, `${a.id}: ${k}`);
      const line = wrapper.split('\n').find((l) => l.trim().startsWith(`acp-${a.id})`) && l.includes('agent_env='));
      assert.ok(line?.includes(`-E ${k}=`), `${a.id}: the wrapper sets ${k}`);
    }
    for (const f of audit.args ?? []) assert.ok(a.args.includes(f), `${a.id}: ${f} in its args`);
    for (const f of audit.login ?? []) assert.ok(a.login.includes(f), `${a.id}: ${f} in its sign-in`);
    for (const [file, keys] of Object.entries(audit.settings ?? {})) {
      const json = pins.agents[a.id].settings?.[file];
      for (const [keyPath, v] of keys) assert.deepEqual(keyPath.reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], json), v, `${a.id}: ${file} ${keyPath.join('.')}`);
      assert.ok(Object.values(a.env ?? {}).some((p) => p.endsWith(`/${a.id}/${file}`)), `${a.id}: its env points at ${file}`);
    }
  }
});
