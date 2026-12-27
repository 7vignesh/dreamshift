// The connector catalog (connectorcatalog.ts): sources, popularity, filters, facets, order, the short list (topRows) and pages; the
// MCP Registry index (connectorindex.ts), GitHub's list (connectorgithub.ts) and the popularity data
// (connectorpopularity.ts) with an injected fetch (no network in tests); the icon route's refusals (connectoricons.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { KitEntry } from './connectorcatalog.ts';
import type { GithubEntry } from './connectorgithub.ts';
import type { PopularityLookup } from './connectorpopularity.ts';
import type { Manifest } from './connectorindex.ts';
import type { IconDeps, IconResponse } from './connectoricons.ts';

// The icon cache lives in the data folder: a folder of this test's own, never the person's.
process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-catalog-data-'));
const { catalogPage, catalogRows, topRows } = await import('./connectorcatalog.ts');
const { ConnectorIndex } = await import('./connectorindex.ts');
const { GithubList, githubEntry } = await import('./connectorgithub.ts');
const { LOW_USAGE_REACH, PopularityData, lowUsage, oneReachPerDomain, popularityOf, rankOf, reachScore, readRanks, trustedDomain, usageScore } = await import('./connectorpopularity.ts');
const { fetchIcon, iconHash, iconPath, privateAddress, resetIcons, serveIcon } = await import('./connectoricons.ts');

const kit: KitEntry[] = [
  // A setup that replaces the registry's same server (same address): the registry entry is left out.
  { id: 'linear', title: 'Linear', about: 'Issues', icon: 'linear.svg', category: 'tasks', registryName: 'dev.dreamshift/linear', serviceDomain: 'linear.app', server: { transport: 'http', url: 'https://mcp.linear.app/mcp' }, auth: { kind: 'key' }, setup: { why: 'key-guide', reason: 'r' }, source: 'dreamshift', connected: ['linear', 'linear-work'] },
  { id: 'google', title: 'Google Workspace', about: 'Mail', icon: 'google.svg', category: 'work', registryName: 'dev.dreamshift/google', serviceDomain: 'google.com', repository: 'https://github.com/someone/google-mcp', server: { transport: 'stdio', package: { type: 'pypi', name: 'workspace-mcp', version: '2.7.0' } }, auth: { kind: 'account', provider: 'google' }, setup: { why: 'account' }, source: 'dreamshift', connected: [] },
  { id: 'cua', title: 'Computer', about: 'This computer', category: 'auto', registryName: 'dev.dreamshift/cua', server: { transport: 'stdio', command: 'cua-driver' }, auth: { kind: 'none' }, setup: { why: 'this-computer' }, source: 'dreamshift' },
  // A team file naming a registry entry it replaces.
  { id: 'crm', title: 'Team CRM', about: 'Customers', category: 'sales', registryName: 'com.example/crm', websiteUrl: 'https://crm.example.com', server: { transport: 'http', url: 'https://crm.example.com/mcp' }, auth: { kind: 'key', keys: [{ name: 'CRM_KEY' }] }, source: 'team' },
];
const reg = (name: string, o: Partial<Manifest> = {}): Manifest => ({
  id: name.split('/').pop()!,
  title: name.split('/').pop()!,
  registryName: name,
  category: 'data',
  auth: { kind: 'none' },
  server: { transport: 'http', url: `https://${name.replace(/[/.]/g, '-')}.example.net/mcp` },
  source: 'registry',
  ...o,
});
const registry: Manifest[] = [
  reg('com.zeta/zeta', { icon: 'https://cdn.example.com/zeta.svg', title: 'Zeta' }),
  reg('com.example/alpha', { title: 'Alpha', server: { transport: 'stdio', package: { type: 'npm', name: '@example/alpha', version: '1.2.3' } } }),
  reg('io.github.someone/notes', { title: 'Notes', about: 'notes relay', repository: 'https://github.com/someone/notes' }),
  reg('com.relay/everything', { title: 'Everything relay', auth: { kind: 'oauth' } }),
  // The same server as the linear setup, and the one the team file names: never listed twice.
  reg('app.linear/linear', { title: 'Linear (registry)', server: { transport: 'http', url: 'https://mcp.linear.app/mcp/' } }),
  reg('com.example/crm', { title: 'CRM (registry)' }),
  // Only an OCI image: Dreamshift cannot run it.
  reg('com.example/docker-only', { unsupported: 'oci' }),
  // Claims the repository of GitHub's app.linear/linear: that GitHub entry belongs to the linear setup, never to this.
  reg('io.github.copycat/linear', { title: 'Linear copy', repository: 'https://github.com/linear/linear-mcp' }),
];
// GitHub's list: notes by name (its title and avatar win), alpha by repository, the linear setup's server by name.
const github: GithubEntry[] = [
  { name: 'io.github.someone/notes', displayName: 'Notes Pro', stars: 120, org: false, avatar: 'https://avatars.githubusercontent.com/u/1?v=4', repo: 'someone/notes', urls: [], packages: [] },
  { name: 'example/alpha', stars: 25_000, org: true, pushedAt: '2026-12-01T00:00:00Z', repo: 'example/alpha', urls: [], packages: ['npm:@example/alpha'] },
  { name: 'app.linear/linear', stars: 900, org: true, repo: 'linear/linear-mcp', urls: ['https://mcp.linear.app/mcp'], packages: [] },
  { name: 'someone/google-mcp', stars: 3678, org: false, repo: 'someone/google-mcp', urls: [], packages: [] },
];
const alpha = github[1];
// Only setups and alpha have repository and package numbers; the ranks are the Majestic Million's.
const pop: PopularityLookup = {
  rank: (d) => ({ 'google.com': 1, 'linear.app': 7415, 'zeta.com': 50 })[d] ?? null,
  downloads: (k) => ({ 'pypi:workspace-mcp': 297_000 })[k] ?? null,
  stars: () => null,
};

test('the default page: connected, then setups, team and GitHub entries by popularity; no registry-only', () => {
  const c = catalogRows({ kit, registry, github, pop });
  const p = catalogPage(c, {}, false);
  assert.deepEqual(
    p.entries.map((e) => e.id),
    // linear is connected; google (google.com, rank 1) and alpha (25k stars) lead the rest; team crm and cua have 0.
    ['linear', 'google', 'com.example/alpha', 'io.github.someone/notes', 'cua', 'crm'],
  );
  assert.equal(p.total, 6);
  assert.equal(p.next, null);
  // Every source is counted, also the registry-only ones left out by default (zeta, the relay).
  assert.deepEqual(p.facets.source, { dreamshift: 3, team: 1, github: 2, registry: 3 });
  assert.deepEqual(p.facets.kind, { key: 2, account: 1, none: 3 });
  assert.ok(!('featured' in p), 'no Featured row: the list itself is in popularity order');
  const linear = p.entries[0];
  assert.deepEqual(linear.connected, ['linear', 'linear-work']);
  assert.equal(linear.icon, '/connectors/linear.svg');
  assert.equal(linear.source, 'dreamshift');
  assert.deepEqual(linear.setup, { why: 'key-guide' }, 'why, never the reason text');
  assert.deepEqual(linear.runs, { where: 'remote', host: 'mcp.linear.app' });
  assert.equal(linear.stars, 900, 'the stars of the GitHub entry of the server it replaces');
  const google = p.entries[1];
  assert.equal(google.stars, 3678, 'by its repository');
  assert.equal(google.downloads, 297_000);
  assert.equal(google.popularity, 0.937, 'google.com is rank 1: 0.8 × 1 + 0.2 × its usage');
  assert.deepEqual(google.runs, { where: 'local', package: 'pypi workspace-mcp@2.7.0' });
  assert.equal(google.title, 'Google Workspace', 'a setup keeps its title');
  const a = p.entries[2];
  assert.equal(a.source, 'github', 'in both registries');
  assert.equal(a.stars, 25_000);
  assert.equal(a.org, true);
  assert.equal(a.pushedAt, alpha.pushedAt);
  assert.deepEqual(a.runs, { where: 'local', package: 'npm @example/alpha@1.2.3' });
  const notes = p.entries[3];
  assert.equal(notes.title, 'Notes Pro', "GitHub's display name");
  assert.match(String(notes.icon), /^\/connector-icons\/[0-9a-f]{64}\.png$/, 'the owner avatar when it has no icon');
  assert.equal(notes.popularity, 0.076, 'io.github.* never counts as a domain: only its stars, at 20 %');
  assert.deepEqual(p.entries[4].runs, { where: 'local', package: 'command cua-driver' });
  for (const e of p.entries) for (const k of ['trust', 'note', 'featured', 'vendor']) assert.ok(!(k in e), `${e.id} has no ${k}`);
  assert.ok(!c.rows.some((r) => r.e.title === 'Linear (registry)' || r.e.title === 'CRM (registry)' || r.e.id === 'com.example/docker-only'));
});

test('filters: source=registry shows registry-only entries; kind and category narrow; facets count the other filters', () => {
  const c = catalogRows({ kit, registry, github, pop });
  const r = catalogPage(c, { source: 'registry' }, false);
  // zeta's namespace is verified: zeta.com's reach puts it first.
  assert.deepEqual(
    r.entries.map((e) => e.id),
    ['com.zeta/zeta', 'com.relay/everything', 'io.github.copycat/linear'],
  );
  assert.equal(r.entries[2].stars, null, "never the stars of another server's GitHub entry");
  assert.deepEqual(r.facets.kind, { none: 2, oauth: 1 });
  const key = catalogPage(c, { kind: 'key' }, false);
  assert.deepEqual(
    key.entries.map((e) => e.id),
    ['linear', 'crm'],
  );
  // The kind facet ignores the kind filter itself (the other kinds stay pickable); source counts within the kind.
  assert.deepEqual(key.facets.kind, { key: 2, account: 1, none: 3 });
  assert.deepEqual(key.facets.source, { dreamshift: 1, team: 1, github: 0, registry: 0 });
  const sales = catalogPage(c, { category: 'sales' }, false);
  assert.deepEqual(
    sales.entries.map((e) => e.id),
    ['crm'],
  );
});

test('search: best match first, registry-only entries found but after the others', () => {
  const c = catalogRows({ kit, registry, github, pop });
  assert.deepEqual(
    catalogPage(c, { q: 'notes' }, false).entries.map((e) => e.id),
    ['io.github.someone/notes'],
  );
  const e = catalogPage(c, { q: 'e' }, false);
  const outside = e.entries.map((x) => x.source === 'registry');
  assert.ok(outside.includes(true) && outside.includes(false), JSON.stringify(e.entries.map((x) => x.id)));
  assert.equal(outside.indexOf(true), outside.lastIndexOf(false) + 1);
  assert.equal(catalogPage(c, { q: 'goo' }, false).entries[0].id, 'google');
});

test('pages of 50 with a cursor', () => {
  const many = Array.from({ length: 120 }, (_, i) => reg(`com.example/s${String(i).padStart(3, '0')}`, { title: `Server ${String(i).padStart(3, '0')}` }));
  const gh = many.map((m, i) => ({ name: m.registryName!, stars: 1000 - i, org: false, urls: [], packages: [] }));
  const c = catalogRows({ kit, registry: many, github: gh });
  const first = catalogPage(c, {}, true);
  assert.equal(first.total, 124);
  assert.equal(first.entries.length, 50);
  assert.equal(first.next, '50');
  assert.equal(first.indexing, true);
  const second = catalogPage(c, { cursor: '50' }, true);
  // connected linear, then 49 by stars (s000…s048), then s049 starts the second page.
  assert.equal(second.entries[0].id, 'com.example/s049');
  const last = catalogPage(c, { cursor: '100' }, true);
  assert.equal(last.entries.length, 24);
  assert.equal(last.next, null);
  assert.equal(catalogPage(c, { cursor: 'nonsense' }, true).entries[0].id, 'linear', 'a bad cursor is the first page');
});

test('GitHub entries without an official name match by the one entry of their repository, address, package or host', () => {
  const c = catalogRows({
    kit: [],
    registry: [
      reg('com.notion/mcp', { server: { transport: 'http', url: 'https://mcp.notion.example/mcp' } }),
      reg('io.github.a/tool', { repository: 'https://github.com/a/tool' }),
      // Two official entries on one host: the host says nothing.
      reg('com.shared/one', { server: { transport: 'http', url: 'https://mcp.shared.example/one' } }),
      reg('com.shared/two', { server: { transport: 'http', url: 'https://mcp.shared.example/two' } }),
    ],
    github: [
      { name: 'makenotion/notion-mcp-server', stars: 3900, org: true, urls: ['https://mcp.notion.example/sse'], packages: [] },
      { name: 'a/tool', stars: 50, org: false, repo: 'a/tool', urls: [], packages: [] },
      { name: 'shared/three', stars: 70, org: false, urls: ['https://mcp.shared.example/three'], packages: [] },
    ],
  });
  const p = catalogPage(c, { source: 'github,registry' }, false);
  const by = Object.fromEntries(p.entries.map((e) => [e.id, [e.source, e.stars]]));
  assert.deepEqual(by, { 'com.notion/mcp': ['github', 3900], 'io.github.a/tool': ['github', 50], 'com.shared/one': ['registry', null], 'com.shared/two': ['registry', null] });
});

test('registry entries are connected through the registry name or the address the kit lists', () => {
  const c = catalogRows({
    kit: [],
    registry,
    mine: [
      { name: 'alpha-work', registryName: 'com.example/alpha' },
      { name: 'zeta', url: 'https://com-zeta-zeta.example.net/mcp/' },
    ],
  });
  const p = catalogPage(c, {}, false);
  assert.deepEqual(
    p.entries.slice(0, 2).map((e) => [e.id, e.connected]),
    [
      ['com.example/alpha', ['alpha-work']],
      ['com.zeta/zeta', ['zeta']],
    ],
  );
  // Connected registry-only entries show without asking for the registry; the rest stays out.
  assert.equal(p.total, 2);
});

test('popularity: reach from a trusted domain counts 80 %, usage from stars or downloads 20 %', () => {
  assert.equal(usageScore(0, 0), 0);
  assert.equal(usageScore(35_389, null), 0.827);
  assert.equal(usageScore(null, 13_400_000), 0.891);
  assert.equal(usageScore(10 ** 7, 10 ** 9), 1);
  assert.equal(reachScore(1), 1);
  assert.equal(reachScore(12), 0.784);
  assert.equal(reachScore(290), 0.508);
  assert.equal(reachScore(100_000), 0);
  assert.equal(reachScore(100_001), 0);
  assert.equal(reachScore(null), 0);
  assert.deepEqual(popularityOf({ stars: 1932, downloads: 286_000, domain: 'slack.com', rank: 290 }), { stars: 1932, downloads: 286_000, domain: 'slack.com', rank: 290, usage: 0.682, reach: 0.508, popularity: 0.543 });
  // A developer tool with 80,000 stars and no service behind it ranks after an office service with modest MCP usage.
  assert.ok(popularityOf({ stars: 80_000 }).popularity < popularityOf({ stars: 4_700, domain: 'notion.com', rank: 1066 }).popularity);
  // A barely used server keeps half its service's reach; unknown numbers (a vendor's hosted server) keep it all.
  assert.equal(LOW_USAGE_REACH, 0.5);
  assert.equal(lowUsage(40, 2_000), true);
  assert.equal(lowUsage(99, null), true);
  assert.equal(lowUsage(100, 0), false);
  assert.equal(lowUsage(3, 10_000), false);
  assert.equal(lowUsage(null, null), false);
  assert.deepEqual(popularityOf({ stars: 12, domain: 'wix.com', rank: 30 }), { stars: 12, domain: 'wix.com', rank: 30, downloads: null, usage: 0.203, reach: 0.353, popularity: 0.323 });
  assert.equal(popularityOf({ domain: 'zoom.us', rank: 30 }).reach, reachScore(30), 'no own numbers: full reach');
  assert.ok(popularityOf({ stars: 12, domain: 'wix.com', rank: 30 }).popularity < popularityOf({ stars: 4_700, domain: 'notion.com', rank: 1066 }).popularity);
  const ranks = (d: string) => ({ 'figma.com': 861, 'chrome.com': 900, 'vercel.app': 555, 'co.uk': 3, 'someone.vercel.app': 10, 'sub.someone.workers.dev': 5 })[d] ?? null;
  assert.deepEqual(rankOf('mcp.figma.com', ranks), { domain: 'figma.com', rank: 861 });
  assert.deepEqual(rankOf('developer.chrome.com', ranks), { domain: 'chrome.com', rank: 900 });
  assert.equal(rankOf('someone.vercel.app', ranks), null, 'a shared host is nobody’s reach');
  assert.equal(rankOf('sub.someone.workers.dev', ranks), null, 'not even when the customer name itself has a rank');
  assert.equal(rankOf('shop.example.co.uk', ranks), null);
  assert.equal(trustedDomain({ source: 'registry', registryName: 'com.figma.mcp/mcp' }), 'mcp.figma.com');
  assert.equal(trustedDomain({ source: 'github', registryName: 'io.github.figma/mcp' }), null, 'never io.github.*');
  assert.equal(trustedDomain({ source: 'registry', registryName: 'someone/figma' }), null);
  assert.equal(trustedDomain({ source: 'registry', registryName: 'io.github.x/y', websiteUrl: 'https://figma.com' }), null, 'an unverified entry never names its domain');
  assert.equal(trustedDomain({ source: 'dreamshift', serviceDomain: 'google.com', websiteUrl: 'https://workspacemcp.com' }), 'google.com');
  assert.equal(trustedDomain({ source: 'team', websiteUrl: 'https://crm.example.com/x' }), 'crm.example.com');
});

test('topRows: the most popular entries that can run here, never registry-only; a setup for another computer is skipped', () => {
  const setup = (id: string, o: Partial<KitEntry> = {}): KitEntry => ({ id, title: id, registryName: `dev.dreamshift/${id}`, source: 'dreamshift', auth: { kind: 'none' }, ...o });
  const many = Array.from({ length: 11 }, (_, i) => setup(`s${String(i + 1).padStart(2, '0')}`));
  const macOnly = setup('mac-only', { thisMachine: true, platforms: ['darwin'], server: { transport: 'stdio', command: 'mac-only' }, serviceDomain: 'google.com' });
  const rows = (platform: string) => catalogRows({ kit: [macOnly, ...many], registry: [reg('com.zeta/zeta'), reg('com.example/docker-only', { unsupported: 'oci' })], pop, platform });
  const on = (platform: string) => topRows(rows(platform), 10).map((r) => r.e.id);
  assert.deepEqual(on('linux'), ['s01', 's02', 's03', 's04', 's05', 's06', 's07', 's08', 's09', 's10']);
  assert.deepEqual(on('darwin'), ['mac-only', 's01', 's02', 's03', 's04', 's05', 's06', 's07', 's08', 's09']);
  assert.ok(!on('darwin').includes('com.zeta/zeta'), 'registry-only entries stay out, even with reach');
  // The main list keeps it (only the short list leaves it out).
  assert.ok(catalogPage(rows('linux'), {}, false).entries.some((e) => e.id === 'mac-only'));
});

test('one reach per domain: only the most used entry of a service keeps it, a setup on a tie; the others rank by usage', () => {
  const google = kit[1];
  const zeta: KitEntry = { id: 'zeta-setup', title: 'Zeta setup', about: 'z', category: 'data', registryName: 'dev.dreamshift/zeta', serviceDomain: 'zeta.com', server: { transport: 'http', url: 'https://mcp.zeta.example/mcp' }, auth: { kind: 'oauth' }, source: 'dreamshift' };
  const c = catalogRows({
    kit: [google, zeta],
    registry: [reg('com.google/maps', { title: 'Maps' }), reg('com.google/sheets', { title: 'Sheets' }), reg('com.google/other', { title: 'Other' }), reg('com.zeta/zeta', { title: 'Zeta' })],
    github: [
      { name: 'com.google/maps', stars: 25_000, org: true, urls: [], packages: [] },
      { name: 'com.google/sheets', stars: 10, org: true, urls: [], packages: [] },
    ],
    pop,
  });
  const p = (item: string) => c.find(item)!.parts;
  // Maps is used more than the Google setup (25,000 stars against 297,000 downloads a month): it keeps google.com's reach.
  assert.deepEqual([p('com.google/maps').reach, p('com.google/maps').popularity], [1, 0.96]);
  assert.deepEqual([p('google').reach, p('google').popularity], [0, 0.137]);
  assert.equal(p('google').usage, 0.684);
  assert.deepEqual([p('com.google/sheets').reach, p('com.google/other').popularity], [0, 0]);
  assert.equal(p('com.google/maps').rank, 1, 'the rank itself stays visible');
  // A tie (no usage on either side): the setup keeps it.
  assert.ok(p('zeta-setup').reach > 0 && p('com.zeta/zeta').reach === 0);
  assert.equal(c.find('zeta-setup')!.e.popularity, Math.round(p('zeta-setup').reach * 800) / 1000);
});

test('one reach per domain: a hosted server with no numbers keeps its whole reach before a barely used server with half', () => {
  const hosted = popularityOf({ domain: 'example.com', rank: 300 });
  const barely = popularityOf({ stars: 20, downloads: 300, domain: 'example.com', rank: 300 });
  // The barely used one is used more (0.31 against 0), but keeps only half the reach: the hosted one is more popular.
  assert.deepEqual(oneReachPerDomain([{ parts: hosted }, { parts: barely, prefer: 1 }]).map((x) => [x.reach, x.popularity]), [[0.505, 0.404], [0, 0.062]]);
});

const MAJESTIC = 'https://downloads.majestic.com/majestic_million.csv';
/** A Majestic Million of a million rows, made as it is read; says how many rows were read and whether the read stopped. */
function majestic() {
  const seen = { rows: 0, cancelled: false };
  const enc = new TextEncoder();
  const domain = (i: number) => (i === 1 ? 'google.com' : i === 290 ? 'slack.com' : `site${i}.example`);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode('GlobalRank,TldRank,Domain,TLD,RefSubNets,RefIPs,IDN_Domain,IDN_TLD,PrevGlobalRank,PrevTldRank,PrevRefSubNets,PrevRefIPs\n'));
    },
    pull(c) {
      if (seen.rows >= 1_000_000) return c.close();
      let chunk = '';
      for (let k = 0; k < 5000; k++) {
        const i = ++seen.rows;
        chunk += `${i},${i},${domain(i)},com,500,600,${domain(i)},com,${i},${i},500,600\n`;
      }
      // Lines cut in the middle across chunks.
      c.enqueue(enc.encode(chunk.slice(0, 100)));
      c.enqueue(enc.encode(chunk.slice(100)));
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  return { body, seen };
}

test('readRanks: Majestic columns, "rank,domain" lines or one domain per line; stops after the ranks it keeps', async () => {
  const read = (t: string, keep?: number) => readRanks(new Blob([t]).stream(), { keep });
  assert.deepEqual([...(await read('TldRank,Domain,GlobalRank\n1,a.com,2\n2,b.org,1\n')).ranks], [['a.com', 2], ['b.org', 1]]);
  assert.deepEqual([...(await read('1,x.com\r\n2,Y.com\r\n3,z.com', 2)).ranks], [['x.com', 1], ['y.com', 2]]);
  assert.deepEqual([...(await read('# ours\nfirst.com\nsecond.com\n')).ranks], [['first.com', 1], ['second.com', 2]]);
});

test('popularity data: the Majestic Million weekly (top 100k, streamed, asked with its date), downloads and stars daily; never without a fetch in tests', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pop-'));
  let now = Date.parse('2026-12-01T00:00:00Z');
  const asked: string[] = [];
  const conditional: string[] = [];
  let list = majestic();
  const f = (async (u: URL | string, init?: RequestInit) => {
    const url = String(u);
    asked.push(url);
    if (url === MAJESTIC) {
      const h = new Headers(init?.headers);
      conditional.push(`${h.get('if-modified-since')}|${h.get('if-none-match')}`);
      if (h.get('if-modified-since') === 'Mon, 30 Nov 2026 00:00:00 GMT') return new Response(null, { status: 304 });
      list = majestic();
      return new Response(list.body, { headers: { etag: '"v1"', 'last-modified': 'Mon, 30 Nov 2026 00:00:00 GMT' } });
    }
    if (url === 'https://api.npmjs.org/downloads/point/last-month/slack-mcp-server') return Response.json({ downloads: 286_000, package: 'slack-mcp-server' });
    if (url === 'https://api.npmjs.org/downloads/point/last-month/@hubspot/mcp-server') return Response.json({ downloads: 305_000 });
    if (url === 'https://pypistats.org/api/packages/workspace-mcp/recent') return Response.json({ data: { last_month: 297_000 } });
    if (url === 'https://api.github.com/repos/someone/google-mcp') return Response.json({ stargazers_count: 3678 });
    return new Response('no', { status: 404 });
  }) as typeof fetch;
  const d = new PopularityData({ dir, fetch: f, now: () => now, sleep: async () => {} });
  await d.load();
  assert.equal(d.hasRanks(), false);
  assert.equal(d.ranksPending(), true, 'a fresh install: the ranks are on their way (the setup brief waits for them)');
  d.ensure({ packages: ['npm:slack-mcp-server', 'npm:@hubspot/mcp-server', 'pypi:workspace-mcp'], repos: ['someone/google-mcp'] });
  await d.refresh();
  assert.equal(d.hasRanks(), true);
  assert.equal(d.ranksPending(), false);
  assert.equal(d.rank('google.com'), 1);
  assert.equal(d.rank('slack.com'), 290);
  assert.equal(d.rank('site100000.example'), 100_000);
  assert.equal(d.rank('site100001.example'), null, 'only the top 100,000');
  assert.ok(list.seen.cancelled && list.seen.rows < 110_000, `read ${list.seen.rows} rows`);
  assert.ok(d.ranksInfo().bytes > 0 && d.ranksInfo().domains === 100_000);
  assert.equal(d.downloads('npm:slack-mcp-server'), 286_000);
  assert.equal(d.downloads('npm:@hubspot/mcp-server'), 305_000);
  assert.equal(d.downloads('pypi:workspace-mcp'), 297_000);
  assert.equal(d.stars('someone/google-mcp'), 3678);
  assert.equal(d.due(), false, 'nothing again before a day');
  // Read back by a new service, without the network.
  const again = new PopularityData({ dir, network: false });
  await again.load();
  assert.equal(again.rank('slack.com'), 290);
  assert.equal(again.downloads('pypi:workspace-mcp'), 297_000);
  assert.equal(again.rank('site100000.example'), 100_000);
  // rank,domain: a restart reads the same ranks back (a domain per line alone would give its position).
  assert.equal(fs.readFileSync(path.join(dir, 'connector-domain-ranks.txt'), 'utf8').split('\n')[0], '1,google.com');
  // A day later the counts are due, the domain ranks only after a week.
  now += 25 * 60 * 60_000;
  asked.length = 0;
  assert.equal(d.due(), true);
  await d.refresh();
  assert.ok(!asked.includes(MAJESTIC), asked.join(' '));
  assert.ok(asked.some((u) => u.includes('pypistats')));
  // A week later: asked with its date (never with the ETag too: a server then ignores the date), unchanged (304),
  // nothing read, the ranks stay.
  now += 7 * 24 * 60 * 60_000;
  await d.refresh();
  assert.deepEqual(conditional, ['null|null', 'Mon, 30 Nov 2026 00:00:00 GMT|null']);
  assert.equal(d.rank('slack.com'), 290);
  assert.equal(d.ranksInfo().bytes, 0);
  // In a test without a fetch: never the network.
  const none = new PopularityData({ dir: path.join(dir, 'none') });
  none.ensure({ packages: ['npm:x'] });
  assert.equal(none.due(), false);
  assert.equal(none.ranksPending(), false, 'off the network nothing is on its way: picksReady never waits');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('GitHub list: v0.1 pages (server.json, GitHub facts in _meta) kept small (no READMEs), fetched once a week, read back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gh-'));
  let now = Date.parse('2026-12-01T00:00:00Z');
  const item = (name: string, stars: number) => ({
    server: {
      $schema: 'https://static.modelcontextprotocol.io/schemas/2025-09-29/server.schema.json',
      name,
      description: 'd',
      version: '1.0.0',
      repository: { url: `https://github.com/${name.replace(/^io\.github\./, '')}`, source: 'github' },
      remotes: [{ type: 'streamable-http', url: `https://${name.replace(/[/.]/g, '-')}.example.com/mcp/` }],
      packages: [
        { registryType: 'npm', identifier: '@x/y', version: '1.0.0', transport: { type: 'stdio' } },
        { registryType: 'pypi', identifier: 'Some_Tool', runtimeHint: 'uvx', version: '1.0.0', transport: { type: 'stdio' } },
        { registryType: 'oci', identifier: 'docker.io/x/y:1', transport: { type: 'stdio' } },
      ],
      _meta: {
        'io.modelcontextprotocol.registry/publisher-provided': {
          github: { stargazerCount: stars, isInOrganization: true, displayName: 'Nice', ownerAvatarUrl: 'https://avatars.githubusercontent.com/u/9?v=4', pushedAt: '2026-11-30T00:00:00Z', nameWithOwner: 'a/one', readme: 'y'.repeat(5000) },
        },
      },
    },
    _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', updatedAt: '2026-11-30T00:00:00Z' } },
  });
  const asked: URL[] = [];
  const f = (async (u: URL | string) => {
    const url = new URL(String(u));
    asked.push(url);
    const c = url.searchParams.get('cursor');
    return Response.json(c ? { servers: [item('io.github.b/two', 5)], metadata: {} } : { servers: [item('io.github.a/one', 10)], metadata: { nextCursor: 'n1' } });
  }) as typeof fetch;
  const file = path.join(dir, 'connector-github.json');
  const g = new GithubList({ file, fetch: f, now: () => now });
  await g.load();
  assert.equal(g.pending(), true, 'a fresh install: the list is on its way');
  await g.refresh();
  assert.equal(g.pending(), false);
  assert.equal(asked[0].pathname, '/v0.1/servers');
  assert.equal(asked[1].searchParams.get('cursor'), 'n1');
  assert.deepEqual(g.entries()[0], { name: 'io.github.a/one', displayName: 'Nice', stars: 10, org: true, pushedAt: '2026-11-30T00:00:00Z', avatar: 'https://avatars.githubusercontent.com/u/9?v=4', repo: 'a/one', urls: ['https://io-github-a-one.example.com/mcp'], packages: ['npm:@x/y', 'pypi:some-tool'] });
  assert.ok(fs.statSync(file).size < 2000, 'no READMEs kept');
  assert.ok(g.info().bytes > 10_000, 'the bytes of a refresh are counted');
  assert.equal(g.due(), false);
  now += 2 * 24 * 60 * 60_000;
  assert.equal(g.due(), false, 'not again within a week');
  now += 5 * 24 * 60 * 60_000;
  assert.equal(g.due(), true);
  const again = new GithubList({ file, network: false });
  await again.load();
  assert.equal(again.entries().length, 2);
  assert.equal(new GithubList({ file: path.join(dir, 'none.json'), network: false }).pending(), false, 'off the network: never pending');
  assert.equal(again.info().bytes, g.info().bytes);
  // GitHub's older v0 shape still reads the same.
  assert.deepEqual(githubEntry({ server: { name: 'x/y', packages: [{ name: 'z', runtime_hint: 'npx' }] }, 'x-github': { stargazer_count: 3, name_with_owner: 'X/Y' } }), { name: 'x/y', stars: 3, org: false, repo: 'x/y', urls: [], packages: ['npm:z'] });
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- The index ---------------------------------------------------------------------------------------------------

const item = (name: string, o: { status?: string; isLatest?: boolean; title?: string } = {}) => ({
  server: { name, title: o.title ?? name, description: 'd', version: '1.0.0', remotes: [{ type: 'streamable-http', url: `https://${name.replace('/', '.')}.example.com/mcp` }] },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: o.status ?? 'active', isLatest: o.isLatest ?? true } },
});
const convert = (server: Record<string, unknown>) => ({ id: String(server.name).split('/').pop()!, title: String(server.title), registryName: String(server.name), auth: { kind: 'none' } });

function fakeRegistry(pages: Record<string, { servers: unknown[]; next?: string }>) {
  const asked: URL[] = [];
  let fail = false;
  const f = (async (u: URL | string) => {
    const url = new URL(String(u));
    asked.push(url);
    if (fail) return new Response('down', { status: 503 });
    const p = pages[url.searchParams.get('cursor') ?? ''] ?? { servers: [] };
    return new Response(JSON.stringify({ servers: p.servers, metadata: p.next ? { nextCursor: p.next, count: p.servers.length } : { count: p.servers.length } }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { f, asked, setFail: (v: boolean) => (fail = v) };
}

test('index: a full fetch over pages, saved compact, read back; then only what changed; a failure keeps it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-index-'));
  const file = path.join(dir, 'connector-index.json');
  let now = Date.parse('2026-12-01T00:00:00Z');
  const reg1 = fakeRegistry({ '': { servers: [item('com.a/one'), item('com.a/two')], next: 'c1' }, c1: { servers: [item('com.a/three'), item('com.a/old', { status: 'deprecated' })] } });
  const idx = new ConnectorIndex({ file, fetch: reg1.f, convert, now: () => now });
  assert.equal(idx.ready(), false);
  assert.equal(idx.indexing(), true);
  assert.equal(idx.due(), true);
  await idx.refresh();
  assert.equal(idx.ready(), true);
  assert.deepEqual(
    idx.entries().map((m) => m.registryName),
    ['com.a/one', 'com.a/two', 'com.a/three'],
  );
  assert.equal(idx.get('com.a/two')?.source, 'registry');
  assert.equal(reg1.asked[0].searchParams.get('version'), 'latest');
  assert.equal(reg1.asked[0].searchParams.get('updated_since'), null);
  assert.equal(reg1.asked[1].searchParams.get('cursor'), 'c1');
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(!saved.includes('\n'), 'compact');
  assert.equal(JSON.parse(saved).entries.length, 3);
  assert.equal(idx.due(), false, 'not again before 6 hours');

  // A new service reads the file, without the network.
  const again = new ConnectorIndex({ file, network: false });
  await again.load();
  assert.equal(again.ready(), true);
  assert.equal(again.entries().length, 3);

  // 6 hours later: only what changed since the last read (a bit before it), one gone, one new, one changed.
  now += 6 * 60 * 60_000;
  const reg2 = fakeRegistry({ '': { servers: [item('com.a/two', { status: 'deleted' }), item('com.a/four'), item('com.a/one', { title: 'One v2' })] } });
  const idx2 = new ConnectorIndex({ file, fetch: reg2.f, convert, now: () => now });
  await idx2.load();
  assert.equal(idx2.due(), true);
  const v = idx2.version;
  await idx2.refresh();
  assert.ok(idx2.version > v);
  const since = reg2.asked[0].searchParams.get('updated_since');
  assert.ok(since && Date.parse(since) <= Date.parse('2026-12-01T00:00:00Z'), `since ${since}`);
  assert.deepEqual(
    idx2
      .entries()
      .map((m) => m.registryName)
      .sort(),
    ['com.a/four', 'com.a/one', 'com.a/three'],
  );
  assert.equal(idx2.get('com.a/one')?.title, 'One v2');

  // The registry is down: the last index stays, and no new try for half an hour.
  now += 6 * 60 * 60_000;
  reg2.setFail(true);
  await assert.rejects(idx2.refresh(), /503/);
  assert.equal(idx2.entries().length, 3);
  assert.equal(idx2.due(), false);
  now += 31 * 60_000;
  assert.equal(idx2.due(), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('index: a malformed page keeps the last index', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-index-'));
  const file = path.join(dir, 'connector-index.json');
  const now = Date.parse('2026-12-01T00:00:00Z');
  await new ConnectorIndex({ file, fetch: (async () => Response.json({ servers: [item('com.a/one')] })) as typeof fetch, convert, now: () => now }).refresh();
  // A week later the full fetch gets an answer with no servers array: the last index stays.
  const bad = new ConnectorIndex({ file, fetch: (async () => Response.json({ error: 'temporarily unavailable' })) as typeof fetch, convert, now: () => now + 7 * 24 * 60 * 60_000 });
  await assert.rejects(bad.refresh(), /list of servers/);
  assert.deepEqual(bad.entries().map((m) => m.registryName), ['com.a/one']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('index: never reaches the network in a test without an injected fetch, nor with TASKDESK_CONNECTOR_INDEX=off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-index-'));
  const idx = new ConnectorIndex({ file: path.join(dir, 'x.json') });
  assert.equal(idx.due(), false);
  assert.equal(idx.indexing(), false);
  await idx.refresh();
  assert.equal(idx.ready(), false);
  process.env.TASKDESK_CONNECTOR_INDEX = 'off';
  try {
    const f = fakeRegistry({});
    const off = new ConnectorIndex({ file: path.join(dir, 'y.json'), fetch: f.f, convert });
    await off.refresh();
    assert.equal(f.asked.length, 0);
  } finally {
    delete process.env.TASKDESK_CONNECTOR_INDEX;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- Icons -------------------------------------------------------------------------------------------------------

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
function deps(o: { addr?: string; status?: number; type?: string; body?: Buffer; location?: string; length?: number }): IconDeps & { gets: string[] } {
  const gets: string[] = [];
  return {
    gets,
    resolve: async () => [{ address: o.addr ?? '8.8.8.8', family: 4 }],
    get: async (url): Promise<IconResponse> => {
      gets.push(url.toString());
      const body = o.body ?? PNG;
      return {
        status: o.status ?? 200,
        headers: { 'content-type': o.type ?? 'image/png', ...(o.location ? { location: o.location } : {}), ...(o.length ? { 'content-length': String(o.length) } : {}) },
        body: (async function* () {
          for (let i = 0; i < body.length; i += 64 * 1024) yield body.subarray(i, i + 64 * 1024);
        })(),
        close: () => {},
      };
    },
  };
}

test('private, loopback, link-local and CGNAT addresses are refused, also inside IPv6', () => {
  for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.16.5.4', '172.31.255.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '::7f00:1', '64:ff9b::a00:1', '2002:a00:1::1', '192.0.2.1', '203.0.113.9', '2001:db8::1', '::ffff:198.51.100.1', 'not-an-ip'])
    assert.equal(privateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(privateAddress(ip), false, ip);
});

test('fetchIcon: private address, http, a redirect to http, too big, not an image, wrong bytes', async () => {
  const url = 'https://cdn.example.com/icon.png';
  const priv = deps({ addr: '10.0.0.7' });
  await assert.rejects(fetchIcon(url, priv), /private/);
  assert.equal(priv.gets.length, 0, 'never connected');
  await assert.rejects(fetchIcon('http://cdn.example.com/icon.png', deps({})), /https/);
  await assert.rejects(fetchIcon(url, deps({ status: 302, location: 'http://cdn.example.com/x.png' })), /https/);
  await assert.rejects(fetchIcon(url, deps({ body: Buffer.concat([PNG, Buffer.alloc(300 * 1024)]) })), /too big/);
  await assert.rejects(fetchIcon(url, deps({ length: 400 * 1024 })), /too big/);
  await assert.rejects(fetchIcon(url, deps({ type: 'text/html', body: Buffer.from('<html>') })), /not an image/);
  await assert.rejects(fetchIcon(url, deps({ type: 'image/png', body: Buffer.from('<svg></svg>') })), /not a png/);
  const ok = await fetchIcon(url, deps({}));
  assert.equal(ok.type, 'image/png');
});

async function get(pathname: string, d: IconDeps) {
  const server = http.createServer((_req, res) => void serveIcon(res, pathname, d));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
  } finally {
    server.close();
  }
}

test('icon route: only addresses the catalog named, served from the cache, SVG with its CSP', async () => {
  resetIcons();
  const svgUrl = 'https://cdn.example.com/logo.svg';
  const hash = iconHash(svgUrl);
  const d = deps({ type: 'image/svg+xml', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') });
  // Not named by the catalog: 404, nothing fetched.
  const unknown = await get(`/connector-icons/${hash}.svg`, d);
  assert.equal(unknown.status, 404);
  assert.equal(d.gets.length, 0);
  assert.equal((await get('/connector-icons/../../etc/passwd', d)).status, 404);
  assert.equal(iconPath(svgUrl), `/connector-icons/${hash}.svg`);
  assert.equal(iconPath('http://cdn.example.com/a.png'), null, 'https only');
  const ok = await get(`/connector-icons/${hash}.svg`, d);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/svg+xml');
  assert.equal(ok.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  // Cached on disk: the second time without a fetch.
  assert.equal((await get(`/connector-icons/${hash}.svg`, d)).status, 200);
  assert.equal(d.gets.length, 1);

  // A refused one answers 502 and is not tried again right away.
  const pngUrl = 'https://cdn.example.com/big.png';
  iconPath(pngUrl);
  const big = deps({ body: Buffer.concat([PNG, Buffer.alloc(300 * 1024)]) });
  assert.equal((await get(`/connector-icons/${iconHash(pngUrl)}.png`, big)).status, 502);
  assert.equal((await get(`/connector-icons/${iconHash(pngUrl)}.png`, big)).status, 502);
  assert.equal(big.gets.length, 1);
  const privUrl = 'https://intranet.example.com/i.png';
  iconPath(privUrl);
  const priv = deps({ addr: '192.168.0.10' });
  assert.equal((await get(`/connector-icons/${iconHash(privUrl)}.png`, priv)).status, 502);
  assert.equal(priv.gets.length, 0);
});

test('a team registry entry takes its registry name as its id, so Connect can add it', () => {
  const team = { id: 'acme-weather', title: 'Acme Weather', about: 'Forecasts', category: 'data', registryName: 'com.acme/weather', teamSource: 'https://registry.example.com', server: { transport: 'http', url: 'https://weather.example.com/mcp' }, auth: { kind: 'oauth' }, source: 'team' };
  const c = catalogRows({ kit: [team], registry: [] });
  assert.equal(catalogPage(c, {}, false).entries[0].id, 'com.acme/weather');
  assert.equal(c.find('acme-weather')?.e.title, 'Acme Weather');
});

test('takesAccounts: every connector that reaches an account of the person takes more than one, under names of their own', async () => {
  const { takesAccounts } = await import('./connectorcatalog.ts');
  for (const kind of ['key', 'oauth', 'cimd', 'oauth-app']) assert.equal(takesAccounts({ auth: { kind } }), true, kind);
  assert.equal(takesAccounts({ auth: { kind: 'account', provider: 'google' } }), true);
  assert.equal(takesAccounts({ auth: { kind: 'account', provider: 'microsoft' } }), true);
  // Nothing to sign in to: a second copy would be the same connector.
  assert.equal(takesAccounts({ auth: { kind: 'none' } }), false);
  assert.equal(takesAccounts({}), false);
  // GitHub is one sign-in for git, gh and its connector; a connector that drives this computer exists once.
  assert.equal(takesAccounts({ auth: { kind: 'account', provider: 'github' } }), false);
  assert.equal(takesAccounts({ auth: { kind: 'key' }, thisMachine: true }), false);
});

test('githubEntry keeps a long display name whole at 100 characters', () => {
  const item = {
    server: {
      name: 'io.github.example/server',
      _meta: { 'io.modelcontextprotocol.registry/publisher-provided': { github: { displayName: `${'d'.repeat(99)}\u{1F600}tail`, stargazerCount: 1 } } },
    },
  };
  assert.equal(githubEntry(item)?.displayName, 'd'.repeat(99));
});
