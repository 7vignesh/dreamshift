// Built-in Chrome extension bridge (server mode): lets the person's own Chrome connect to Dreamshift (/chromebridge,
// through the desktop app's loopback relay on the Dreamshift network, or the service on this machine itself at
// 127.0.0.1) so agents use it via `browser_mac` with all real tabs, background-only, several agents at once, and
// per-tab claims.
//
// Security:
// - One secret 24-byte token per person, stored 0600 in DATA_DIR/chrome-bridge.json, checked with timingSafeEqual.
// - In multiplayer mode, /chromebridge also goes through ctxOf(req) (the Dreamshift network login on the serve socket), so
//   one person's devices can never reach another person's bridge.
// - Only empty Origin or chrome-extension://<32-char-id> may upgrade; normal web pages are refused.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { Ctx } from './ctx.ts';
import { viaUnixSocket } from './identity.ts';
import { clip } from '../web/imagerefs.ts';
import { DATA_DIR, broadcast } from './store.ts';
import { macAgentFilter } from './macrules.ts';
import { TabClaims } from './tabclaims.ts';
import { CHROME_BETA_ID, CHROME_STORE_ID, LEGACY_STORE_ID, type StoreChannel } from './chromestore.ts';
import { CdpCaller, Redactor, USES_TAB } from './cdpmux.ts';
import { fillTab, type FillRequest, type FillResult } from './loginfill.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT_SRC_DIR = path.join(ROOT, 'chrome-extension', 'extension');
const FILE = () => path.join(DATA_DIR, 'chrome-bridge.json');

const keyOf = (person: string | null | undefined) => person ?? '';

type SavedTokens = { tokens: Record<string, string> };

function loadTokens(): SavedTokens {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE(), 'utf8')) as Partial<SavedTokens>;
    return { tokens: raw && typeof raw.tokens === 'object' && raw.tokens ? { ...raw.tokens } : {} };
  } catch {
    return { tokens: {} };
  }
}

function saveTokens(data: SavedTokens) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE()}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, FILE());
}

/** Existing bridge token for `person`, or null when none has been created yet. */
export function getBridgeToken(person: string | null | undefined): string | null {
  const t = loadTokens().tokens[keyOf(person)];
  return typeof t === 'string' && t.length >= 32 ? t : null;
}

/** Returns `person`'s bridge token, generating and persisting a 0600 secret one if missing. */
export function getOrCreateBridgeToken(person: string | null | undefined): string {
  const k = keyOf(person);
  const data = loadTokens();
  if (typeof data.tokens[k] === 'string' && data.tokens[k].length >= 32) return data.tokens[k];
  const token = crypto.randomBytes(24).toString('hex');
  data.tokens[k] = token;
  saveTokens(data);
  return token;
}

/** Generates a fresh token and disconnects any currently connected extension for `person`. */
export function rotateBridgeToken(person: string | null | undefined): string {
  const k = keyOf(person);
  const data = loadTokens();
  const token = crypto.randomBytes(24).toString('hex');
  data.tokens[k] = token;
  saveTokens(data);
  const b = bridges.get(k);
  if (b?.ext) {
    try {
      b.ext.close(4001, 'token rotated');
    } catch {}
    b.ext = null;
    b.connectedAt = null;
    b.tabCount = null;
    b.extClaims = [];
    b.claims.clear();
    notify(person ?? null);
  }
  return token;
}

/** Checks a candidate token against `person`'s saved token in constant time. */
export function verifyBridgeToken(person: string | null | undefined, given: string): boolean {
  const want = getBridgeToken(person);
  if (!want || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// A task's browser_mac connection names its task (`?task=`) with a signature only the service can make
// (`&sig=`, HMAC with a key in the data folder that agents cannot read), so an agent cannot connect as another task
// and use the tabs shared with that one.
const TASK_KEY_FILE = () => path.join(DATA_DIR, 'chrome-bridge-task.key');
let taskKey: Buffer | null = null;
function taskSigKey(): Buffer {
  if (taskKey) return taskKey;
  try {
    const k = fs.readFileSync(TASK_KEY_FILE());
    if (k.length >= 32) return (taskKey = k);
  } catch {}
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const k = crypto.randomBytes(32);
  fs.writeFileSync(TASK_KEY_FILE(), k, { mode: 0o600 });
  return (taskKey = k);
}

/** The signature that binds a browser_mac connection to `taskId` of `person`. */
export function bridgeTaskSig(person: string | null | undefined, taskId: string): string {
  return crypto.createHmac('sha256', taskSigKey()).update(`${keyOf(person)}\n${taskId}`).digest('hex');
}

/** Whether `sig` is the signature of `person`'s `taskId` (constant time). */
export function verifyBridgeTaskSig(person: string | null | undefined, taskId: string, sig: string): boolean {
  if (!taskId || !sig) return false;
  const want = Buffer.from(bridgeTaskSig(person, taskId));
  const got = Buffer.from(sig);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** Allowed Origin header for /chromebridge: empty (non-browser) or a Chrome extension origin. */
export function allowedBridgeOrigin(origin: string): boolean {
  return !origin || /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
}

/** The extension's own files (all but config.js and the example), path relative to the folder -> content. */
export function extensionSourceFiles(srcDir = EXT_SRC_DIR): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile() && r !== 'config.js' && r !== 'config.example.js' && !e.name.startsWith('.')) out[r] = fs.readFileSync(path.join(dir, e.name));
    }
  };
  walk(srcDir, '');
  return out;
}

/** config.js for a developer install (the store build ships an empty CONFIG). */
export function extensionConfig(serverWssUrl: string, token: string): string {
  return `export const CONFIG = {\n  server: ${JSON.stringify(serverWssUrl)},\n  token: ${JSON.stringify(token)},\n};\n`;
}

/** Builds the extension files (manifest.json, background.js, config.js) configured for `serverWssUrl` and `token`.
 *  Computers before the store version accept exactly these three; the other files go along in `extensionExtra`. */
export function extensionFiles(serverWssUrl: string, token: string, srcDir = EXT_SRC_DIR): Record<'manifest.json' | 'background.js' | 'config.js', string> {
  const manifest = fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8');
  const background = fs.readFileSync(path.join(srcDir, 'background.js'), 'utf8');
  return { 'manifest.json': manifest, 'background.js': background, 'config.js': extensionConfig(serverWssUrl, token) };
}

/** The extension's other files (popup, confirm page, icons) as base64, for a computer without its own copy. */
export function extensionExtra(srcDir = EXT_SRC_DIR): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, buf] of Object.entries(extensionSourceFiles(srcDir))) if (name !== 'manifest.json' && name !== 'background.js') out[name] = buf.toString('base64');
  return out;
}

// Minimal pure-JS Store (method 0) ZIP creator for one-click manual download (no external dependencies).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Packages `files` under `prefix/` into a standard uncompressed ZIP archive. */
export function buildZip(files: Record<string, string | Buffer>, prefix = 'taskdesk-chrome-extension'): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(`${prefix}/${name}`, 'utf8');
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + data.length;
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

/** Builds a ready-to-unzip extension archive with `config.js` already filled in. */
export function extensionZip(serverWssUrl: string, token: string, srcDir = EXT_SRC_DIR): Buffer {
  return buildZip({ ...extensionSourceFiles(srcDir), 'config.js': extensionConfig(serverWssUrl, token) });
}

// ---------------------------------------------------------------------------------------------------------------
// Live bridge state (per person)

export type BridgeClaimView = {
  tabId?: number;
  targetId?: string;
  title?: string;
  url?: string;
  cid: number;
  label: string;
  since: number;
};

export type BridgeStatus = {
  connected: boolean;
  version: string;
  extensionVersion: string;
  /** The connected extension's id (its WebSocket Origin); '' for a non-browser client. */
  extensionId: string;
  /** The connected extension is the first store item, gone from the store: the app asks for the new one. */
  legacyExtension: boolean;
  connectedAt: number | null;
  tabCount: number | null;
  clients: number;
  claims: BridgeClaimView[];
  hasToken: boolean;
};

type ClientEntry = {
  cid: number;
  ws: WebSocket;
  label: string;
  taskId?: string;
  /** Pending Target.attachToTarget / Target.createTarget calls: msg id -> targetId (or 'create'). */
  pending: Map<number | string, { method: string; targetId?: string }>;
  /** Session id -> targetId of its tab (child sessions map to their tab's target too). Only these sessions may be used. */
  sessions: Map<string, string>;
  /** targetId -> the tab's own (top) session id, without the child sessions: Dreamshift's login fill runs in it. */
  tops: Map<string, string>;
  /** Targets this client may see and use besides its task's shares: the tabs it created and their popups. */
  own: Set<string>;
  /** Popups of a shared tab: popup targetId -> the shared tab's targetId. Usable only while that share lasts. */
  via: Map<string, string>;
  /** Target.createTarget calls in flight: their tab's events may come before the reply, so those wait (`held`). */
  creating: number;
  held: Record<string, unknown>[];
};

type PersonBridge = {
  ext: WebSocket | null;
  alive: boolean;
  version: string;
  userAgent: string;
  extensionVersion: string;
  extensionId: string;
  connectedAt: number | null;
  tabCount: number | null;
  clients: Map<number, ClientEntry>;
  nextCid: number;
  claims: TabClaims;
  extClaims: BridgeClaimView[];
  /** The person's own tabs an agent asked to use: task id -> (Chrome tab id -> targetId). Replayed to the task's late
   *  clients. A tab is shared with one task at a time (`shareOwner`). */
  shares: Map<string, Map<number, string>>;
  shareOwner: Map<number, string>;
  /** Tabs a task's agent opened: task id -> targetIds. A later client of the same task (the agent's browser tool
   *  reconnects between calls) still sees and uses them; without this they stay open but are invisible. */
  created: Map<string, Set<string>>;
  nextCtl: number;
  /** Control requests to the extension waiting for its {ctlReply}. */
  ctl: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
  /** Values Dreamshift filled into this Chrome (website logins): scrubbed from every frame to an agent client. */
  redactor: Redactor;
  /** When a task's agent last really used each of its tabs (USES_TAB): task id -> (targetId -> time). login_fill's
   *  default tab. */
  used: Map<string, Map<string, number>>;
  /** Dreamshift's own calls in flight (the login fill): string id -> its answer. Their answers never reach a client. */
  internal: Map<string, (m: Record<string, unknown>) => void>;
};

const bridges = new Map<string, PersonBridge>();
const extWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });

function bridgeOf(person: string | null | undefined): PersonBridge {
  const k = keyOf(person);
  let b = bridges.get(k);
  if (!b) {
    b = {
      ext: null,
      alive: false,
      version: '',
      userAgent: '',
      extensionVersion: '',
      extensionId: '',
      connectedAt: null,
      tabCount: null,
      clients: new Map(),
      nextCid: 1,
      claims: new TabClaims(),
      extClaims: [],
      shares: new Map(),
      shareOwner: new Map(),
      created: new Map(),
      nextCtl: 1,
      ctl: new Map(),
      redactor: new Redactor(),
      used: new Map(),
      internal: new Map(),
    };
    bridges.set(k, b);
  }
  return b;
}

const statusListeners = new Set<(person: string | null) => void>();
export function onChromeBridgeChange(fn: (person: string | null) => void): () => void {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

function notify(person: string | null) {
  for (const fn of statusListeners) fn(person);
  broadcast({ type: 'chromebridge', ...(person ? { person } : {}) });
}

// Keep extension links healthy across sleeps/network drops.
setInterval(() => {
  for (const [k, b] of bridges) {
    if (!b.ext || b.ext.readyState !== WebSocket.OPEN) continue;
    if (!b.alive) {
      b.ext.terminate();
      continue;
    }
    b.alive = false;
    try {
      b.ext.ping();
    } catch {}
    void k;
  }
}, 25_000).unref();

/** Whether `c` may see and use `targetId`: a tab it created (or a popup of one), or a tab shared with its task. */
function mayUse(b: PersonBridge, c: ClientEntry, targetId: string | undefined): boolean {
  if (!targetId) return false;
  if (c.own.has(targetId)) return true;
  if (c.taskId && b.created.get(c.taskId)?.has(targetId)) return true;
  return sharedWith(b, c, targetId) || sharedWith(b, c, c.via.get(targetId));
}

function sharedWith(b: PersonBridge, c: ClientEntry, targetId: string | undefined): boolean {
  if (!targetId || !c.taskId) return false;
  for (const t of b.shares.get(c.taskId)?.values() ?? []) if (t === targetId) return true;
  return false;
}

/** `c` owns `targetId`: a tab it created or a popup of one; remembered for its task across reconnects. */
function ownTarget(b: PersonBridge, c: ClientEntry, targetId: string) {
  c.own.add(targetId);
  if (!c.taskId) return;
  let ids = b.created.get(c.taskId);
  if (!ids) b.created.set(c.taskId, (ids = new Set()));
  ids.add(targetId);
}

type Frame = Record<string, unknown>;
type Info = { targetId?: string; openerId?: string; type?: string };

/** One frame from the extension for client `c`: kept to the targets it may use (also against an older extension that
 *  announces every tab), then sent. Session ids and claims are tracked here for the checks on the client's requests. */
function toClient(b: PersonBridge, c: ClientEntry, m: Frame) {
  const send = (f: Frame) => {
    // Every frame to an agent goes through the scrub: a password Dreamshift filled never comes back (bridgeFill).
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(b.redactor.scrub(JSON.stringify(strip(f))));
  };
  if (m.id !== undefined && (typeof m.id === 'number' || typeof m.id === 'string')) {
    const pend = c.pending.get(m.id);
    if (!pend) return send(m);
    c.pending.delete(m.id);
    const res = (m.error ? undefined : m.result) as Record<string, unknown> | undefined;
    if (pend.method === 'Target.attachToTarget') {
      if (res && typeof res.sessionId === 'string' && pend.targetId) {
        c.sessions.set(res.sessionId, pend.targetId);
        c.tops.set(pend.targetId, res.sessionId);
      }
      else if (pend.targetId) b.claims.release(pend.targetId, c.cid);
    } else if (pend.method === 'Target.createTarget') {
      c.creating = Math.max(0, c.creating - 1);
      if (res && typeof res.targetId === 'string') {
        ownTarget(b, c, res.targetId);
        touchTab(b, c, res.targetId);
        b.claims.acquire(res.targetId, c.cid, c.label, { targetId: res.targetId });
      }
      send(m);
      // The events of the new tab that came before this reply.
      if (!c.creating) for (const f of c.held.splice(0)) toClient(b, c, f);
      return;
    } else if (pend.method === 'Target.getTargets' && res && Array.isArray(res.targetInfos)) {
      return send({ ...m, result: { ...res, targetInfos: (res.targetInfos as Info[]).filter((t) => t.type !== 'page' || mayUse(b, c, t.targetId)) } });
    } else if (pend.method === 'Target.getTargetInfo' && res) {
      const t = res.targetInfo as Info | undefined;
      if (t?.type === 'page' && !mayUse(b, c, t.targetId)) return send({ id: m.id, error: { code: -32000, message: 'No such target.' } });
    }
    return send(m);
  }
  const method = typeof m.method === 'string' ? m.method : '';
  const params = (m.params ?? {}) as { sessionId?: string; targetId?: string; targetInfo?: Info };
  const sid = typeof m.sessionId === 'string' ? m.sessionId : '';
  if (sid) {
    // An event of a session: only sessions of this client's tabs; a child (frame, worker) belongs to its tab.
    const tid = c.sessions.get(sid);
    if (!tid) return;
    if (method === 'Target.attachedToTarget' && params.sessionId) c.sessions.set(params.sessionId, tid);
    if (method === 'Target.detachedFromTarget' && params.sessionId) c.sessions.delete(params.sessionId);
    return send(m);
  }
  if (method === 'Target.attachedToTarget' || method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
    const t = params.targetInfo ?? {};
    if (t.type && t.type !== 'page') return send(m);
    if (!mayUse(b, c, t.targetId)) {
      if (t.targetId && t.openerId && mayUse(b, c, t.openerId)) {
        // A popup: of its own tab (or one remembered for its task) it is its own; of a shared tab it lasts as long as
        // that share (OAuth, payment windows).
        const ownOpener = c.own.has(t.openerId) || (!!c.taskId && !!b.created.get(c.taskId)?.has(t.openerId));
        if (ownOpener) ownTarget(b, c, t.targetId);
        else c.via.set(t.targetId, c.via.get(t.openerId) ?? t.openerId);
      }
      else if (c.creating && method !== 'Target.targetInfoChanged') return void c.held.push(m);
      else return;
    }
    if (method === 'Target.attachedToTarget' && params.sessionId && t.targetId) {
      c.sessions.set(params.sessionId, t.targetId);
      c.tops.set(t.targetId, params.sessionId);
    }
    return send(m);
  }
  if (method === 'Target.detachedFromTarget') {
    const tid = params.sessionId ? c.sessions.get(params.sessionId) : undefined;
    if (!tid) return;
    c.sessions.delete(params.sessionId!);
    if (c.tops.get(tid) === params.sessionId) c.tops.delete(tid);
    b.claims.release(tid, c.cid);
    return send(m);
  }
  if (method === 'Target.targetDestroyed') {
    if (params.targetId) b.claims.release(params.targetId);
    if (!mayUse(b, c, params.targetId)) return;
    c.tops.delete(params.targetId!);
    c.own.delete(params.targetId!);
    if (c.taskId) b.created.get(c.taskId)?.delete(params.targetId!);
    c.via.delete(params.targetId!);
    return send(m);
  }
  send(m);
}

const strip = (m: Record<string, unknown>) => {
  const out = { ...m };
  delete out.cid;
  delete out.broadcast;
  return out;
};

/** Attaches an authenticated extension WebSocket for `person` (exported for tests and upgrade handler). */
export function attachBridgeExtension(person: string | null, ws: WebSocket, origin = '') {
  const b = bridgeOf(person);
  if (b.ext && b.ext.readyState === WebSocket.OPEN) {
    try {
      b.ext.close(4000, 'replaced');
    } catch {}
  }
  b.ext = ws;
  b.alive = true;
  b.extensionId = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin)?.[1] ?? '';
  b.connectedAt = Date.now();
  b.extClaims = [];
  b.claims.clear();
  forgetSessions(b);
  failCtl(b, 'The Chrome extension reconnected.');
  // Re-announce currently connected clients so the extension knows their labels, and the tabs shared with them.
  for (const c of b.clients.values()) {
    ws.send(JSON.stringify({ cid: c.cid, helloClient: { label: c.label } }));
    replayShares(b, c);
  }
  ws.on('pong', () => {
    b.alive = true;
  });
  ws.on('message', (raw) => {
    b.alive = true;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!m) return; // the JSON `null`: reading a field of it here would end the service
    if (m.ping) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ pong: 1 }));
      return;
    }
    if (typeof m.ctlReply === 'number') {
      const p = b.ctl.get(m.ctlReply);
      if (!p) return;
      b.ctl.delete(m.ctlReply);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(String(m.error)));
      else p.resolve(m.result);
      return;
    }
    if (m.hello && typeof m.hello === 'object') {
      const h = m.hello as { version?: string; userAgent?: string; extensionVersion?: string; tabCount?: number };
      b.version = String(h.version ?? 'Chrome');
      b.userAgent = String(h.userAgent ?? '');
      b.extensionVersion = String(h.extensionVersion ?? '');
      if (typeof h.tabCount === 'number') b.tabCount = h.tabCount;
      notify(person);
      return;
    }
    if (typeof m.tabs === 'number') {
      if (b.tabCount !== m.tabs) {
        b.tabCount = m.tabs;
        notify(person);
      }
      return;
    }
    if (Array.isArray(m.claims)) {
      b.extClaims = m.claims as BridgeClaimView[];
      notify(person);
      return;
    }
    // The answer to one of Dreamshift's own calls (bridgeFill) goes to Dreamshift only, never to the client it ran as.
    // A late one (the fill gave up on it already) is dropped too: it never reaches an agent.
    if (typeof m.id === 'string' && m.id.startsWith(INTERNAL_ID)) {
      b.internal.get(m.id)?.(m);
      return;
    }
    if (typeof m.cid === 'number') {
      const client = b.clients.get(m.cid);
      if (client) toClient(b, client, m);
      return;
    }
    if (m.broadcast) for (const c of b.clients.values()) toClient(b, c, m);
  });
  ws.on('close', () => {
    if (b.ext !== ws) return;
    failCtl(b, 'Your Chrome extension disconnected.');
    forgetSessions(b);
    b.ext = null;
    b.connectedAt = null;
    b.tabCount = null;
    b.extClaims = [];
    b.claims.clear();
    notify(person);
  });
  ws.on('error', () => {});
  notify(person);
}

/** The extension went away or was replaced: no client keeps a session of the old one (the sessions, the tab each top
 *  session stands for, calls waiting for an answer). Each client is told its tab sessions ended, so it attaches again. */
function forgetSessions(b: PersonBridge) {
  for (const c of b.clients.values()) {
    for (const sessionId of c.tops.values()) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId, reason: 'extension_reconnected' } }));
    c.sessions.clear();
    c.tops.clear();
    c.pending.clear();
    c.creating = 0;
    c.held = [];
  }
  for (const f of b.internal.values()) f({ error: { code: -32000, message: 'Your Chrome extension disconnected.' } });
  b.internal.clear();
}

/** The relay's own port, which the desktop app's Chrome relay adds to what it forwards (electron/chromerelay.cjs). */
export const RELAY_PORT_HEADER = 'x-taskdesk-chrome-relay-port';
const relayPortOf = (req: http.IncomingMessage): number | null => {
  const v = req.headers[RELAY_PORT_HEADER];
  const n = Number(Array.isArray(v) ? v[0] : v);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
};

/**
 * The proof a v2 extension sends for a challenge: HMAC-SHA256 with its bridge token over the nonce and the address it
 * connected to (127.0.0.1:<relay port>). The token never goes on the wire, and an answer made for another port (a program
 * that took the relay's old port and passes the challenge on to the real relay) does not fit. The extension computes
 * the same in chrome-extension/extension/shared.js (bridgeProof); the test checks both against each other.
 */
export function bridgeProof(token: string, nonce: string, hostPort: string): string {
  return crypto.createHmac('sha256', token).update(`taskdesk-bridge-v2|${nonce}|${hostPort}`).digest('hex');
}
const AUTH_MS = 10_000;

/**
 * Upgrades a /chromebridge WebSocket from the person's Chrome extension. v2 (`?v=2`, through the desktop app's relay on
 * the Dreamshift network): no token on the wire; the server sends {challenge}, the extension answers
 * {auth: bridgeProof(token, challenge, 127.0.0.1:<relay port>)}, and only then it is attached ({authed: true}). v1 (the
 * token in the address) only on this machine's own TCP port (a Chrome next to the service, ws://127.0.0.1), never
 * over a network: a request through the network node's serve socket must use v2.
 */
export function handleChromeBridgeUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, ctx: Ctx) {
  const origin = req.headers.origin ?? '';
  if (!allowedBridgeOrigin(origin)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  let params: URLSearchParams;
  try {
    params = new URL(req.url ?? '/', 'http://x').searchParams;
  } catch {
    socket.destroy();
    return;
  }
  if (params.get('v') === '2') {
    const port = relayPortOf(req);
    const token = getBridgeToken(ctx.person);
    if (!port || !token || params.has('token')) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    extWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {});
      const nonce = crypto.randomBytes(32).toString('hex');
      const want = Buffer.from(bridgeProof(token, nonce, `127.0.0.1:${port}`));
      const timer = setTimeout(() => ws.close(4001, 'no answer'), AUTH_MS);
      timer.unref?.();
      ws.once('close', () => clearTimeout(timer));
      ws.once('message', (raw) => {
        clearTimeout(timer);
        let got = Buffer.alloc(0);
        try {
          got = Buffer.from(String((JSON.parse(String(raw)) as { auth?: unknown }).auth ?? ''));
        } catch {}
        if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return void ws.close(4001, 'unauthorized');
        ws.send(JSON.stringify({ authed: true }));
        attachBridgeExtension(ctx.person, ws, origin);
      });
      ws.send(JSON.stringify({ challenge: nonce }));
    });
    return;
  }
  if (viaUnixSocket(req) || !verifyBridgeToken(ctx.person, params.get('token') ?? '')) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  extWss.handleUpgrade(req, socket, head, (ws) => attachBridgeExtension(ctx.person, ws, origin));
}

/** Connects one CDP client (e.g. chrome-devtools-mcp for a task) to `person`'s live Chrome extension bridge. */
export function attachBridgeClient(person: string | null, ws: WebSocket, opts: { taskId?: string; label?: string } = {}) {
  const b = bridgeOf(person);
  const cid = b.nextCid++;
  // clip, not slice: the label the extension shows never ends in half an emoji.
  const label = clip(opts.label || opts.taskId || `agent #${cid}`, 80);
  const entry: ClientEntry = { cid, ws, label, taskId: opts.taskId, pending: new Map(), sessions: new Map(), tops: new Map(), own: new Set(), via: new Map(), creating: 0, held: [] };
  b.clients.set(cid, entry);
  if (b.ext?.readyState === WebSocket.OPEN) {
    b.ext.send(JSON.stringify({ cid, helloClient: { label } }));
    replayShares(b, entry);
  }

  const fail = (id: unknown, message: string) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, error: { code: -32000, message: b.redactor.scrubValue(message) } }));
  };

  ws.on('message', (raw) => {
    const f = macAgentFilter(raw.toString());
    if (f.reply) {
      if (ws.readyState === WebSocket.OPEN) ws.send(f.reply);
      return;
    }
    if (f.forward === undefined) return;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(f.forward) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!m) return;
    if (!b.ext || b.ext.readyState !== WebSocket.OPEN) {
      fail(m.id, 'Your Chrome extension is not connected. Open Settings › Agent browser › Your Chrome to connect Chrome.');
      return;
    }

    const method = typeof m.method === 'string' ? m.method : '';
    const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Record<string, unknown>;
    const sessionId = typeof m.sessionId === 'string' ? m.sessionId : '';
    // String ids starting with "td-" are Dreamshift's own calls (bridgeFill): a client may not use them.
    if (typeof m.id === 'string' && m.id.startsWith(INTERNAL_ID)) return fail(m.id, 'This id is reserved.');
    // While Dreamshift's filled values are scrubbed: no debugger (it could pause the fill's function and read its
    // argument) and no request interception (it could read or change the sent form).
    if (/^(Debugger|Fetch)\./.test(method) && b.redactor.active()) return fail(m.id, `${method} is not available for a while after Dreamshift filled a login in this browser.`);

    // Server-side checks (mirror background.js, so older extensions are covered too): a client uses only its own
    // sessions and the targets it may use (its tabs and the ones shared with its task), and claims each tab it drives.
    const rid = typeof m.id === 'number' || typeof m.id === 'string' ? m.id : undefined;
    if (sessionId) {
      const targetId = entry.sessions.get(sessionId);
      if (!targetId || !mayUse(b, entry, targetId)) return fail(m.id, `Unknown session ${sessionId}.`);
      const res = b.claims.acquire(targetId, cid, label, { targetId });
      if (!res.ok) return fail(m.id, res.message);
      if (USES_TAB.test(method)) touchTab(b, entry, targetId);
    } else if (method === 'Target.sendMessageToTarget' || method === 'Target.attachToBrowserTarget' || method === 'Target.exposeDevToolsProtocol') {
      return fail(m.id, `${method} is not available here.`);
    } else if (method === 'Target.attachToTarget' || method === 'Target.closeTarget' || method === 'Target.activateTarget' || (method === 'Target.getTargetInfo' && params.targetId)) {
      const targetId = typeof params.targetId === 'string' ? params.targetId : '';
      if (!mayUse(b, entry, targetId)) return fail(m.id, 'No such target. You can use the tabs you opened, and a tab of the person only after you share it (GET /api/chromebridge/tabs).');
      if (method === 'Target.attachToTarget' || method === 'Target.closeTarget') {
        const res = b.claims.acquire(targetId, cid, label, { targetId });
        if (!res.ok) return fail(m.id, res.message);
      }
      if (method === 'Target.attachToTarget' && rid !== undefined) entry.pending.set(rid, { method, targetId });
      else if (method === 'Target.closeTarget') b.claims.release(targetId, cid);
    } else if (method === 'Target.createTarget') {
      if (rid !== undefined) {
        entry.creating++;
        entry.pending.set(rid, { method });
      }
    } else if (method === 'Target.getTargets' || method === 'Target.getTargetInfo') {
      if (rid !== undefined) entry.pending.set(rid, { method });
    } else if (method === 'Target.detachFromTarget') {
      const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
      const targetId = sid ? entry.sessions.get(sid) : undefined;
      if (sid) entry.sessions.delete(sid);
      if (targetId && entry.tops.get(targetId) === sid) entry.tops.delete(targetId);
      if (targetId) b.claims.release(targetId, cid);
    }

    // The server's own fields last, and none of the extension's control keys from a client: a client cannot speak
    // as another client (cid), reload or end the extension's sessions, or share the person's tabs with itself.
    const { cid: _c, label: _l, reload: _r, clientGone: _g, helloClient: _h, ctl: _k, ctlReply: _kr, listTabs: _lt, shareTab: _s, unshareTab: _u, wakeTab: _w, ...frame } = m as Record<string, unknown>;
    b.ext.send(JSON.stringify({ ...frame, cid, label }));
  });

  const end = () => {
    if (!b.clients.delete(cid)) return;
    b.claims.releaseClient(cid);
    if (b.ext?.readyState === WebSocket.OPEN) b.ext.send(JSON.stringify({ cid, clientGone: true }));
  };
  ws.on('close', end);
  ws.on('error', end);
}

// ---------------------------------------------------------------------------------------------------------------
// Sharing the person's own tabs with one task (opt-in, asked for by the agent through the API, routes/browser.ts).
// By default a task's browser_mac sees only the tabs it opened; a shared tab shows up in its list_pages, and the
// debugger attaches only when the agent first uses it.

const CTL_TIMEOUT_MS = 8000;

function failCtl(b: PersonBridge, message: string) {
  for (const [n, p] of b.ctl) {
    clearTimeout(p.timer);
    p.reject(new Error(message));
    b.ctl.delete(n);
  }
}

/** Sends one control request to the extension and waits for its {ctlReply}. */
function ctlRequest<T>(b: PersonBridge, req: Record<string, unknown>): Promise<T> {
  const ext = b.ext;
  if (!ext || ext.readyState !== WebSocket.OPEN) return Promise.reject(new Error(NOT_CONNECTED));
  const n = b.nextCtl++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      b.ctl.delete(n);
      reject(new Error('Your Chrome extension did not answer. Update it to version 1.1.0 or newer (Settings › Agent browser › Your Chrome).'));
    }, CTL_TIMEOUT_MS);
    timer.unref?.();
    b.ctl.set(n, { resolve: resolve as (v: unknown) => void, reject, timer });
    ext.send(JSON.stringify({ ...req, ctl: n }));
  });
}

const NOT_CONNECTED = 'Your Chrome extension is not connected. Open Settings › Agent browser › Your Chrome to connect Chrome.';

function replayShares(b: PersonBridge, c: ClientEntry) {
  const map = c.taskId ? b.shares.get(c.taskId) : undefined;
  if (!map) return;
  for (const tabId of map.keys()) {
    // A tab closed meanwhile is forgotten; one in another agent's hands stays shared and shows up once it is free.
    ctlRequest(b, { cid: c.cid, shareTab: tabId }).catch((e: Error) => {
      if (/^No tab/.test(e.message)) dropShare(b, tabId);
    });
  }
}

function dropShare(b: PersonBridge, tabId: number) {
  const task = b.shareOwner.get(tabId);
  b.shareOwner.delete(tabId);
  const map = task ? b.shares.get(task) : undefined;
  if (!map) return;
  map.delete(tabId);
  if (!map.size) b.shares.delete(task!);
}

export type ChromeTabView = { id: number; title: string; url: string; active: boolean; asleep?: boolean; shared: boolean; sharedWithOtherTask?: boolean; claimedBy?: string };

type ExtTab = { id: number; targetId?: string; title: string; url: string; active: boolean; asleep?: boolean; claimedBy?: { cid: number; label: string } };

/** All of `person`'s open tabs, asked by the server itself (never through a client, which sees only its own). */
async function extTabs(b: PersonBridge): Promise<ExtTab[]> {
  const tabs = await ctlRequest<ExtTab[]>(b, { listTabs: true });
  const list = Array.isArray(tabs) ? tabs : [];
  const open = new Set(list.map((t) => t.id));
  for (const tabId of [...b.shareOwner.keys()]) if (!open.has(tabId)) dropShare(b, tabId);
  return list;
}

const view = (b: PersonBridge, taskId: string, t: ExtTab): ChromeTabView => {
  const holder = t.claimedBy ? b.clients.get(t.claimedBy.cid) : undefined;
  const claimedBy = t.claimedBy ? (holder?.taskId === taskId ? 'this chat' : t.claimedBy.label || holder?.label || 'another agent') : undefined;
  const owner = b.shareOwner.get(t.id);
  return { id: t.id, title: b.redactor.scrubValue(t.title), url: b.redactor.scrubValue(t.url), active: t.active, ...(t.asleep ? { asleep: true } : {}), shared: owner === taskId, ...(owner && owner !== taskId ? { sharedWithOtherTask: true } : {}), ...(claimedBy ? { claimedBy } : {}) };
};

/** `person`'s open Chrome tabs as `taskId`'s agent sees them: which are shared with it, which another agent uses. */
export async function listChromeTabs(person: string | null | undefined, taskId: string): Promise<ChromeTabView[]> {
  const b = bridgeOf(person);
  return (await extTabs(b)).map((t) => view(b, taskId, t));
}

const status = (message: string, code: number) => Object.assign(new Error(message), { status: code });

/** Shares one of `person`'s tabs with `taskId`'s browser_mac sessions (now and the ones that connect later). A tab is
 *  shared with one task at a time. */
export async function shareChromeTab(person: string | null | undefined, taskId: string, tabId: number): Promise<{ ok: true; tab: ChromeTabView }> {
  const b = bridgeOf(person);
  const t = (await extTabs(b)).find((x) => x.id === tabId);
  if (!t || !t.targetId) throw status(`No tab ${tabId}: it is closed, or Chrome does not let an agent control it (chrome:// and extension pages). List the tabs again.`, 404);
  const tab = view(b, taskId, t);
  const owner = b.shareOwner.get(tabId);
  if (owner && owner !== taskId) throw status(`Tab "${tab.title || tab.url}" is shared with another chat. It can use it until that chat unshares it.`, 409);
  // A tab another task's agent opened (or a popup of its own tab) stays that task's, also while its client is
  // disconnected and whatever its claim says.
  for (const c of b.clients.values()) {
    if (c.taskId !== taskId && (c.own.has(t.targetId) || c.via.has(t.targetId))) throw status(`Tab "${tab.title || tab.url}" belongs to another agent (${c.label}). Share one of the person's own tabs.`, 409);
  }
  for (const [ownerTask, ids] of b.created) {
    if (ownerTask !== taskId && ids.has(t.targetId)) throw status(`Tab "${tab.title || tab.url}" belongs to another agent. Share one of the person's own tabs.`, 409);
  }
  if (tab.claimedBy && tab.claimedBy !== 'this chat') throw status(`Tab "${tab.title || tab.url}" is in use by another agent (${tab.claimedBy}). Share another tab or wait until it finishes.`, 409);
  // A tab Chrome put to sleep runs no page script until it loads again; the extension reloads it first (1.1.1+).
  if (t.asleep) await ctlRequest(b, { wakeTab: tabId }).catch(() => {});
  const ownerNow = b.shareOwner.get(tabId);
  if (ownerNow && ownerNow !== taskId) throw status(`Tab "${tab.title || tab.url}" is shared with another chat. It can use it until that chat unshares it.`, 409);
  let map = b.shares.get(taskId);
  if (!map) b.shares.set(taskId, (map = new Map()));
  const had = map.has(tabId);
  map.set(tabId, t.targetId);
  b.shareOwner.set(tabId, taskId);
  try {
    for (const c of b.clients.values()) if (c.taskId === taskId) await ctlRequest(b, { cid: c.cid, shareTab: tabId });
  } catch (e) {
    if (!had) dropShare(b, tabId);
    throw status(b.redactor.scrubValue((e as Error).message), /in use/i.test((e as Error).message) ? 409 : 400);
  }
  return { ok: true, tab: { ...tab, shared: true } };
}

/** Takes a shared tab back from `taskId` (only the task it is shared with): its sessions detach
 *  (Target.detachedFromTarget), its claim ends, and its target is refused to the task's clients from then on. */
export async function unshareChromeTab(person: string | null | undefined, taskId: string, tabId: number): Promise<{ ok: true; wasShared: boolean }> {
  const b = bridgeOf(person);
  const owner = b.shareOwner.get(tabId);
  if (owner && owner !== taskId) throw status('This tab is shared with another chat; only that chat can unshare it.', 403);
  const targetId = b.shares.get(taskId)?.get(tabId);
  const wasShared = !!owner;
  for (const c of b.clients.values()) {
    if (c.taskId !== taskId) continue;
    // The extension detaches first (its detachedFromTarget reaches the client), then the server forgets the sessions.
    await ctlRequest(b, { cid: c.cid, unshareTab: tabId }).catch(() => {});
  }
  dropShare(b, tabId);
  for (const c of b.clients.values()) {
    if (c.taskId !== taskId || !targetId) continue;
    // The tab and its popups: their sessions end and they are refused from now on (mayUse no longer finds the share).
    const gone = [targetId, ...[...c.via].filter(([, root]) => root === targetId).map(([popup]) => popup)];
    for (const t of gone) {
      c.via.delete(t);
      if (c.own.has(t)) continue;
      for (const [sid, tid] of [...c.sessions]) if (tid === t) c.sessions.delete(sid);
      c.tops.delete(t);
      b.claims.release(t, c.cid);
    }
  }
  return { ok: true, wasShared };
}

// ---------------------------------------------------------------------------------------------------------------
// Website logins in the person's own Chrome (login_fill, login_otp; loginflow.ts). Dreamshift types the login itself,
// over the extension, into a tab of the task's own browser_mac connection: only a tab a live client of that task has
// an open session on (a tab it opened, or one the person's tab shared with it), never another tab of the person. The
// calls run as that client (the extension lets one client drive a tab at a time), with ids of Dreamshift's own whose
// answers never reach the client, and from then on every frame to an agent client of this person is scrubbed of the
// filled values (`redactor`, the same rules as the server browser's mux).

const INTERNAL_ID = 'td-';
/** The only calls Dreamshift sends into a tab for a fill (loginfill.ts fillTarget). */
const FILL_METHODS = new Set(['Page.getFrameTree', 'Page.createIsolatedWorld', 'Runtime.callFunctionOn']);

function touchTab(b: PersonBridge, c: ClientEntry, targetId: string, now = Date.now()) {
  if (!c.taskId) return;
  let m = b.used.get(c.taskId);
  if (!m) b.used.set(c.taskId, (m = new Map()));
  m.set(targetId, now);
}

/** The task's live clients with an open session on `targetId`, the one that used it last first. */
function taskClients(b: PersonBridge, taskId: string, targetId: string): ClientEntry[] {
  return [...b.clients.values()].filter((c) => c.taskId === taskId && c.ws.readyState === WebSocket.OPEN && c.tops.has(targetId) && mayUse(b, c, targetId)).reverse();
}

export type BridgeTab = { targetId: string; url: string; title: string; at: number };

/** The task's tabs in `person`'s own Chrome that Dreamshift may fill: the ones a live browser_mac client of this task has
 *  a session on, newest use first. Pure, tested. */
export function rankBridgeTabs(tabs: { targetId?: string; url: string; title: string }[], mine: Map<string, number>, hint?: string): BridgeTab[] {
  const h = hint?.trim().toLowerCase();
  return tabs
    .filter((t) => !!t.targetId && mine.has(t.targetId) && (!h || t.url.toLowerCase().includes(h)))
    .map((t) => ({ targetId: t.targetId!, url: t.url, title: t.title, at: mine.get(t.targetId!) ?? 0 }))
    .sort((x, y) => y.at - x.at);
}

/** The task's tab in `person`'s own Chrome for a login fill: the one its agent used last, or the newest whose address
 *  contains `hint`. Null when the extension is not connected or the task has no such tab. */
export async function bridgeTaskTab(person: string | null | undefined, taskId: string, hint?: string): Promise<BridgeTab | null> {
  const b = bridges.get(keyOf(person));
  if (!b?.ext || b.ext.readyState !== WebSocket.OPEN) return null;
  const mine = new Map<string, number>();
  for (const c of b.clients.values()) {
    if (c.taskId !== taskId || c.ws.readyState !== WebSocket.OPEN) continue;
    for (const t of c.tops.keys()) if (mayUse(b, c, t)) mine.set(t, Math.max(mine.get(t) ?? 0, b.used.get(taskId)?.get(t) ?? 0));
  }
  if (!mine.size) return null;
  return rankBridgeTabs(await extTabs(b), mine, hint)[0] ?? null;
}

/** A CDP caller that runs as client `c` in its session on `targetId` (loginfill.ts fillTab): attaching answers with
 *  that session, detaching keeps it (it is the agent's), Target.getTargets finds nothing (the extension shows no frame
 *  targets), and only FILL_METHODS go to the extension. */
function callerAs(b: PersonBridge, c: ClientEntry, targetId: string): { cdp: CdpCaller; done: () => void } {
  const tag = `${INTERNAL_ID}${crypto.randomBytes(8).toString('hex')}-`;
  const mine = new Set<string>();
  let cdp: CdpCaller;
  const answer = (id: unknown, body: Record<string, unknown>) => queueMicrotask(() => cdp.receive(JSON.stringify({ id, ...body })));
  cdp = new CdpCaller((text) => {
    const m = JSON.parse(text) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
    const sid = c.tops.get(targetId);
    if (m.method === 'Target.attachToTarget') return sid && m.params?.targetId === targetId ? answer(m.id, { result: { sessionId: sid } }) : answer(m.id, { error: { code: -32000, message: 'The tab is gone.' } });
    if (m.method === 'Target.detachFromTarget') return answer(m.id, { result: {} });
    if (m.method === 'Target.getTargets') return answer(m.id, { result: { targetInfos: [] } });
    if (!FILL_METHODS.has(m.method) || !sid || m.sessionId !== sid) return answer(m.id, { error: { code: -32000, message: `${m.method} is not allowed here.` } });
    const ext = b.ext;
    if (!ext || ext.readyState !== WebSocket.OPEN) return answer(m.id, { error: { code: -32000, message: NOT_CONNECTED } });
    const id = `${tag}${m.id}`;
    mine.add(id);
    b.internal.set(id, (f) => {
      b.internal.delete(id);
      mine.delete(id);
      cdp.receive(JSON.stringify({ id: m.id, ...(f.error ? { error: f.error } : { result: f.result ?? {} }) }));
    });
    ext.send(JSON.stringify({ id, method: m.method, params: m.params ?? {}, sessionId: sid, cid: c.cid, label: c.label }));
  });
  return {
    cdp,
    done: () => {
      for (const id of mine) b.internal.delete(id);
      cdp.failAll('done');
    },
  };
}

/** Values filled for 30 min (password) and 10 min (one-time code, and no request bodies), as the server browser. */
const FILL_REDACT_MS = 30 * 60_000;
const OTP_REDACT_MS = 10 * 60_000;

/** Types a login into the task's tab `targetId` of `person`'s own Chrome (loginfill.ts: the page checks its own address
 *  again). The values are scrubbed from every frame to this person's agent clients before the first one is typed. */
export async function bridgeFill(person: string | null | undefined, taskId: string, targetId: string, req: FillRequest): Promise<FillResult> {
  const b = bridges.get(keyOf(person));
  if (!b?.ext || b.ext.readyState !== WebSocket.OPEN) throw new Error(NOT_CONNECTED);
  const c = taskClients(b, taskId, targetId)[0];
  if (!c) throw new Error('This tab is no longer open in your browser_mac connection. Use the tab there again (e.g. take a snapshot), then call again.');
  const claim = b.claims.acquire(targetId, c.cid, c.label, { targetId });
  if (!claim.ok) throw new Error(claim.message);
  b.redactor.redact([req.password], FILL_REDACT_MS);
  b.redactor.redactShort([req.otp], OTP_REDACT_MS);
  touchTab(b, c, targetId);
  const { cdp, done } = callerAs(b, c, targetId);
  try {
    return await fillTab(cdp, targetId, req);
  } finally {
    done();
  }
}

/** Tests: the scrub of `person`'s bridge. */
export function _bridgeRedactor(person: string | null | undefined): Redactor {
  return bridgeOf(person).redactor;
}

/** Tests: every claim of `person`'s bridge has run out (as after CLAIM_IDLE_MS without use). */
export function _expireClaims(person: string | null | undefined) {
  bridges.get(keyOf(person))?.claims.clear();
}

/** Sends a remote reload command to `person`'s connected extension (zero clicks on the Mac). */
export function reloadBridgeExtension(person: string | null | undefined): boolean {
  const b = bridges.get(keyOf(person));
  if (!b?.ext || b.ext.readyState !== WebSocket.OPEN) return false;
  b.ext.send(JSON.stringify({ reload: true }));
  return true;
}

/** Whether `person`'s Chrome extension is connected right now. */
export function chromeBridgeOnline(person: string | null | undefined): { online: boolean; version: string } {
  const b = bridges.get(keyOf(person));
  const online = !!b?.ext && b.ext.readyState === WebSocket.OPEN;
  return { online, version: online ? b!.version || 'Chrome' : '' };
}

/** Full status of `person`'s Chrome bridge for the Settings UI and API. */
export function chromeBridgeStatus(person: string | null | undefined): BridgeStatus {
  const b = bridges.get(keyOf(person));
  const connected = !!b?.ext && b.ext.readyState === WebSocket.OPEN;
  const raw = connected
    ? b!.extClaims.length
      ? b!.extClaims
      : b!.claims.list().map((c) => ({ targetId: c.targetId ?? c.tabKey, title: c.title, url: c.url, cid: c.cid, label: c.label, since: c.since }))
    : [];
  // A title or address could carry a filled value (an agent can set them): scrubbed like everything else.
  const claims = raw.map((c) => ({ ...c, ...(c.title != null ? { title: b!.redactor.scrubValue(c.title) } : {}), ...(c.url != null ? { url: b!.redactor.scrubValue(c.url) } : {}) }));
  return {
    connected,
    version: connected ? b!.version || 'Chrome' : '',
    extensionVersion: connected ? b!.extensionVersion : '',
    extensionId: connected ? b!.extensionId : '',
    legacyExtension: connected && b!.extensionId === LEGACY_STORE_ID,
    connectedAt: connected ? b!.connectedAt : null,
    tabCount: connected ? b!.tabCount : null,
    clients: b?.clients.size ?? 0,
    claims,
    hasToken: !!getBridgeToken(person),
  };
}

/** The extension's ws://127.0.0.1:<port>/chromebridge address for the service on this machine itself, or '' for any
 *  other host (only the relay reaches a server over the network). */
export function bridgeWsUrl(host: string): string {
  const clean = host.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(clean) ? `ws://${clean}/chromebridge` : '';
}

/** The header the desktop app adds to its own /api/chromebridge calls over the Dreamshift network: its Chrome relay. */
export const RELAY_HEADER = 'x-taskdesk-chrome-relay';
const RELAY_URL = /^ws:\/\/127\.0\.0\.1:(\d{4,5})\/chromebridge\/v2$/;
/** Whether `url` is the desktop app's relay address (v2: needs extension EXT_NEEDS.relayV2, server/chromestore.ts). */
export function isRelayUrl(url: string): boolean {
  return RELAY_URL.test(url);
}

/**
 * The address the extension connects to, for a request on `host`. On the server's Dreamshift network name (`mesh`) Chrome
 * cannot resolve that name and the app's proxy wants a secret Chrome never gets, so the desktop app relays exactly the
 * bridge on a loopback port of its own (electron/chromerelay.cjs, ws://127.0.0.1:<port>/chromebridge/v2: the v2
 * challenge, never the token on the wire; an older extension refuses this address, so it never sends its token there)
 * and names it in RELAY_HEADER; without it (a browser, an older app) there is no address: ''. The service on this
 * machine (127.0.0.1, localhost): ws://<host>/chromebridge. Any other host: '' (no address).
 */
export function bridgeUrlFor(host: string, relay: string | string[] | undefined, mesh: string | null): string {
  const name = host.trim().replace(/^https?:\/\//i, '').replace(/[:/].*$/, '').toLowerCase();
  if (mesh && name === mesh.toLowerCase()) {
    const r = (Array.isArray(relay) ? relay[0] : relay ?? '').trim();
    const m = RELAY_URL.exec(r);
    return m && Number(m[1]) >= 1024 && Number(m[1]) <= 65535 ? r : '';
  }
  return bridgeWsUrl(host);
}

/**
 * The address the extension connects to when the person asks from the phone app (Settings › Agent browser › Your
 * Chrome on the phone listener, mobile.ts): the phone's own address (127.0.0.1 behind the network's node, port 5272)
 * is not one the computer's Chrome reaches. So on the Dreamshift network it is the relay of the desktop app on the
 * person's computer, whose loopback port that computer says in its hello (`chromePort`, macchannel.ts). '' when there
 * is none (no network, the desktop app there is too old to say it, or the computer is offline). Pure.
 */
export function phoneBridgeUrl(mesh: string | null, chromePort: number | null): string {
  if (mesh && chromePort && Number.isInteger(chromePort) && chromePort >= 1024 && chromePort <= 65535) return `ws://127.0.0.1:${chromePort}/chromebridge/v2`;
  return '';
}

/** What the person reads when there is no address for the extension (Dreamshift network, not from the desktop app). */
export const NO_RELAY_TEXT =
  'Over the Dreamshift network, Chrome reaches Dreamshift through the desktop app. Connect Chrome from the desktop app on the computer with that Chrome (update the app if this stays).';
/** The same from the phone app: it asks for the computer's Chrome, so that computer's desktop app must be open. */
export const PHONE_NO_RELAY_TEXT =
  'Over the Dreamshift network, Chrome reaches Dreamshift through the desktop app on your computer. Open the desktop app there (update it if this stays), then try again.';

// ---------------------------------------------------------------------------------------------------------------
// Pairing the Chrome Web Store extension (one build for every server): the person's Settings click makes a one-time
// code; the extension's own confirm page (connect.html) trades it for the person's bridge token at /chromebridge/pair.
// The code never gives access by itself: it is single use, lives 10 minutes, and the trade must come from a Chrome
// extension origin with the same person (Dreamshift network login) as the one who made it.

/**
 * The store item's id for `channel` (chromestore.ts has both). TASKDESK_CHROME_EXTENSION_ID replaces the stable one (a
 * fork with its own listing); such a fork has no beta item, so beta falls back to it, as it does while CHROME_BETA_ID
 * is '' (the beta item does not exist yet).
 */
export function chromeStoreId(channel: StoreChannel = 'stable'): string {
  const own = process.env.TASKDESK_CHROME_EXTENSION_ID?.trim();
  const id = channel === 'beta' && own === undefined && CHROME_BETA_ID ? CHROME_BETA_ID : (own ?? CHROME_STORE_ID);
  return /^[a-p]{32}$/.test(id) ? id : '';
}
export function chromeStoreUrl(channel: StoreChannel = 'stable'): string {
  const id = chromeStoreId(channel);
  return id ? `https://chromewebstore.google.com/detail/${id}` : '';
}

// The store extension each person paired last (its confirm page's origin): Connect opens that one's confirm page again,
// whatever item the server points new people to (someone with the stable extension on a beta server).
const pairedExt = new Map<string, string>();

/** The store item `person` paired last, or '' (none since the server started, or a developer install). */
export function pairedStoreId(person: string | null | undefined): string {
  const last = pairedExt.get(keyOf(person)) ?? '';
  return last && [chromeStoreId('stable'), chromeStoreId('beta')].includes(last) ? last : '';
}

const PAIR_MS = 10 * 60_000;
const PAIR_TRIES = 5;
type PairCode = { code: string; until: number; tries: number; relayPort: number | null };
const pairCodes = new Map<string, PairCode>();

/** A new one-time pairing code for `person` (replaces an older one). */
export function issuePairCode(person: string | null | undefined, now = Date.now(), relayPort: number | null = null): { code: string; expiresAt: number } {
  const code = crypto.randomBytes(16).toString('hex');
  pairCodes.set(keyOf(person), { code, until: now + PAIR_MS, tries: 0, relayPort });
  return { code, expiresAt: now + PAIR_MS };
}

/**
 * Trades `person`'s pairing code for their bridge token; null when it is wrong, used or expired. Five wrong tries end the
 * code. A code made for the desktop app's relay counts only through that relay's port (`relayPort`, the port the relay
 * names itself), so a program on another port cannot pass it on.
 */
export function redeemPairCode(person: string | null | undefined, given: string, now = Date.now(), relayPort: number | null = null): string | null {
  const k = keyOf(person);
  const p = pairCodes.get(k);
  if (!p || now > p.until) {
    pairCodes.delete(k);
    return null;
  }
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(p.code);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || p.relayPort !== relayPort) {
    if (++p.tries >= PAIR_TRIES) pairCodes.delete(k);
    return null;
  }
  pairCodes.delete(k);
  return getOrCreateBridgeToken(person);
}

/** What Settings shows for "Connect": the code, the extension's confirm page (when the store id is known) and a paste code. */
export function pairOffer(person: string | null | undefined, serverWssUrl: string, now = Date.now(), channel: StoreChannel = 'stable') {
  const relay = RELAY_URL.exec(serverWssUrl);
  const { code, expiresAt } = issuePairCode(person, now, relay ? Number(relay[1]) : null);
  const pasteCode = `tdc1.${Buffer.from(JSON.stringify({ s: serverWssUrl, c: code })).toString('base64url')}`;
  const id = pairedStoreId(person) || chromeStoreId(channel);
  const hash = `s=${encodeURIComponent(serverWssUrl)}&c=${code}`;
  return { code, expiresAt, server: serverWssUrl, pasteCode, connectUrl: id ? `chrome-extension://${id}/connect.html#${hash}` : '', storeUrl: chromeStoreUrl(channel) };
}

/** POST /chromebridge/pair from the extension's confirm page: {code} -> {token}. Only a Chrome extension origin. */
export async function handleChromeBridgePair(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx) {
  const origin = String(req.headers.origin ?? '');
  const ext = /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
  // The extension has no host permissions, so it reads the answer through CORS: allowed for that extension origin only.
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(ext ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}) });
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'POST' || !ext) return send(403, { error: 'Only the Dreamshift Chrome extension can pair.' });
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) return send(413, { error: 'too large' });
  }
  let code = '';
  try {
    code = String((JSON.parse(body) as { code?: unknown }).code ?? '');
  } catch {
    return send(400, { error: 'bad request' });
  }
  const token = redeemPairCode(ctx.person, code, Date.now(), relayPortOf(req));
  if (!token) return send(401, { error: 'This connect code is wrong, used or expired. Click Connect in Dreamshift again.' });
  pairedExt.set(keyOf(ctx.person), origin.slice('chrome-extension://'.length));
  return send(200, { token });
}

/** Clears pairing codes (tests only). */
export function _resetPairCodes() {
  pairCodes.clear();
  pairedExt.clear();
}

/** Resets live in-memory state (tests only). */
export function _resetChromeBridges() {
  for (const b of bridges.values()) {
    try {
      b.ext?.close();
    } catch {}
    for (const c of b.clients.values()) {
      try {
        c.ws.close();
      } catch {}
    }
  }
  bridges.clear();
}
