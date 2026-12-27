import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { endProcess } from './capout.ts';
import { type CodexAuth, isTokenRefresh, loginParams, tokenRefreshAnswer } from './codexauth.ts';
import { commandText } from '../web/slash.ts';

export type ContextUsage = { used: number; capacity: number };

export function codexUsage(params: Record<string, unknown> | undefined, threadId: string): ContextUsage | undefined {
  if (params?.threadId !== threadId) return;
  const usage = params.tokenUsage as { last?: { totalTokens?: unknown }; modelContextWindow?: unknown } | undefined;
  const used = usage?.last?.totalTokens;
  const capacity = usage?.modelContextWindow;
  if (typeof used === 'number' && Number.isSafeInteger(used) && used >= 0
    && typeof capacity === 'number' && Number.isSafeInteger(capacity) && capacity > 0) return { used, capacity };
}

/** A manual compaction the person asked for: `/compact`, alone or with instructions after it (what to keep). null: a
 *  plain message ("/compacting is slow" is not a command). */
export function compactRequest(message: string): { instructions: string } | null {
  const m = commandText(message).trim().match(/^\/compact(?:\s+([\s\S]*))?$/i);
  return m ? { instructions: (m[1] ?? '').trim() } : null;
}

/** Where a Codex rewind to a message cuts the thread: before that message's own turn, on the thread the task runs now.
 *  The first message's turn too (the thread is then empty), the last one's too (only that turn goes). A position on
 *  another thread (an older session of the task) would cut a thread the task no longer runs, so it is no rewind point. */
export function codexRewindPoint(position: { threadId: string; parentId?: string; turnId?: string } | undefined, current: string | null | undefined): { threadId: string; beforeTurnId: string } | null {
  if (!position?.turnId || !current || position.threadId !== current) return null;
  return { threadId: position.threadId, beforeTurnId: position.turnId };
}

type Operation =
  | { kind: 'context' }
  | { kind: 'compact'; signal: AbortSignal }
  | { kind: 'lastTurn' }
  | { kind: 'fork'; lastTurnId: string }
  | { kind: 'revert'; beforeTurnId: string };

type Result = { usage?: ContextUsage; id?: string; rollout?: string; completed?: boolean };

export async function readCodexContext(child: ChildProcess, threadId: string) {
  return (await threadOperation(child, threadId, { kind: 'context' }))?.usage;
}

/** `auth`: a teammate's shared sign-in (codextokens.ts); compacting is a model call. */
export async function compactCodexThread(child: ChildProcess, threadId: string, signal: AbortSignal, auth?: CodexAuth) {
  return threadOperation(child, threadId, { kind: 'compact', signal }, auth);
}

/** The thread's newest turn, however it ended. Only a `completed` one is a rewind point. */
export async function lastCodexTurn(child: ChildProcess, threadId: string) {
  const result = await threadOperation(child, threadId, { kind: 'lastTurn' });
  return result?.id ? { id: result.id, rollout: result.rollout, completed: !!result.completed } : undefined;
}

export async function forkCodexThread(child: ChildProcess, threadId: string, lastTurnId: string) {
  return (await threadOperation(child, threadId, { kind: 'fork', lastTurnId }))?.id;
}

export async function revertCodexThread(child: ChildProcess, threadId: string, beforeTurnId: string) {
  return !!await threadOperation(child, threadId, { kind: 'revert', beforeTurnId });
}

async function threadOperation(child: ChildProcess, threadId: string, operation: Operation, auth?: CodexAuth): Promise<Result | undefined> {
  const compact = operation.kind === 'compact' ? operation.signal : undefined;
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout) {
    child.kill();
    return;
  }
  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  stderr?.resume();
  return new Promise((resolve) => {
    let finished = false;
    let usage: ContextUsage | undefined;
    let compactTurn: string | undefined;
    let rollout: string | undefined;
    const abort = () => finish();
    const finish = (result?: Result) => {
      if (finished) return;
      finished = true;
      compact?.removeEventListener('abort', abort);
      clearTimeout(timer);
      lines.close();
      // thread/resume makes this app server the thread's writer until its process is gone: the turn that comes right
      // after (`codex exec resume`) would fail with "thread … already has an active writer" while it still stops.
      void stopAppServer(child).then(() => resolve(result));
    };
    // Revert rewrites Codex's stored history, and a turn lookup decides a rewind point: give them time to answer (a
    // slow start through the run-as wrapper), so we never give up after Codex already changed the thread.
    const timer = setTimeout(finish, compact ? 180_000 : operation.kind === 'context' ? 6000 : 30_000);
    child.once('error', () => finish());
    child.once('exit', () => finish());
    stdin.on('error', () => finish());
    const send = (message: object) => stdin.write(JSON.stringify(message) + '\n');
    lines.on('line', (line) => {
      try {
        const m = JSON.parse(line);
        if (auth && isTokenRefresh(m)) {
          void tokenRefreshAnswer(m, auth).then((a) => !finished && send(a));
        } else if (auth && m.method === 'account/login/completed' && m.params?.success === false) {
          finish();
        } else if (m.id === 1 && m.result && auth) {
          // A shared sign-in: Codex takes the owner's token first (account/login/start), then the operation goes on.
          send({ method: 'initialized' });
          auth.tokens(compact).then((t) => !finished && send({ id: 9, method: 'account/login/start', params: loginParams(t) }), () => finish());
        } else if ((m.id === 1 && m.result && !auth) || (m.id === 9 && m.result)) {
          if (m.id === 1) send({ method: 'initialized' });
          if (operation.kind === 'fork') {
            send({ id: 3, method: 'thread/fork', params: { threadId, lastTurnId: operation.lastTurnId, excludeTurns: true } });
          } else {
            send({ id: 2, method: 'thread/resume', params: { threadId, excludeTurns: true } });
          }
        } else if (m.id === 2 && m.result && compact) {
          send({ id: 3, method: 'thread/compact/start', params: { threadId } });
        } else if (m.id === 2 && m.result && operation.kind === 'lastTurn') {
          if (m.result.thread?.id === threadId && typeof m.result.thread.path === 'string') rollout = m.result.thread.path;
          send({ id: 3, method: 'thread/turns/list', params: { threadId, limit: 1 } });
        } else if (m.id === 2 && m.result && operation.kind === 'revert') {
          send({ id: 3, method: 'thread/revert', params: { threadId, beforeTurnId: operation.beforeTurnId } });
        } else if (m.id === 3 && m.result && operation.kind === 'revert') {
          finish(m.result.thread?.id === threadId ? {} : undefined);
        } else if (m.id === 3 && m.result && (operation.kind === 'lastTurn' || operation.kind === 'fork')) {
          const turn = m.result.data?.[0];
          const id = operation.kind === 'fork' ? m.result.thread?.id : turn?.id;
          finish(typeof id === 'string' && id && id !== threadId ? { id, completed: turn?.status === 'completed', ...(rollout && { rollout }) } : undefined);
        } else if (m.error && (m.id === 1 || m.id === 2 || m.id === 3 || m.id === 9)) {
          finish();
        } else if (m.method === 'thread/tokenUsage/updated') {
          const report = codexUsage(m.params, threadId);
          if (report) {
            usage = report;
            if (operation.kind === 'context') finish({ usage });
          }
        } else if (compact && m.params?.threadId === threadId) {
          if (m.method === 'turn/started') {
            compactTurn = m.params.turn?.id;
            usage = undefined;
          } else if (m.method === 'turn/completed' && compactTurn && m.params.turn?.id === compactTurn) {
            finish(m.params.turn.status === 'completed' ? { usage } : undefined);
          }
        }
      } catch {
        // Ignore stray CLI output.
      }
    });
    compact?.addEventListener('abort', abort, { once: true });
    if (compact?.aborted) return finish();
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'taskdesk', version: '1' }, capabilities: auth ? { experimentalApi: true } : null } });
  });
}

/** Ends a Codex app server and waits until its process is gone: Codex lets go of a thread's writer lock only then
 *  (endProcess: killed hard after `graceMs`, no longer than one second more). One that never started is no wait. */
export const stopAppServer = (child: ChildProcess, graceMs = 2000): Promise<void> => (child.pid === undefined ? Promise.resolve() : endProcess(child, { graceMs }));
