// One index of the official MCP Registry for the whole service (docs/connectors-catalog.md "The catalog API"): a full
// fetch once, then only what changed (`updated_since`) every 6 hours, and a full one again once a week (it also
// drops entries the incremental reads cannot see go, and picks up a changed `fromRegistry`). Only the latest version
// of each server and only active ones; each is converted by the kit's one reader `fromRegistry`
// (kit/lib/manifest.mjs, origin "registry": its _meta is never read) and kept in <data>/connector-index.json (compact JSON, read and written asynchronously).
// No request ever waits for it: until the first index is there, the catalog has the built-in and team entries and
// says `indexing: true`. A failed fetch keeps the last index and is tried again after 30 minutes.
// Never in tests: under `node --test` (NODE_TEST_CONTEXT) the index only fetches with an injected fetch, and
// TASKDESK_CONNECTOR_INDEX=off turns the network off anywhere (a test instance, an air-gapped server).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { iconPath } from './connectoricons.ts';
import { githubList } from './connectorgithub.ts';
import { popularityData } from './connectorpopularity.ts';
import { ROOT } from './routes/router.ts';
import { DATA_DIR } from './store.ts';

export const REGISTRY = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const META = 'io.modelcontextprotocol.registry/official';
const PAGE = 100;
const MAX_PAGES = 2000;
export const UPDATE_MS = 6 * 60 * 60_000;
export const FULL_MS = 7 * 24 * 60 * 60_000;
const RETRY_MS = 30 * 60_000;
/** An incremental read starts this much before the last one started (clocks, entries published while it ran). */
const OVERLAP_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 30_000;

/** A connector as the kit's one reader (`fromRegistry`, kit/lib/manifest.mjs) gives it; the catalog reads these fields. */
export type Manifest = {
  id: string;
  title?: string;
  about?: string;
  publisher?: { name?: string; domain?: string };
  icon?: string;
  category?: string;
  registryName?: string;
  version?: string;
  websiteUrl?: string;
  /** The repository's address. */
  repository?: string;
  /** Our setups and team files: the service's domain (for its reach, connectorpopularity.ts). */
  serviceDomain?: string;
  server?: { transport?: string; url?: string; package?: { type?: string; name?: string; version?: string }; command?: string; [k: string]: unknown };
  auth?: { kind?: string; keys?: { name: string; label?: string; help?: string; url?: string; shared?: boolean }[]; provider?: string; help?: string; url?: string };
  vars?: { name: string; label?: string; help?: string; required?: boolean; default?: string | null }[];
  thisMachine?: boolean;
  /** A thisMachine setup's computers (Node's process.platform names); without it, every one. */
  platforms?: string[];
  tools?: unknown;
  note?: string;
  /** Our setups: why the setup exists (kit/connectors/README.md). */
  setup?: { why?: string; reason?: string; beats?: string | null };
  source?: string;
  unsupported?: unknown;
};
export type Convert = (server: Record<string, unknown>, opts?: { origin?: string }) => Manifest | null | undefined;
type Stored = { v: 2; fullAt: string | null; startedAt: string | null; entries: Manifest[] };

export type IndexOpts = {
  file?: string;
  fetch?: typeof fetch;
  convert?: Convert;
  now?: () => number;
  base?: string;
  /** false: never reach the network (tests without a fetch, TASKDESK_CONNECTOR_INDEX=off, demo). */
  network?: boolean;
};

/** The kit's converter (kit/lib/manifest.mjs `fromRegistry`), loaded once. */
let kitConvert: Promise<Convert> | null = null;
function loadConvert(): Promise<Convert> {
  kitConvert ??= (async () => {
    const file = path.join(ROOT, 'kit', 'lib', 'manifest.mjs');
    const mod = (await import(pathToFileURL(file).href)) as { fromRegistry?: Convert };
    if (typeof mod.fromRegistry !== 'function') throw new Error('the kit has no fromRegistry');
    return mod.fromRegistry;
  })().catch((e) => {
    kitConvert = null;
    throw e;
  });
  return kitConvert;
}

export class ConnectorIndex {
  private byName = new Map<string, Manifest>();
  private loaded: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private fullAt = 0;
  private startedAt = 0;
  private lastTry = 0;
  private haveIndex = false;
  private list: Manifest[] | null = null;
  /** Goes up with every change of the entries (the catalog caches its sorted list by it). */
  version = 0;
  private readonly file: string;
  private readonly opts: IndexOpts;

  constructor(opts: IndexOpts = {}) {
    this.opts = opts;
    this.file = opts.file ?? path.join(DATA_DIR, 'connector-index.json');
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  private network(): boolean {
    if (this.opts.network !== undefined) return this.opts.network;
    if (process.env.TASKDESK_CONNECTOR_INDEX === 'off' || process.env.TASKDESK_DEMO === '1') return false;
    return !!this.opts.fetch || !process.env.NODE_TEST_CONTEXT;
  }

  /** Whether an index is there (read from the file or fetched); false: the catalog says `indexing`. */
  ready(): boolean {
    return this.haveIndex;
  }

  /** No index yet, and one is on its way (false when the network is off: then there will be none). */
  indexing(): boolean {
    return !this.haveIndex && this.network();
  }

  /** The entries (registry manifests), in registry name order. */
  entries(): Manifest[] {
    this.list ??= [...this.byName.values()];
    return this.list;
  }

  /** The entry of a registry name. */
  get(name: string): Manifest | undefined {
    return this.byName.get(name);
  }

  /** Reads the file once (later calls wait for the same read). */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      let raw: string;
      try {
        raw = await fs.promises.readFile(this.file, 'utf8');
      } catch {
        return;
      }
      try {
        const s = JSON.parse(raw) as Stored;
        // v1 came from an older reader (no repository, trust instead of source): fetched again in full.
        if (s?.v !== 2 || !Array.isArray(s.entries)) return;
        this.set(s.entries);
        this.fullAt = s.fullAt ? Date.parse(s.fullAt) || 0 : 0;
        this.startedAt = s.startedAt ? Date.parse(s.startedAt) || 0 : 0;
        this.haveIndex = true;
      } catch (e) {
        console.log(`[connector-index] ${this.file} unreadable, fetching again: ${(e as Error).message}`);
      }
    })();
    return this.loaded;
  }

  private set(entries: Manifest[]) {
    this.byName = new Map();
    for (const m of entries) if (m && typeof m.registryName === 'string') this.byName.set(m.registryName, m);
    this.changed();
  }

  private changed() {
    this.list = null;
    this.version++;
    // Their icons may be fetched from now on (connectoricons.ts allows only addresses the catalog named).
    for (const m of this.byName.values()) iconPath(m.icon);
  }

  /** Starts a read of the file and, when due, a fetch in the background. Never waits for either. */
  ensure(): void {
    void this.load()
      .then(() => {
        if (this.due()) void this.refresh().catch(() => {});
      })
      .catch(() => {});
  }

  /** Whether a fetch is due: none yet, the last one 6 h ago (a full one after a week), and none failed just now. */
  due(): boolean {
    if (!this.network() || this.running) return false;
    const now = this.now();
    // The last try failed (a success sets startedAt to it): not again for 30 minutes.
    if (this.lastTry > this.startedAt && now - this.lastTry < RETRY_MS) return false;
    return !this.haveIndex || now - this.startedAt >= UPDATE_MS || now - this.fullAt >= FULL_MS;
  }

  /** Fetches now (full or incremental) unless one runs; resolves when it is done. A failure keeps the last index. */
  refresh(): Promise<void> {
    if (this.running) return this.running;
    if (!this.network()) return Promise.resolve();
    this.running = this.fetchNow()
      .catch((e) => {
        console.log(`[connector-index] fetch failed, keeping the last index: ${(e as Error).message}`);
        throw e;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async fetchNow(): Promise<void> {
    await this.load();
    const started = this.now();
    this.lastTry = started;
    const convert = this.opts.convert ?? (await loadConvert());
    const full = !this.haveIndex || started - this.fullAt >= FULL_MS;
    const since = full ? null : new Date(Math.max(0, this.startedAt - OVERLAP_MS)).toISOString();
    const next = full ? new Map<string, Manifest>() : new Map(this.byName);
    const doFetch = this.opts.fetch ?? fetch;
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const u = new URL(this.opts.base ?? REGISTRY);
      u.searchParams.set('limit', String(PAGE));
      u.searchParams.set('version', 'latest');
      if (since) u.searchParams.set('updated_since', since);
      if (cursor) u.searchParams.set('cursor', cursor);
      const r = await doFetch(u, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`registry answered ${r.status}`);
      const j = (await r.json()) as { servers?: unknown; metadata?: { nextCursor?: unknown } } | null;
      // A malformed page is a failed fetch (keep the last index), never an empty one.
      if (!j || !Array.isArray(j.servers)) throw new Error('the registry did not answer a list of servers');
      for (const item of j.servers) {
        const server = item && typeof item === 'object' ? ((item as Record<string, unknown>).server as Record<string, unknown> | undefined) : undefined;
        const meta = ((item as Record<string, unknown>)?._meta as Record<string, unknown> | undefined)?.[META] as Record<string, unknown> | undefined;
        const name = typeof server?.name === 'string' ? server.name : null;
        if (!server || !name) continue;
        // Gone, deprecated or an older version: out (an incremental read sees a server leave this way).
        if (meta?.status !== 'active' || meta?.isLatest === false) {
          next.delete(name);
          continue;
        }
        let m: Manifest | null | undefined;
        try {
          m = convert(server, { origin: 'registry' });
        } catch {
          m = null;
        }
        if (!m || typeof m.id !== 'string') {
          next.delete(name);
          continue;
        }
        next.set(name, { ...m, registryName: typeof m.registryName === 'string' ? m.registryName : name, source: 'registry' });
      }
      const nc = j?.metadata?.nextCursor;
      cursor = typeof nc === 'string' && nc ? nc : null;
      if (!cursor) break;
    }
    this.byName = next;
    this.changed();
    this.startedAt = started;
    if (full) this.fullAt = started;
    this.haveIndex = true;
    await this.save();
  }

  private async save() {
    const s: Stored = { v: 2, fullAt: this.fullAt ? new Date(this.fullAt).toISOString() : null, startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null, entries: this.entries() };
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(s));
    await fs.promises.rename(tmp, this.file);
  }
}

let shared: ConnectorIndex | null = null;
/** The service's one index. */
export function connectorIndex(): ConnectorIndex {
  shared ??= new ConnectorIndex();
  return shared;
}
/** Tests: use this index instead. */
export function setConnectorIndex(i: ConnectorIndex | null) {
  shared = i;
}

/** At service start: read the file, fetch when due, and look again every hour (a fetch only every 6 h); the same for
 *  GitHub's list (once a day) and the domain ranks (once a week). The ranks too: without them the short lists of a
 *  fresh install (the setup agent's connectors, the phones' Connect a service) went by GitHub stars alone. */
export function startConnectorIndex(): void {
  const i = connectorIndex();
  const g = githubList();
  const p = popularityData();
  i.ensure();
  g.ensure();
  p.ensure();
  setInterval(() => {
    i.ensure();
    g.ensure();
    p.ensure();
  }, 60 * 60_000).unref();
}
