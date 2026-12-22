// How much an entry of the connector catalog is used (docs/connectors-catalog.md "Popularity"): one score from 0 to 1
// per entry, the larger of two parts, and never a bonus for being ours.
//   usage  how much the MCP server itself is used: its repository's GitHub stars and its package's monthly downloads
//          (npm, PyPI), each on a log scale, the larger of the two;
//   reach  how much the service behind it is used: the rank of its domain in the Majestic Million
//          (https://majestic.com/reports/majestic-million, CC BY 3.0, Majestic-12 Ltd), only a domain we can trust: a
//          verified registry namespace (never io.github.*), or for our setups and team files their `websiteUrl` /
//          `_meta.serviceDomain`. Never a domain from a description or an unverified address. One reach per domain.
// The data comes from the network in the background and is kept in <data>/: the top 100,000 of the Majestic Million
// once a week (connector-domain-ranks.txt; read as it streams in and only as far as rank 100,000, asked with its date
// or ETag so an unchanged list costs nothing), downloads and stars once a day (connector-popularity.json). No request waits
// for it; an entry without data scores 0 on that part. Never in tests (injected fetch only), off with
// TASKDESK_CONNECTOR_INDEX=off, and TASKDESK_DOMAIN_RANKS_URL=off leaves reach out (or names an https CSV to use
// instead: Majestic's columns, "rank,domain" lines or one domain per line in rank order).
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.ts';

// The rule itself is the kit's (kit/lib/popularity.mjs).
export { DOMAIN_RANKS_URL, KEEP_RANKS, LOW_USAGE_REACH, PICKS_SIZE, REACH_WEIGHT, SHARED_HOSTS, USAGE_FLOOR, hostOf, lowUsage, oneReachPerDomain, packageKey, popularityOf, rankOf, reachScore, readRanks, repoKey, trustedDomain, usageScore } from '../kit/lib/popularity.mjs';
export type { Parts, Scored } from '../kit/lib/popularity.mjs';
import { DOMAIN_RANKS_URL, readRanks } from '../kit/lib/popularity.mjs';

// --- The data ------------------------------------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60_000;
export const RANKS_MS = 7 * DAY_MS;
export const COUNTS_MS = DAY_MS;
const RETRY_MS = 60 * 60_000;
const NPM_POINT = 'https://api.npmjs.org/downloads/point/last-month/';
const PYPI_RECENT = (name: string) => `https://pypistats.org/api/packages/${encodeURIComponent(name)}/recent`;
const GITHUB_REPO = (repo: string) => `https://api.github.com/repos/${repo}`;
/** PyPI Stats asks for a gentle rate. */
const PYPI_GAP_MS = 1_000;
const TIMEOUT_MS = 30_000;

type Count = [n: number | null, at: number];
type Ranks = { at: number; try: number; url: string | null; etag: string | null; modified: string | null; bytes: number };
type Stored = { v: 1; ranks: Ranks; downloads: Record<string, Count>; stars: Record<string, Count> };
const NO_RANKS: Ranks = { at: 0, try: 0, url: null, etag: null, modified: null, bytes: 0 };

export type PopularityOpts = { dir?: string; fetch?: typeof fetch; now?: () => number; network?: boolean; sleep?: (ms: number) => Promise<void> };

/** Ranks, downloads and stars as the catalog reads them. */
export interface PopularityLookup {
  rank(domain: string): number | null;
  downloads(key: string): number | null;
  stars(repo: string): number | null;
}

export class PopularityData implements PopularityLookup {
  private ranks = new Map<string, number>();
  private s: Stored = { v: 1, ranks: { ...NO_RANKS }, downloads: {}, stars: {} };
  private loaded: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private pending: { packages: Set<string>; repos: Set<string> } = { packages: new Set(), repos: new Set() };
  /** Goes up with every change (the catalog builds its rows again). */
  version = 0;
  private readonly dir: string;
  private readonly opts: PopularityOpts;
  constructor(opts: PopularityOpts = {}) {
    this.opts = opts;
    this.dir = opts.dir ?? DATA_DIR;
  }
  private get file() {
    return path.join(this.dir, 'connector-popularity.json');
  }
  private get ranksFile() {
    return path.join(this.dir, 'connector-domain-ranks.txt');
  }
  private now() {
    return this.opts.now?.() ?? Date.now();
  }
  private network(): boolean {
    if (this.opts.network !== undefined) return this.opts.network;
    if (process.env.TASKDESK_CONNECTOR_INDEX === 'off' || process.env.TASKDESK_DEMO === '1') return false;
    return !!this.opts.fetch || !process.env.NODE_TEST_CONTEXT;
  }

  rank(domain: string): number | null {
    return this.ranks.get(domain) ?? null;
  }
  /** Whether the domain ranks are there (without them every entry's reach is 0 and stars alone would order the list). */
  hasRanks(): boolean {
    return this.ranks.size > 0;
  }
  /** Whether the domain ranks are missing but still on their way (a fetch runs or is due; never off the network). */
  ranksPending(): boolean {
    return !this.hasRanks() && this.network() && !!this.ranksUrl() && (!!this.running || this.ranksDue(this.now()));
  }
  downloads(key: string): number | null {
    return this.s.downloads[key]?.[0] ?? null;
  }
  stars(repo: string): number | null {
    return this.s.stars[repo]?.[0] ?? null;
  }

  load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const j = JSON.parse(await fs.promises.readFile(this.file, 'utf8')) as Stored;
        if (j?.v === 1) this.s = { v: 1, ranks: { ...NO_RANKS, ...j.ranks }, downloads: j.downloads ?? {}, stars: j.stars ?? {} };
      } catch {}
      try {
        const url = this.ranksUrl();
        // Never use saved ranks when reach is off (TASKDESK_DOMAIN_RANKS_URL=off) or from another list address.
        if (url && (!this.s.ranks.url || this.s.ranks.url === url))
          this.ranks = (await readRanks(new Blob([await fs.promises.readFile(this.ranksFile)]).stream())).ranks;
      } catch {}
      this.version++;
    })();
    return this.loaded;
  }

  /** Asks for the data of these packages and repositories, and fetches what is due in the background. */
  ensure(want: { packages?: Iterable<string>; repos?: Iterable<string> } = {}): void {
    for (const p of want.packages ?? []) this.pending.packages.add(p);
    for (const r of want.repos ?? []) this.pending.repos.add(r);
    void this.load()
      .then(() => {
        if (this.due()) void this.refresh().catch(() => {});
      })
      .catch(() => {});
  }

  private ranksUrl(): string | null {
    const v = process.env.TASKDESK_DOMAIN_RANKS_URL?.trim();
    if (v === 'off') return null;
    if (v) return /^https:\/\//.test(v) ? v : null;
    return DOMAIN_RANKS_URL;
  }
  private ranksDue(now: number) {
    const r = this.s.ranks;
    const url = this.ranksUrl();
    return !!url && (now - r.at >= RANKS_MS || r.url !== url) && now - r.try >= RETRY_MS;
  }

  private stale(c: Count | undefined) {
    return !c || this.now() - c[1] >= COUNTS_MS;
  }

  /** Whether anything is due: the domain ranks after a week (an hour after a failed try), a count after a day. */
  due(): boolean {
    if (!this.network() || this.running) return false;
    const now = this.now();
    if (this.ranksDue(now)) return true;
    for (const p of this.pending.packages) if (this.stale(this.s.downloads[p])) return true;
    for (const r of this.pending.repos) if (this.stale(this.s.stars[r])) return true;
    return false;
  }

  refresh(): Promise<void> {
    if (this.running) return this.running;
    if (!this.network()) return Promise.resolve();
    this.running = this.fetchNow().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private get f(): typeof fetch {
    return this.opts.fetch ?? fetch;
  }
  private async getJson(url: string): Promise<unknown> {
    const r = await this.f(url, { headers: { accept: 'application/json', 'user-agent': 'dreamshift-connector-catalog' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} answered ${r.status}`), { status: r.status });
    return r.json();
  }
  private sleep(ms: number) {
    return this.opts.sleep ? this.opts.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms));
  }

  private async fetchNow(): Promise<void> {
    await this.load();
    const now = this.now();
    const url = this.ranksUrl();
    if (url && this.ranksDue(now)) {
      this.s.ranks.try = now;
      try {
        await this.fetchRanks(url);
        // The ranks count most: the short lists (connectorpicks.ts) build again now, not after every count is in.
        this.version++;
      } catch (e) {
        console.log(`[connector-popularity] domain ranks not fetched, keeping the last ones: ${(e as Error).message}`);
      }
    }
    await this.fetchDownloads().catch((e) => console.log(`[connector-popularity] downloads: ${(e as Error).message}`));
    await this.fetchStars().catch((e) => console.log(`[connector-popularity] stars: ${(e as Error).message}`));
    this.version++;
    await this.save();
  }

  /** The domain ranks: asked with the last Last-Modified or ETag (304: unchanged), read only as far as rank 100,000. */
  private async fetchRanks(url: string) {
    const r0 = this.s.ranks;
    const same = r0.url === url && this.ranks.size > 0;
    const headers: Record<string, string> = { 'user-agent': 'dreamshift-connector-catalog' };
    // If-Modified-Since when the list had a date, else the ETag: never both, a server must then ignore the date, and
    // Apache's compressed answers carry an ETag ("…-br") it does not match again, so the date is what works there.
    if (same && r0.modified) headers['if-modified-since'] = r0.modified;
    else if (same && r0.etag) headers['if-none-match'] = r0.etag;
    const r = await this.f(url, { headers, signal: AbortSignal.timeout(300_000) });
    if (r.status === 304 && same) {
      this.s.ranks = { ...r0, at: this.now(), bytes: 0 };
      return;
    }
    if (!r.ok || !r.body) throw new Error(`${new URL(url).host} answered ${r.status}`);
    const { ranks, bytes } = await readRanks(r.body);
    if (ranks.size < 1000) throw new Error(`only ${ranks.size} domains`);
    this.ranks = ranks;
    // Kept as rank,domain lines (about 1.4 MB for the top 100,000), so a restart reads the same ranks back: a domain
    // per line alone would give each one its position, not its rank (the list has gaps).
    const lines = [...ranks.entries()].sort((a, b) => a[1] - b[1]).map(([d, r]) => `${r},${d}`);
    await fs.promises.mkdir(this.dir, { recursive: true });
    const tmp = `${this.ranksFile}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, `${lines.join('\n')}\n`);
    await fs.promises.rename(tmp, this.ranksFile);
    this.s.ranks = { at: this.now(), try: r0.try, url, etag: r.headers.get('etag'), modified: r.headers.get('last-modified'), bytes };
  }

  /** What the last refresh of the domain ranks cost: bytes read (0 when the list had not changed). */
  ranksInfo(): { at: number; bytes: number; domains: number } {
    return { at: this.s.ranks.at, bytes: this.s.ranks.bytes, domains: this.ranks.size };
  }

  private async fetchDownloads() {
    const due = [...this.pending.packages].filter((p) => this.stale(this.s.downloads[p]));
    const npm = due.filter((p) => p.startsWith('npm:')).map((p) => p.slice(4));
    const pypi = due.filter((p) => p.startsWith('pypi:')).map((p) => p.slice(5));
    const at = this.now();
    // npm: unscoped names 128 at a time (its bulk form), scoped ones each on its own.
    const plain = npm.filter((n) => !n.startsWith('@'));
    for (let i = 0; i < plain.length; i += 128) {
      const batch = plain.slice(i, i + 128);
      try {
        const j = (await this.getJson(NPM_POINT + batch.map(encodeURIComponent).join(','))) as Record<string, unknown>;
        for (const n of batch) {
          const v = batch.length === 1 ? j : (j?.[n] as Record<string, unknown> | null);
          this.s.downloads[`npm:${n}`] = [typeof v?.downloads === 'number' ? v.downloads : null, at];
        }
      } catch {
        for (const n of batch) this.s.downloads[`npm:${n}`] = [this.s.downloads[`npm:${n}`]?.[0] ?? null, at];
      }
    }
    for (const n of npm.filter((x) => /^@[a-z0-9._~-]+\/[a-z0-9._~-]+$/i.test(x))) {
      try {
        const j = (await this.getJson(NPM_POINT + n)) as Record<string, unknown>;
        this.s.downloads[`npm:${n}`] = [typeof j?.downloads === 'number' ? j.downloads : null, at];
      } catch {
        this.s.downloads[`npm:${n}`] = [this.s.downloads[`npm:${n}`]?.[0] ?? null, at];
      }
    }
    for (const [i, n] of pypi.entries()) {
      if (i) await this.sleep(PYPI_GAP_MS);
      try {
        const j = (await this.getJson(PYPI_RECENT(n))) as { data?: { last_month?: unknown } };
        this.s.downloads[`pypi:${n}`] = [typeof j?.data?.last_month === 'number' ? j.data.last_month : null, at];
      } catch (e) {
        this.s.downloads[`pypi:${n}`] = [this.s.downloads[`pypi:${n}`]?.[0] ?? null, at];
        if ((e as { status?: number }).status === 429) break;
      }
    }
  }

  /** Stars of repositories the GitHub list does not carry (our setups, team files): GitHub's API without a token. */
  private async fetchStars() {
    const at = this.now();
    for (const repo of [...this.pending.repos].filter((r) => this.stale(this.s.stars[r]))) {
      try {
        const j = (await this.getJson(GITHUB_REPO(repo))) as { stargazers_count?: unknown };
        this.s.stars[repo] = [typeof j?.stargazers_count === 'number' ? j.stargazers_count : null, at];
      } catch (e) {
        // Out of the 60 calls an hour without a token: the rest waits for the next round.
        if ((e as { status?: number }).status === 403 || (e as { status?: number }).status === 429) break;
        this.s.stars[repo] = [this.s.stars[repo]?.[0] ?? null, at];
      }
    }
  }

  private async save() {
    await fs.promises.mkdir(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(this.s));
    await fs.promises.rename(tmp, this.file);
  }
}

let shared: PopularityData | null = null;
export function popularityData(): PopularityData {
  shared ??= new PopularityData();
  return shared;
}
export function setPopularityData(p: PopularityData | null) {
  shared = p;
}
