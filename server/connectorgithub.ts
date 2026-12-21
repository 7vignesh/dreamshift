// GitHub's MCP Registry (https://github.com/mcp, its API at api.mcp.github.com) as an overlay on the official index
// (docs/connectors-catalog.md "Sources"): about 1,400 servers GitHub lists, each with its repository's stars, whether
// an organization owns it, its last push, a display name and the owner's avatar. Fetched once a week in the background
// and kept small in <data>/connector-github.json (only these fields). The API cannot send less: 15 pages of at most 100
// servers, each with its whole README (up to 3.5 MB a page, about 25 MB a refresh, not compressed); it has no ETag or
// Last-Modified to ask with, and ignores `updated_since` and field lists, so a week is the gap. An official entry GitHub
// also lists is the catalog's source "github"; the catalog never runs anything from this list itself. Never in tests
// without an injected fetch; TASKDESK_CONNECTOR_INDEX=off turns it off with the index.
import fs from 'node:fs';
import path from 'node:path';
import { packageKey, repoKey } from './connectorpopularity.ts';
import { DATA_DIR } from './store.ts';
import { clip } from '../web/imagerefs.ts';

// v0.1: the official server.json shape with GitHub's facts in `_meta` (v0, which said `deprecation: true`, sent each
// README twice).
export const GITHUB_LIST = 'https://api.mcp.github.com/v0.1/servers';
export const GITHUB_MS = 7 * 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
const MAX_PAGES = 60;
const TIMEOUT_MS = 60_000;

/** One server of GitHub's list, as the catalog reads it. */
export type GithubEntry = {
  name: string;
  displayName?: string;
  stars: number | null;
  org: boolean;
  pushedAt?: string;
  avatar?: string;
  /** "owner/repo", lower case. */
  repo?: string;
  /** Remote addresses without a trailing slash, lower case. */
  urls: string[];
  /** "npm:<name>" / "pypi:<name>". */
  packages: string[];
};
type Stored = { v: 1; at: number; bytes?: number; entries: GithubEntry[] };

export const bareUrl = (u: unknown) => (typeof u === 'string' ? u.trim().replace(/\/+$/, '').toLowerCase() : '');
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const https = (v: unknown) => (typeof v === 'string' && /^https:\/\//.test(v) && v.length <= 500 ? v : undefined);
const HINT: Record<string, string> = { npx: 'npm', node: 'npm', uvx: 'pypi', uv: 'pypi', python: 'pypi', pip: 'pypi' };

const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** One item of a page as we keep it; null when it has no name. v0.1: `server` is a server.json, GitHub's facts are in
 *  its `_meta["io.modelcontextprotocol.registry/publisher-provided"].github`; v0 (`x-github`, snake case) is read too. */
export function githubEntry(item: unknown): GithubEntry | null {
  const o = obj(item);
  const s = obj(o.server);
  const g = obj(obj(obj(s._meta)['io.modelcontextprotocol.registry/publisher-provided']).github);
  const v0 = obj(o['x-github']);
  const x: Record<string, unknown> = {
    name_with_owner: g.nameWithOwner ?? v0.name_with_owner,
    display_name: g.displayName ?? v0.display_name,
    stargazer_count: g.stargazerCount ?? v0.stargazer_count,
    is_in_organization: g.isInOrganization ?? v0.is_in_organization,
    pushed_at: g.pushedAt ?? v0.pushed_at,
    owner_avatar_url: g.ownerAvatarUrl ?? v0.owner_avatar_url,
  };
  const name = str(s.name);
  if (!name || name.length > 200) return null;
  const repository = (s.repository && typeof s.repository === 'object' ? s.repository : {}) as Record<string, unknown>;
  const repo = repoKey(repository.url) ?? (typeof x.name_with_owner === 'string' ? repoKey(`https://github.com/${x.name_with_owner}`) : null);
  const remotes = Array.isArray(s.remotes) ? s.remotes : [];
  const packages = Array.isArray(s.packages) ? s.packages : [];
  return {
    name,
    ...(str(x.display_name) ? { displayName: clip(String(x.display_name), 100) } : {}),
    stars: typeof x.stargazer_count === 'number' ? x.stargazer_count : null,
    org: x.is_in_organization === true,
    ...(str(x.pushed_at) ? { pushedAt: String(x.pushed_at) } : {}),
    ...(https(x.owner_avatar_url) ? { avatar: https(x.owner_avatar_url) } : {}),
    ...(repo ? { repo } : {}),
    urls: remotes.map((r) => bareUrl((r as Record<string, unknown>)?.url)).filter(Boolean),
    packages: packages
      .map((p) => {
        const q = obj(p);
        if (q.registryType !== undefined) return packageKey({ type: q.registryType, name: q.identifier });
        return packageKey({ type: HINT[String(q.runtime_hint)] ?? q.registry_name, name: q.name });
      })
      .filter((k): k is string => !!k),
  };
}

export type GithubOpts = { file?: string; fetch?: typeof fetch; now?: () => number; network?: boolean; base?: string };

export class GithubList {
  private list: GithubEntry[] = [];
  private at = 0;
  private bytes = 0;
  private lastTry = 0;
  private loaded: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  version = 0;
  private readonly file: string;
  private readonly opts: GithubOpts;
  constructor(opts: GithubOpts = {}) {
    this.opts = opts;
    this.file = opts.file ?? path.join(DATA_DIR, 'connector-github.json');
  }
  private now() {
    return this.opts.now?.() ?? Date.now();
  }
  private network(): boolean {
    if (this.opts.network !== undefined) return this.opts.network;
    if (process.env.TASKDESK_CONNECTOR_INDEX === 'off' || process.env.TASKDESK_DEMO === '1') return false;
    return !!this.opts.fetch || !process.env.NODE_TEST_CONTEXT;
  }
  entries(): GithubEntry[] {
    return this.list;
  }
  /** When the list was fetched and what that cost in bytes. */
  info(): { at: number; bytes: number; entries: number } {
    return { at: this.at, bytes: this.bytes, entries: this.list.length };
  }
  load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const s = JSON.parse(await fs.promises.readFile(this.file, 'utf8')) as Stored;
        if (s?.v === 1 && Array.isArray(s.entries)) {
          this.list = s.entries;
          this.at = s.at || 0;
          this.bytes = s.bytes || 0;
          this.version++;
        }
      } catch {}
    })();
    return this.loaded;
  }
  ensure(): void {
    void this.load()
      .then(() => {
        if (this.due()) void this.refresh().catch(() => {});
      })
      .catch(() => {});
  }
  /** Whether the list is missing but still on its way (a fetch runs or is due; never off the network). */
  pending(): boolean {
    return !this.list.length && this.network() && (!!this.running || this.due());
  }
  due(): boolean {
    if (!this.network() || this.running) return false;
    const now = this.now();
    if (this.lastTry > this.at && now - this.lastTry < RETRY_MS) return false;
    return now - this.at >= GITHUB_MS;
  }
  refresh(): Promise<void> {
    if (this.running) return this.running;
    if (!this.network()) return Promise.resolve();
    this.running = this.fetchNow()
      .catch((e) => {
        console.log(`[connector-github] fetch failed, keeping the last list: ${(e as Error).message}`);
        throw e;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }
  private async fetchNow() {
    await this.load();
    const started = this.now();
    this.lastTry = started;
    const f = this.opts.fetch ?? fetch;
    const out = new Map<string, GithubEntry>();
    let cursor: string | null = null;
    let bytes = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const u = new URL(this.opts.base ?? GITHUB_LIST);
      u.searchParams.set('limit', '100');
      if (cursor) u.searchParams.set('cursor', cursor);
      const r = await f(u, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!r.ok) throw new Error(`api.mcp.github.com answered ${r.status}`);
      const text = await r.text();
      bytes += Buffer.byteLength(text);
      const j = JSON.parse(text) as { servers?: unknown; metadata?: { next_cursor?: unknown; nextCursor?: unknown } };
      for (const item of Array.isArray(j?.servers) ? j.servers : []) {
        const e = githubEntry(item);
        if (e) out.set(e.name, e);
      }
      const nc = j?.metadata?.next_cursor ?? j?.metadata?.nextCursor;
      cursor = typeof nc === 'string' && nc ? nc : null;
      if (!cursor) break;
    }
    if (!out.size) throw new Error('an empty list');
    this.list = [...out.values()];
    this.at = started;
    this.bytes = bytes;
    this.version++;
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify({ v: 1, at: this.at, bytes, entries: this.list } satisfies Stored));
    await fs.promises.rename(tmp, this.file);
  }
}

let shared: GithubList | null = null;
export function githubList(): GithubList {
  shared ??= new GithubList();
  return shared;
}
export function setGithubList(g: GithubList | null) {
  shared = g;
}
