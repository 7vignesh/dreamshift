// Who may do what to a task (multiplayer). Single-user Dreamshift (no people.json): everything, as before.
//
// Both people see all tasks. A teammate may read a task, reply, answer its question cards, pick a next step, tick a
// to-do, stop and resume it, and refresh its brief; what they did is recorded with their name. What would start or
// feed a turn (a reply, an answer, a next step, Resume, …) waits for the owner's OK first (teammatemsg.ts). Everything that
// changes the task itself or runs code in the owner's account is the owner's alone: archive, unarchive, delete,
// rename, remind, schedule, model and place, command cards, terminals and "Open in Claude Code".
// A task without an owner (written before multiplayer and not migrated yet) is shared; its owner-only actions are
// the admin's.
//
// Also here: the per-task tokens of the /mcp endpoint (Codex tasks reach the Dreamshift tools over HTTP on 127.0.0.1;
// any local user can connect there, so the request must carry the token of its task), the terminals' owners, and
// which live messages a WebSocket client gets.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Ctx } from './ctx.ts';
import { getPerson, type Person } from './people.ts';

export type Action =
  | 'read'
  | 'reply'
  | 'answer'
  | 'next'
  | 'todo'
  | 'stop'
  | 'resume'
  | 'archive'
  | 'unarchive'
  | 'delete'
  | 'rename'
  | 'remind'
  | 'schedule'
  | 'model'
  | 'place'
  | 'brief'
  | 'command'
  | 'terminal'
  | 'open-claude'
  | 'rewind'
  | 'linear';

/** What a teammate may do to a task of the other person. Everything else is owner-only. */
const SHARED: ReadonlySet<Action> = new Set<Action>(['read', 'reply', 'answer', 'next', 'todo', 'stop', 'resume', 'brief', 'linear']);

export const isShared = (action: Action) => SHARED.has(action);

export function can(ctx: Ctx, task: { owner?: string; channel?: string; bot?: { team?: string[]; manager?: string | null } | null }, action: Action): boolean {
  if (ctx.person === null) return true;
  // The WhatsApp chat (the Personal Assistant) is its owner's alone: a teammate neither reads nor writes it.
  if (task.channel && task.owner) return task.owner === ctx.person;
  if (SHARED.has(action)) return true;
  // A Bot's manager and team see it in Needs you and can send it back to Bots (and undo that).
  if ((action === 'archive' || action === 'unarchive') && task.bot && !task.channel) {
    if (task.bot.manager === ctx.person || task.bot.team?.includes(ctx.person)) return true;
  }
  if (task.owner) return task.owner === ctx.person;
  return getPerson(ctx.person)?.admin === true;
}

/** The person who did something, for the event ("answered by …"). Undefined in single-user mode and for agents. */
export function actorPerson(ctx: Ctx): string | undefined {
  return ctx.actor.kind === 'person' ? ctx.actor.person : undefined;
}

/** The person a request acts for in the app's settings (Claude accounts, connectors, logins): the signed-in person,
 *  or the agent of one of their tasks acting for them (agents can do every action of the app without a click).
 *  The system and agents acting for someone else get none. Typing a secret stays the person's (routes check that). */
export function actingPerson(ctx: Ctx): Person | undefined {
  const a = ctx.actor;
  if (!ctx.person || a.kind === 'system' || a.person !== ctx.person) return undefined;
  return getPerson(ctx.person);
}

/** The person behind a ctx (a person, or the owner of the agent's task). */
export const ctxPerson = (ctx: Ctx): Person | undefined => (ctx.person ? getPerson(ctx.person) : undefined);

export const isAdmin = (ctx: Ctx): boolean => ctx.person === null || ctxPerson(ctx)?.admin === true;

const VERBS: Partial<Record<Action, string>> = {
  'open-claude': 'open this chat in Claude Code',
  command: 'run commands of this chat',
  terminal: 'open a terminal of this chat',
  model: 'change the model of this chat',
  place: 'move this chat',
  schedule: 'change the schedule of this chat',
  remind: 'set a reminder on this chat',
  rewind: 'rewind or fork this chat',
};

/** The refusal for the person, e.g. "Only Alice can archive this task." */
export function deniedMessage(task: { owner?: string }, action: Action): string {
  const who = task.owner ? (getPerson(task.owner)?.name ?? task.owner) : 'the admin';
  return `Only ${who} can ${VERBS[action] ?? `${action} this chat`}.`;
}

/** The home folder of a person's Linux user (their code, worktrees and media live there). */
export const personHome = (p: Pick<Person, 'linuxUser'>) => path.resolve(process.env.TASKDESK_PEOPLE_HOME ?? '/home', p.linuxUser);

/** Where a path really is: symlinks followed as far as the path exists, the part that does not exist yet added on top
 *  (it cannot be a link). Null for a dangling link, whose target could be made later. The raw path goes to the kernel
 *  (`link/..` means the link target's parent there, not the link's folder), only the missing tail is joined. */
export function realPlace(dir: string): string | null {
  let cur = path.isAbsolute(dir) ? dir : path.join(process.cwd(), dir);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR') return null;
      try {
        fs.lstatSync(cur);
        return null; // it exists as a link whose target does not
      } catch {
        /* missing: go up */
      }
      const up = path.dirname(cur);
      if (up === cur) return null;
      tail.unshift(path.basename(cur));
      cur = up;
    }
  }
}

/** A folder inside the person's home (where their tasks may run), by where it really is: a symlink in the home that
 *  points out of it (another home, Dreamshift's data) is outside. */
export const insideHome = (p: Pick<Person, 'linuxUser'>, dir: string): boolean => insideReal(personHome(p), dir);

/** `p` really is `root` or below it (both by realPlace). */
export function insideReal(root: string, p: string): boolean {
  const r = realPlace(root);
  const real = realPlace(p);
  if (!r || !real) return false;
  return real === r || real.startsWith(r === path.sep ? r : r + path.sep);
}

// --- /mcp tokens --------------------------------------------------------------------------------------------------

/** The header a Codex task sends its token in (put it into the task's MCP server config next to x-taskdesk). */
export const MCP_TOKEN_HEADER = 'x-taskdesk-token';
const mcpTokens = new Map<string, string>();
const turnMcpTokens = new Map<string, Set<string>>();

/** Constant-time equality for a secret token. */
export function tokenEq(want: string, given: unknown): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The /mcp token of a task: random, made on first use, kept while the service runs. The runner puts it into the
 *  Codex config as the MCP_TOKEN_HEADER header of `taskdesk` (`http_headers`). Never log it. */
export function mcpTokenFor(taskId: string): string {
  let t = mcpTokens.get(taskId);
  if (!t) {
    t = randomBytes(32).toString('base64url');
    mcpTokens.set(taskId, t);
  }
  return t;
}

/** The task's token when one was made, without making one: what a session that outlives the service (relay) still
 *  sends, e.g. a Claude session with protected connectors (runner.ts vaultServers). */
export const issuedMcpToken = (taskId: string): string | undefined => mcpTokens.get(taskId);

/** A token an earlier service gave a session that outlived it (a Codex or agy turn under the relay, runner.ts
 *  reattach): the session still sends it, so it stays the task's. */
export function restoreMcpToken(taskId: string, token: string) {
  if (/^[A-Za-z0-9_-]{40,}$/.test(token)) mcpTokens.set(taskId, token);
}

/** Forgets a task's tokens (the task was deleted). */
export function dropMcpToken(taskId: string) {
  mcpTokens.delete(taskId);
  turnMcpTokens.delete(taskId);
}

/** The request's token is the task's (compared in constant time). Without a token made for the task: false. */
export function mcpTokenOk(taskId: string, given: unknown): boolean {
  const want = mcpTokens.get(taskId);
  return !!want && tokenEq(want, given);
}

/** A fresh token for one turn on another place (e.g. the person's computer), valid only until `close()` runs in the
 *  turn's `finally`. Separate from `mcpTokenFor`, so a token an agent saved on that machine's disk never works after
 *  the turn — not on a later turn there, and never on the hub's own `/mcp`. */
export function openTurnMcpToken(taskId: string): { token: string; close: () => void } {
  const token = randomBytes(32).toString('base64url');
  let set = turnMcpTokens.get(taskId);
  if (!set) turnMcpTokens.set(taskId, (set = new Set()));
  set.add(token);
  let closed = false;
  return {
    token,
    close: () => {
      if (closed) return;
      closed = true;
      const cur = turnMcpTokens.get(taskId);
      if (!cur) return;
      cur.delete(token);
      if (!cur.size) turnMcpTokens.delete(taskId);
    },
  };
}

/** The request's token is an active per-turn token of `taskId` (compared in constant time). */
export function turnMcpTokenOk(taskId: string, given: unknown): boolean {
  const set = turnMcpTokens.get(taskId);
  if (!set || typeof given !== 'string') return false;
  let ok = false;
  for (const want of set) if (tokenEq(want, given)) ok = true;
  return ok;
}

/** A request to the task's /mcp or /vaultmcp endpoint carries the task's token, on every install: any local process
 *  can connect to 127.0.0.1, and the token is what makes it that chat's session (its tools, its vault approvals). */
export const mcpAllowed = (taskId: string, given: unknown): boolean => mcpTokenOk(taskId, given);

// --- terminals ----------------------------------------------------------------------------------------------------

/** Terminal id → the person who may see and type in it (null: single-user). */
const terminals = new Map<string, string | null>();
export const trackTerminal = (id: string, person: string | null) => void terminals.set(id, person);

/** May this person attach to the terminal? Multiplayer: only terminals opened through the API, by their owner. */
export function canAttachTerminal(ctx: Ctx, id: string): boolean {
  if (ctx.person === null) return true;
  return terminals.has(id) && terminals.get(id) === ctx.person;
}

// --- live messages ------------------------------------------------------------------------------------------------

/** Does a WebSocket client get this live message? Tasks, events and streamed text go to everyone (both people see
 *  all tasks); a `ui` command (an agent driving the window) only to the task's owner; anything that names a person
 *  (`person`/`owner` field outside a task) only to that person. */
export function visibleTo(ctx: Ctx, msg: unknown, ownerOf: (taskId: string) => string | undefined): boolean {
  if (ctx.person === null) return true;
  if (!msg || typeof msg !== 'object') return true;
  const m = msg as { type?: unknown; taskId?: unknown; person?: unknown };
  if (typeof m.person === 'string') return m.person === ctx.person;
  if (m.type === 'ui') {
    const owner = typeof m.taskId === 'string' ? ownerOf(m.taskId) : undefined;
    return owner ? owner === ctx.person : isAdmin(ctx);
  }
  return true;
}
