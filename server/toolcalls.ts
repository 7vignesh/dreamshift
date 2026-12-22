// The taskdesk tools a task's agent called (set_title, schedule, ui, …). The chat hides them (runner.ts skips
// `mcp__taskdesk__*` tool rows, and Codex/Antigravity never show them), so without this list the orchestrator and a
// handover transcript read a turn as if they never happened. ask_user and report_done are not kept: they are events of
// their own. Persisted per task under <DATA_DIR>/toolcalls/<taskId>.jsonl so they survive service restarts.
// Tested in toolcalls.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { homeData } from './datahome.ts';
import { clip } from '../web/imagerefs.ts';

export type ToolCall = { at: number; name: string; args: string; failed: boolean };

/** Their own chat events already show these. */
const SHOWN = new Set(['ask_user', 'report_done']);
const KEEP = 30;
const COMPACT_AT = KEEP * 2;
const ARGS_MAX = 160;
const SAFE_ID = /^[\w.-]{1,128}$/;

/** Keys and tokens that must never be persisted to disk or shown in transcripts. */
const SECRET_PATTERNS = /\b(sk-ant-[\w-]+|sk-or-[\w-]+|sk-[\w-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[\w]{20,}|xox[baprs]-[\w-]+|AIza[0-9A-Za-z_-]{30,})|(\bBearer\s+)[\w.~+/=-]{8,}/g;
const SECRET_KEYS = /^(?:.*[_-])?(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|authorization|cookie|credential|private[-_]?key|otp|totp)$/i;
/** The `api` tool's call that stores a key: its body is `{ name, value }`, and `value` is the key itself. */
const SECRET_SET_PATH = /^\/api\/secrets\/set(?:[/?#]|$)/;

/** A key name that holds a secret, also in camelCase (`clientSecret`, `accessToken`, `apiKey`, `privateKey`). */
export function isSecretKey(k: string): boolean {
  return SECRET_KEYS.test(k) || SECRET_KEYS.test(k.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
}

const calls = new Map<string, ToolCall[]>();
const lineCounts = new Map<string, number>();

function toolCallsDir(): string {
  const dataDir = process.env.TASKDESK_DATA ?? homeData();
  return path.join(dataDir, 'toolcalls');
}

function fileFor(taskId: string): string | null {
  if (!SAFE_ID.test(taskId)) return null;
  return path.join(toolCallsDir(), `${taskId}.jsonl`);
}

function scrubString(s: string): string {
  return s.replace(SECRET_PATTERNS, (_m, _key, bearer) => (bearer ? `${bearer}[hidden]` : '[hidden]'));
}

function scrubValue(v: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof v === 'string') return scrubString(v);
  if (Array.isArray(v)) {
    if (seen.has(v)) return '[hidden]';
    seen.add(v);
    return v.map((x) => scrubValue(x, seen));
  }
  if (v && typeof v === 'object') {
    if (seen.has(v)) return '[hidden]';
    seen.add(v);
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = isSecretKey(k) ? '[hidden]' : scrubValue(val, seen);
    }
    return out;
  }
  return v;
}

/** An `api` call to POST /api/secrets/set: its body's `value` is the key, under a key name that says nothing. */
function hideSecretSetBody(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const a = args as Record<string, unknown>;
  if (typeof a.path !== 'string' || !SECRET_SET_PATH.test(a.path.trim())) return args;
  if (!a.body || typeof a.body !== 'object' || Array.isArray(a.body)) return args;
  const body = a.body as Record<string, unknown>;
  return 'value' in body ? { ...a, body: { ...body, value: '[hidden]' } } : args;
}

const JSON_PAIR = /"((?:[^"\\]|\\.)*)":"(?:[^"\\]|\\.)*"?/g;

/** The same rules on an args line already written (an older file, or a line cut short so it no longer parses). */
export function scrubArgsText(s: string): string {
  const secretSet = /"path":"\/api\/secrets\/set(?:[/?#"]|$)/.test(s);
  return scrubString(
    s.replace(JSON_PAIR, (m, key: string) => (isSecretKey(key) || (secretSet && key === 'value') ? `"${key}":"[hidden]"` : m)),
  );
}

/** Short one-line form of a call's arguments, with secrets scrubbed. */
export function argsLine(args: unknown): string {
  let s = '';
  try {
    s = JSON.stringify(scrubValue(hideSecretSetBody(args ?? {}))) ?? '';
  } catch {
    s = '';
  }
  s = scrubString(s);
  return s.length > ARGS_MAX ? `${clip(s, ARGS_MAX - 1)}…` : s;
}

function loadFromDisk(taskId: string): ToolCall[] {
  const file = fileFor(taskId);
  if (!file) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const parsed: ToolCall[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed) as Partial<ToolCall>;
      if (typeof item.at === 'number' && typeof item.name === 'string' && typeof item.args === 'string') {
        parsed.push({ at: item.at, name: item.name, args: scrubArgsText(item.args), failed: item.failed === true });
      }
    } catch {
      /* ignore corrupt line */
    }
  }
  lineCounts.set(taskId, parsed.length);
  const kept = parsed.length > KEEP ? parsed.slice(-KEEP) : parsed;
  calls.set(taskId, kept);
  return kept;
}

function persistAppend(taskId: string, entry: ToolCall, current: ToolCall[]) {
  const file = fileFor(taskId);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const count = (lineCounts.get(taskId) ?? current.length - 1) + 1;
    if (count > COMPACT_AT) {
      fs.writeFileSync(file, `${current.map((c) => JSON.stringify(c)).join('\n')}\n`, 'utf8');
      lineCounts.set(taskId, current.length);
    } else {
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
      lineCounts.set(taskId, count);
    }
  } catch {
    /* keep in-memory record even if disk write fails */
  }
}

export function noteToolCall(taskId: string, name: string, args: unknown, failed: boolean, at = Date.now()) {
  if (SHOWN.has(name)) return;
  const list = calls.has(taskId) ? calls.get(taskId)! : loadFromDisk(taskId);
  const entry: ToolCall = { at, name, args: argsLine(args), failed };
  list.push(entry);
  if (list.length > KEEP) list.splice(0, list.length - KEEP);
  calls.set(taskId, list);
  persistAppend(taskId, entry, list);
}

export function toolCallsOf(taskId: string, since = 0): ToolCall[] {
  const list = calls.has(taskId) ? calls.get(taskId)! : loadFromDisk(taskId);
  return list.filter((c) => c.at >= since);
}

export function forgetToolCalls(taskId: string) {
  calls.delete(taskId);
  lineCounts.delete(taskId);
  const file = fileFor(taskId);
  if (file) {
    try {
      fs.rmSync(file, { force: true });
    } catch {}
  }
}

/** Clears the in-memory cache without touching disk files (for restart-survival tests). */
export function clearToolCallsCache() {
  calls.clear();
  lineCounts.clear();
}
