// One Chrome DevTools connection (Chrome's --remote-debugging-pipe), shared by many clients: agents (chrome-devtools-mcp),
// the live view and Dreamshift itself. Chrome has no TCP debugging port at all; every client gets its own browser session
// (Target.attachToBrowserTarget), so to the client it looks like a connection of its own: its own targets, auto-attach
// and sessions. Messages are routed by session id; ids are renumbered so clients never see each other's answers.
// Agents can be paused (their messages wait until resume) and their activity per tab is tracked for the live view's
// "agent is using this tab" bar. Message contents are never logged (typed text and pasted keys pass through here).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import { clip } from '../web/imagerefs.ts';

export type Raw = { id?: number; method?: string; params?: any; result?: any; error?: { code: number; message: string }; sessionId?: string };
export type ClientKind = 'agent' | 'view' | 'internal';
export type Transport = { send(s: string): void; on(ev: 'message', fn: (s: string) => void): unknown; on(ev: 'close', fn: () => void): unknown };

/** The pipe to Chrome: fd 3 (Chrome reads) and fd 4 (Chrome writes), messages are JSON ended by a NUL byte. */
export class PipeTransport extends EventEmitter {
  private buf = '';
  private readonly out: NodeJS.WritableStream;
  constructor(out: NodeJS.WritableStream, inp: NodeJS.ReadableStream) {
    super();
    this.out = out;
    inp.setEncoding('utf8');
    inp.on('data', (d: string) => {
      this.buf += d;
      let i: number;
      while ((i = this.buf.indexOf('\0')) >= 0) {
        const s = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (s) this.emit('message', s);
      }
    });
    inp.on('close', () => this.emit('close'));
    inp.on('error', () => this.emit('close'));
    // On Linux both pipe ends are sockets: when Chrome dies, either one may report ECONNRESET/EPIPE. Unhandled, that
    // would take the whole service down.
    out.on('error', () => this.emit('close'));
  }
  send(s: string) {
    const o = this.out as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean };
    if (o.destroyed || o.writableEnded) return;
    this.out.write(s + '\0');
  }
}

/** The browser host's connection (browserhost.ts): the same NUL-ended messages over a unix socket. `rest`: bytes that
 * came with the host's answer line. */
export class SocketTransport extends EventEmitter {
  private buf = '';
  private readonly sock: import('node:net').Socket;
  constructor(sock: import('node:net').Socket, rest: Buffer = Buffer.alloc(0)) {
    super();
    this.sock = sock;
    const decoder = new StringDecoder('utf8');
    // Seed the decoder before the socket can deliver more data. Emit complete frames only
    // after the caller has had a chance to subscribe.
    this.buf = decoder.write(rest);
    const flush = () => {
      let i: number;
      while ((i = this.buf.indexOf('\0')) >= 0) {
        const s = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (s) this.emit('message', s);
      }
    };
    sock.on('data', (d: Buffer) => {
      this.buf += decoder.write(d);
      flush();
    });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.emit('close');
    };
    sock.on('close', close);
    sock.on('error', close);
    if (rest.length) queueMicrotask(flush);
  }
  send(s: string) {
    if (this.sock.destroyed || this.sock.writableEnded) return;
    this.sock.write(s + '\0');
  }
}

/** Methods an agent may not call: closing or crashing the shared browser (the service owns its life). Extensions.* too:
 * only Dreamshift loads extensions (its live video, livevideo.ts), and an agent may not read their storage. */
const AGENT_BLOCKED = new Set(['Browser.close', 'Browser.crash', 'Browser.crashGpuProcess', 'Target.exposeDevToolsProtocol', 'Target.openDevTools']);
/**
 * Where downloads go is Dreamshift's setting (browserdownloads.ts). Chrome runs as the service's user, so an agent's own
 * `downloadPath` would let a page it opens write a file into any folder the service can write to. The call is answered
 * with success and never reaches Chrome, so a client that sets it while it connects (Playwright, Puppeteer) still works.
 */
const AGENT_DOWNLOAD_SETTING = new Set(['Browser.setDownloadBehavior', 'Page.setDownloadBehavior']);
/**
 * A URL the server browser may open: http(s) or about:blank, the address bar's rule (navUrl in browser.ts). Nothing
 * else (file:, chrome:, devtools:, view-source:, data:, javascript:, extension pages): Chrome runs as the service's
 * user, so a file: page would show an agent files its own Linux user may not read. Checked on the raw text: Chrome
 * drops leading spaces before it parses, so " file:" must not pass. Chrome itself refuses a page's own navigation or
 * window.open to these schemes, so the calls that load a URL by CDP (AGENT_NAV) are the way in.
 */
export function webUrl(s: string): string | null {
  if (s === 'about:blank') return s;
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}
/**
 * A file an agent may put into a page's file input (DOM.setFileInputFiles): Chrome runs as the service's user, so a
 * path there could upload a file only the service may read (its data, tokens, a teammate's task folder) to a site the
 * agent chose. Only a file every local user may read anyway passes: an absolute path whose real file has the
 * others-read bit and whose folders all have the others-search bit (an agent may need chmod o+r and o+x on its folders first, with a umask like 027). Tests
 * `server/cdpfileinput.test.ts`.
 */
export function publicFile(p: unknown): boolean {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
  try {
    const real = fs.realpathSync(p);
    const st = fs.statSync(real);
    if (!st.isFile() || !(st.mode & 0o004)) return false;
    for (let d = path.dirname(real); ; d = path.dirname(d)) {
      if (!(fs.statSync(d).mode & 0o001)) return false;
      if (d === path.dirname(d)) return true;
    }
  } catch {
    return false;
  }
}
/** Largest file an agent may upload (the live view's limit too). */
const STAGE_MAX = 50 * 1024 * 1024;
/** How long a staged copy stays (the page reads it when it submits or reads the input). */
const STAGE_KEEP_MS = 60 * 60_000;
/**
 * A copy of an agent's upload file the page gets instead of the agent's path, or null when publicFile refuses it.
 * Chrome reads a file input's file only when the page uses it (submit, FileReader), by path: the agent could point the
 * checked path at a file of the service by then (a symlink or a rename). The copy is read through the descriptor
 * whose mode was checked and lives in a folder of the service's own (`dir`, 0700).
 */
export function stageFile(p: unknown, dir: string): string | null {
  if (!publicFile(p)) return null;
  let fd = -1;
  try {
    fd = fs.openSync(fs.realpathSync(p as string), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !(st.mode & 0o004) || st.size > STAGE_MAX) return null;
    const into = fs.mkdtempSync(path.join(dir, 'agent-upload-'));
    fs.chmodSync(into, 0o700);
    const out = path.join(into, path.basename(p as string));
    fs.writeFileSync(out, fs.readFileSync(fd), { mode: 0o600 });
    setTimeout(() => fs.rmSync(into, { recursive: true, force: true }), STAGE_KEEP_MS).unref();
    return out;
  } catch {
    return null;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}
/** Agent calls that load the URL in their `url` (when given and not empty: a new tab without one is blank); it must pass webUrl. */
const AGENT_NAV = new Set(['Page.navigate', 'Target.createTarget', 'Fetch.continueRequest', 'Network.continueInterceptedRequest', 'Network.loadNetworkResource']);
/**
 * The rules every agent connection follows, here and in the person's Chrome on the Mac (browser_mac, macrules.ts):
 * null lets the call go on, else the answer the agent gets instead of Chrome's (AGENT_BLOCKED, AGENT_DOWNLOAD_SETTING,
 * AGENT_NAV). Local files (uploadFiles) each side checks itself: the server browser copies them (stageFile), the Mac's
 * Chrome takes none.
 */
export function agentRule(method: string, params: Record<string, unknown> | undefined): { error: string } | { result: Record<string, never> } | null {
  if (AGENT_BLOCKED.has(method) || method.startsWith('Extensions.')) return { error: `${method} is not allowed here: Dreamshift owns this browser.` };
  // Flat sessions only: a non-flat one carries its calls inside Target.sendMessageToTarget, where none of these rules
  // look. Puppeteer, Playwright and chrome-devtools-mcp use flat sessions anyway.
  if (method === 'Target.sendMessageToTarget') return { error: `${method} is not allowed here: use flat sessions (flatten: true).` };
  if ((method === 'Target.attachToTarget' || (method === 'Target.setAutoAttach' && params?.autoAttach !== false)) && params?.flatten !== true) return { error: `${method}: only flat sessions here (flatten: true).` };
  if (AGENT_DOWNLOAD_SETTING.has(method)) return { result: {} };
  const url = params?.url;
  if (AGENT_NAV.has(method) && typeof url === 'string' && url !== '' && !webUrl(url)) return { error: `${method}: only http(s) pages and about:blank open in this browser.` };
  return null;
}
/**
 * Where a call names local files for a page, or undefined: a file input's (DOM.setFileInputFiles, always, also without
 * `files`) or a drop's (Input.dispatchDragEvent's data.files, when given). The object holds the `files` to check.
 */
export function uploadFiles(method: string, params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (method === 'DOM.setFileInputFiles') return params ?? {};
  const data = method === 'Input.dispatchDragEvent' ? params?.data : undefined;
  if (data && typeof data === 'object' && (data as Record<string, unknown>).files !== undefined) return data as Record<string, unknown>;
  return undefined;
}
/** A browser target an agent may never attach to: an extension's worker or page (it holds the extension's chrome.* powers). */
export function extensionTarget(url: unknown): boolean {
  return typeof url === 'string' && /^chrome-extension:/i.test(url.trimStart());
}
/** Agent calls that use a tab (navigate, input, look at it, bring it to the front), not the setup on attach. */
export const USES_TAB = /^(Page\.(navigate|reload|navigateToHistoryEntry|captureScreenshot|bringToFront|printToPDF)|Input\.\w+|Accessibility\.getFullAXTree|Target\.activateTarget|Emulation\.setDeviceMetricsOverride)$/;
/** An agent message within this window counts as "the agent is using this tab". */
export const ACTIVE_MS = 8_000;
/** A new tab an agent's auto-attach holds runs anyway after this long (the agent normally lets it run at once). */
export const RESUME_MS = 3_000;
/** A message for a frozen tab (tabfreeze.ts) waits at most this long for the tab to be active again, then goes anyway. */
export const THAW_MS = 5_000;
/** Each call of a redraw (a tab shown after a thaw in the background) waits at most this long. */
export const REDRAW_STEP_MS = 3_000;
/** redraw() reads the tab's visibility this often while it waits for Chrome to apply a switch. */
const REDRAW_POLL_MS = 20;
/**
 * Calls Chrome answers at once on a frozen page (each tested on one): what an agent's client (chrome-devtools-mcp,
 * Puppeteer) and Dreamshift's watchers send to every tab when they attach. They neither thaw a tab nor count as its use,
 * so a new agent session does not wake every tab. Everything else thaws (also CSS.enable and screenshots, which hang
 * on a frozen page, and DOM reads, whose layout would be stale).
 */
export const NO_THAW =
  /^((Page|Runtime|Network|Log|Performance|Accessibility|DOM|Audits|Fetch|Debugger|Security|Inspector|ServiceWorker)\.(enable|disable)|Page\.(getFrameTree|getResourceTree|getNavigationHistory|setLifecycleEventsEnabled|addScriptToEvaluateOnNewDocument|createIsolatedWorld|setInterceptFileChooserDialog|setBypassCSP)|Runtime\.(runIfWaitingForDebugger|addBinding)|Network\.(setCacheDisabled|setExtraHTTPHeaders|setUserAgentOverride)|Emulation\.(setUserAgentOverride|setFocusEmulationEnabled)|Target\.(setAutoAttach|getTargetInfo|attachToTarget|detachFromTarget))$/;

export class MuxClient extends EventEmitter {
  browserSession = '';
  readonly sessions = new Set<string>();
  /** targetId → last time this client sent something to it. */
  readonly touched = new Map<string, number>();
  lastActive = 0;
  closed = false;
  /** The client's input in order (real input, realinput.ts, takes a moment). */
  inputChain: Promise<void> = Promise.resolve();
  /** Calls waiting in inputChain: while any wait, the client's later calls queue behind them (order stays). */
  chained = 0;
  readonly queue: string[] = [];
  /** The tab freezer's own client (tabfreeze.ts): its messages neither wait for a frozen tab nor count as use of it. */
  exempt = false;
  readonly id: number;
  readonly kind: ClientKind;
  readonly sink: (msg: string) => void;
  private readonly mux: CdpMux;
  constructor(id: number, kind: ClientKind, sink: (msg: string) => void, mux: CdpMux) {
    super();
    this.id = id;
    this.kind = kind;
    this.sink = sink;
    this.mux = mux;
  }
  /** A message from the client (a CDP command as JSON text). */
  send(text: string) {
    this.mux.fromClient(this, text);
  }
  close() {
    this.mux.removeClient(this);
  }
}

/** Promise-style CDP calls for Dreamshift's own use (live view, cookie import). Events come as 'event' (method, params, sessionId). */
export class CdpCaller extends EventEmitter {
  private next = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly sendRaw: (text: string) => void;
  constructor(sendRaw: (text: string) => void) {
    super();
    this.sendRaw = sendRaw;
  }
  receive(text: string) {
    let m: Raw;
    try {
      m = JSON.parse(text) as Raw;
    } catch {
      return;
    }
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message));
      else p.resolve(m.result ?? {});
    } else if (m.method) this.emit('event', m.method, m.params ?? {}, m.sessionId);
  }
  call<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.sendRaw(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  failAll(reason: string) {
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
  }
}

/**
 * Values Dreamshift filled into pages (website logins, loginfill.ts; cards, cardfill.ts), scrubbed from every message on
 * its way to an agent until their time runs out. One per browser: the server browser's mux (CdpMux) and the person's
 * own Chrome through the extension bridge (chromebridge.ts) each keep one. Pure, tested.
 */
export class Redactor {
  private redactions: { variants: string[]; until: number; quoted?: boolean }[] = [];
  /** A card's digits with any separators between them (4-4-4-4, Amex 4-6-5, …), and until when. */
  private digitRedactions: { re: RegExp; until: number }[] = [];
  /** While a card or a one-time code was filled lately: request bodies (postData) are not given to agents at all (the
   *  code goes form-encoded to the processor: card[cvc]=123). */
  private dropBodiesUntil = 0;

  /**
   * A password Dreamshift fills into a page: for `ms` every message to an agent has it replaced (raw, JSON- and
   * URL-encoded), and posted form bodies as bytes (postDataEntries) are left out. So neither reading the field
   * (evaluate) nor the network panel (the sent form) hands it to the agent. Values under 6 characters are not scrubbed.
   */
  redact(values: (string | undefined)[], ms: number) {
    const now = Date.now();
    this.redactions = this.redactions.filter((r) => r.until > now);
    for (const v of values) {
      if (!v || v.length < 6) continue;
      const json = JSON.stringify(v).slice(1, -1);
      const uri = encodeURIComponent(v);
      const variants = [...new Set([json, JSON.stringify(json).slice(1, -1), uri, uri.replace(/%20/g, '+'), JSON.stringify(uri).slice(1, -1)])].filter((x) => x.length >= 6);
      this.redactions.push({ variants, until: now + ms });
    }
  }

  /**
   * Short values (a card's security code, a one-time code): scrubbed only where they are a whole JSON string ("123" →
   * "[filled by Dreamshift]"), so other numbers in a message stay. The card's number goes through `redact` (long enough).
   */
  redactShort(values: (string | undefined)[], ms: number) {
    const now = Date.now();
    this.dropBodiesUntil = Math.max(this.dropBodiesUntil, now + ms);
    for (const v of values) {
      if (!v || v.length < 3) continue;
      this.redactions.push({ variants: [JSON.stringify(v), JSON.stringify(JSON.stringify(v)).slice(1, -1)], until: now + ms, quoted: true });
    }
  }

  /** A card number: its digits are scrubbed whatever stands between them (spaces, dashes, dots), for `ms`. */
  redactDigits(number: string | undefined, ms: number) {
    const d = String(number ?? '').replace(/\D/g, '');
    if (d.length < 12) return;
    this.digitRedactions.push({ re: new RegExp(d.split('').join('[\\s.\\-\\u00a0\\u2009\\u202f]{0,3}'), 'g'), until: Date.now() + ms });
  }

  /** Whether any filled value is still being scrubbed (or request bodies dropped). */
  active(now = Date.now()): boolean {
    return this.dropBodiesUntil > now || this.redactions.some((r) => r.until > now) || this.digitRedactions.some((r) => r.until > now);
  }

  /** One string (a tab's title or address) as an agent may see it. */
  scrubValue(v: string): string {
    if (!this.active()) return v;
    try {
      return String(JSON.parse(this.scrub(JSON.stringify(v))));
    } catch {
      return '[filled by Dreamshift]';
    }
  }

  /** A message on its way to an agent, with filled values scrubbed. */
  scrub(text: string): string {
    if (!this.redactions.length && !this.digitRedactions.length) return text;
    const now = Date.now();
    this.redactions = this.redactions.filter((r) => r.until > now);
    this.digitRedactions = this.digitRedactions.filter((r) => r.until > now);
    if (!this.redactions.length && !this.digitRedactions.length) return text;
    let out = text;
    const bodies = this.dropBodiesUntil > now;
    if (out.includes('"postDataEntries"') || (bodies && out.includes('"postData"'))) {
      try {
        out = JSON.stringify(JSON.parse(out, (k, v) => (k === 'postDataEntries' || (bodies && k === 'postData') ? undefined : v)));
      } catch {
        // not JSON: left as it is, the string scrub below still runs
      }
    }
    for (const r of this.digitRedactions) out = out.replace(r.re, '[filled by Dreamshift]');
    for (const r of this.redactions)
      for (const [i, v] of r.variants.entries()) if (out.includes(v)) out = out.split(v).join(r.quoted ? (i === 0 ? '"[filled by Dreamshift]"' : '\\"[filled by Dreamshift]\\"') : '[filled by Dreamshift]');
    return out;
  }
}

export class CdpMux extends EventEmitter {
  private nextId = 1;
  private nextClient = 1;
  private readonly clients = new Set<MuxClient>();
  /** our id → who asked and with which id (null client = the mux itself). */
  private readonly pending = new Map<number, { client: MuxClient | null; id: number | undefined; method: string; target?: string; parent?: string; tab?: string; resolve?: (m: Raw) => void }>();
  /** A client's session → the session it was made on (a detach goes there: Chrome refuses it on the root connection). */
  private readonly parents = new Map<string, string>();
  /** sessionId → owning client. */
  private readonly owners = new Map<string, MuxClient>();
  /** sessionId → targetId (pages the sessions are attached to). */
  readonly targets = new Map<string, string>();
  /** sessionId of a page's frame or worker (attached under the page's session) → the page's targetId. */
  private readonly pageOf = new Map<string, string>();
  /** Frozen tabs (tabfreeze.ts): targetId → how to make it active again. Every client's message for such a tab waits
   *  until it is (thaw), so nothing an agent, the live view or Dreamshift sends ever reaches a frozen page. */
  private readonly frozen = new Map<string, () => Promise<void>>();
  private readonly thawing = new Map<string, Promise<void>>();
  /** Tabs thawed in the background and not shown since (redraw): the first time a client brings one to the front, the
   *  mux shows another tab and it again first, so it draws. */
  private readonly thawedHidden = new Set<string>();
  /** How long each step of redraw() may take (tests set it lower). */
  redrawStepMs = REDRAW_STEP_MS;
  /** The isolated world redraw() reads a tab's visibility in (random: a page cannot look for it). */
  private readonly redrawWorld = `r${randomBytes(6).toString('hex')}`;
  /** targetId → when a client (not the freezer) last sent something for this tab. */
  readonly lastUse = new Map<string, number>();
  /** targetId → calls of clients on this tab that Chrome has not answered yet (a tab mid-call is never frozen). */
  readonly inFlight = new Map<string, number>();
  /** Sessions of an agent's auto-attach to an extension, detached at once: their detach event is not passed on. */
  private readonly hidden = new Set<string>();
  /** targetId → its url, from Chrome's target discovery (on once the first agent connects): a tab that becomes an extension's page loses its agents. */
  private readonly urls = new Map<string, string>();
  private discovering = false;
  paused = false;
  dead = false;
  /** Values Dreamshift filled into pages (website logins, loginfill.ts, cardfill.ts): scrubbed from everything agents get. */
  readonly redactor = new Redactor();
  /**
   * Real mouse input (realinput.ts): a mouse event of an agent or the live view on a tab, done as a real X11 event.
   * Resolves true when it was done that way (the client gets an empty result), false to send it over DevTools.
   */
  realInput: ((target: string, params: Record<string, unknown>, kind: ClientKind) => Promise<boolean>) | null = null;
  /**
   * Careful mode (careful.ts): how long an agent's call on a tab waits before it goes (ms; 0 at once). Only agents,
   * only on tabs; the wait keeps the agent's order (it runs in the client's input chain).
   */
  pace: ((target: string, method: string, params: Record<string, unknown>) => number) | null = null;
  /** Where agents' upload files are copied for Chrome (stageFile): a folder of the service's own Chrome can read. */
  stageDir: () => string = () => os.tmpdir();
  private readonly transport: Transport;

  constructor(transport: Transport) {
    super();
    this.transport = transport;
    transport.on('message', (s) => this.fromChrome(s));
    transport.on('close', () => this.shutdown('the browser closed'));
  }

  /** A raw call on the root connection (only the mux uses it). */
  private root(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Raw> {
    if (this.dead) return Promise.reject(new Error('the browser is not running'));
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, { client: null, id: undefined, method, resolve });
      this.transport.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** See Redactor.redact. */
  redact(values: (string | undefined)[], ms: number) {
    this.redactor.redact(values, ms);
  }

  /** See Redactor.redactShort. */
  redactShort(values: (string | undefined)[], ms: number) {
    this.redactor.redactShort(values, ms);
  }

  /** See Redactor.redactDigits. */
  redactDigits(number: string | undefined, ms: number) {
    this.redactor.redactDigits(number, ms);
  }

  /** Sends to a client; agents get the scrubbed text. */
  private deliver(c: MuxClient, text: string) {
    c.sink(c.kind === 'agent' ? this.redactor.scrub(text) : text);
  }

  /** A new client with its own browser session. `sink` gets every message for it (JSON text). */
  async addClient(kind: ClientKind, sink: (msg: string) => void): Promise<MuxClient> {
    const c = new MuxClient(this.nextClient++, kind, sink, this);
    const r = await this.root('Target.attachToBrowserTarget');
    if (r.error || !r.result?.sessionId) throw new Error(r.error?.message ?? 'no browser session');
    c.browserSession = r.result.sessionId as string;
    this.owners.set(c.browserSession, c);
    this.clients.add(c);
    if (kind === 'agent' && !this.discovering) {
      this.discovering = true;
      void this.root('Target.setDiscoverTargets', { discover: true });
    }
    return c;
  }

  /** A client for Dreamshift itself, with promise calls. */
  async caller(kind: ClientKind = 'internal'): Promise<{ client: MuxClient; cdp: CdpCaller }> {
    let cdp: CdpCaller | null = null;
    const client = await this.addClient(kind, (m) => cdp?.receive(m));
    cdp = new CdpCaller((t) => client.send(t));
    client.on('close', () => cdp?.failAll('closed'));
    return { client, cdp };
  }

  removeClient(c: MuxClient) {
    if (c.closed) return;
    c.closed = true;
    this.clients.delete(c);
    for (const s of c.sessions) {
      this.owners.delete(s);
      this.parents.delete(s);
    }
    this.owners.delete(c.browserSession);
    // Detaching the browser session drops its auto-attach (no tab waits for a debugger that left) and its child sessions.
    if (!this.dead) {
      for (const s of c.sessions) void this.root('Target.detachFromTarget', { sessionId: s });
      void this.root('Target.detachFromTarget', { sessionId: c.browserSession });
    }
    for (const s of c.sessions) {
      this.targets.delete(s);
      this.pageOf.delete(s);
    }
    // Its calls Chrome may never answer now (their session is gone) no longer keep a tab from freezing.
    for (const p of this.pending.values()) {
      if (p.client !== c || !p.tab) continue;
      const n = (this.inFlight.get(p.tab) ?? 1) - 1;
      if (n > 0) this.inFlight.set(p.tab, n);
      else this.inFlight.delete(p.tab);
      p.tab = undefined;
    }
    c.emit('close');
    this.emit('clients');
  }

  listClients() {
    return [...this.clients];
  }

  /** The tab (page target) a client's message is for: its session's page, else the targetId it names. */
  tabOf(sessionId: string | undefined, params?: Record<string, unknown>): string | undefined {
    const s = sessionId ? (this.pageOf.get(sessionId) ?? this.targets.get(sessionId)) : undefined;
    return s ?? (params && typeof params.targetId === 'string' ? params.targetId : undefined);
  }

  /** The tab is frozen (or may be: one a Chrome kept from before was maybe frozen by the last run); `thaw` makes it
   *  active. Messages for it from now on wait for that. */
  markFrozen(targetId: string, thaw: () => Promise<void>) {
    this.frozen.set(targetId, thaw);
  }

  isFrozen(targetId: string): boolean {
    return this.frozen.has(targetId) || this.thawing.has(targetId);
  }

  /** A tab that is gone: nothing to thaw or track. */
  forgetTab(targetId: string) {
    this.frozen.delete(targetId);
    this.thawedHidden.delete(targetId);
    this.lastUse.delete(targetId);
    this.inFlight.delete(targetId);
  }

  /** Makes a frozen tab active (null: it is not frozen). Never fails and never takes longer than THAW_MS. */
  thaw(targetId: string): Promise<void> | null {
    const going = this.thawing.get(targetId);
    if (going) return going;
    const fn = this.frozen.get(targetId);
    if (!fn) return null;
    this.frozen.delete(targetId);
    this.thawedHidden.add(targetId);
    let timer: NodeJS.Timeout | undefined;
    const p = Promise.race([fn().catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, THAW_MS)))]).finally(() => {
      clearTimeout(timer);
      this.thawing.delete(targetId);
    });
    this.thawing.set(targetId, p);
    return p;
  }

  /**
   * A tab frozen and thawed in the background (tabfreeze.ts) that never painted can stay without frames when it is
   * brought to the front: it runs, but Chrome makes no frame for it and a screenshot of it hangs (Chrome's freeze also
   * forces the tab hidden, and the thaw does not show it again). Showing another tab and it again gets it drawing. Done
   * once, before a client's message that brings it to the front (Target.activateTarget, Page.bringToFront). Each switch
   * waits until Chrome applied it (the tab reads visible, then hidden, in an isolated world of the mux's own), at most
   * redrawStepMs per switch: a fixed pause was too short on a loaded machine, and Chrome merged the switches.
   */
  private async redraw(targetId: string): Promise<void> {
    this.thawedHidden.delete(targetId);
    const call = (method: string, params: Record<string, unknown>, sessionId?: string, until = Date.now() + this.redrawStepMs) =>
      Promise.race([this.root(method, params, sessionId), new Promise<Raw>((r) => setTimeout(() => r({ error: { code: -32000, message: 'timed out' } }), Math.max(0, until - Date.now())).unref())]);
    const r = await call('Target.getTargets', {});
    const pages = ((r.result?.targetInfos ?? []) as { targetId: string; type: string }[]).filter((t) => t.type === 'page' && t.targetId !== targetId);
    if (!pages.length) return;
    // Prefer a non-frozen tab in the same window so redraw never activates another frozen tab.
    const candidates = [...pages.filter((p) => !this.frozen.has(p.targetId)), ...pages.filter((p) => this.frozen.has(p.targetId))];
    const win = async (t: string) => ((await call('Browser.getWindowForTarget', { targetId: t })).result?.windowId as number | undefined) ?? -1;
    const mine = await win(targetId);
    let other = candidates[0].targetId;
    let same = false;
    for (const p of candidates) {
      if ((await win(p.targetId)) === mine) {
        other = p.targetId;
        same = true;
        break;
      }
    }
    // A session and world of the mux's own: no Runtime.enable and nothing in the page's world (bot checks see those).
    let until = Date.now() + this.redrawStepMs;
    const sessionId = (await call('Target.attachToTarget', { targetId, flatten: true }, undefined, until)).result?.sessionId as string | undefined;
    try {
      // A page target's main frame has the target's id.
      const contextId = sessionId ? ((await call('Page.createIsolatedWorld', { frameId: targetId, worldName: this.redrawWorld, grantUniveralAccess: false }, sessionId, until)).result?.executionContextId as number | undefined) : undefined;
      const shown = async (want: 'visible' | 'hidden', until: number) => {
        if (contextId === undefined) return;
        while (Date.now() < until) {
          const v = await call('Runtime.evaluate', { expression: 'document.visibilityState', contextId, returnByValue: true }, sessionId, until);
          if (v.error || v.result?.result?.value === want) return;
          await new Promise((r) => setTimeout(r, REDRAW_POLL_MS).unref());
        }
      };
      await call('Target.activateTarget', { targetId }, undefined, until);
      await shown('visible', until);
      until = Date.now() + this.redrawStepMs;
      await call('Target.activateTarget', { targetId: other }, undefined, until);
      // Showing a tab of another window does not hide this one.
      if (same) await shown('hidden', until);
    } finally {
      if (sessionId) void this.root('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  }

  /** Agents active on a target within ACTIVE_MS (or on any target when targetId is empty). */
  agentActive(targetId?: string, now = Date.now()): boolean {
    for (const c of this.clients) {
      if (c.kind !== 'agent') continue;
      if (!targetId) {
        if (now - c.lastActive < ACTIVE_MS) return true;
      } else if (now - (c.touched.get(targetId) ?? 0) < ACTIVE_MS) return true;
    }
    return false;
  }

  setPaused(on: boolean) {
    this.paused = on;
    if (!on) {
      for (const c of this.clients) {
        const q = c.queue.splice(0);
        for (const t of q) this.fromClient(c, t);
      }
    }
    this.emit('paused', on);
  }

  fromClient(c: MuxClient, text: string) {
    if (c.closed) return;
    if (this.dead) return;
    let m: Raw;
    try {
      m = JSON.parse(text) as Raw;
    } catch {
      return;
    }
    if (typeof m?.id !== 'number' || typeof m.method !== 'string') return;
    if (c.kind === 'agent' && this.paused) {
      c.queue.push(text);
      return;
    }
    const answer = (error: string) => c.sink(JSON.stringify({ id: m.id, error: { code: -32000, message: error }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
    if (c.kind === 'agent') {
      const rule = agentRule(m.method, m.params);
      if (rule && 'error' in rule) return answer(rule.error);
      if (rule) return c.sink(JSON.stringify({ id: m.id, result: rule.result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
      // Local files into a page: a file input, or the files of a drop (Input.dispatchDragEvent's data.files).
      const holder = uploadFiles(m.method, m.params);
      if (holder) {
        const staged = Array.isArray(holder.files) ? (holder.files as unknown[]).map((f) => stageFile(f, this.stageDir())) : [null];
        if (staged.some((f) => f === null)) return answer(`${m.method}: only files every user of this computer may read can be uploaded here (chmod o+r, folders o+x).`);
        holder.files = staged;
      }
    }
    let sessionId = m.sessionId;
    if (!sessionId) sessionId = c.browserSession;
    else if (sessionId !== c.browserSession && !c.sessions.has(sessionId)) return answer('Session not found');
    if (c.kind === 'agent' && sessionId !== c.browserSession && extensionTarget(this.urls.get(this.targets.get(sessionId) ?? ''))) return answer('This tab shows an extension now: it is not open to agents.');
    // A frozen tab is made active before a message that needs it running reaches it (tabfreeze.ts); the client's later
    // messages keep their order behind it.
    const tab = c.exempt || NO_THAW.test(m.method) ? undefined : this.tabOf(sessionId === c.browserSession ? undefined : sessionId, m.params);
    if (tab) this.lastUse.set(tab, Date.now());
    const thaw = tab ? this.thaw(tab) : null;
    // Brought to the front after a thaw in the background: shown once more first, so it draws (redraw).
    const redraw = tab && (m.method === 'Target.activateTarget' || m.method === 'Page.bringToFront') && this.thawedHidden.has(tab) ? tab : null;
    if (c.kind === 'agent') {
      const now = Date.now();
      c.lastActive = now;
      const t = this.targets.get(sessionId) ?? (m.params && typeof m.params.targetId === 'string' ? (m.params.targetId as string) : undefined);
      if (t) {
        c.touched.set(t, now);
        // Only real use makes a tab the agent's (tabs per task); attaching to every tab when it starts does not.
        if (USES_TAB.test(m.method)) this.emit('agentTouch', t);
        // The live view's agent pointer: where the agent clicks and what it types on this tab.
        const p = m.params ?? {};
        if (m.method === 'Input.dispatchMouseEvent' && typeof p.x === 'number' && typeof p.y === 'number') this.emit('agentInput', { target: t, kind: p.type === 'mousePressed' ? 'press' : 'move', x: p.x, y: p.y });
        // clip, not slice: the live view's line never holds half an emoji.
        else if (m.method === 'Input.insertText' && typeof p.text === 'string') this.emit('agentInput', { target: t, kind: 'text', text: clip(p.text, 40) });
        else if (m.method === 'Input.dispatchKeyEvent' && p.type === 'keyDown' && typeof p.text === 'string' && p.text) this.emit('agentInput', { target: t, kind: 'text', text: clip(p.text, 40) });
      }
      this.emit('activity');
    }
    // Mouse input on a tab goes as a real X11 event when it can (bot checks reject DevTools clicks). One client's
    // input stays in order: it waits behind the client's previous input. On a careful site an agent's input and page
    // loads first wait a moment (careful.ts).
    const target = this.targets.get(sessionId);
    const wait = target && c.kind === 'agent' && this.pace ? this.pace(target, m.method, m.params ?? {}) : 0;
    const realHere = !!(this.realInput && target && (c.kind === 'agent' || c.kind === 'view') && m.method.startsWith('Input.'));
    // An agent attaches to tabs and their frames and workers, never to an extension's worker or page (the live
    // video's has the debugger and tabs permissions, so it could undo every rule here). Asked of Chrome first.
    const attach = c.kind === 'agent' && m.method === 'Target.attachToTarget' && typeof m.params?.targetId === 'string' ? (m.params.targetId as string) : undefined;
    if (thaw || redraw || wait > 0 || realHere || attach || c.chained > 0) {
      const real = realHere ? this.realInput : null;
      const msg = m;
      const sid = sessionId;
      c.chained++;
      c.inputChain = c.inputChain.then(async () => {
        try {
          if (attach) {
            const info = await this.root('Target.getTargetInfo', { targetId: attach });
            if (c.closed || this.dead) return;
            if (extensionTarget(info.result?.targetInfo?.url)) return answer('Target.attachToTarget: an extension is not open to agents here.');
          }
          if (thaw) await thaw;
          if (redraw && this.thawedHidden.has(redraw)) await this.redraw(redraw).catch(() => {});
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          if (c.closed || this.dead) return;
          const done = real && target && msg.method === 'Input.dispatchMouseEvent' ? await real(target, msg.params ?? {}, c.kind).catch(() => false) : false;
          if (c.closed || this.dead) return;
          if (done) c.sink(JSON.stringify({ id: msg.id, result: {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));
          else this.forward(c, msg, sid);
        } finally {
          c.chained--;
        }
      });
      return;
    }
    this.forward(c, m, sessionId);
  }

  private forward(c: MuxClient, m: Raw, sessionId: string) {
    const id = this.nextId++;
    const target = m.method === 'Target.attachToTarget' && typeof m.params?.targetId === 'string' ? (m.params.targetId as string) : undefined;
    const tab = c.exempt ? undefined : this.tabOf(sessionId === c.browserSession ? undefined : sessionId, m.params);
    if (tab) this.inFlight.set(tab, (this.inFlight.get(tab) ?? 0) + 1);
    this.pending.set(id, { client: c, id: m.id, method: m.method as string, target, parent: sessionId, tab });
    this.transport.send(JSON.stringify({ ...m, id, sessionId }));
  }

  private own(c: MuxClient, sessionId: string, targetId?: string, parent?: string) {
    if (parent) this.parents.set(sessionId, parent);
    c.sessions.add(sessionId);
    this.owners.set(sessionId, c);
    if (targetId) this.targets.set(sessionId, targetId);
  }

  private fromChrome(text: string) {
    let m: Raw;
    try {
      m = JSON.parse(text) as Raw;
    } catch {
      return;
    }
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (p.tab) {
        const n = (this.inFlight.get(p.tab) ?? 1) - 1;
        if (n > 0) this.inFlight.set(p.tab, n);
        else this.inFlight.delete(p.tab);
      }
      if (!p.client) return p.resolve?.(m);
      const c = p.client;
      if (c.closed) return;
      // Sessions a client made itself (attachToTarget, flatten) are its own.
      if (!m.error && typeof m.result?.sessionId === 'string' && p.method === 'Target.attachToTarget') this.own(c, m.result.sessionId, p.target, p.parent);
      // A tab an agent opens is its own (tabs per task).
      if (!m.error && c.kind === 'agent' && p.method === 'Target.createTarget' && typeof m.result?.targetId === 'string') this.emit('agentTouch', m.result.targetId);
      const out: Raw = { ...m, id: p.id };
      if (out.sessionId === c.browserSession) delete out.sessionId;
      this.deliver(c, JSON.stringify(out));
      return;
    }
    if (!m.method) return;
    if (!m.sessionId) return this.rootEvent(m); // root events: only for the mux (target discovery)
    const c = this.owners.get(m.sessionId);
    if (!c || c.closed) return;
    if (m.method === 'Target.attachedToTarget' && m.params?.sessionId) {
      // An agent's auto-attach never hands it an extension's worker or page either: detached again, not shown.
      if (c.kind === 'agent' && extensionTarget(m.params.targetInfo?.url)) {
        this.hidden.add(m.params.sessionId);
        // A detach does not resume a target that waited for this auto-attach: the live video's worker stayed paused
        // and sw.js never ran ("The live video extension did not load."). Let it run first (no-op when it is not paused).
        if (m.params.waitingForDebugger) void this.root('Runtime.runIfWaitingForDebugger', {}, m.params.sessionId);
        void this.root('Target.detachFromTarget', { sessionId: m.params.sessionId }, m.sessionId);
        return;
      }
      this.own(c, m.params.sessionId, m.params.targetInfo?.targetId, m.sessionId);
      // A frame or worker attached under a page's session belongs to that page (its tab).
      const page = m.sessionId !== c.browserSession ? this.tabOf(m.sessionId) : undefined;
      if (page) this.pageOf.set(m.params.sessionId, page);
      // An agent's auto-attach (waitForDebuggerOnStart) holds every new tab until that agent lets it run. A stuck or
      // paused agent would leave a tab the person opened blank for good: after a moment the mux lets it run itself
      // (harmless when the agent already did).
      if (m.params.waitingForDebugger) {
        const sid = m.params.sessionId as string;
        setTimeout(() => {
          if (!this.dead && this.owners.has(sid)) void this.root('Runtime.runIfWaitingForDebugger', {}, sid);
        }, RESUME_MS).unref();
      }
    }
    if (m.method === 'Target.detachedFromTarget' && this.hidden.delete(m.params?.sessionId)) return;
    const out: Raw = { ...m };
    if (out.sessionId === c.browserSession) delete out.sessionId;
    this.deliver(c, JSON.stringify(out));
    if (m.method === 'Target.detachedFromTarget' && m.params?.sessionId) {
      c.sessions.delete(m.params.sessionId);
      this.owners.delete(m.params.sessionId);
      this.targets.delete(m.params.sessionId);
      this.parents.delete(m.params.sessionId);
      this.pageOf.delete(m.params.sessionId);
    }
  }

  /**
   * Target discovery on the root connection: the url of every target. A tab or frame that turns into an extension's
   * page (a page may open an extension's web-accessible page) loses every agent session on it at once, and an agent's
   * later call on such a session is refused in fromClient. Between the navigation and this event a call already sent
   * may still run in the new page: the server browser has no extension with such pages (only the live video's).
   */
  private rootEvent(m: Raw) {
    const info = m.params?.targetInfo as { targetId?: string; url?: string } | undefined;
    if ((m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged') && typeof info?.targetId === 'string') {
      this.urls.set(info.targetId, String(info.url ?? ''));
      if (!extensionTarget(info.url)) return;
      for (const [sid, t] of this.targets) if (t === info.targetId && this.owners.get(sid)?.kind === 'agent') void this.root('Target.detachFromTarget', { sessionId: sid }, this.parents.get(sid));
    } else if (m.method === 'Target.targetDestroyed' && typeof m.params?.targetId === 'string') this.urls.delete(m.params.targetId);
  }

  shutdown(reason: string) {
    if (this.dead) return;
    this.dead = true;
    for (const p of this.pending.values()) {
      if (p.client && !p.client.closed) p.client.sink(JSON.stringify({ id: p.id, error: { code: -32000, message: reason } }));
      else p.resolve?.({ error: { code: -32000, message: reason } });
    }
    this.pending.clear();
    this.inFlight.clear();
    for (const c of [...this.clients]) this.removeClient(c);
    this.emit('dead', reason);
  }
}
