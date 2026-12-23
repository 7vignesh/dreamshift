// The connectors of a task for engines that are not the Claude Agent SDK (Codex, Google Antigravity).
//
// A Claude Code session gets its connectors as in-process SDK servers (mcpproxy.ts: the server browser, cua_mac, the
// kit's connectors, the protected ones). Codex and agy run as their own processes and only take MCP servers they can
// reach themselves, so Dreamshift serves the same SDK servers over HTTP at /mcp/<task>/<server> (index.ts, with the
// task's token). One registered set per task, replaced at every turn: every engine sees the same tools, and a task
// keeps them when it switches provider.

import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
type Answer = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string; data?: unknown } };
/** An in-process MCP server as the Claude Agent SDK takes it (`{ type: 'sdk', name, instance }`). */
export type SdkServer = { type?: string; name?: string; instance: { connect(t: Transport): Promise<void> } };

/** A connected in-memory link to one SDK server: requests go in with an id of our own, answers come back by it. */
class Link implements Transport {
  onmessage?: (m: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (e: Error) => void;
  private next = 1;
  private readonly waiting = new Map<number, (a: Answer) => void>();
  private closed = false;
  private finishConnecting!: () => void;
  private readonly ready: Promise<void>;
  constructor(server: SdkServer) {
    // A turn can end while connect is still pending. Release its callers even if it never finishes.
    const stopped = new Promise<void>((resolve) => (this.finishConnecting = resolve));
    this.ready = Promise.race([server.instance.connect(this), stopped]);
  }
  async start() {}
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.finishConnecting();
    for (const [, done] of this.waiting) done({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Dreamshift: the connector closed.' } });
    this.waiting.clear();
    // The server's side ends too: mcpproxy.ts cancels the calls still running and lets go of the link.
    this.onclose?.();
  }
  /** Answers from the server. */
  async send(m: JSONRPCMessage) {
    const id = (m as { id?: unknown }).id;
    if (typeof id !== 'number') return; // notifications and requests from the server: not passed on over plain HTTP
    const done = this.waiting.get(id);
    if (!done) return;
    this.waiting.delete(id);
    done(m as unknown as Answer);
  }
  async request(msg: Rpc): Promise<Answer> {
    await this.ready;
    if (this.closed) return { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32000, message: 'Dreamshift: the connector closed.' } };
    const id = this.next++;
    const out = new Promise<Answer>((resolve) => this.waiting.set(id, resolve));
    this.onmessage?.({ jsonrpc: '2.0', id, method: msg.method ?? '', ...(msg.params ? { params: msg.params } : {}) } as JSONRPCMessage);
    const a = await out;
    return { ...a, id: msg.id ?? null };
  }
}

const sets = new Map<string, Map<string, Link>>();
/** The turn that registered a task's set: a turn's end drops only its own set, never a newer turn's. */
const owners = new Map<string, object>();

/** The connectors of a task's turn (replaces the earlier set). Names are what the engine shows as the server. */
export function registerEngineServers(taskId: string, servers: Record<string, SdkServer>, owner?: object): string[] {
  dropEngineServers(taskId);
  const links = new Map<string, Link>();
  for (const [name, s] of Object.entries(servers)) if (s && typeof s === 'object' && s.instance) links.set(name, new Link(s));
  sets.set(taskId, links);
  if (owner) owners.set(taskId, owner);
  return [...links.keys()];
}

/**
 * The turn ended: its connectors go (the upstream processes stay shared in mcpproxy.ts). With `owner` only when that
 * turn's set is still the task's: a newer turn of the task can start while the old one ends (a message right after a
 * phone approval), and its connectors must stay.
 */
export function dropEngineServers(taskId: string, owner?: object) {
  if (owner && owners.get(taskId) !== owner) return;
  const old = sets.get(taskId);
  sets.delete(taskId);
  owners.delete(taskId);
  for (const l of old?.values() ?? []) void l.close();
}

export function engineServerNames(taskId: string): string[] {
  return [...(sets.get(taskId)?.keys() ?? [])];
}

/**
 * `connectors`: two small tools that reach every tool of every connector of the task. An engine may show only part of
 * a server's tools (agy loads a few per server and has no way to call the rest over ACP); with these the agent can
 * still list and call all of them.
 */
export const CALLER = 'connectors';
// One tool with a tiny schema: agy shows only MCP tools whose schema is small (about 450 bytes in a live session).
const CALLER_TOOLS = [
  {
    name: 'call_tool',
    description: 'Call any tool of a connector of this chat. Without tool: list its tools.',
    inputSchema: { type: 'object', properties: { server: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'object' } }, required: ['server'] },
  },
];

/** The taskdesk tools' own handler (handleMcp in runner.ts), set at startup; enginemcp.ts does not import runner.ts. */
let dreamshiftHandler: ((taskId: string, msg: Rpc) => Promise<unknown>) | null = null;
export function setDreamshiftHandler(h: (taskId: string, msg: Rpc) => Promise<unknown>) {
  dreamshiftHandler = h;
}

async function callerAnswer(taskId: string, msg: Rpc): Promise<Answer> {
  const id = msg.id ?? null;
  const ok = (result: unknown): Answer => ({ jsonrpc: '2.0', id, result });
  const text = (t: string, isError = false) => ok({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });
  if (msg.method === 'initialize') return ok({ protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: CALLER, version: '1' } });
  if (msg.method === 'ping') return ok({});
  if (msg.method === 'tools/list') return ok({ tools: CALLER_TOOLS });
  if (msg.method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  const p = (msg.params ?? {}) as { name?: string; arguments?: { server?: string; tool?: string; query?: string; arguments?: Record<string, unknown> } };
  const a = p.arguments ?? {};
  const links = sets.get(taskId);
  // The taskdesk tools too: agy may not show ask_user or report_done (it shows only a few tools per server).
  const own = a.server === 'taskdesk' && dreamshiftHandler ? { request: (m: Rpc) => dreamshiftHandler!(taskId, m) as Promise<Answer> } : null;
  const link = own ?? (a.server ? links?.get(a.server) : undefined);
  if (!link) return text(`No connector "${a.server ?? ''}" here. This chat's connectors: ${['taskdesk', ...(links?.keys() ?? [])].join(', ')}.`, true);
  if (p.name === 'list_tools' || (p.name === 'call_tool' && !a.tool)) {
    const r = await link.request({ id: 0, method: 'tools/list' });
    if (r.error) return text(r.error.message, true);
    const q = (a.query ?? '').toLowerCase();
    const tools = ((r.result as { tools?: { name: string; description?: string }[] })?.tools ?? []).filter((t) => !q || t.name.toLowerCase().includes(q) || (t.description ?? '').toLowerCase().includes(q));
    return text(JSON.stringify(tools));
  }
  if (p.name === 'call_tool') {
    // The guards check the target by its name and with `arguments` as an object (unwrapCallTool in
    // kit/lib/pretool.mjs): a name in a list, or JSON as text or a list, would reach a lenient connector without any
    // guard seeing it, so only a text name and an object go out.
    if (typeof a.tool !== 'string') return text('`tool` must be the tool\'s name as text.', true);
    const input: unknown = a.arguments ?? {};
    if (typeof input !== 'object' || Array.isArray(input)) return text('`arguments` must be a JSON object, not text or a list. Call the tool again with an object.', true);
    const r = await link.request({ id: 0, method: 'tools/call', params: { name: a.tool, arguments: input } });
    return r.error ? text(r.error.message, true) : ok(r.result);
  }
  return text(`Unknown tool ${p.name}.`, true);
}

/** One JSON-RPC message for /mcp/<task>/<server>; null for a notification (HTTP 202). */
export async function handleEngineMcp(taskId: string, server: string, msg: Rpc): Promise<Answer | null> {
  if (msg.id === undefined || msg.id === null) return null;
  if (server === CALLER && !sets.get(taskId)?.has(CALLER)) return callerAnswer(taskId, msg);
  const link = sets.get(taskId)?.get(server);
  if (!link) return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Dreamshift: no connector "${server}" in this chat's turn.` } };
  return link.request(msg);
}

/** The Unicode classes every Go version knows by the names JavaScript uses: the general categories (`\p{L}`, `\p{Nd}`). */
const GO_CATEGORY = /^\^?(?:Any|C[cfos]?|L[lmotu]?|M[cen]?|N[dlo]?|P[cdefios]?|S[ckmo]?|Z[lps]?)$/;

/** A counted repeat as Go reads one (`{2}`, `{2,}`, `{2,5}`); any other `{` is a plain character there. */
const GO_COUNT = /\{(0|[1-9]\d*)(?:,(0|[1-9]\d*)?)?\}/y;

/**
 * Whether a JSON Schema regex is valid in Go's RE2 engine (used by Antigravity's draft-07 schema validator).
 * Rejects Perl/ECMA features RE2 refuses (lookaround, atomic/branch-reset/comment/recursion groups, numeric/named
 * backreferences, possessive quantifiers, unsupported escapes like \Z \G \K \k \C \R \X \h \H \N, Unicode classes such
 * as `\p{Emoji}` (the general categories stay), a range that ends on a class (`[+-\s]`), more than 1000 copies of
 * anything (`.{1,2000}`; nested counts multiply), unclosed classes or groups, a trailing escape) while respecting
 * escapes and character classes `[...]`. In doubt it says no: a pattern left out costs a hint, one let through costs
 * every tool.
 */
export function re2SafePattern(pattern: string): boolean {
  // In a class, `[:` with a `:]` anywhere after it is a named class to Go (`[:alpha:]`) or an error, never characters.
  const namedClassEnd = pattern.lastIndexOf(':]');
  let inClass = false;
  let classStart = false;
  // In a class: '-' while a range waits for its end, 'start' when the last item could begin one.
  let range = '';
  let prev = '';
  // The most copies the counted repeats make of one thing: in the open group so far, in each group around it, and in
  // the group closed last.
  let most = 1;
  const outer: number[] = [];
  let closed = 1;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1] ?? '';
      if (!next) return false;
      // Escapes Go's RE2 has no meaning for (\u, \c, \e, \1, ...) are refused, in a class also \b, \B, \A and \z.
      if (/[1-9A-Za-z]/.test(next) && !(inClass ? 'adfnrstvwDSWpPx' : 'abdfnrstvwzABDQSWpPEx').includes(next)) return false;
      i++;
      // A braced class or hex escape (`\p{L}`, `\x{1F600}`) ends in `}`, not a repetition: skip its braces so a
      // quantifier right after (`\p{L}+`) is not taken for a possessive one.
      if ('pPx'.includes(next) && pattern[i + 1] === '{') {
        const close = pattern.indexOf('}', i + 2);
        if (close < 0) return false;
        const body = pattern.slice(i + 2, close);
        if (!(next === 'x' ? /^[0-9A-Fa-f]{1,6}$/ : GO_CATEGORY).test(body)) return false;
        i = close;
      }
      const isClass = 'dswDSWpP'.includes(next);
      if (isClass && range === '-') return false;
      range = inClass && !isClass && range !== '-' ? 'start' : '';
      prev = '';
      classStart = false;
      continue;
    }
    if (inClass) {
      if (ch === '[' && pattern[i + 1] === ':' && namedClassEnd > i + 1) return false;
      if (ch === ']' && !classStart) inClass = false;
      else if (classStart && ch === '^' && pattern[i - 1] === '[') continue;
      range = range === '-' ? '' : range && ch === '-' && pattern[i + 1] !== ']' ? '-' : 'start';
      classStart = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      classStart = true;
      range = '';
      prev = '';
      continue;
    }
    if (ch === '(' && pattern[i + 1] === '?') {
      const n2 = pattern[i + 2] ?? '';
      const n3 = pattern[i + 3] ?? '';
      if (!':imsU-<P'.includes(n2)) return false;
      if (n2 === '<' && (n3 === '=' || n3 === '!')) return false;
      // (?P<name>...) is the only named-group form Go's RE2 accepts; (?P=name) is a backreference.
      if (n2 === 'P' && n3 !== '<') return false;
    }
    if (ch === '(') {
      outer.push(most);
      most = 1;
    } else if (ch === ')') {
      const around = outer.pop();
      if (around === undefined) return false;
      closed = most;
      most = Math.max(around, closed);
    } else if (ch === '{') {
      GO_COUNT.lastIndex = i;
      const count = GO_COUNT.exec(pattern);
      if (count) {
        const copies = Math.max(1, Number(count[2] ?? count[1])) * (prev === ')' ? closed : 1);
        if (copies > 1000) return false;
        most = Math.max(most, copies);
      }
    }
    if (ch === '+' && (prev === '*' || prev === '+' || prev === '?' || prev === '}')) return false;
    prev = ch;
  }
  return !inClass && !outer.length;
}

/**
 * A tool schema every engine's model API takes. Gemini (Antigravity) refuses the whole request, every tool of every
 * connector, when one array in one schema has no `items` ("…properties[values].items: missing field", HubSpot's
 * search-objects has one), and agy's Go draft-07 validator refuses the whole toolbox when a `pattern` is one Go cannot
 * compile, such as a lookahead `(?!` (Canva's import-design-from-url has one). Such an array gets `items: {}`
 * (any value: what JSON Schema means without it) and an RE2-incompatible `pattern` / `patternProperties` entry is
 * omitted; everything else stays as the connector wrote it. Pure: a changed copy, the schema itself is never touched
 * (it is the connector's cached list).
 */
export function engineSafeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(engineSafeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const s = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    // Maps of names to schemas: each value is a schema (a property may be called "items", "type" or "pattern").
    if ((k === 'properties' || k === '$defs' || k === 'definitions') && v && typeof v === 'object' && !Array.isArray(v))
      out[k] = Object.fromEntries(Object.entries(v).map(([name, sub]) => [name, engineSafeSchema(sub)]));
    else if (k === 'patternProperties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const kept = Object.entries(v).filter(([re]) => re2SafePattern(re)).map(([re, sub]) => [re, engineSafeSchema(sub)] as const);
      if (kept.length) out[k] = Object.fromEntries(kept);
    } else if (k === 'pattern' && typeof v === 'string') {
      if (re2SafePattern(v)) out[k] = v;
    } else if (k === 'enum' || k === 'const' || k === 'default' || k === 'examples' || k === 'required') out[k] = v; // values, not schemas
    else out[k] = engineSafeSchema(v);
  }
  const types = Array.isArray(s.type) ? s.type : [s.type];
  if (types.includes('array') && (!('items' in s) || s.items === null || s.items === undefined)) out.items = {};
  return out;
}

/** Top-level MCP tool `inputSchema`: always a JSON Schema object (`type: "object"`), even when a connector sets
 *  `inputSchema: null` or omits `type` on an empty `{}` parameterless tool. */
function engineSafeToolInput(schema: unknown): Record<string, unknown> {
  const safe = engineSafeSchema(schema);
  if (!safe || typeof safe !== 'object' || Array.isArray(safe)) return { type: 'object', properties: {} };
  const obj = safe as Record<string, unknown>;
  if (!('type' in obj) && !('anyOf' in obj) && !('oneOf' in obj) && !('allOf' in obj) && !('$ref' in obj)) {
    return { type: 'object', ...('properties' in obj ? {} : { properties: {} }), ...obj };
  }
  return obj;
}

/** A tools/list answer with every tool's schema made safe for the engines (engineSafeSchema); any other answer as is. */
export function engineSafeAnswer<T>(msg: { method?: string } | null | undefined, answer: T): T {
  if (msg?.method !== 'tools/list' || !answer || typeof answer !== 'object') return answer;
  const result = (answer as { result?: { tools?: unknown } }).result;
  if (!result || !Array.isArray(result.tools)) return answer;
  const tools = result.tools.map((t) => (t && typeof t === 'object' && 'inputSchema' in t ? { ...t, inputSchema: engineSafeToolInput((t as { inputSchema: unknown }).inputSchema) } : t));
  return { ...answer, result: { ...result, tools } };
}

/** Which MCP server an agy tool name (`mcp_<server>_<tool>`) belongs to: the longest known server name wins, so a
 *  server with "_" in its name (cua_mac) is not cut at its first "_". */
export function splitMcpTool(name: string, servers: string[]): { server: string; tool: string } | null {
  if (!name.startsWith('mcp_')) return null;
  const rest = name.slice(4);
  const known = [...servers].sort((a, b) => b.length - a.length).find((s) => rest.startsWith(`${s}_`));
  if (known) return { server: known, tool: rest.slice(known.length + 1) };
  const m = /^([^_]+)_(.+)$/.exec(rest);
  return m ? { server: m[1], tool: m[2] } : null;
}
