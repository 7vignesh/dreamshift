// acpagents.ts and acpprobe.ts: the agent table against the pin file (deploy/acp-agents.json) and the run-as wrapper's
// modes (deploy/taskdesk-as), the supply-chain rules of the pins, a session's config options as picker options, the
// model / pick / full-access calls (only values the live session lists), resume or load, the learned options, and the
// status probe against a fake ACP agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS, AGENTS_ROOT, AGENT_ID, WRAPPER_MODES, agentAuthEnv, agentEnv, pinnedFileEnv, agentSpec, askingCalls, choicesOf, keyAuth, antigravityModel, fullAccessCalls, learn, learnedOptions, lowReasoningCalls, modelCall, readOnlyCalls, readPlan, resumeWay, sessionModels, sessionOptions, traitCalls, withConfig, withInstructions, type AcpSession } from './acpagents.ts';
import { ENGINES, can } from './engines.ts';
import { runAsCommand } from './runas.ts';
import { AGENT_VENDOR, vendorOf } from '../web/vendors.ts';
import { reasoningOf } from '../web/modeloptions.ts';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pins = JSON.parse(fs.readFileSync(path.join(root, 'deploy/acp-agents.json'), 'utf8')) as {
  checked: string;
  agents: Record<string, { version: string; published: string | null; cmd: string; binary?: Record<string, { archive: string; sha256: string }>; npm?: { package: string; version: string; integrity: string }[]; pathBins?: string[]; settings?: Record<string, unknown> }>;
};

// Each agent's own updater, off in its fixed env (#5800: a pinned agent must not update itself past its pin). The switch
// was found in the pinned version's package and checked by running it (a sign-in terminal or an ACP session, strace).
// null: the agent has no updater that runs by itself in what Dreamshift starts (`acp`, the sign-in, the status check).
const UPDATE_SWITCHES: Record<string, Record<string, string> | null> = {
  kiro: { KIRO_NO_AUTO_UPDATE: '1' },
  opencode: { OPENCODE_DISABLE_AUTOUPDATE: '1' },
  // Only its interactive chat updates (`--disable-auto-update`); acp, login and status never do.
  cursor: null,
  gemini: { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: `${AGENTS_ROOT}/gemini/system-defaults.json` },
  'github-copilot-cli': { COPILOT_AUTO_UPDATE: 'false' },
  'grok-build': { GROK_DISABLE_AUTOUPDATER: '1' },
  'muse-code': { MUSE_NO_AUTO_UPDATE: '1' },
  // Only `goose update` by hand.
  goose: null,
  'qwen-code': { QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true' },
  // Only an install made by its own script updates itself; acp and the sign-in leave the pinned folder as it is.
  devin: null,
};

test('every agent starts with its own updater off, also in the wrapper and the sign-in terminal', () => {
  assert.deepEqual(Object.keys(UPDATE_SWITCHES).sort(), AGENTS.map((a) => a.id).sort(), 'a new agent: find its update switch');
  for (const a of AGENTS) {
    for (const [k, v] of Object.entries(UPDATE_SWITCHES[a.id] ?? {})) {
      assert.equal(a.env?.[k], v, `${a.id}: ${k}`);
      // The sign-in terminal (acpLoginCommand) puts the table's env in front of the command; the wrapper's mode has
      // the same env (the test above).
      assert.equal(agentEnv(a, '/usr/bin')[k], v, `${a.id}: ${k}`);
    }
  }
});

test('a settings file the env names is in the pin, as JSON the installer writes', () => {
  for (const a of AGENTS) {
    for (const v of Object.values(a.env ?? {})) {
      if (!v.startsWith(`${AGENTS_ROOT}/`)) continue;
      assert.ok(v.startsWith(`${AGENTS_ROOT}/${a.id}/`), `${a.id}: ${v} is not in its own folder`);
      const name = v.slice(`${AGENTS_ROOT}/${a.id}/`.length);
      assert.ok(pins.agents[a.id].settings?.[name], `${a.id}: ${name} is not in the pin's settings`);
    }
    for (const name of Object.keys(pins.agents[a.id].settings ?? {})) assert.match(name, /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,59}\.json$/, a.id);
  }
  // Gemini CLI: auto update and its check off, and its usage statistics and telemetry (server/telemetry.test.ts).
  assert.deepEqual(pins.agents.gemini.settings?.['system-defaults.json'], { general: { enableAutoUpdate: false, enableAutoUpdateNotification: false }, privacy: { usageStatisticsEnabled: false }, telemetry: { enabled: false } });
});

test('the wrapper keeps Qwen Code on its own file, never a version it downloaded before', () => {
  const line = wrapper.split('\n').find((l) => l.includes('QWEN_CODE_MANAGED_NPM_PIN'));
  assert.ok(line, 'the pin line');
  assert.match(line!, /^\s*\[ "\$1" != acp-qwen-code \] \|\| agent_env\+=\(-E "QWEN_CODE_MANAGED_NPM_PIN=\{\\"bootstrap\\":\\"\$real\\",\\"updateRoot\\":\\"\$agent_dir\/no-updates\\",\\"version\\":null\}"\)$/);
});
const wrapper = fs.readFileSync(path.join(root, 'deploy/taskdesk-as'), 'utf8');

test('the agent table: unique registry ids, a fixed root-owned path each, a vendor the web knows', () => {
  const ids = AGENTS.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const a of AGENTS) {
    assert.match(a.id, AGENT_ID);
    assert.ok(a.system.startsWith(`${AGENTS_ROOT}/${a.id}/`), a.id);
    assert.ok(!a.system.includes('..'), a.id);
    assert.equal(AGENT_VENDOR[a.id], a.vendor, `web/vendors.ts AGENT_VENDOR.${a.id}`);
    assert.equal(vendorOf('acp', a.id), a.vendor);
    assert.equal(agentSpec(a.id), a);
  }
  assert.equal(agentSpec('nope'), undefined);
  assert.equal(vendorOf('acp', 'nope'), 'open');
  assert.equal(Object.keys(AGENT_VENDOR).length, AGENTS.length);
});

test('every agent is in the pin file with the same command, and every pin is exact, checked and 3 days old', () => {
  const day = 86_400_000;
  const checked = Date.parse(pins.checked);
  assert.ok(Number.isFinite(checked));
  assert.deepEqual(Object.keys(pins.agents).sort(), AGENTS.map((a) => a.id).sort());
  for (const a of AGENTS) {
    const p = pins.agents[a.id];
    assert.equal(`${AGENTS_ROOT}/${a.id}/${p.cmd}`, a.system, `${a.id}: cmd`);
    assert.match(p.version, /^\d[\w.+-]*$/, a.id);
    const targets = Object.entries(p.binary ?? {});
    // Not pinned yet (no date): nothing installable either.
    if (p.published === null) {
      assert.equal(targets.length + (p.npm?.length ?? 0), 0, `${a.id}: a pin without a release date`);
      continue;
    }
    assert.ok(Date.parse(p.published) + 3 * day <= checked, `${a.id}: ${p.published} is not 3 days before ${pins.checked}`);
    assert.ok(targets.length || p.npm?.length, `${a.id}: nothing pinned`);
    for (const [t, b] of targets) {
      assert.match(t, /^linux-(x86_64|aarch64)$/);
      assert.match(b.archive, /^https:\/\//, `${a.id} ${t}`);
      assert.match(b.sha256, /^[0-9a-f]{64}$/, `${a.id} ${t}`);
    }
    for (const n of p.npm ?? []) {
      assert.match(n.version, /^\d+\.\d+\.\d+$/, `${a.id}: ${n.package}`);
      assert.match(n.integrity, /^sha512-[A-Za-z0-9+/=]{40,}$/, `${a.id}: ${n.package}`);
    }
  }
});

test('the wrapper has one mode per agent with exactly its file and env, and no other acp mode', () => {
  const modes = new Map<string, string>();
  for (const m of wrapper.matchAll(/^\s*(acp-[a-z0-9-]+)\)\s+exe=\$AGENTS\/(\S+) ;;$/gm)) modes.set(m[1], `${AGENTS_ROOT}/${m[2]}`);
  assert.deepEqual([...modes.keys()].sort(), [...WRAPPER_MODES].sort());
  for (const a of AGENTS) assert.equal(modes.get(`acp-${a.id}`), a.system, a.id);
  assert.match(wrapper, /^AGENTS=\/usr\/local\/lib\/taskdesk-agents$/m);
  // Each agent's fixed env in the wrapper is the table's.
  for (const a of AGENTS) {
    const line = wrapper.match(new RegExp(`^\\s*acp-${a.id}\\)\\s+agent_env=\\(([^)]*)\\)`, 'm'));
    const env = Object.fromEntries([...(line?.[1] ?? '').matchAll(/-E (\w+)=(\S+)/g)].map((m) => [m[1], m[2].replace(/^"(.*)"$/, '$1').replace('$AGENTS', AGENTS_ROOT)]));
    assert.deepEqual(env, a.env ?? {}, `${a.id}: env`);
  }
  // Each agent's PATH folders in the wrapper are the table's: only a folder the installer makes from the pin's
  // pathBins, never a whole node_modules/.bin.
  for (const a of AGENTS) {
    const line = wrapper.match(new RegExp(`^\\s*acp-${a.id}\\)\\s+agent_env=.*agent_path=(\\S+): ;;$`, 'm'));
    assert.deepEqual(line ? line[1].split(':').map((d) => d.replace('$AGENTS', AGENTS_ROOT)) : [], a.path ?? [], `${a.id}: path`);
    for (const d of a.path ?? []) {
      assert.doesNotMatch(d, /node_modules/, a.id);
      assert.equal(d, `${AGENTS_ROOT}/${a.id}/path`, a.id);
      assert.ok(pins.agents[a.id].pathBins?.length, `${a.id}: pathBins`);
    }
  }
  // No mode takes a path from the caller.
  assert.doesNotMatch(wrapper, /exe=\$\{?[0-9@*]/);
});

test('the wrapper copies exactly the auth files the agent table names, and no other ACP mode', () => {
  const found = new Map<string, string[]>();
  for (const m of wrapper.matchAll(/^\s*(acp-[a-z0-9-]+)\)\s+auth_files=\(([^)]*)\) ;;$/gm)) {
    found.set(m[1], [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  }
  for (const a of AGENTS) assert.deepEqual(found.get(`acp-${a.id}`) ?? [], a.authFiles ?? [], a.id);
  for (const mode of found.keys()) assert.ok(AGENTS.some((a) => `acp-${a.id}` === mode), mode);
  assert.match(wrapper, /\*\) die "no shared auth file for \$mode"/);
  assert.ok(wrapper.includes('[^A-Za-z0-9._/-]'), 'auth_owned rejects a character outside a relative path');
});

// The wrapper runs only on a Linux server: it reads owners with GNU `stat -c`, which a Mac's BSD stat refuses.
test('auth_owned accepts only a regular file under the home, owned by that user', { skip: process.platform !== 'linux' }, () => {
  const start = wrapper.indexOf('auth_owned() {');
  const end = wrapper.indexOf('valid_unit()', start);
  assert.ok(start > 0 && end > start);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-auth-owned-'));
  try {
    fs.mkdirSync(path.join(home, '.grok'));
    fs.writeFileSync(path.join(home, '.grok', 'auth.json'), '{"token":"x"}\n');
    fs.writeFileSync(path.join(home, 'ok'), 'x');
    fs.symlinkSync('/etc/passwd', path.join(home, '.grok', 'link'));
    const script = `${wrapper.slice(start, end)}
uid=$(id -u)
auth_owned "$1" ".grok/auth.json" "$uid" || exit 10
auth_owned "$1" ".grok/../ok" "$uid" && exit 11
auth_owned "$1" "/etc/passwd" "$uid" && exit 12
auth_owned "$1" ".grok/link" "$uid" && exit 13
auth_owned "$1" $'a;rm' "$uid" && exit 14
auth_owned "$1" "a b" "$uid" && exit 15
auth_owned "$1" ".grok/auth.json" 0 && exit 16
exit 0
`;
    const r = spawnSync('bash', ['-c', script, 'auth-owned', home], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runAsCommand: the acp modes of the table, nothing else', () => {
  const p = { linuxUser: 'td-alice' };
  const cmd = runAsCommand(p, 'acp-kiro', ['acp'], { cwd: '/home/td-alice/x', unit: 'td-task-a' });
  assert.deepEqual(cmd.args.slice(2, 6), ['start', 'td-alice', 'acp-kiro', 'td-task-a']);
  assert.throws(() => runAsCommand(p, 'acp-unknown', [], { cwd: '/home/td-alice' }), /unknown mode/);
  // ACP agents run under the relay too (a turn outlives a restart of the service; acpreattach.test.ts).
  assert.ok(runAsCommand(p, 'acp-kiro', [], { cwd: '/home/td-alice', relay: true }).args.includes('--relay'));
  assert.throws(() => runAsCommand(p, 'pty', [], { cwd: '/home/td-alice', relay: true }), /no relay/);
});

test('the acp engine: runs as the owner on a shared server, on other places and in an incognito box, supports rewind and manual compaction', () => {
  assert.equal(can('acp', 'sharedServer'), true);
  for (const c of ['rewind', 'compact', 'contextSize', 'elsewhere', 'ssh', 'incognito'] as const) assert.equal(ENGINES.acp[c], true, c);
  for (const c of ['forkSession', 'liveMessages'] as const) assert.equal(ENGINES.acp[c], false, c);
});

test('agentEnv: fixed env and PATH folders first', () => {
  const adapter = { ...agentSpec('cursor')!, env: { X_NO_UPDATE: '1' }, path: [`${AGENTS_ROOT}/x/path`] };
  assert.deepEqual(agentEnv(adapter, '/usr/bin'), { X_NO_UPDATE: '1', PATH: `${AGENTS_ROOT}/x/path:/usr/bin` });
  assert.deepEqual(agentEnv(agentSpec('cursor')!, '/usr/bin'), {});
});

/** A session as Kiro V3 reports one (model, effort, agent mode, autopilot). */
const KIRO: AcpSession = {
  sessionId: 's1',
  configOptions: [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }, { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' }] },
    { id: 'effortLevel', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
    { id: 'mode', name: 'Agent', category: 'mode', type: 'select', currentValue: 'kiro_default', options: [{ group: 'Built in', options: [{ value: 'kiro_default', name: 'Default' }, { value: 'kiro_planner', name: 'Planner' }] }] },
    { id: 'autopilot', name: 'Autopilot', type: 'select', currentValue: 'off', options: [{ value: 'on', name: 'On' }, { value: 'off', name: 'Off' }] },
    { id: 'web', name: 'Web search', type: 'boolean', currentValue: false },
  ],
};

test('sessionOptions: every option but the model and the full-access ones; thought_level is Reasoning, the current value the default', () => {
  const kiro = agentSpec('kiro')!;
  const opts = sessionOptions(KIRO, kiro);
  assert.deepEqual(opts.map((o) => o.id), ['effortLevel', 'mode', 'web']);
  const effort = opts[0];
  assert.equal(effort.type === 'select' && effort.role, 'reasoning');
  assert.equal(reasoningOf(opts)?.id, 'effortLevel');
  assert.deepEqual(effort.type === 'select' && effort.options.filter((o) => o.isDefault).map((o) => o.id), ['medium']);
  // Groups are flattened.
  assert.deepEqual(opts[1].type === 'select' && opts[1].options.map((o) => o.id), ['kiro_default', 'kiro_planner']);
  assert.equal(opts[2].type, 'boolean');
  // Without the spec, autopilot shows too; a select without choices and odd ids never.
  assert.ok(sessionOptions(KIRO).some((o) => o.id === 'autopilot'));
  assert.deepEqual(sessionOptions({ configOptions: [{ id: 'x', type: 'select', options: [] }, { id: ' bad', type: 'boolean' }] }), []);
  assert.deepEqual(sessionModels(KIRO), { models: [{ id: 'auto', label: 'Auto' }, { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5' }], current: 'auto' });
  assert.deepEqual(sessionModels({ models: { currentModelId: 'b', availableModels: [{ modelId: 'a', name: 'A' }, { modelId: 'b' }] } }), { models: [{ id: 'a', label: 'A' }, { id: 'b', label: 'b' }], current: 'b' });
});

test('modelCall: set_config_option on the model option, else set_model; only listed models', () => {
  assert.deepEqual(modelCall(KIRO, 's1', 'claude-sonnet-5.5'), { method: 'session/set_config_option', params: { sessionId: 's1', configId: 'model', value: 'claude-sonnet-5.5' } });
  assert.equal(modelCall(KIRO, 's1', 'auto'), null);
  assert.equal(modelCall(KIRO, 's1', ''), null);
  assert.deepEqual(modelCall(KIRO, 's1', 'gpt-x'), { error: 'no model "gpt-x"' });
  const old: AcpSession = { models: { currentModelId: 'a', availableModels: [{ modelId: 'a' }, { modelId: 'b' }] } };
  assert.deepEqual(modelCall(old, 's', 'b'), { method: 'session/set_model', params: { sessionId: 's', modelId: 'b' } });
  assert.ok('error' in (modelCall(old, 's', 'c') as object));
  // An agent that lists nothing decides itself.
  assert.deepEqual(modelCall({}, 's', 'm'), { method: 'session/set_model', params: { sessionId: 's', modelId: 'm' } });
});

test('traitCalls: only options the session has, only listed values, only changes; never the full-access ones', () => {
  const kiro = agentSpec('kiro')!;
  const calls = traitCalls(KIRO, 's1', { effortLevel: 'high', mode: 'kiro_planner', web: true, autopilot: 'off', model: 'auto', unknown: 'x' }, kiro);
  assert.deepEqual(calls.map((c) => c.params), [
    { sessionId: 's1', configId: 'effortLevel', value: 'high' },
    { sessionId: 's1', configId: 'mode', value: 'kiro_planner' },
    { sessionId: 's1', configId: 'web', value: true },
  ]);
  assert.deepEqual(traitCalls(KIRO, 's1', { effortLevel: 'ultra', web: 'yes', mode: 'kiro_default' }, kiro), []);
  assert.deepEqual(traitCalls(KIRO, 's1', undefined, kiro), []);
  // Automatic's routed effort applies to the session's reasoning control when no explicit trait overrides it.
  assert.deepEqual(traitCalls(KIRO, 's1', undefined, kiro, 'low').map((c) => c.params), [{ sessionId: 's1', configId: 'effortLevel', value: 'low' }]);
  assert.deepEqual(traitCalls(KIRO, 's1', undefined, kiro, 'high').map((c) => c.params), [{ sessionId: 's1', configId: 'effortLevel', value: 'high' }]);
  assert.deepEqual(traitCalls(KIRO, 's1', undefined, kiro, 'medium'), [], 'already at medium');
  assert.deepEqual(traitCalls(KIRO, 's1', { effortLevel: 'low' }, kiro, 'high').map((c) => c.params), [{ sessionId: 's1', configId: 'effortLevel', value: 'low' }], 'explicit trait wins');
  assert.deepEqual(traitCalls(KIRO, 's1', undefined, kiro, 'xhigh'), [], 'unsupported level falls back to recommended (medium)');
});

test('fullAccessCalls: the agent\'s own setting, else a full-access mode the session lists', () => {
  assert.deepEqual(fullAccessCalls(KIRO, 's1', agentSpec('kiro')!).map((c) => c.params), [{ sessionId: 's1', configId: 'autopilot', value: 'on' }]);
  const gemini: AcpSession = { modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'autoEdit' }, { id: 'yolo' }] } };
  assert.deepEqual(fullAccessCalls(gemini, 's', agentSpec('gemini')!), [{ method: 'session/set_mode', params: { sessionId: 's', modeId: 'yolo' } }]);
  const modeOpt: AcpSession = { configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default' }, { value: 'bypassPermissions' }] }] };
  assert.deepEqual(fullAccessCalls(modeOpt, 's', agentSpec('opencode')!).map((c) => c.params), [{ sessionId: 's', configId: 'mode', value: 'bypassPermissions' }]);
  // That mode option is Dreamshift's: not in the picker, never set from a pick.
  assert.deepEqual(sessionOptions(modeOpt, agentSpec('opencode')), []);
  assert.deepEqual(traitCalls(modeOpt, 's', { mode: 'default' }, agentSpec('opencode')), []);
  // Already there, or nothing to set: no call.
  assert.deepEqual(fullAccessCalls({ modes: { currentModeId: 'yolo', availableModes: [{ id: 'yolo' }] } }, 's', agentSpec('gemini')!), []);
  assert.deepEqual(fullAccessCalls({}, 's', agentSpec('goose')!), []);
});

test('askingCalls: a session still in full access (resumed) goes back to asking; one that asks stays', () => {
  const kiroOn: AcpSession = { ...KIRO, configOptions: KIRO.configOptions!.map((o) => (o.id === 'autopilot' ? { ...o, currentValue: 'on' } : o)) };
  assert.deepEqual(askingCalls(kiroOn, 's1', agentSpec('kiro')!).map((c) => c.params), [{ sessionId: 's1', configId: 'autopilot', value: 'off' }]);
  assert.deepEqual(askingCalls(KIRO, 's1', agentSpec('kiro')!), []);
  const yolo: AcpSession = { modes: { currentModeId: 'yolo', availableModes: [{ id: 'yolo' }, { id: 'autoEdit' }, { id: 'default' }] } };
  assert.deepEqual(askingCalls(yolo, 's', agentSpec('gemini')!), [{ method: 'session/set_mode', params: { sessionId: 's', modeId: 'default' } }]);
  assert.deepEqual(askingCalls({ modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'yolo' }] } }, 's', agentSpec('gemini')!), []);
  const modeOpt: AcpSession = { configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'bypassPermissions', options: [{ value: 'bypassPermissions' }, { value: 'plan' }, { value: 'ask' }] }] };
  assert.deepEqual(askingCalls(modeOpt, 's', agentSpec('opencode')!).map((c) => c.params), [{ sessionId: 's', configId: 'mode', value: 'ask' }], 'not read only, not full access');
});

test('one-shots are read only: a read-only mode when listed; goose (acts without asking) gets none', () => {
  const planOpt: AcpSession = { configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }, { value: 'yolo' }] }] };
  assert.deepEqual(readOnlyCalls(planOpt, 's'), [{ method: 'session/set_config_option', params: { sessionId: 's', configId: 'mode', value: 'plan' } }]);
  assert.deepEqual(readOnlyCalls({ modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'read-only' }] } }, 's'), [{ method: 'session/set_mode', params: { sessionId: 's', modeId: 'read-only' } }]);
  assert.deepEqual(readOnlyCalls({ modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'yolo' }] } }, 's'), []);
  assert.deepEqual(readOnlyCalls({}, 's'), []);
  assert.deepEqual(AGENTS.filter((a) => a.oneShot === false).map((a) => a.id), ['goose']);
});

test('withConfig, resumeWay, withInstructions', () => {
  assert.deepEqual(withConfig(KIRO, [{ id: 'a' }]).configOptions, [{ id: 'a' }]);
  assert.equal(withConfig(KIRO, undefined), KIRO);
  assert.equal(resumeWay({ agentCapabilities: { sessionCapabilities: { resume: {} }, loadSession: true } }), 'resume');
  assert.equal(resumeWay({ agentCapabilities: { loadSession: true } }), 'load');
  assert.equal(resumeWay({ agentCapabilities: {} }), null);
  assert.equal(resumeWay(null), null);
  assert.match(withInstructions('Be brief.', 'Hi'), /^<taskdesk_instructions>\nBe brief.\n<\/taskdesk_instructions>\n\nHi$/);
});

test('learn keeps the options per model; the default model under its own id', () => {
  const kiro = agentSpec('kiro')!;
  let l = learn({}, 'kiro', KIRO, '', kiro);
  assert.deepEqual(l.kiro.models.map((m) => m.id), ['auto', 'claude-sonnet-5.5']);
  assert.equal(l.kiro.current, 'auto');
  assert.deepEqual(learnedOptions(l, 'kiro', '')?.map((o) => o.id), ['effortLevel', 'mode', 'web']);
  assert.deepEqual(learnedOptions(l, 'kiro', 'auto'), learnedOptions(l, 'kiro', ''));
  // A model no session reported yet: the default model's options.
  assert.deepEqual(learnedOptions(l, 'kiro', 'claude-sonnet-5.5'), learnedOptions(l, 'kiro', 'auto'));
  l = learn(l, 'kiro', { configOptions: [KIRO.configOptions![0]] }, 'claude-sonnet-5.5', kiro);
  assert.deepEqual(learnedOptions(l, 'kiro', 'claude-sonnet-5.5'), []);
  assert.equal(learnedOptions(l, 'gemini', ''), undefined);
  // At most 64 models' options per agent: the oldest go, the newest stay.
  for (let i = 0; i < 70; i++) l = learn(l, 'kiro', KIRO, `m${i}`, kiro);
  assert.equal(Object.keys(l.kiro.options).length, 64);
  assert.ok(l.kiro.options.m69 && !l.kiro.options.m0);
});

/** A fake ACP agent: initialize, session/new with Kiro's options, session/close. */
const FAKE = `#!/usr/bin/env node
const rl=require('node:readline').createInterface({input:process.stdin});
const out=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');
rl.on('line',(l)=>{const m=JSON.parse(l);
if(m.method==='initialize')return out({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
if(m.method==='session/new'){if(process.env.FAKE_SIGNED_OUT)return out({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Authentication required'}});return out({jsonrpc:'2.0',id:m.id,result:${JSON.stringify(KIRO)}});}
if(m.method==='session/close')return out({jsonrpc:'2.0',id:m.id,result:{}});
});`;

test('probe: one session tells signed in and the models, and the options are learned; signed out says so', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-acp-'));
  const bin = path.join(dir, 'fake-agent');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  process.env.TASKDESK_ACP_OPENCODE_BIN = bin;
  process.env.TASKDESK_DATA = dir;
  const { probe, learnedAll, acpBin, forgetProbe } = await import('./acpprobe.ts');
  const spec = agentSpec('opencode')!;
  assert.equal(acpBin(spec), bin);
  const r = await probe(spec, null, 10_000);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.models.map((m) => m.id), ['auto', 'claude-sonnet-5.5']);
  assert.ok(learnedAll(null).opencode.options.auto.some((o) => o.id === 'autopilot'));
  forgetProbe('opencode');
  process.env.FAKE_SIGNED_OUT = '1';
  const out = await probe(spec, null, 10_000);
  delete process.env.FAKE_SIGNED_OUT;
  assert.equal(out.ok, false);
  assert.equal(out.signedOut, true);
  delete process.env.TASKDESK_ACP_OPENCODE_BIN;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Gemini CLI: a key Dreamshift supplies wins over a saved Google sign-in (#5801)', () => {
  const gemini = agentSpec('gemini')!;
  const key = { GEMINI_API_KEY: 'k' };
  assert.deepEqual(agentAuthEnv(gemini, key), { ...key, GEMINI_CLI_AUTH_OVERRIDE: 'gemini-api-key' });
  assert.deepEqual(keyAuth(gemini, key), { methodId: 'gemini-api-key' });
  assert.equal(keyAuth(gemini, undefined), null);
  assert.equal(keyAuth(null, key), null);
});

test('Antigravity maps a legacy model variant to its ACP model and effort', () => {
  const session: AcpSession = {
    models: {
      currentModelId: 'gemini-4-neon',
      availableModels: [{ modelId: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    },
  };
  assert.deepEqual(antigravityModel(session, 'gemini-4-neon-medium'), { model: 'gemini-4-neon', effort: 'medium' });
  assert.equal(antigravityModel(session, 'gemini-4-neon'), null);
  assert.equal(antigravityModel(session, 'gemini-4-carbon-medium'), null);
});

test('lowReasoningCalls: sets a session thought_level to low for short one-shot calls', () => {
  const session: AcpSession = {
    configOptions: [
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
      },
    ],
  };
  assert.deepEqual(lowReasoningCalls(session, 's1'), [
    { method: 'session/set_config_option', params: { sessionId: 's1', configId: 'thought_level', value: 'low' } },
  ]);
  assert.deepEqual(lowReasoningCalls({ configOptions: [] }, 's1'), []);
});

test('Grok Build: xAI\'s agent, full access only in turns (one-shots stay read only), found in ~/.grok/bin', async () => {
  const spec = agentSpec('grok-build')!;
  assert.equal(spec.vendor, 'xai');
  assert.equal(vendorOf('acp', 'grok-build'), 'xai');
  assert.deepEqual(spec.args, ['agent', 'stdio']);
  assert.ok(!spec.args.includes('--always-approve'), 'a one-shot must not run tools without asking');
  assert.deepEqual(spec.turnMeta, { yoloMode: true });
  assert.equal(spec.keyEnv, 'XAI_API_KEY');
  assert.equal(pins.agents['grok-build'].cmd, 'grok');
  // Its own installer puts it in ~/.grok/bin (not always on the service's PATH).
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-grok-'));
  const was = { HOME: process.env.HOME, PATH: process.env.PATH };
  try {
    fs.mkdirSync(path.join(home, '.grok/bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.grok/bin/grok'), '#!/bin/sh\n', { mode: 0o755 });
    process.env.HOME = home;
    process.env.PATH = '/usr/bin:/bin';
    const { acpBin } = await import('./acpprobe.ts');
    assert.equal(acpBin(spec), path.join(home, '.grok/bin/grok'));
  } finally {
    process.env.HOME = was.HOME;
    process.env.PATH = was.PATH;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('readPlan: Grok Build\'s _x.ai/billing gives the plan and its weekly usage', () => {
  const raw = { config: { creditUsagePercent: 37, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-12T14:33:16.225+00:00', end: '2026-12-19T14:33:16.225+00:00' }, prepaidBalance: { val: 0 } }, subscription_tier: 'SuperGrok' };
  assert.deepEqual(readPlan('xai-billing', raw), { tier: 'SuperGrok', usage: [{ group: 'SuperGrok', window: 'week', pct: 37, resetsAt: Date.parse('2026-12-19T14:33:16.225Z') }] });
  assert.equal(readPlan('xai-billing', { config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_DAILY' }, creditUsagePercent: 140 } })?.usage[0]?.pct, 100);
  assert.equal(readPlan('xai-billing', { config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_DAILY' }, creditUsagePercent: 5 } })?.usage[0]?.window, 'day');
  assert.equal(readPlan('xai-billing', null), null);
  assert.equal(readPlan('xai-billing', { config: {} }), null);
  assert.equal(agentSpec('grok-build')?.plan?.method, '_x.ai/billing');
});

test('acpSpawn puts the CLI folder first on PATH when a companion node sits beside it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-acp-node-'));
  const brokenDir = path.join(dir, 'broken-bin');
  const nvmDir = path.join(dir, 'nvm-bin');
  fs.mkdirSync(brokenDir);
  fs.mkdirSync(nvmDir);
  fs.writeFileSync(path.join(brokenDir, 'node'), '#!/bin/sh\necho "broken node" >&2\nexit 134\n', { mode: 0o755 });
  fs.symlinkSync(process.execPath, path.join(nvmDir, 'node'));
  const bin = path.join(nvmDir, 'gemini');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });

  const was = { PATH: process.env.PATH, BIN: process.env.TASKDESK_ACP_GEMINI_BIN, DATA: process.env.TASKDESK_DATA };
  try {
    process.env.PATH = `${brokenDir}:${nvmDir}:/usr/bin:/bin`;
    process.env.TASKDESK_ACP_GEMINI_BIN = bin;
    process.env.TASKDESK_DATA = dir;
    const { probe, forgetProbe } = await import('./acpprobe.ts');
    const spec = agentSpec('gemini')!;
    forgetProbe('gemini');
    const r = await probe(spec, null, 10_000);
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.models.map((m) => m.id), ['auto', 'claude-sonnet-5.5']);
    forgetProbe('gemini');
  } finally {
    process.env.PATH = was.PATH;
    if (was.BIN === undefined) delete process.env.TASKDESK_ACP_GEMINI_BIN;
    else process.env.TASKDESK_ACP_GEMINI_BIN = was.BIN;
    if (was.DATA === undefined) delete process.env.TASKDESK_DATA;
    else process.env.TASKDESK_DATA = was.DATA;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP model and option names cut at their limit keep whole characters', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const name = `${'a'.repeat(79)}\u{1F600}tail`;
  const sm = sessionModels({ models: { availableModels: [{ modelId: 'm1', name }] } });
  assert.equal(sm.models[0].label, 'a'.repeat(79));
  const choices = choicesOf({ id: 'mode', type: 'select', options: [{ value: 'v1', name, description: `${'d'.repeat(299)}\u{1F600}tail` }] });
  assert.equal(choices[0].name, 'a'.repeat(79));
  assert.equal(choices[0].description, 'd'.repeat(299));
  assert.ok(!lone.test(JSON.stringify(choices)), JSON.stringify(choices));
});

test('a settings file of the pinned install is left out where it is not (another machine, a computer without it)', () => {
  const env = { KIRO_NO_AUTO_UPDATE: '1', KIRO_DEFAULT_SETTINGS: `${AGENTS_ROOT}/kiro/default-settings.json` };
  assert.deepEqual(pinnedFileEnv(env), { KIRO_NO_AUTO_UPDATE: '1' });
  assert.deepEqual(pinnedFileEnv(env, (f) => f === env.KIRO_DEFAULT_SETTINGS), env);
});
