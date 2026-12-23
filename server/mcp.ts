// Connectors (MCP servers) per folder. Every Claude session starts its own copy of every local (stdio) server, so
// a rule "this folder gets only these servers" saves memory in sessions that never use the others.
// The server definitions come from ~/.claude.json: read only, taskdesk owns that file. A folder's .mcp.json servers
// count once approved, in ~/.claude.json or in Claude Code's settings files (mcpjsonApproval).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { cleanMcp, getSettings, type McpRule, type McpSettings } from './settings.ts';
import { isMultiplayer, type Person } from './people.ts';
import { DATA_DIR } from './store.ts';
import { kitHome, listConnectors, type KitPerson } from './kit.ts';
import { kitBin } from './kitcmd.ts';
import { isInside } from './safefile.ts';

const CLAUDE_JSON = path.join(os.homedir(), '.claude.json');
const USER_SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');

type McpjsonApproval = { enabledMcpjsonServers?: string[]; disabledMcpjsonServers?: string[]; enableAllProjectMcpServers?: boolean };
type ProjectEntry = McpjsonApproval & { mcpServers?: Record<string, McpServerConfig>; hasTrustDialogAccepted?: boolean };
type ClaudeJson = {
  mcpServers?: Record<string, McpServerConfig>;
  projects?: Record<string, ProjectEntry>;
};

function readClaudeJson(): ClaudeJson {
  try {
    return JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8')) as ClaudeJson;
  } catch {
    return {};
  }
}

/** The connectors Claude Code has for every folder (user scope), by name, with their kind. */
export function userServers(): { name: string; local: boolean }[] {
  // Multiplayer: the service's own connectors are nobody's; each person has theirs in their taskdesk.
  const servers = isMultiplayer() ? {} : (readClaudeJson().mcpServers ?? {});
  return Object.entries(servers)
    .map(([name, s]) => ({ name, local: !s.type || s.type === 'stdio' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const expand = (p: string, home = os.homedir()) => path.resolve(p.trim().replace(/^~(?=$|\/)/, home));

/** The rule for a folder: the one with the longest matching folder; null = the default. `~` is `home`. */
export function ruleFor(cwd: string, rules: McpRule[] = getSettings().mcp.rules, home = os.homedir()): McpRule | null {
  const dir = path.resolve(cwd);
  let best: McpRule | null = null;
  for (const r of rules) {
    if (!r.folder.trim()) continue;
    const f = expand(r.folder, home);
    if (isInside(f, dir) && (!best || f.length > expand(best.folder, home).length)) best = r;
  }
  return best;
}

/** Claude Code's trust rule for a folder's .mcp.json approvals, so a repository cannot approve its own servers:
 *  ~/.claude.json's entry and ~/.claude/settings.json always count, .claude/settings.local.json only when git does not
 *  track it (the person's own file), and the checked-in .claude/settings.json only in a folder the person trusted
 *  (hasTrustDialogAccepted on it or a folder above). A disabled server stays out whichever file says so. */
function mcpjsonApproval(cwd: string, j: ClaudeJson): McpjsonApproval {
  const proj = j.projects?.[cwd] ?? {};
  const out = { enabledMcpjsonServers: [...(proj.enabledMcpjsonServers ?? [])], disabledMcpjsonServers: [...(proj.disabledMcpjsonServers ?? [])], enableAllProjectMcpServers: proj.enableAllProjectMcpServers };
  const shared = path.join(cwd, '.claude', 'settings.json');
  const local = path.join(cwd, '.claude', 'settings.local.json');
  for (const f of [USER_SETTINGS, shared, local]) {
    let s: McpjsonApproval;
    try {
      s = JSON.parse(fs.readFileSync(f, 'utf8')) as McpjsonApproval;
    } catch {
      continue; // no such settings file, or not JSON
    }
    if (Array.isArray(s.disabledMcpjsonServers)) out.disabledMcpjsonServers.push(...s.disabledMcpjsonServers);
    if (f === shared && !trusted(cwd, j)) continue;
    if (f === local && tracked(cwd, f)) continue;
    if (Array.isArray(s.enabledMcpjsonServers)) out.enabledMcpjsonServers.push(...s.enabledMcpjsonServers);
    if (typeof s.enableAllProjectMcpServers === 'boolean') out.enableAllProjectMcpServers = s.enableAllProjectMcpServers;
  }
  return out;
}

/** The person accepted Claude Code's trust dialog for this folder or a folder above it. */
function trusted(cwd: string, j: ClaudeJson): boolean {
  for (let d = cwd; ; d = path.dirname(d)) {
    if (j.projects?.[d]?.hasTrustDialogAccepted === true) return true;
    if (path.dirname(d) === d) return false;
  }
}

/** git tracks the file (it came with the repository). Outside a repository, or when git fails, it is the person's own. */
function tracked(cwd: string, file: string): boolean {
  try {
    execFileSync('git', ['-C', cwd, 'ls-files', '--error-unmatch', '--', file], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Servers that belong to this folder only (local scope in ~/.claude.json, approved .mcp.json): a rule never removes them. */
function folderServers(cwd: string, j: ClaudeJson): Record<string, McpServerConfig> {
  const proj = j.projects?.[cwd] ?? {};
  const approved = mcpjsonApproval(cwd, j);
  const out: Record<string, McpServerConfig> = {};
  // .mcp.json in the folder or above it; the nearest one wins.
  for (let d = cwd; ; d = path.dirname(d)) {
    try {
      const file = JSON.parse(fs.readFileSync(path.join(d, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, McpServerConfig> };
      for (const [name, s] of Object.entries(file.mcpServers ?? {})) {
        const ok = !approved.disabledMcpjsonServers?.includes(name) && (approved.enableAllProjectMcpServers || approved.enabledMcpjsonServers?.includes(name));
        if (ok && !(name in out)) out[name] = s;
      }
    } catch {
      // no .mcp.json here
    }
    if (d === path.dirname(d)) break;
  }
  return { ...out, ...(proj.mcpServers ?? {}) };
}

export type McpPick = {
  /** The rule's folder, or null for the default. */
  rule: string | null;
  /** null: no limit, the session gets everything Claude Code has (as without rules). */
  servers: Record<string, McpServerConfig> | null;
};

/** The connectors a Claude session in this folder gets. */
export function pickServers(cwd: string): McpPick {
  // Multiplayer: never the service's own connectors (a person's session uses personSessionMcp).
  if (isMultiplayer()) return { rule: null, servers: {} };
  const rule = ruleFor(cwd);
  const allowed = rule ? rule.servers : getSettings().mcp.default;
  if (!allowed) return { rule: null, servers: null };
  const j = readClaudeJson();
  const user = j.mcpServers ?? {};
  const servers: Record<string, McpServerConfig> = {};
  for (const name of allowed) if (user[name]) servers[name] = user[name];
  return { rule: rule?.folder ?? null, servers: { ...servers, ...folderServers(path.resolve(cwd), j) } };
}

/** Every connector a Claude session in this folder has without rules: user scope plus the folder's own. */
export function allServers(cwd: string): Record<string, McpServerConfig> {
  if (isMultiplayer()) return {};
  const j = readClaudeJson();
  return { ...(j.mcpServers ?? {}), ...folderServers(path.resolve(cwd), j) };
}

/** Local connectors that keep state per client and so stay one process per session. */
export const PER_SESSION = new Set(['cua-driver']);

/**
 * How a session gets each connector. shared(name, cfg, cwd) turns a connector into the shared one of this service.
 * Remote places: every connector is shared (they run on this Mac). This Mac: local (stdio) connectors are shared, one
 * process for all sessions; HTTP connectors stay in the session (they cost no process).
 * User-scope connectors start in the home folder, so every folder shares them; a folder's own start in that folder.
 */
export function sessionServers<T>(cwd: string, pick: McpPick, remote: boolean, shared: (name: string, cfg: McpServerConfig, cwd: string) => T): Record<string, McpServerConfig | T> {
  const dir = path.resolve(cwd);
  const user = readClaudeJson().mcpServers ?? {};
  const out: Record<string, McpServerConfig | T> = {};
  for (const [name, cfg] of Object.entries(pick.servers ?? allServers(dir))) {
    const local = !cfg.type || cfg.type === 'stdio';
    if (!remote && (!local || PER_SESSION.has(name))) {
      out[name] = cfg;
      continue;
    }
    const userScope = JSON.stringify(user[name]) === JSON.stringify(cfg);
    out[name] = shared(name, cfg, userScope ? os.homedir() : dir);
  }
  return out;
}

// --- Multiplayer: each person's connectors come from their own taskdesk -------------------------------------
//
// A person's Claude session runs as their Linux user and reads their own ~/.claude.json, where their taskdesk
// registers their connectors (local ones as `taskdesk run <name>`, or every one as http to their gateway). When
// Dreamshift names the connectors itself (a folder limit, a fresh scheduled run) it points them at the gateway with
// `taskdesk headers <name> --gateway` as the headersHelper (run as them), which prints the gateway's key for every
// kind of connector. Dreamshift adds no connector of its own there (only its task tools and the server browser). The person's folder rules live in
// <DATA_DIR>/people/<id>/mcp.json; a folder with a limit gets exactly those connectors of the person's gateway.

const rulesFile = (person: string) => path.join(DATA_DIR, 'people', person, 'mcp.json');

/** The person's folder rules (first time: the ones the migration copied into their settings.json). */
export function personRules(person: string): McpSettings {
  try {
    return cleanMcp(JSON.parse(fs.readFileSync(rulesFile(person), 'utf8')));
  } catch {
    // none saved yet
  }
  try {
    const s = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'people', person, 'settings.json'), 'utf8')) as { mcp?: unknown };
    return cleanMcp(s.mcp);
  } catch {
    return { rules: [], default: null };
  }
}

/** A renamed connector keeps its place in every folder rule and in the default (kit rename, routes/connectors.ts). */
export function renameInRules(r: McpSettings, from: string, to: string): McpSettings {
  const swap = (list: string[]) => [...new Set(list.map((n) => (n === from ? to : n)))];
  return { rules: r.rules.map((x) => ({ ...x, servers: swap(x.servers) })), default: r.default === null ? null : swap(r.default) };
}

export function savePersonRules(person: string, v: unknown): McpSettings {
  const clean = cleanMcp(v);
  const file = rulesFile(person);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, file);
  return clean;
}

/** How a person's session reaches one of their connectors: their gateway, the key from their kit (run as them). */
export function gatewayServer(person: Pick<Person, 'id' | 'linuxUser' | 'gateway'>, name: string): McpServerConfig {
  return {
    type: 'http',
    url: `http://127.0.0.1:${person.gateway.port}/u/${encodeURIComponent(person.id)}/mcp/${encodeURIComponent(name)}`,
    // --gateway: the gateway's bearer key also for a connector the person's kit runs itself (stdio in ~/.claude.json),
    // whose own headers would be empty and get a 403 from the gateway.
    // The server's kit itself (the same file the person's ~/.local/bin links lead to), under the command's new name.
    headersHelper: `${kitBin()} headers ${name} --gateway`,
  } as McpServerConfig;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const known = new Map<string, { at: number; names: Promise<string[]> }>();
/** The person's registered connectors, from their kit (cached for a minute; null when the kit cannot be asked). */
export async function personServerNames(person: KitPerson): Promise<string[] | null> {
  const hit = known.get(person.id);
  if (hit && Date.now() - hit.at < 60_000) return hit.names.catch(() => null);
  const names = listConnectors(person, false).then((l) => l.filter((c) => c.state === 'registered').map((c) => c.name));
  known.set(person.id, { at: Date.now(), names });
  return names.catch(() => {
    known.delete(person.id);
    return null;
  });
}
/** Every registered connector of the person's gateway (what their Claude Code reads from ~/.claude.json without a
 *  folder rule), for engines that do not read that file (Codex, Antigravity). */
export async function personAllServers(person: Pick<Person, 'id' | 'linuxUser' | 'gateway'>): Promise<Record<string, McpServerConfig>> {
  const out: Record<string, McpServerConfig> = {};
  for (const name of (await personServerNames(person)) ?? []) if (NAME.test(name)) out[name] = gatewayServer(person, name);
  return out;
}
/** After an add or remove: ask the kit again next time. */
export const forgetPersonServers = (person: string) => void known.delete(person);

export type PersonMcp = {
  pick: McpPick;
  /** Connectors to pass to the session (only with a limit; otherwise the session reads its own ~/.claude.json). */
  servers: Record<string, McpServerConfig>;
  /** strictMcpConfig: true only when a rule limits the folder. */
  strict: boolean;
};

/** The connectors a person's session in this folder gets. */
export async function personSessionMcp(person: Person, cwd: string): Promise<PersonMcp> {
  const s = personRules(person.id);
  const rule = ruleFor(cwd, s.rules, kitHome(person));
  const allowed = rule ? rule.servers : s.default;
  if (!allowed) return { pick: { rule: null, servers: null }, servers: {}, strict: false };
  const have = await personServerNames(person);
  const servers: Record<string, McpServerConfig> = {};
  for (const name of allowed) if (NAME.test(name) && (!have || have.includes(name))) servers[name] = gatewayServer(person, name);
  return { pick: { rule: rule?.folder ?? null, servers }, servers, strict: true };
}

/** A fresh scheduled run that names its connectors (WorkflowJob.connectors): those of the person's gateway only. */
export async function personNamedServers(person: Person, names: string[]): Promise<Record<string, McpServerConfig>> {
  const have = await personServerNames(person);
  const out: Record<string, McpServerConfig> = {};
  for (const name of names) if (NAME.test(name) && (!have || have.includes(name))) out[name] = gatewayServer(person, name);
  return out;
}
