// The one connector catalog and its connect flow (docs/connectors-catalog.md):
//   GET  /api/connectors/catalog?q=&source=&kind=&category=&cursor=   the catalog page (connectorcatalog.ts); the
//        person's own (our setups and the team's entries from their kit, `connected` from their connectors), an agent
//        may read it. { total, facets: {source, kind, category}, entries, next, indexing, warning? }
//   POST /api/connectors/connect  { id, account?, email?, vars?, keys?, clientId?, clientSecret?, level?, app?, redirect? }
//        → 200 { name, next: "done" } | { name, next: "signin", url?, loopback?, callbackScheme?, device?, command?, error? }
//        → 400 { error, plan: {name, kind, keys, vars, accounts, missing}, missing: {keys, vars, clientId?, account?} } when something is missing
//          (account: the service is connected already as these names; another account needs a name of its own)
//        The person only, never an agent (403). Keys and the client secret go into the vault on the kit's stdin, one by
//        one, never into argv, a log or an answer; vars and the client id go to `taskdesk add` (`--var`, `--client-id`).
//        A connector that signs in starts its sign-in the same way POST /api/logins/login does (startSignin).
//   GET  /api/connectors/prompt?id=&name=&failed=   { prompt }: the brief of the task that connects one service
//        (connectprompt.ts). `id`: any id the catalog shows (a setup, the person's team entry, a GitHub or registry
//        entry; a registry name a setup replaces is the setup) or a pick's id (GET /api/logins `catalog`). `name`: a
//        connector of it that is there already (a retry after a failed sign-in, slack-2): the brief finishes that one.
//        Read only, an agent may read it.
// Team manifests of the server: /etc/taskdesk/connectors.d/*.json on a server (readable by every person's Linux user;
// the data folder is not), <data>/connectors.d/*.json on a computer for one person (TASKDESK_TEAM_CONNECTORS_DIR
// overrides both), written by an admin on the file system (no route writes there); the kit reads them through that env name.
// Single-user Dreamshift runs this install's kit as the service's own user (the person); there a connector that
// signs in answers the kit command that signs it in (`command`), for a terminal of the app.
import type http from 'node:http';
import path from 'node:path';
import type { Router } from './router.ts';
import { DEMO, DEMO_CONNECTIONS, json, readBody, route } from './router.ts';
import { byAgent, type Ctx } from '../ctx.ts';
import { actingPerson } from '../authz.ts';
import { isMultiplayer, type Person } from '../people.ts';
import { DATA_DIR } from '../store.ts';
import { isServer } from '../mode.ts';
import { GATEWAY_KEY, KEY_NAME, KitError, addInput, gatewayStatus, kitJson, kitText, type KitPerson } from '../kit.ts';
import { connectorIndex, type Manifest } from '../connectorindex.ts';
import { githubList, type GithubEntry } from '../connectorgithub.ts';
import { popularityData, type PopularityLookup } from '../connectorpopularity.ts';
import { catalogPage, catalogRows, wanted, type Catalog, type KitEntry, type MyConnector } from '../connectorcatalog.ts';
import { findPick, howOf, type Pick } from '../connectorpicks.ts';
import { connectPrompt } from '../connectprompt.ts';
import { NEW_CONNECTOR_NAME } from '../kit.ts';
import { forgetPersonServers } from '../mcp.ts';
import { lastLogins, needsYou, onlyWorking, refreshLogins } from '../logins.ts';
import { startSignin } from './logins.ts';
import { setKitAsk } from '../vault.ts';
import { hasDevice } from '../pwstore.ts';
import { NO_DEVICE, sealConnector } from '../connseal.ts';
import { kitCommandLine } from '../kitcmd.ts';
import { spellLetters } from '../../kit/lib/letters.mjs';
import { clip } from '../../web/imagerefs.ts';

/** Where the server's own team manifests are (admins write them; every person's kit reads them, so on a server not in
 *  the data folder, which a person's Linux user cannot read). */
export const teamDir = () => process.env.TASKDESK_TEAM_CONNECTORS_DIR?.trim() || (isServer() ? SERVER_TEAM_DIR : path.join(DATA_DIR, 'connectors.d'));
export const SERVER_TEAM_DIR = '/etc/taskdesk/connectors.d';
const kitEnv = () => ({ TASKDESK_TEAM_CONNECTORS_DIR: teamDir() });
const SLOW = 120_000;
/** Sign-in kinds: after adding, the connector waits for the person's sign-in. */
const SIGNIN = new Set(['oauth', 'oauth-app', 'cimd', 'account']);

type Who = { key: string; kit: KitPerson | null; person: Person | null };
/** Whose catalog: the person (multiplayer; an agent of theirs too), or this install's own user (single-user). */
function whoOf(ctx: Ctx): Who | null {
  if (!isMultiplayer()) return { key: '', kit: null, person: null };
  const p = actingPerson(ctx);
  return p ? { key: p.id, kit: p, person: p } : null;
}

// --- The kit's part, per person, for a minute -----------------------------------------------------------------

type Inputs = { at: number; kit: KitEntry[]; mine: MyConnector[]; warning?: string; rows?: { version: string; catalog: Catalog } };
const CACHE_MS = 60_000;
const inputs = new Map<string, Promise<Inputs>>();

const objects = (v: unknown, key: string): Record<string, unknown>[] => {
  const l = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return Array.isArray(l) ? l.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
};

async function readInputs(w: Who): Promise<Inputs> {
  const [cat, list] = await Promise.allSettled([kitJson(w.kit, ['catalog'], { env: kitEnv(), timeoutMs: SLOW }), kitJson(w.kit, ['list'])]);
  const kit = cat.status === 'fulfilled' ? (objects(cat.value, 'entries').filter((e) => typeof e.id === 'string') as KitEntry[]) : [];
  const mine =
    list.status === 'fulfilled'
      ? objects(list.value, 'connectors')
          .filter((c) => typeof c.name === 'string')
          .map((c) => ({ name: c.name as string, ...(typeof c.registryName === 'string' ? { registryName: c.registryName } : {}), ...(typeof c.url === 'string' ? { url: c.url } : {}) }))
      : [];
  const warning = cat.status === 'rejected' ? `Dreamshift's setups and the team's connectors could not be read: ${(cat.reason as Error).message}` : undefined;
  return { at: Date.now(), kit, mine, ...(warning ? { warning } : {}) };
}

function inputsOf(w: Who): Promise<Inputs> {
  const have = inputs.get(w.key);
  if (have) return have;
  const run = readInputs(w);
  inputs.set(w.key, run);
  // Kept for a minute (a failed read only until it is done, so the next request tries again).
  void run.then(
    (r) => setTimeout(() => inputs.get(w.key) === run && inputs.delete(w.key), r.warning ? 0 : CACHE_MS).unref(),
    () => inputs.delete(w.key),
  );
  return run;
}
/** The person's connectors changed: the catalog reads their kit again. */
export const forgetCatalog = (key: string) => void inputs.delete(key);

// --- Demo (TASKDESK_DEMO=1): made-up entries, in the shape of the real ones ---------------------------------------

const ex = (name: string) => `https://github.com/example/${name}`;
const demoKit: KitEntry[] = [
  { id: 'google', title: 'Google Workspace', about: 'Gmail, Calendar, Drive, Docs and Sheets', publisher: { name: 'dreamshift', domain: 'dreamshift.dev' }, icon: 'google.svg', category: 'work', registryName: 'dev.dreamshift/google', serviceDomain: 'google.com', repository: ex('google-workspace-mcp'), server: { transport: 'stdio', package: { type: 'pypi', name: 'workspace-mcp', version: '2.7.0' } }, auth: { kind: 'account', provider: 'google' }, accounts: true, setup: { why: 'account' }, source: 'dreamshift' },
  { id: 'slack', title: 'Slack', about: 'Read, search and post messages as you', publisher: { name: 'dreamshift', domain: 'dreamshift.dev' }, icon: 'slack.svg', category: 'work', registryName: 'dev.dreamshift/slack', serviceDomain: 'slack.com', server: { transport: 'stdio', package: { type: 'npm', name: 'slack-mcp-server', version: '1.3.0' } }, auth: { kind: 'key', keys: [{ name: 'SLACK_USER_TOKEN', label: 'User OAuth Token (xoxp-…)', url: 'https://api.slack.com/apps' }] }, setup: { why: 'key-guide' }, source: 'dreamshift' },
  { id: 'github', title: 'GitHub', about: 'Repositories, issues and pull requests', publisher: { name: 'dreamshift', domain: 'dreamshift.dev' }, icon: 'github.svg', category: 'code', registryName: 'dev.dreamshift/github', serviceDomain: 'github.com', server: { transport: 'http', url: 'https://api.githubcopilot.com/mcp' }, auth: { kind: 'account', provider: 'github' }, setup: { why: 'account' }, source: 'dreamshift' },
  { id: 'crm', title: 'Example CRM', about: 'The team’s customer records', publisher: { name: 'example', domain: 'example.com' }, category: 'sales', registryName: 'com.example/crm', websiteUrl: 'https://crm.example.com', server: { transport: 'http', url: 'https://crm.example.com/mcp' }, auth: { kind: 'key', keys: [{ name: 'EXAMPLE_CRM_KEY', label: 'API key' }] }, source: 'team' },
].map((e) => ({ ...e, connected: DEMO_CONNECTIONS.includes(e.id) ? [e.id] : [] }));
const demoRegistry: Manifest[] = [
  { id: 'notion', title: 'Notion', about: 'Pages and databases', publisher: { name: 'notion', domain: 'notion.com' }, icon: 'notion.svg', category: 'work', registryName: 'com.notion/mcp', server: { transport: 'http', url: 'https://mcp.notion.com/mcp' }, auth: { kind: 'oauth' }, source: 'registry' },
  { id: 'linear', title: 'Linear', about: 'Issues, projects and cycles', publisher: { name: 'linear', domain: 'linear.app' }, icon: 'linear.svg', category: 'tasks', registryName: 'app.linear/linear', server: { transport: 'http', url: 'https://mcp.linear.app/mcp' }, auth: { kind: 'oauth' }, source: 'registry' },
  { id: 'weather', title: 'Weather', about: 'Forecasts for any place', publisher: { name: 'example' }, category: 'data', registryName: 'io.github.example/weather', repository: ex('weather-mcp'), server: { transport: 'stdio', package: { type: 'npm', name: '@example/weather-mcp', version: '1.0.0' } }, auth: { kind: 'none' }, source: 'registry' },
];
const demoGithub: GithubEntry[] = [
  { name: 'com.notion/mcp', displayName: 'Notion', stars: 3900, org: true, urls: ['https://mcp.notion.com/mcp'], packages: [] },
  { name: 'io.github.example/google-workspace-mcp', stars: 3600, org: false, repo: 'example/google-workspace-mcp', urls: [], packages: [] },
];
const demoPop: PopularityLookup = {
  rank: (d) => ({ 'google.com': 1, 'github.com': 30, 'slack.com': 290, 'notion.com': 1289, 'linear.app': 7415 })[d] ?? null,
  downloads: (k) => ({ 'pypi:workspace-mcp': 297_000, 'npm:slack-mcp-server': 286_000 })[k] ?? null,
  stars: () => null,
};
let demoCatalog: Catalog | null = null;

// --- Connect -----------------------------------------------------------------------------------------------------

const PRINTABLE_BAD = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const EMAIL = /^[^\s@]{1,100}@[^\s@]{1,100}\.[^\s@]{1,50}$/;
const VAR_NAME = /^[A-Z][A-Z0-9_]{0,99}$/;
const LEVELS = new Set(['free', 'approval', 'never']);

class Bad extends Error {}

/** A JSON object of NAME → text, or nothing. */
function nameMap(v: unknown, what: string): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Bad(`${what} must be an object of names and values.`);
  const out: Record<string, string> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > 20) throw new Bad(`Too many ${what}.`);
  for (const [k, val] of entries) {
    if (typeof val !== 'string') throw new Bad(`${k}: the value must be text.`);
    out[k] = val;
  }
  return out;
}

/** A key's value, checked like setKey (kit.ts): not empty, at most 64 KB, no NUL. Never in an error message. */
function checkKeyValue(name: string, value: string) {
  if (!KEY_NAME.test(name)) throw new Bad('A key name has upper-case letters, digits and underscores only.');
  if (name === GATEWAY_KEY) throw new Bad(`${GATEWAY_KEY} is your gateway key; Connect never changes it.`);
  if (!value.trim()) throw new Bad(`${name} is empty.`);
  if (value.length > 64 * 1024 || value.includes('\0')) throw new Bad(`${name} is not a key.`);
}

/** `accounts`: every connector of the same service (the kit's madeFrom: recipe, registry entry or address). */
type Plan = { name: string; kind: string; keys: string[]; vars: string[]; accounts: string[]; missing: { keys: string[]; vars: string[] } };
const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
function planOf(j: unknown): Plan {
  const o = (j && typeof j === 'object' ? j : {}) as Record<string, unknown>;
  const m = (o.missing && typeof o.missing === 'object' ? o.missing : {}) as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name : '';
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(name)) throw new KitError('taskdesk did not say which connector it would add.', null);
  return { name, kind: typeof o.kind === 'string' ? o.kind : 'none', keys: names(o.keys), vars: names(o.vars), accounts: names(o.accounts), missing: { keys: names(m.keys), vars: names(m.vars) } };
}

/** The vault name of an OAuth app's client secret for a connector (`--client-secret-key`). */
export function clientSecretKey(connector: string): string {
  const base = connector.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return `${/^[A-Z]/.test(base) ? '' : 'MCP_'}${base}_CLIENT_SECRET`.slice(0, 100);
}

/** A typed account name as the kit takes it: accents off ("Büro" → buro), letters like đ and ł spelled out, lower case,
 *  other characters as dashes (empty stays empty, refused below). */
export const accountName = (s: string) =>
  spellLetters(s.trim().normalize('NFKD').replace(/\p{M}/gu, ''))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || s;
/** The kit's suffix of a second account's own keys (kit/lib/connectors.mjs: `--account acme` → LINEAR_API_KEY_ACME). */
const accountSuffix = (account: string) => `_${account.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
/** A key name the form sent (the service's, LINEAR_API_KEY) as the connector's own: the account's when only that is in the plan. */
export function accountKey(name: string, planKeys: string[], account?: string): string {
  if (!account || planKeys.includes(name)) return name;
  const own = `${name}${accountSuffix(account)}`;
  return planKeys.includes(own) ? own : name;
}
/** The other way: a second account's own key by the service's name, as the form knows it. */
export function serviceKey(name: string, account?: string): string {
  const sfx = account ? accountSuffix(account) : '';
  return sfx && name.endsWith(sfx) && name.length > sfx.length ? name.slice(0, -sfx.length) : name;
}

/** What `taskdesk add` gets for a catalog id: a registry entry's name, an https address, or the manifest id. */
function addTarget(id: string): string | null {
  if (connectorIndex().get(id)) return id;
  return addInput(id);
}

async function connect(ctx: Ctx, req: http.IncomingMessage, w: Who, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id || id.length > 500) throw new Bad('Which connector? `id` is missing.');
  // The name of another account, as every app's form sends it ("Work Team" → work-team, web/connectorBrowse.ts accountName).
  const account = body.account === undefined || body.account === null || body.account === '' ? undefined : accountName(String(body.account).slice(0, 200));
  if (account !== undefined && !ACCOUNT.test(account)) throw new Bad('An account name has lower-case letters, digits and dashes (up to 40).');
  const email = body.email === undefined || body.email === null || body.email === '' ? undefined : String(body.email);
  if (email !== undefined && !EMAIL.test(email)) throw new Bad('That is not an email address.');
  const vars = nameMap(body.vars, 'values');
  for (const [k, v] of Object.entries(vars)) {
    if (!VAR_NAME.test(k)) throw new Bad(`${k.slice(0, 100)} is not a value name.`);
    if (v.length > 500 || PRINTABLE_BAD.test(v)) throw new Bad(`${k}: at most 500 printable characters.`);
  }
  const keys = nameMap(body.keys, 'keys');
  for (const [k, v] of Object.entries(keys)) checkKeyValue(k, v);
  const clientId = typeof body.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined;
  if (clientId !== undefined && (clientId.length > 500 || PRINTABLE_BAD.test(clientId) || /\s/.test(clientId))) throw new Bad('That is not a client id.');
  const clientSecret = typeof body.clientSecret === 'string' && body.clientSecret ? body.clientSecret : undefined;
  if (clientSecret !== undefined && (!clientSecret.trim() || clientSecret.length > 64 * 1024 || clientSecret.includes('\0'))) throw new Bad('That is not a client secret.');
  const level = body.level === undefined || body.level === null || body.level === '' ? undefined : String(body.level);
  if (level !== undefined && !LEVELS.has(level)) throw new Bad('A level is free, approval or never.');
  // "Asks you" seals the sign-in to the person's devices (connseal.ts): only on a shared server, and not without one.
  if (level === 'approval' && !w.person) throw new Bad('“Asks you” needs Dreamshift on a shared server.');
  if (level === 'approval' && w.person && !hasDevice(w.person.id)) return { status: 400, body: { error: NO_DEVICE, devices: true } };

  if (DEMO) return { status: 200, body: { name: id.replace(/^.*\//, ''), next: 'done' } };

  const target = addTarget(id);
  if (!target) throw new Bad('Pick a connector of the catalog, or give an https address of an MCP server.');
  const who = [...(account ? ['--account', account] : []), ...(email ? ['--email', email] : [])];
  const plan = planOf(await kitJson(w.kit, ['add', target, ...who, '--plan'], { env: kitEnv(), timeoutMs: SLOW }));
  // One rule for every connector (catalog entry or pasted address): never over a connector that works, and another
  // account of a connected service needs a name of its own. Without one, the 400's `missing.account` names the
  // accounts it has, so every app's form asks for the name (web, iPhone, Android alike). A connector of exactly this
  // name that waits for the person is finished instead (its sign-in or key).
  const needs = await needsOf(w);
  const working = plan.accounts.filter((n) => !needs.has(n));
  if (account && working.includes(plan.name)) throw new Bad(`You have an account named “${account}” of it already (${plan.name}): pick another name.`);
  if (!account && (working.includes(plan.name) || (plan.accounts.length > 0 && !plan.accounts.includes(plan.name)))) {
    return { status: 400, body: { error: `It is connected already as ${plan.accounts.join(', ')}. To add another account, give it a short name of its own.`, plan, missing: { keys: [], vars: [], account: plan.accounts } } };
  }
  // A second account's keys carry its name (LINEAR_API_KEY_ACME): the form names the service's keys, Connect stores
  // each as the account's own.
  for (const k of Object.keys(keys)) {
    const own = accountKey(k, plan.keys, account);
    if (own === k) continue;
    keys[own] = keys[k];
    delete keys[k];
  }
  // Only the keys and values this connector has: Connect never stores a key under another name.
  for (const k of Object.keys(keys)) if (!plan.keys.includes(k)) throw new Bad(`${k} is not a key of ${plan.name}.`);
  for (const k of Object.keys(vars)) if (!plan.vars.includes(k)) throw new Bad(`${k} is not a value of ${plan.name}.`);
  const missing = {
    keys: plan.missing.keys.filter((k) => !keys[k]),
    vars: plan.missing.vars.filter((v) => !vars[v]),
    ...(plan.kind === 'oauth-app' && !clientId ? { clientId: true } : {}),
  };
  if (missing.keys.length || missing.vars.length || missing.clientId) {
    const what = [...missing.keys, ...missing.vars, ...(missing.clientId ? ['the client id'] : [])].join(', ');
    // The form marks its fields by the service's key names (LINEAR_API_KEY), also for a second account's own keys.
    return { status: 400, body: { error: `${plan.name} needs ${what}.`, plan, missing: { ...missing, keys: missing.keys.map((k) => serviceKey(k, account)) } } };
  }

  // The keys into the vault, one by one, on stdin (never argv: command lines are readable by every user).
  for (const [k, v] of Object.entries(keys)) await kitText(w.kit, ['secret', 'set', k, '--stdin'], { stdin: v.trim() });
  const secretName = clientSecret ? clientSecretKey(plan.name) : undefined;
  if (clientSecret && secretName) await kitText(w.kit, ['secret', 'set', secretName, '--stdin'], { stdin: clientSecret.trim() });
  const added = (await kitJson(
    w.kit,
    [
      'add',
      target,
      ...who,
      ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}=${v}`]),
      ...(clientId ? ['--client-id', clientId] : []),
      ...(secretName ? ['--client-secret-key', secretName] : []),
    ],
    { env: kitEnv(), timeoutMs: SLOW },
  )) as Record<string, unknown>;
  const name = typeof added?.name === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(added.name) ? added.name : plan.name;
  const kind = typeof added?.kind === 'string' ? added.kind : plan.kind;
  if (level && level !== 'free') {
    await kitText(w.kit, ['level', name, level]);
    if (w.person) {
      setKitAsk(w.person.id, name, level === 'approval');
      if (level === 'approval') await sealConnector(w.person, name).catch((e) => console.log(`[connseal] ${w.person!.id}: ${name} not sealed: ${(e as Error).message}`));
    }
  }
  await kitText(w.kit, ['apply']).catch(() => '');
  forgetCatalog(w.key);
  if (w.person) forgetPersonServers(w.person.id);
  if (!SIGNIN.has(kind)) return { status: 200, body: { name, next: 'done' } };

  // A connector that signs in: the sign-in now, unless it is signed in already (connected again).
  if (!w.person) return { status: 200, body: { name, next: 'signin', command: kitCommandLine(`login ${name}`) } };
  const p = w.person;
  const status = await gatewayStatus(p).catch(() => null);
  if (status?.connectors.find((c) => c.name === name)?.signedIn) return { status: 200, body: { name, next: 'done' } };
  const row = (await refreshLogins(p, { notify: false }).catch(() => null))?.connectors.find((c) => c.name === name);
  // A Microsoft account signs in with a code (POST /api/logins/device), GitHub with its own device sign-in.
  if (row?.codeLogin) return { status: 200, body: { name, next: 'signin', device: 'microsoft' } };
  const provider = (await inputsOf(w).catch(() => null))?.kit.find((e) => e.id === id)?.auth?.provider;
  if (provider === 'github') return { status: 200, body: { name, next: 'signin', device: 'github' } };
  const s = await startSignin(ctx, req, p, { name, ...(body.app === true ? { app: true } : {}), ...(typeof body.redirect === 'string' ? { redirect: body.redirect } : {}) });
  // Added either way: a sign-in that cannot start says why, and the row's "Sign in" starts it later.
  if (s.status !== 200) return { status: 200, body: { name, next: 'signin', error: String(s.body.error ?? 'The sign-in could not start.') } };
  return { status: 200, body: { name, next: 'signin', ...s.body } };
}

// --- Routes ------------------------------------------------------------------------------------------------------

/** The person's catalog rows (built again when the index, GitHub's list or the popularity data changed). */
async function catalogOf(w: Who): Promise<{ catalog: Catalog; indexing: boolean; warning?: string }> {
  if (DEMO) {
    demoCatalog ??= catalogRows({ kit: demoKit, registry: demoRegistry, github: demoGithub, pop: demoPop });
    return { catalog: demoCatalog, indexing: false };
  }
  const index = connectorIndex();
  const gh = githubList();
  const pop = popularityData();
  // Never waits for the registries: the first fetch runs in the background (`indexing` until it is there).
  index.ensure();
  gh.ensure();
  await Promise.all([index.load(), gh.load(), pop.load()]);
  const inp = await inputsOf(w);
  const version = `${index.version}.${gh.version}.${pop.version}`;
  if (!inp.rows || inp.rows.version !== version) {
    inp.rows = { version, catalog: catalogRows({ kit: inp.kit, registry: index.entries(), mine: inp.mine, github: gh.entries(), pop }) };
    // Downloads and stars of what the default page shows, in the background (once a day each).
    pop.ensure(wanted(inp.rows.catalog));
  }
  return { catalog: inp.rows.catalog, indexing: index.indexing(), ...(inp.warning ? { warning: inp.warning } : {}) };
}

/** The person's connectors that need them (logins.ts needsYou), from the last read; none when it cannot be read. */
async function needsOf(w: Who): Promise<Set<string>> {
  if (!w.person) return new Set();
  const l = lastLogins(w.person.id) ?? (await refreshLogins(w.person, { notify: false }).catch(() => null));
  return l ? needsYou(l) : new Set();
}

/** The service an id of the catalog (or a pick's id) stands for, as the connect brief takes it. */
/** The person's working connectors of a catalog entry (not those that need them: a retry may finish those). */
async function workingOf(w: Who, id: string): Promise<string[]> {
  if (!id || id.length > 500) return [];
  const row = (await catalogOf(w).catch(() => null))?.catalog.find(id);
  if (!row?.e.connected.length) return [];
  const needs = await needsOf(w);
  return row.e.connected.filter((n) => !needs.has(n));
}

async function pickOf(w: Who, id: string): Promise<Pick | null> {
  if (!id || id.length > 300) return null;
  const row = (await catalogOf(w)).catalog.find(id);
  if (row) {
    const e = row.e;
    return { id: e.name, title: e.title, about: e.about, how: howOf({ auth: e.auth } as Manifest), add: e.id };
  }
  return findPick(id);
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'connectors' || parts.length !== 3 || !['catalog', 'connect', 'prompt'].includes(parts[2])) return false;
    const w = whoOf(ctx);
    if (!w) return json(res, 403, { error: 'Forbidden' });
    if (parts[2] === 'prompt') {
      if (method !== 'GET') return false;
      const sp = url.searchParams;
      const name = sp.get('name')?.trim() || undefined;
      if (name && !NEW_CONNECTOR_NAME.test(name)) return json(res, 400, { error: 'A connector name is lower-case letters, digits and dashes.' });
      const e = await pickOf(w, sp.get('id')?.trim() ?? '');
      if (!e) return json(res, 404, { error: 'No such service.' });
      const failed = sp.get('failed') ? clip(sp.get('failed')!, 500) || undefined : undefined;
      // Connected already: the brief adds another account under a name of its own, never over one that works.
      const others = name ? [] : await workingOf(w, sp.get('id')?.trim() ?? '');
      // Another service's connector has the plain name: the new one gets the name the kit gives it (linear-2), as with Connect.
      const taken = !DEMO && !name && !others.length && (await inputsOf(w)).mine.some((c) => c.name === e.id);
      let free: string | undefined;
      if (taken) {
        try {
          free = planOf(await kitJson(w.kit, ['add', e.add, '--plan'], { env: kitEnv(), timeoutMs: SLOW })).name;
        } catch (err) {
          return json(res, err instanceof KitError && err.code === null ? 400 : 502, { error: err instanceof Error ? err.message : String(err) });
        }
      }
      res.setHeader('cache-control', 'no-store');
      return json(res, 200, { prompt: connectPrompt(e, { shared: isMultiplayer(), computer: !isMultiplayer() && !isServer(), failed, name, others, free }) });
    }
    if (parts[2] === 'catalog') {
      if (method !== 'GET') return false;
      const sp = url.searchParams;
      const query = { q: sp.get('q') ?? '', source: sp.get('source') ?? '', kind: sp.get('kind') ?? '', category: sp.get('category') ?? '', cursor: sp.get('cursor') ?? '' };
      const c = await catalogOf(w);
      const page = catalogPage(c.catalog, query, c.indexing);
      const needs = await needsOf(w);
      res.setHeader('cache-control', 'no-store');
      return json(res, 200, { ...page, entries: onlyWorking(page.entries, needs), ...(c.warning ? { warning: c.warning } : {}) });
    }
    if (method !== 'POST') return false;
    // Adding a connector and storing its keys is the person's own click: an agent uses `taskdesk add` in its shell.
    if (byAgent(ctx)) return json(res, 403, { error: 'Only the person connects a service here, in Settings › Connectors.' });
    try {
      const r = await connect(ctx, req, w, await readBody(req, 1024 * 1024));
      return json(res, r.status, r.body);
    } catch (e) {
      if (e instanceof Bad) return json(res, 400, { error: e.message });
      return json(res, e instanceof KitError && e.code === null ? 400 : 502, { error: e instanceof Error ? e.message : String(e) });
    }
  });
}
