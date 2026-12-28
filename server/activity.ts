// Activity rows: what changed a task without a chat message (a split, a merge, a closed card, an account or place
// switch, a schedule, a reminder, archive, another task's agent acting on it). One quiet line in the chat, web and iPhone.
import { LOCAL_AGENT, type Ctx } from './ctx.ts';
import { type Act, addEvent, getTask } from './store.ts';
import { getPerson, isMultiplayer } from './people.ts';

type Ref = { id: string; title: string };
export type By = { who?: string; ref?: Ref; foreign: boolean };

/** Who did something to `taskId`: another task's agent (named, with a link), a person (by name in multiplayer), or
 *  the task's own agent / the person in single-user mode (nobody named: the chat already says whose it is). */
export function byOf(ctx: Ctx, taskId: string): By {
  const a = ctx.actor;
  const agent = a.kind === 'agent' ? a.taskId : ctx.via;
  // A local process found to be an agent without a known task (identity.ts): no task to link.
  if (agent === LOCAL_AGENT) return { who: 'by an agent', foreign: false };
  if (agent && agent !== taskId) return { ref: refOf(agent), foreign: true };
  if (agent) return { who: 'by the agent', foreign: false };
  if (a.kind === 'person' && isMultiplayer()) return { who: `by ${getPerson(a.person)?.name ?? a.person}`, foreign: false };
  return { foreign: false };
}

export const refOf = (id: string): Ref => ({ id, title: getTask(id)?.title ?? id });

/** Adds an activity row to a task. */
/** Another task's agent: the row reads "<text> by the agent of <link to that task>". */
export function activity(taskId: string, act: Act, text: string, opts: { ref?: Ref; who?: string; by?: By; backToBots?: boolean } = {}) {
  const foreign = opts.by?.foreign === true;
  if (foreign) text = `${text} by the agent of`;
  const ref = foreign ? opts.by?.ref : opts.ref;
  const who = foreign ? undefined : (opts.who ?? opts.by?.who);
  return addEvent(taskId, { kind: 'activity', act, text, ...(ref ? { ref } : {}), ...(who ? { who } : {}), ...(opts.backToBots ? { backToBots: true as const } : {}) });
}

/** The row of Back to Bots (a Bot goes idle, never archived): marked, so Undo finds it by the mark (undoBackToBots in
 *  routes/tasks.ts), never by its text, which another agent's click changes ("… by the agent of"). */
export const backToBotsRow = (taskId: string, by?: By) => activity(taskId, 'archive', 'Back to Bots', { by, backToBots: true });
