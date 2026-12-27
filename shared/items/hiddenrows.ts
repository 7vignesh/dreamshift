// Stored rows the chat does not show (pure). The stored events stay as they are: the agent's transcript and the
// Markdown export still have them; only what the server sends to the apps (withItems, the live messages) leaves them
// out, so the web, the desktop app, the iPhone and Android drop them alike, in old chats too.
//
// 1. Codex's warning about the hook-trust flag Dreamshift itself sets (server/codexhooks.ts): `codex exec` prints it
//    twice at the start of every turn. It says nothing to the person.
// 2. The message Dreamshift sends the agent after a usage-limit move ("{from} ran out of quota (…). Dreamshift moved this
//    chat to {to}. Continue where you stopped.", or the automatic fallback's "{to} has room while {from} is at its
//    usage limit. Dreamshift moved this chat to {to}…"), when the activity row of that move ("Moved from {from} to {to}:
//    …") comes right before it: both say the same, so the activity row alone shows.
// 3. Redundant login-expired rows when the chat's login-expired banner already shows (`limitLogin`), and raw
//    "Failed to authenticate…" assistant error echoes right before a login-expired notice or banner.
// 4. Consecutive duplicate Dreamshift system/status notices (e.g. an automation or status row recorded twice in a row).
// Dreamshift's own lines are recognised by their line in noteitem.ts (`noteLine`), which already takes the wordings of
// older chats ("task", "Taskdesk"), not by a second copy of the sentence here.
import { noteLine } from './noteitem.ts';

type Ev = { kind?: unknown; text?: unknown; by?: unknown; act?: unknown; at?: unknown; labelKey?: unknown; labelVars?: unknown } & Record<string, unknown>;
export type HiddenRowOpts = {
  /** Whether the task is currently showing the login-expired limit banner. */
  limitLogin?: boolean;
  /** Whether the task is currently showing any limit banner (`pending === 'limit' && status === 'input'`). */
  limitBanner?: boolean;
};

/** Codex's own words about the flag Dreamshift sets (`--dangerously-bypass-hook-trust`), with or without backticks. */
const HOOK_TRUST = /^`?--dangerously-bypass-hook-trust`? is enabled\b/;

/** A line of the engine that only echoes Dreamshift's own setup. */
export const isOwnFlagNotice = (text: unknown): boolean => typeof text === 'string' && HOOK_TRUST.test(text.trim());

/** A login-expired status row (already shown by the login-expired limit banner when `limitLogin` is active). */
const LOGIN_EXPIRED_STATUS = /\blogin expired\b|rejected the token of this Claude account/i;
/** Dreamshift's status lines the active limit banner already covers (`limitNoModel`, `limitSignedOut`, `limitFailed`, usage limit). */
const LIMIT_BANNER_STATUS = new Set([
  '{text} Switch the account or provider (⇧A) to go on.',
  'No AI model is connected yet. Connect one in Settings › AI providers (⇧A), then reply to go on.',
  '{provider} could not finish the turn: {reason} Dreamshift goes on when another subscription has room.',
]);
/** The error the `limitRemoved` banner covers (runner.ts providerOf). */
const LIMIT_BANNER_ERROR = 'The provider "{provider}" of this task was removed. Pick another model: ⌘⇧M (⌘K → Model…).';
/** A raw authentication error echoed by the engine as an assistant row. */
const AUTH_ERROR_ECHO = /^Failed to authenticate\b/i;

export const isLoginExpiredStatus = (ev: Ev): boolean => ev.kind === 'status' && typeof ev.text === 'string' && LOGIN_EXPIRED_STATUS.test(ev.text);
const lineOf = (ev: Ev) => (typeof ev.text === 'string' && typeof ev.kind === 'string' ? noteLine({ kind: ev.kind, text: ev.text }) : null);
export const isLimitBannerNotice = (ev: Ev): boolean =>
  (ev.kind === 'status' && (isLoginExpiredStatus(ev) || LIMIT_BANNER_STATUS.has(lineOf(ev)?.key ?? ''))) ||
  (ev.kind === 'error' && lineOf(ev)?.key === LIMIT_BANNER_ERROR);
export const isAuthErrorEcho = (ev: Ev): boolean => ev.kind === 'assistant' && typeof ev.text === 'string' && AUTH_ERROR_ECHO.test(ev.text.trim());

/** Dreamshift's message to the agent after a move at a usage limit (shared/items/noteitem.ts SYSTEM). */
const MOVE_KEYS = new Set([
  '{from} ran out of quota ({why}). Dreamshift moved this task to {to}. Continue where you stopped.',
  '{from} is signed out ({why}). Dreamshift moved this task to {to}. Continue where you stopped.',
  '{to} has room while {from} is at its usage limit. Dreamshift moved this task to {to}. Continue where you stopped.',
]);
/** How far apart the activity row and the message may be (runner.ts writes them one after the other). */
const ECHO_MS = 60_000;

const vars = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {});

/** The `from` of Dreamshift's move message, or null when `ev` is not one. */
function moveFrom(ev: Ev): string | null {
  if (ev.kind !== 'user' || ev.by !== 'system' || typeof ev.text !== 'string') return null;
  const line = noteLine({ kind: 'user', text: ev.text, by: 'system' });
  return line && MOVE_KEYS.has(line.key) && line.vars.from ? line.vars.from : null;
}

/** The `from` of a "Moved from {from} to {to}…" activity row, or null. */
function movedFrom(ev: Ev): string | null {
  if (ev.kind !== 'activity' || ev.act !== 'provider') return null;
  const v = vars(ev.labelVars);
  if (typeof v.from === 'string') return v.from;
  const m = typeof ev.text === 'string' ? /^Moved from (.+?) to /.exec(ev.text) : null;
  return m ? m[1] : null;
}

/** Canonical comparison key for consecutive duplicate Dreamshift notes (status or system user rows). */
function noteDupKey(ev: Ev): string | null {
  const isSys = ev.kind === 'user' && ev.by === 'system';
  if (ev.kind !== 'status' && !isSys) return null;
  const text = typeof ev.text === 'string' ? ev.text.replace(/\s+/g, ' ').trim() : '';
  if (!text) return null;
  return `${String(ev.kind)}:${isSys ? 'system' : ''}:${text}`;
}

/** Whether the row `ev`, with `prev` the event stored right before it (and optional `next`), is one the chat leaves out. */
export function hiddenRow(ev: Ev, prev?: Ev | null, opts: HiddenRowOpts = {}, next?: Ev | null): boolean {
  if ((ev.kind === 'status' || ev.kind === 'error') && isOwnFlagNotice(ev.text)) return true;
  if (opts.limitLogin && isLoginExpiredStatus(ev)) return true;
  if (opts.limitBanner && isLimitBannerNotice(ev)) return true;
  if (isAuthErrorEcho(ev) && (opts.limitLogin || opts.limitBanner || (next ? isLoginExpiredStatus(next) : false))) return true;
  if (prev) {
    const k = noteDupKey(ev);
    if (k && k === noteDupKey(prev)) return true;
  }
  const from = moveFrom(ev);
  if (!from || !prev) return false;
  const near = typeof ev.at === 'number' && typeof prev.at === 'number' ? Math.abs(ev.at - prev.at) <= ECHO_MS : true;
  return near && movedFrom(prev) === from;
}

/** The list without the rows the chat leaves out (the same list when it has none). */
export function shownRows<E extends object>(list: E[], opts: HiddenRowOpts = {}): E[] {
  let out: E[] | null = null;
  let lastShown: Ev | null = null;
  for (let i = 0; i < list.length; i++) {
    const ev = list[i] as Ev;
    const prev = i > 0 ? (list[i - 1] as Ev) : null;
    const next = i + 1 < list.length ? (list[i + 1] as Ev) : null;
    // Compare against both immediate stored prev (for activity+move pairs) and lastShown (for chains of duplicate notes).
    const hide = hiddenRow(ev, prev, opts, next) || (lastShown !== prev && hiddenRow(ev, lastShown, opts, next));
    if (hide) {
      out ??= list.slice(0, i);
    } else {
      if (out) out.push(list[i]);
      lastShown = ev;
    }
  }
  return out ?? list;
}
