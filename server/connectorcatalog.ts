// The connector catalog as GET /api/connectors/catalog answers it (docs/connectors-catalog.md "The catalog API").
// Pure: the route gathers the inputs.
//   kit       our setups and the team's entries (`taskdesk catalog --json`, the person's own kit), source dreamshift/team
//   registry  the service's index of the official MCP Registry (connectorindex.ts), source registry
//   github    GitHub's MCP Registry (connectorgithub.ts): an official entry GitHub lists too is source github, with
//             its stars, display name and owner avatar; a setup takes the stars of the GitHub entry of its repository,
//             registry name, address or package
//   pop       downloads, stars of other repositories and domain ranks (connectorpopularity.ts)
// Every entry has a `popularity` from 0 to 1 (connectorpopularity.ts), never a bonus for being ours: mostly how much the
// service behind it is used (its domain's reach, counted once, for its most used entry), a little its MCP server's own
// stars and downloads.
//
// Order: without `q` and `source`: connected first, then setups, team and GitHub entries mixed by popularity;
// registry-only entries never (they come with `source=registry`, or with `q` after all others). With `q`: the best
// match first (web/search.ts `score`, the one search rule of every app), registry-only ones after the others, then
// popularity. A registry entry that is the same server as a setup or a team entry (same address or package, or the
// registry name a team file names) is left out, and so are entries Dreamshift cannot run (`unsupported`).
// Facets count the entries that match `q` and the other two filters (a picked source still shows the counts of the
// others); `facets.source` always has dreamshift, team, github and registry. `topRows`: the most popular entries that
// can run here (a setup for another computer, `platforms`, is skipped), for the short lists (connectorpicks.ts).
import { score } from '../web/search.ts';
import { iconPath } from './connectoricons.ts';
import type { Manifest } from './connectorindex.ts';
import { bareUrl, type GithubEntry } from './connectorgithub.ts';
import { runsOn } from '../kit/lib/manifest.mjs';
import { hostOf, oneReachPerDomain, packageKey, popularityOf, rankOf, repoKey, trustedDomain, type Parts, type PopularityLookup } from './connectorpopularity.ts';

export const PAGE_SIZE = 50;
export const SOURCES = ['dreamshift', 'team', 'github', 'registry'] as const;
/** A setup or team entry as the kit lists it (`teamSource`: a team registry entry's address). */
export type KitEntry = Manifest & { connected?: string[]; teamSource?: string };
/** One of the person's connectors (`taskdesk list --json`): its name and where it came from. */
export type MyConnector = { name: string; registryName?: string; url?: string };
export type CatalogQuery = { q?: string; source?: string; kind?: string; category?: string; cursor?: string };
/** Where a connector runs: a remote server (its host), or a program on the computer (its package or command). */
export type Runs = { where: 'remote'; host: string } | { where: 'local'; package: string };
export type CatalogEntry = {
  /** What POST /api/connectors/connect takes: a setup's or team file's id, or the registry name. */
  id: string;
  /** The connector's default name. */
  name: string;
  title: string;
  about: string;
  publisher: { name?: string; domain?: string } | null;
  icon: string | null;
  category: string;
  source: (typeof SOURCES)[number];
  /** The repository's GitHub stars, when known. */
  stars: number | null;
  /** Monthly downloads of its package (npm, PyPI), when known. */
  downloads: number | null;
  /** 0…1: 80 % reach, 20 % usage (connectorpopularity.ts). */
  popularity: number;
  /** GitHub's list: an organization owns the repository; when its last push was. */
  org?: boolean;
  pushedAt?: string;
  runs: Runs | null;
  websiteUrl?: string;
  repository?: string;
  auth: { kind: string; keys: { name: string; label?: string; help?: string; url?: string; shared?: boolean }[]; provider?: string; help?: string; url?: string };
  vars: { name: string; label?: string; help?: string; required?: boolean; default?: string | null }[];
  accounts: boolean;
  tools: number | null;
  /** The person's connectors of it that work (the catalog route leaves out those that need the person). */
  connected: string[];
  /** Every connector of it, also those that need the person (not signed in, key missing): only when that differs from
   *  `connected`, for the connectors' titles and icons (web/connectorBrowse.ts looksOf). */
  added?: string[];
  registryName?: string;
  /** Our setups: why the setup exists (account, key-guide, oauth-app, this-computer, more-power). */
  setup?: { why: string };
};
export type CatalogAnswer = {
  total: number;
  facets: { source: Record<string, number>; kind: Record<string, number>; category: Record<string, number> };
  entries: CatalogEntry[];
  next: string | null;
  indexing: boolean;
};

export type Row = {
  e: CatalogEntry;
  kind: string;
  category: string;
  fields: string[];
  parts: Parts;
  outside: boolean;
  pkg: string | null;
  /** It can run for this person (kit/lib/manifest.mjs `runsOn`): the short lists (`topRows`) leave it out otherwise. */
  here: boolean;
};
/** The rows of every entry, built once per input (the route keeps them while nothing changed). */
export type Catalog = { rows: Row[]; find: (item: string) => Row | undefined };
export type CatalogInputs = {
  kit: KitEntry[];
  registry: Manifest[];
  mine?: MyConnector[];
  github?: GithubEntry[];
  pop?: PopularityLookup | null;
  /** Where the person's connectors run (Node's process.platform; the service's own computer). */
  platform?: string;
};

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/** Where a connector runs, from its run spec (kit/lib/manifest.mjs `fromRegistry`'s `server`). */
export function runsOf(server: Manifest['server']): Runs | null {
  if (!server) return null;
  const host = hostOf(server.url);
  if (host) return { where: 'remote', host };
  const p = server.package;
  if (p && typeof p.name === 'string' && p.name) return { where: 'local', package: `${p.type ?? 'package'} ${p.name}${p.version ? `@${p.version}` : ''}` };
  if (typeof server.command === 'string' && server.command) return { where: 'local', package: `command ${server.command}` };
  return null;
}

/** Sign-in kinds where each connector reaches one account of its own (a key, a sign-in, an OAuth app): more than one
 *  of them is a second account, under a name of its own (`taskdesk add <id> --account <name>`: linear-acme with its own
 *  LINEAR_API_KEY_ACME, its own sign-in). */
const ACCOUNT_KINDS = new Set(['key', 'oauth', 'cimd', 'oauth-app', 'account']);
/**
 * Can the person add more than one account of it? The same rule for every connector: one that signs in or takes a key
 * (no switch in a manifest). Not one with nothing to sign in to (a second copy would be the same), not one that drives
 * this computer, and not GitHub (one sign-in for git, gh and its connector, kit/lib/github.mjs).
 */
export function takesAccounts(m: Pick<Manifest, 'auth' | 'thisMachine'>): boolean {
  if (m.thisMachine || m.auth?.provider === 'github') return false;
  return ACCOUNT_KINDS.has(m.auth?.kind ?? 'none');
}

const toolsOf = (m: Manifest) => (typeof m.tools === 'number' ? m.tools : Array.isArray(m.tools) ? m.tools.length : null);

function entryOf(m: KitEntry, source: CatalogEntry['source'], connected: string[], gh: GithubEntry | undefined, parts: Parts): CatalogEntry {
  const registry = source === 'registry' || source === 'github';
  const setupWhy = source === 'dreamshift' ? m.setup?.why : undefined;
  return {
    id: (registry || !!m.teamSource) ? (m.registryName ?? m.id) : m.id,
    name: m.id,
    // GitHub's display name is the better title of a registry entry (ours and the team's keep theirs).
    title: (registry && gh?.displayName) || m.title || m.id,
    about: m.about ?? '',
    publisher: m.publisher && typeof m.publisher === 'object' ? { ...(m.publisher.name ? { name: m.publisher.name } : {}), ...(m.publisher.domain ? { domain: m.publisher.domain } : {}) } : null,
    icon: iconPath(m.icon) ?? iconPath(gh?.avatar),
    category: m.category || 'other',
    source,
    stars: parts.stars,
    downloads: parts.downloads,
    popularity: parts.popularity,
    ...(gh ? { org: gh.org } : {}),
    ...(gh?.pushedAt ? { pushedAt: gh.pushedAt } : {}),
    runs: runsOf(m.server),
    ...(m.websiteUrl ? { websiteUrl: m.websiteUrl } : {}),
    ...(m.repository ? { repository: m.repository } : {}),
    auth: {
      kind: m.auth?.kind ?? 'none',
      keys: Array.isArray(m.auth?.keys) ? m.auth.keys : [],
      ...(m.auth?.provider ? { provider: m.auth.provider } : {}),
      ...(m.auth?.help ? { help: m.auth.help } : {}),
      ...(m.auth?.url ? { url: m.auth.url } : {}),
    },
    vars: Array.isArray(m.vars) ? m.vars : [],
    accounts: takesAccounts(m),
    tools: toolsOf(m),
    connected,
    ...(m.registryName ? { registryName: m.registryName } : {}),
    ...(setupWhy ? { setup: { why: setupWhy } } : {}),
  };
}

/** GitHub's list by name, and by repository, address and package where only one of its entries has it. */
function githubMaps(github: GithubEntry[]) {
  const byName = new Map<string, GithubEntry>();
  const unique = new Map<string, GithubEntry | null>();
  const add = (k: string | null | undefined, g: GithubEntry) => {
    if (!k) return;
    unique.set(k, unique.has(k) && unique.get(k) !== g ? null : g);
  };
  for (const g of github) {
    byName.set(g.name, g);
    add(g.repo && `repo:${g.repo}`, g);
    for (const u of g.urls) add(`url:${u}`, g);
    for (const h of new Set(g.urls.map(hostOf))) add(h && `host:${h}`, g);
    for (const p of g.packages) add(`pkg:${p}`, g);
  }
  const one = (k: string | null) => (k ? (unique.get(k) ?? undefined) : undefined);
  return { byName, one };
}

const keysOf = (m: Manifest) => {
  const url = bareUrl(m.server?.url);
  const pkg = packageKey(m.server?.package);
  const repo = repoKey(m.repository);
  const host = hostOf(url);
  return { url: url ? `url:${url}` : null, host: host ? `host:${host}` : null, pkg: pkg ? `pkg:${pkg}` : null, repo: repo ? `repo:${repo}` : null, rawPkg: pkg, rawRepo: repo };
};

/** Every row of the catalog. */
export function catalogRows({ kit, registry, mine = [], github = [], pop = null, platform = process.platform }: CatalogInputs): Catalog {
  const gh = githubMaps(github);
  const rows: Row[] = [];
  const byItem = new Map<string, Row>();
  const scoreOf = (m: Manifest, source: string, g: GithubEntry | undefined) => {
    const k = keysOf(m);
    const stars = g?.stars ?? (k.rawRepo ? (pop?.stars(k.rawRepo) ?? null) : null);
    const downloads = k.rawPkg ? (pop?.downloads(k.rawPkg) ?? null) : null;
    const r = rankOf(trustedDomain({ ...m, source }), (d) => pop?.rank(d));
    return popularityOf({ stars, downloads, domain: r?.domain ?? null, rank: r?.rank ?? null });
  };
  const rowOf = (m: Manifest, source: CatalogEntry['source'], connected: string[], g: GithubEntry | undefined, parts: Parts): Row => {
    const e = entryOf(m, source, connected, g, parts);
    return {
      e,
      kind: e.auth.kind,
      category: e.category,
      fields: [e.title, e.name, e.id, e.publisher?.name ?? '', e.publisher?.domain ?? '', e.about],
      parts,
      outside: source === 'registry',
      pkg: packageKey(m.server?.package),
      here: runsOn(m, platform),
    };
  };

  // Setups and team entries first: what they replace in the registry is left out there.
  const ids = new Set<string>();
  const own: { m: KitEntry; source: 'dreamshift' | 'team' }[] = [];
  const replaces = new Map<string, number>();
  for (const m of kit) {
    if (!m || typeof m.id !== 'string' || m.unsupported || ids.has(m.id)) continue;
    ids.add(m.id);
    const source = m.source === 'team' ? 'team' : 'dreamshift';
    const i = own.push({ m, source }) - 1;
    const k = keysOf(m);
    for (const key of [k.url, k.pkg]) if (key && !replaces.has(key)) replaces.set(key, i);
    if (source === 'team' && m.registryName) replaces.set(`name:${m.registryName}`, i);
  }
  const hidden = new Map<number, Manifest[]>();
  const kept: Manifest[] = [];
  const hiddenBy = new Map<string, number>();
  for (const m of registry) {
    if (!m || typeof m.id !== 'string' || m.unsupported || !m.registryName) continue;
    const k = keysOf(m);
    const by = replaces.get(`name:${m.registryName}`) ?? (k.url ? replaces.get(k.url) : undefined) ?? (k.pkg ? replaces.get(k.pkg) : undefined);
    if (by === undefined) {
      kept.push(m);
      continue;
    }
    hidden.set(by, [...(hidden.get(by) ?? []), m]);
    hiddenBy.set(m.registryName, by);
  }

  // GitHub's entries of the registry: by name, else the one entry of its repository, address or package.
  const officialByKey = new Map<string, Manifest | null>();
  for (const m of kept) {
    const k = keysOf(m);
    for (const key of [k.repo, k.url, k.host, k.pkg]) if (key) officialByKey.set(key, officialByKey.has(key) ? null : m);
  }
  const ghOf = new Map<Manifest, GithubEntry>();
  const taken = new Set<GithubEntry>();
  // Every official name, also the ones a setup replaces: GitHub's entry of such a name belongs to that setup, never to
  // another official entry that claims the same repository or package.
  const names = new Set([...kept.map((m) => m.registryName), ...hiddenBy.keys()]);
  for (const m of kept) {
    const g = gh.byName.get(m.registryName!);
    if (g) {
      ghOf.set(m, g);
      taken.add(g);
    }
  }
  for (const g of github) {
    if (taken.has(g) || names.has(g.name)) continue;
    // The same remote host counts when only one official entry and one GitHub entry use it (mcp.notion.com/mcp and /sse).
    const m = [g.repo && `repo:${g.repo}`, ...g.urls.map((u) => `url:${u}`), ...g.packages.map((p) => `pkg:${p}`), ...g.urls.map((u) => `host:${hostOf(u)}`)]
      .map((key) => (key ? officialByKey.get(key) : undefined))
      .find((x): x is Manifest => !!x && !ghOf.has(x));
    if (m) {
      ghOf.set(m, g);
      taken.add(g);
    }
  }

  // Connected: the kit says it for its entries; registry entries by registry name or address.
  const mineBy = new Map<string, string[]>();
  for (const c of mine) for (const key of [c.registryName && `name:${c.registryName}`, c.url && `url:${bareUrl(c.url)}`]) if (key) mineBy.set(key, [...(mineBy.get(key) ?? []), c.name]);

  for (const [i, { m, source }] of own.entries()) {
    const k = keysOf(m);
    // The GitHub entry of the same server: one this setup replaces, else its repository, address or package.
    const g = (hidden.get(i) ?? []).map((h) => gh.byName.get(h.registryName!)).find(Boolean) ?? gh.one(k.repo) ?? gh.one(k.url) ?? gh.one(k.pkg) ?? gh.one(k.host);
    const row = rowOf(m, source, Array.isArray(m.connected) ? m.connected.filter((n) => typeof n === 'string') : [], undefined, scoreOf(m, source, g));
    // A setup shows the GitHub facts of its server, never GitHub's title or icon.
    if (g?.pushedAt) row.e.pushedAt = g.pushedAt;
    rows.push(row);
    byItem.set(m.id, row);
    if (row.e.id !== m.id) byItem.set(row.e.id, row);
  }
  for (const m of kept) {
    const g = ghOf.get(m);
    const source = g ? 'github' : 'registry';
    const connected = [...new Set([...(mineBy.get(`name:${m.registryName}`) ?? []), ...(m.server?.url ? (mineBy.get(`url:${bareUrl(m.server.url)}`) ?? []) : [])])];
    const row = rowOf(m, source, connected, g, scoreOf(m, source, g));
    rows.push(row);
    byItem.set(m.registryName!, row);
  }
  for (const [name, i] of hiddenBy) if (!byItem.has(name)) byItem.set(name, byItem.get(own[i].m.id)!);
  // One reach per domain: only the most used entry of a service keeps its reach, the others rank by their own usage.
  const prefer = { dreamshift: 2, team: 2, github: 1, registry: 0 } as const;
  oneReachPerDomain(rows.map((r) => ({ parts: r.parts, prefer: prefer[r.e.source] }))).forEach((parts, i) => {
    rows[i].parts = parts;
    rows[i].e.popularity = parts.popularity;
  });
  return { rows, find: (item) => byItem.get(item) };
}

/** Packages and repositories whose numbers the catalog wants (connectorpopularity.ts `ensure`): every entry but the
 *  registry-only ones (they show only when asked for), and repositories GitHub's list does not carry. */
export function wanted(c: Catalog): { packages: string[]; repos: string[] } {
  const packages = new Set<string>();
  const repos = new Set<string>();
  for (const r of c.rows) {
    if (r.outside && !r.e.connected.length) continue;
    if (r.pkg) packages.add(r.pkg);
    if ((r.e.source === 'dreamshift' || r.e.source === 'team') && r.parts.stars === null) {
      const repo = repoKey(r.e.repository);
      if (repo) repos.add(repo);
    }
  }
  return { packages: [...packages], repos: [...repos] };
}

const count = (rows: Row[], key: (r: Row) => string, keys: readonly string[] = []) => {
  const out: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const r of rows) out[key(r)] = (out[key(r)] ?? 0) + 1;
  return out;
};

// Equal popularity (often the same domain's reach): the server that is used more first.
const byPopularity = (a: Row, b: Row) =>
  b.e.popularity - a.e.popularity ||
  b.parts.usage - a.parts.usage ||
  a.e.title.localeCompare(b.e.title, 'en', { sensitivity: 'base' }) ||
  a.e.id.localeCompare(b.e.id);

/** The `n` most popular entries that can run here, in the catalog's default order without what is connected first:
 *  setups, team and GitHub entries (never registry-only ones, which the default list leaves out too). */
export function topRows(c: Catalog, n: number): Row[] {
  return c.rows.filter((r) => r.here && !r.outside).sort(byPopularity).slice(0, n);
}

/** One page of the catalog for a query. */
export function catalogPage(c: Catalog, query: CatalogQuery, indexing: boolean): CatalogAnswer {
  const q = (query.q ?? '').trim().slice(0, 200);
  const sources = list(query.source);
  const kinds = list(query.kind);
  const categories = list(query.category);
  // Without a source asked for and without a search, registry-only entries stay out (unless connected).
  const sourceOk = (r: Row) => (sources.length ? sources.includes(r.e.source) : !!q || !r.outside || r.e.connected.length > 0);
  const kindOk = (r: Row) => !kinds.length || kinds.includes(r.kind);
  const categoryOk = (r: Row) => !categories.length || categories.includes(r.category);

  const scores = new Map<Row, number>();
  const matching = q
    ? c.rows.filter((r) => {
        const s = score(r.fields, q);
        if (s === null) return false;
        scores.set(r, s);
        return true;
      })
    : c.rows;

  const facets = {
    // The source facet counts every source (also registry-only ones left out by default), so the person sees them.
    source: count(
      matching.filter((r) => kindOk(r) && categoryOk(r)),
      (r) => r.e.source,
      SOURCES,
    ),
    kind: count(
      matching.filter((r) => sourceOk(r) && categoryOk(r)),
      (r) => r.kind,
    ),
    category: count(
      matching.filter((r) => sourceOk(r) && kindOk(r)),
      (r) => r.category,
    ),
  };
  const hits = matching.filter((r) => sourceOk(r) && kindOk(r) && categoryOk(r));
  hits.sort((a, b) =>
    q
      ? Number(a.outside) - Number(b.outside) || scores.get(a)! - scores.get(b)! || byPopularity(a, b)
      : Number(b.e.connected.length > 0) - Number(a.e.connected.length > 0) || byPopularity(a, b),
  );
  const offset = /^\d{1,7}$/.test(query.cursor ?? '') ? Number(query.cursor) : 0;
  return {
    total: hits.length,
    facets,
    entries: hits.slice(offset, offset + PAGE_SIZE).map((r) => r.e),
    next: offset + PAGE_SIZE < hits.length ? String(offset + PAGE_SIZE) : null,
    indexing,
  };
}
