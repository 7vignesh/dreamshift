// The API router and what the route modules share: the Host and Origin checks, JSON in and out, the demo data.
import crypto from 'node:crypto';
import type http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { Ctx } from '../ctx.ts';
import { isServer, publicHosts } from '../mode.ts';
import { toWire } from '../publictask.ts';

/** One route module's handler: true when it answered the request, false to let the next module try. */
export type Route = (ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean> | boolean;

export class Router {
  private routes: Route[] = [];

  add(route: Route) {
    this.routes.push(route);
  }

  async handle(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    for (const route of this.routes) if (await route(ctx, req, res, url)) return;
    json(res, 404, { error: 'Not found' });
  }
}

/** Host names the API, the media files and the web UI answer to. */
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', 'taskdesk.localhost', 'dreamshift.localhost'];
const PUBLIC_HOSTS = publicHosts();

/** Connections that came in on the unix socket (TASKDESK_SOCKET), not on the TCP port. */
const socketConns = new WeakSet<net.Socket>();
export const markSocketConn = (conn: net.Socket) => void socketConns.add(conn);
export const viaSocket = (req: http.IncomingMessage) => socketConns.has(req.socket);

/** The host name a request was sent to, without the port. On the unix socket the proxy in front (the Dreamshift network
 * node's serve) sends Host: localhost and the real name in X-Forwarded-Host, so that one counts there (missing = no host). */
export function requestHost(req: http.IncomingMessage): string {
  const raw = viaSocket(req) ? req.headers['x-forwarded-host'] : req.headers.host;
  if (typeof raw !== 'string' || raw.includes(',')) return '';
  return raw.replace(/:\d+$/, '');
}

export const allowedHost = (req: http.IncomingMessage) => {
  const host = requestHost(req);
  return LOCAL_HOSTS.includes(host) || PUBLIC_HOSTS.includes(host.toLowerCase());
};
/** The server's name on its Dreamshift network (docs/mesh.md), when it has one. */
const MESH_NAME = meshName();
export function meshName(env = process.env): string | null {
  const name = env.TASKDESK_MESH_NAME?.trim().toLowerCase();
  return isServer() && env.TASKDESK_MESH_CONTROL?.trim() && name && /^[a-z0-9.-]+$/.test(name) ? name : null;
}
/**
 * The ports a loopback page of this service is on: the service's own (TASKDESK_PORT) and, outside server mode, the
 * Vite dev server (`pnpm dev`, port 5271 in vite.config.ts), which proxies /ws and /api here with its page's Origin.
 * Any other loopback port is another program's page (on a shared server: possibly another person's), never ours.
 */
export function loopbackPorts(env = process.env, server = isServer()): string[] {
  const own = String(Number(env.TASKDESK_PORT ?? 5270));
  return server ? [own] : [own, '5271'];
}
const LOOPBACK_PORTS = loopbackPorts();
/**
 * Pages served from this service, the whole origin compared: localhost on its own port (`loopbackPorts`), (server
 * mode) the public names over https on the default port, and the server's name on its Dreamshift network over plain
 * http (no port): the desktop app's helper (mesh/meshclient) turns its own page's Origin into that one, and the network
 * itself is encrypted end to end. Without it the page's WebSocket is refused and the app stays "offline · view only".
 */
export function originAllowed(origin: string, hosts: string[], mesh: string | null, ports: string[] = LOOPBACK_PORTS): boolean {
  const local = /^http:\/\/(127\.0\.0\.1|localhost|taskdesk\.localhost|dreamshift\.localhost)(?::(\d+))?$/.exec(origin);
  if (local) return ports.includes(local[2] ?? '80');
  const o = origin.toLowerCase();
  if (mesh && (o === `http://${mesh}` || o === `http://${mesh}:80`)) return true;
  const m = /^https:\/\/([a-z0-9.-]+)(?::443)?$/.exec(o);
  return !!m && hosts.includes(m[1]);
}
export const allowedOrigin = (origin: string) => originAllowed(origin, PUBLIC_HOSTS, MESH_NAME);

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DIST = path.join(ROOT, 'dist');

/** Always true, so a route can `return json(...)` to say it answered. */
export function json(res: http.ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(toWire(body));
  return true;
}

const gzip = promisify(zlib.gzip);

/** Like `json`, but gzips a large body when the client accepts it. A long chat is several MB of JSON; over the
 *  Dreamshift network from a server that is the wait before a task opens (about 10x smaller with gzip). */
export async function jsonGz(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown): Promise<true> {
  const text = toWire(body);
  if (text.length < 16 * 1024 || !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(text);
    return true;
  }
  const out = await gzip(text, { level: 6 });
  res.writeHead(status, { 'content-type': 'application/json', 'content-encoding': 'gzip', vary: 'accept-encoding' });
  res.end(out);
  return true;
}

/**
 * A list the apps load again and again (the task list, its archive pages): gzipped like `jsonGz` (small bodies too)
 * and with an ETag of its text, so an unchanged list answers `304 Not Modified` without a body. `no-cache` keeps a
 * browser asking every time (it revalidates with If-None-Match by itself); `private`: never a shared cache.
 */
export async function jsonCached(req: http.IncomingMessage, res: http.ServerResponse, body: unknown): Promise<true> {
  return sendCached(req, res, cachedText(toWire(body)));
}

/**
 * Like jsonCached, but the ETag comes from a version the caller knows (a chat's eventsVersion and the query), not from
 * a hash of the body: an unchanged chat answers 304 before anything is built. A 42 MB chat cost ~150 ms per 304 when
 * the body was built, serialized and hashed for its ETag.
 */
export function jsonVersioned(req: http.IncomingMessage, res: http.ServerResponse, tag: string, make: () => unknown): Promise<true> {
  const etag = `W/"${tag.replace(/[^\w.:=-]/g, '_')}"`;
  return sendCached(req, res, { text: '', etag }, () => toWire(make()));
}

/** A body ready to send: its text, ETag and (made once, when a client first takes gzip) its gzipped bytes. */
type CachedBody = { text: string; etag: string; gz?: Promise<Buffer> };
const cachedText = (text: string): CachedBody => ({ text, etag: `W/"${crypto.createHash('sha1').update(text).digest('base64url')}"` });

/** gzip level of these lists: level 6 took ~25 ms for a list of 600 tasks and every phone poll paid it while agents
 *  work (the list changes every few seconds then); level 3 takes ~10 ms for a body ~15% bigger. */
const LIST_GZIP_LEVEL = 3;

async function sendCached(req: http.IncomingMessage, res: http.ServerResponse, body: CachedBody, make?: () => string, cache = 'private, no-cache'): Promise<true> {
  const { etag } = body;
  const head = { 'content-type': 'application/json', etag, 'cache-control': cache, vary: 'accept-encoding' };
  const seen = String(req.headers['if-none-match'] ?? '');
  if (seen && seen.split(/\s*,\s*/).some((t) => t === etag || t === etag.slice(2))) {
    res.writeHead(304, head);
    res.end();
    return true;
  }
  if (make) body.text = make();
  const { text } = body;
  if (text.length < 1024 || !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
    res.writeHead(200, head);
    res.end(text);
    return true;
  }
  // Each full gzip output buffer needs another turn on the event loop. With the default
  // 16 KiB, a 400 KiB list waits behind startup work 25 times. Size for a typical list
  // while bounding the temporary buffer, even for an entire chat.
  const chunkSize = Math.min(512 * 1024, Math.max(16 * 1024, Math.ceil(text.length / 2)));
  body.gz ??= gzip(text, { level: LIST_GZIP_LEVEL, chunkSize }).catch((e) => {
    body.gz = undefined; // a failed gzip is not kept: the next request tries again
    throw e;
  });
  const out = await body.gz;
  res.writeHead(200, { ...head, 'content-encoding': 'gzip' });
  res.end(out);
  return true;
}

/** Bodies of jsonCachedBy, by key. */
const bodies = new Map<string, CachedBody & { version: unknown; at: number }>();
/** How long a body is reused while `version` stays the same: a safety net for a change that bumped no version. */
export const CACHED_BODY_MS = 15_000;

/**
 * jsonCached for a list many clients poll (every phone every 4 s): `make` runs, and the text, ETag and gzip are made,
 * only when `version` changed since the last request with the same `key` (or after CACHED_BODY_MS), so the phones of a
 * server share one build of the list and an unchanged one costs nothing but the 304. `key` must name everything the
 * body depends on besides `version` (the person, the query).
 */
export function jsonCachedBy(req: http.IncomingMessage, res: http.ServerResponse, key: string, version: unknown, make: () => unknown, now = Date.now()): Promise<true> {
  let body = bodies.get(key);
  if (!body || body.version !== version || now - body.at > CACHED_BODY_MS) {
    if (bodies.size >= 500) bodies.clear();
    body = { ...cachedText(toWire(make())), version, at: now };
    bodies.set(key, body);
  }
  return sendCached(req, res, body);
}

/** A list's recent versions for `jsonListBy` deltas, by key: per ETag (oldest first), each item's id and hash, and
 *  how many ids they hold together. Only for lists a client has asked a delta of (older apps poll others, e.g. the whole
 *  list with its archive, and nobody could use theirs). */
type Versions = { tags: Map<string, Map<string, string>>; entries: number };
const snapshots = new Map<string, Versions>();
/** How many versions of one list a client can be behind and still get only the changes (every agent step is one). */
export const DELTA_VERSIONS = 64;
/** The most ids kept in all snapshots together (~100 B each): past it the oldest versions of the list that keeps the
 *  most ids go first. */
export const DELTA_ENTRIES = 200_000;
let snapshotEntries = 0;
/** The current text of each item of a `jsonListBy` list that keeps versions, by key (to send the changed ones). */
const items = new Map<string, { etag: string; ids: string[]; parts: string[]; hashes: string[] }>();
const itemHash = (text: string) => crypto.createHash('sha1').update(text).digest('base64url').slice(0, 16);
const bareTag = (t: string) => (t.startsWith('W/') ? t.slice(2) : t);

function dropVersion(v: Versions, tag: string) {
  const n = v.tags.get(tag)?.size ?? 0;
  v.entries -= n;
  snapshotEntries -= n;
  v.tags.delete(tag);
}

/** Keeps this version of the list (`ids`, `hashes`) under its ETag, within DELTA_VERSIONS and DELTA_ENTRIES. */
function keepVersion(key: string, tag: string, ids: string[], hashes: string[]) {
  let v = snapshots.get(key);
  if (!v) snapshots.set(key, (v = { tags: new Map(), entries: 0 }));
  dropVersion(v, tag); // a list that came back to an earlier text is the newest again
  const snap = new Map(ids.map((id, i) => [id, hashes[i]]));
  v.tags.set(tag, snap);
  v.entries += snap.size;
  snapshotEntries += snap.size;
  while (v.tags.size > DELTA_VERSIONS) dropVersion(v, v.tags.keys().next().value!);
  // Over the budget (many people, long lists): the oldest version of the list that keeps the most ids, until under.
  while (snapshotEntries > DELTA_ENTRIES) {
    let most: Versions | undefined;
    for (const m of snapshots.values()) if (m.tags.size > 1 && (!most || m.entries > most.entries)) most = m;
    if (!most) break;
    dropVersion(most, most.tags.keys().next().value!);
  }
}

/**
 * jsonCachedBy for a list of items with an `id` (the task lists the phones poll), which also answers with only what
 * changed: a client that sends the ETag of the list it has (If-None-Match) and `delta` gets
 * `{"changed": [items], "gone": [ids]}` with the ETag of the whole list now, when this list's version of that ETag is
 * one of the last DELTA_VERSIONS; otherwise (and without `delta`) the whole list, as before. `changed` holds the items
 * that are new or differ in any way from that version (each item's JSON text is compared), in the list's order; the
 * client puts them in place of its copies, adds the new ones and takes out `gone`. An unchanged list is a 304 either
 * way. Each agent step changed one task and the phones loaded all of them again (~300 KB for 240 open chats, up to
 * every 3 s while agents work); now about one task.
 */
export function jsonListBy(req: http.IncomingMessage, res: http.ServerResponse, key: string, version: unknown, make: () => { id: string }[], delta: boolean, now = Date.now()): Promise<true> {
  // The first delta request of a list that keeps no versions yet builds it again, so it starts keeping them.
  const body = listBody(key, version, make, delta || items.has(key), now);
  const asked = String(req.headers['if-none-match'] ?? '').trim();
  // With `delta` the same URL answers a delta or the whole list for the same ETag: a cache must keep neither.
  const cache = delta ? 'private, no-store' : undefined;
  const text = delta && asked && !asked.includes(',') && bareTag(asked) !== bareTag(body.etag) ? deltaText(key, body.etag, asked) : null;
  if (text === null) return sendCached(req, res, body, undefined, cache);
  return sendCached(req, res, { text, etag: body.etag }, undefined, cache);
}

/** The list's body now (built again when `version` changed or it is old); `keeps`: it also keeps its versions. */
function listBody(key: string, version: unknown, make: () => { id: string }[], keeps: boolean, now: number) {
  let body = bodies.get(key);
  if (!body || body.version !== version || now - body.at > CACHED_BODY_MS || (keeps && !items.has(key))) {
    if (bodies.size >= 500) bodies.clear();
    const list = make();
    const parts = list.map((t) => toWire(t));
    body = { ...cachedText(`[${parts.join(',')}]`), version, at: now };
    bodies.set(key, body);
    if (keeps) {
      const ids = list.map((t) => t.id);
      // An item that did not change keeps its hash string, so the versions kept share it.
      const prev = items.get(key);
      const prevAt = new Map(prev?.ids.map((id, i) => [id, i]));
      const hashes = parts.map((text, i) => {
        const j = prevAt.get(ids[i]);
        return j !== undefined && prev!.parts[j] === text ? prev!.hashes[j] : itemHash(text);
      });
      if (items.size >= 500) (items.clear(), snapshots.clear(), (snapshotEntries = 0));
      items.set(key, { etag: body.etag, ids, parts, hashes });
      keepVersion(key, bareTag(body.etag), ids, hashes);
    }
  }
  return body;
}

/** `{"changed":[…],"gone":[…]}` from the version `from` names to the list now (`etag`), or null: that version is not
 *  kept any more, or the delta is bigger than half the list (it saves little; the whole list then). */
function deltaText(key: string, etag: string, from: string): string | null {
  const had = snapshots.get(key)?.tags.get(bareTag(from));
  const cur = items.get(key);
  if (!had || !cur || cur.etag !== etag) return null;
  const changed: string[] = [];
  const here = new Set<string>();
  cur.ids.forEach((id, i) => {
    here.add(id);
    if (had.get(id) !== cur.hashes[i]) changed.push(cur.parts[i]);
  });
  const gone = [...had.keys()].filter((id) => !here.has(id));
  if (changed.length * 2 > cur.ids.length + 1) return null;
  return `{"changed":[${changed.join(',')}],"gone":${JSON.stringify(gone)}}`;
}

/**
 * The same list as `jsonListBy` with `delta`, for the phones' push stream (mobilestream.ts): what changed since the
 * version `from` names, and the ETag of the list now. `same`: the list is still that one. `text`: the delta's JSON
 * (`{"changed":[…],"gone":[…]}`), null when that version is not kept or the change is big (the phone loads the list).
 */
export function listDelta(key: string, version: unknown, make: () => { id: string }[], from: string, now = Date.now()): { etag: string; same: true } | { etag: string; same: false; text: string | null } {
  const body = listBody(key, version, make, true, now);
  if (bareTag(from) === bareTag(body.etag)) return { etag: body.etag, same: true };
  return { etag: body.etag, same: false, text: deltaText(key, body.etag, from) };
}

const BODY_LIMIT = 1024 * 1024;

/** The caller's mistake: answered with 400. */
class BadRequest extends Error {}

/** Answers a route's error. A URIError is a broken %-escape in the address (decodeURIComponent of a path part): the
 *  caller's mistake too, in every route. */
export const failed = (res: http.ServerResponse, err: unknown) => json(res, err instanceof BadRequest || err instanceof URIError ? 400 : 500, { error: err instanceof Error ? err.message : String(err) });

export async function readBody(req: http.IncomingMessage, limit = BODY_LIMIT): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    bytes += buf.length;
    if (bytes > limit) {
      req.destroy();
      throw new Error('The request is too large.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new BadRequest('The request is not valid JSON.');
  }
  // Arrays pass: the MCP endpoint takes a batch.
  if (!body || typeof body !== 'object') throw new BadRequest('The request must be a JSON object.');
  return body as Record<string, unknown>;
}

/** How long the rest of a body that is too large may still come in after its answer. */
const DRAIN_MS = 10_000;

/** The request's chunks for a route that counts them itself and may stop early: leaving a plain `for await (… of req)`
 *  destroys the connection, and with it the answer on its way out. */
export const chunksOf = (req: http.IncomingMessage) => req.iterator({ destroyOnReturn: false }) as AsyncIterableIterator<Buffer>;

/** Answers 413 and closes the connection. The answer goes out at once; what the client is still sending is dropped
 *  unread for at most `DRAIN_MS`, since closing under it resets the connection and the client may never see the answer. */
export function tooLarge(req: http.IncomingMessage, res: http.ServerResponse, error: string): true {
  const body = JSON.stringify({ error });
  res.writeHead(413, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' });
  res.write(body);
  if (req.readableEnded) return res.end(), true;
  const timer = setTimeout(() => req.destroy(), DRAIN_MS);
  req.once('close', () => clearTimeout(timer));
  req.once('end', () => res.end());
  // A listener, not `resume()`: that does nothing while the route's loop is still leaving the stream.
  req.on('data', () => {});
  return true;
}

/** A voice recording or dictation as it comes in (routes/speech.ts, routes/system.ts). */
export const RECORDING_LIMIT = 30 * 1024 * 1024;

/** The raw body of a route that takes bytes (a file, a recording, a webhook): the whole of it, or null when it is over
 *  `limit` bytes, and then the 413 with `error` is already answered (`tooLarge`: the answer reaches the client, the
 *  connection is not cut under it). A connection that drops mid-body throws. */
export async function readCapped(req: http.IncomingMessage, res: http.ServerResponse, limit: number, error: string): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of chunksOf(req)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) {
      tooLarge(req, res, error);
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function expandHome(p: string, home = os.homedir()) {
  return p.startsWith('~') ? path.join(home, p.slice(1)) : p;
}

/** The URL of a request, or null when the request line is not a valid URL (`GET //a:b` makes `new URL` throw, which
 *  in a request or upgrade handler would end the whole service). */
export function requestUrl(req: http.IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

/** The path parts (['api', ...]) and the method of a request. */
export function route(req: http.IncomingMessage, url: URL) {
  return { parts: url.pathname.split('/').filter(Boolean), method: req.method ?? 'GET' };
}

// TASKDESK_DEMO=1: made-up account, Chrome and connectors, for screenshots and videos of a test instance.
export const DEMO = process.env.TASKDESK_DEMO === '1';
export const DEMO_LOGIN = { email: 'alex@example.com', org: 'Example Inc.', plan: 'Max' };
export const DEMO_CONNECTIONS = ['github', 'linear', 'notion', 'sentry', 'slack'];
export const DEMO_SERVERS = [...DEMO_CONNECTIONS.map((name) => ({ name, local: false })), { name: 'mail-work', local: true }, { name: 'mail-home', local: true }, { name: 'crm', local: true }].sort((a, b) =>
  a.name.localeCompare(b.name),
);
