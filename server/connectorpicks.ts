// The services Dreamshift offers first, for the places that list a few instead of the whole catalog: the phone apps'
// "Connect a service" (GET /api/logins `catalog`), the setup agent's brief (setupitems.ts "connectors") and the
// connect task's brief (GET /api/connectors/prompt, connectprompt.ts). No list of their own: the catalog's most popular
// entries (docs/connectors-catalog.md "Popularity"), built from our setups, the service's index of the official MCP
// Registry (connectorindex.ts), GitHub's MCP Registry (connectorgithub.ts) and the popularity data
// (connectorpopularity.ts); a registry entry one of our setups runs as well (same address or package) is that setup.
// Until the index is there, only our setups come up.
import { builtinManifests, runsOn, sameServer } from '../kit/lib/manifest.mjs';
import { PICKS_SIZE } from '../kit/lib/popularity.mjs';
import { catalogRows, topRows, wanted, type Catalog } from './connectorcatalog.ts';
import { githubList } from './connectorgithub.ts';
import { connectorIndex, type Manifest } from './connectorindex.ts';
import { popularityData } from './connectorpopularity.ts';

/** How Connect goes (the phone apps act on it): login and none at once, key, app and account through a task. */
export type How = 'login' | 'key' | 'app' | 'account' | 'none';
/** One service: `id` is the connector's default name, `add` what `taskdesk add` and POST /api/connectors/connect take. */
export type Pick = { id: string; title: string; about: string; how: How; add: string };

export function howOf(m: Pick | Manifest): How {
  if ('how' in m) return m.how;
  switch (m.auth?.kind) {
    case 'key':
      return 'key';
    case 'oauth-app':
      return 'app';
    case 'account':
      return 'account';
    case 'oauth':
    case 'cimd':
      return 'login';
    default:
      return 'none';
  }
}

const pickOf = (m: Manifest, add: string): Pick => ({ id: m.id, title: m.title || m.id, about: m.about ?? '', how: howOf(m), add });

/** Every one of our setups, as a pick. */
export function setupPicks(): Pick[] {
  return builtinManifests().map((m) => pickOf(m, m.id));
}

/** The manifest behind a setup's id or a registry name (a registry entry a setup runs as well is the
 *  setup), and what `add` takes for it. */
function manifestFor(item: string): { m: Manifest; add: string } | null {
  const setups = builtinManifests();
  const own = setups.find((m) => m.id === item);
  if (own) return { m: own, add: own.id };
  const entry = connectorIndex().get(item);
  if (!entry || entry.unsupported) return null;
  const same = setups.find((m) => sameServer(m, entry));
  return same ? { m: same, add: same.id } : { m: entry, add: item };
}

/** A setup's id or a registry name as a pick. */
export function pickFor(item: string): Pick | null {
  const f = manifestFor(item);
  return f ? pickOf(f.m, f.add) : null;
}

// The catalog of every person (our setups, no team files, nobody's connectors), built again when its data changed.
let built: { version: string; platform: string; catalog: Catalog } | null = null;
function catalogFor(platform: string): Catalog {
  const index = connectorIndex();
  const gh = githubList();
  const pop = popularityData();
  // Never waits: what is not loaded yet comes with a later call. Fetches what is due too, not only the files: a fresh
  // install where nobody opened the Connectors page yet had no domain ranks, and its picks went by stars alone.
  index.ensure();
  gh.ensure();
  pop.ensure();
  const version = `${index.version}.${gh.version}.${pop.version}`;
  if (built?.version !== version || built.platform !== platform) {
    built = { version, platform, catalog: catalogRows({ kit: builtinManifests(), registry: index.entries(), github: gh.entries(), pop, platform }) };
    pop.ensure(wanted(built.catalog));
  }
  return built.catalog;
}

/** Waits (at most `ms`) until the picks can go by popularity: GitHub's list and the domain ranks are there (the
 *  official registry's index takes a minute or more on a fresh install and does not change the top entries).
 *  For briefs written once (the setup agent's): a brief built before the ranks ordered the services by stars. Off the
 *  network (tests, TASKDESK_CONNECTOR_INDEX=off) nothing is on its way and it returns at once. */
export async function picksReady(ms = 15_000): Promise<void> {
  const index = connectorIndex();
  const gh = githubList();
  const pop = popularityData();
  index.ensure();
  gh.ensure();
  pop.ensure();
  await Promise.all([index.load(), gh.load(), pop.load()]).catch(() => {});
  const end = Date.now() + ms;
  while (Date.now() < end && (pop.ranksPending() || gh.pending())) {
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** The catalog's most popular entries as picks, each once: the first 10 that can run where the person's connectors run
 *  (`platform`; a setup for another computer is skipped and the next one comes up). */
export function popularPicks(platform: string = process.platform): Pick[] {
  const out: Pick[] = [];
  for (const r of topRows(catalogFor(platform), PICKS_SIZE * 2)) {
    if (out.length >= PICKS_SIZE) break;
    const f = manifestFor(r.e.id);
    if (!f || !runsOn(f.m, platform)) continue;
    const p = pickOf(f.m, f.add);
    if (!out.some((x) => x.add === p.add)) out.push(p);
  }
  return out;
}

/** A pick by its id (the connector's default name, what GET /api/logins listed) or by what `add` takes. */
export function findPick(id: string): Pick | null {
  return popularPicks().find((p) => p.id === id || p.add === id) ?? setupPicks().find((p) => p.id === id) ?? pickFor(id);
}

// Connector names that do not start with the pick's id (older kits called Microsoft 365 "microsoft").
const NAME_ALIAS: Record<string, string[]> = { ms365: ['microsoft'] };

/** The connector that has a pick already: one named like it, or starting with it (google-work), or null. */
export function connectedAs(p: Pick, names: string[]): string | null {
  const heads = [p.id.toLowerCase(), ...(NAME_ALIAS[p.id] ?? [])];
  return names.find((n) => heads.some((h) => n.toLowerCase() === h || n.toLowerCase().startsWith(`${h}-`))) ?? null;
}
