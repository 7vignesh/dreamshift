import type { PersonId } from './people.ts';
export type Actor =
  | { kind: 'person'; person: PersonId }
  | { kind: 'agent'; taskId: string; person: PersonId }   // person = task owner
  | { kind: 'system' };
/** `via`: the task whose agent made the request (tools.ts), also in single-user mode where the actor is 'system'; or
 *  LOCAL_AGENT for a local process identity.ts found to be an agent of no known task. Set = an agent asked: every
 *  "only the person" rule refuses it; activity rows name that task (activity.ts). */
/** `allowed`: the owner allowed this held request of a teammate (teammatemsg.ts); set only by its replay, never from a
 *  request. */
export type Ctx = { person: PersonId | null; actor: Actor; via?: string; allowed?: boolean }; // person null = single-user mode
export const LOCAL_CTX: Ctx = { person: null, actor: { kind: 'system' } };
/** `via` of a local agent whose task is not known (localcaller.ts: started by Dreamshift, no TASKDESK_TASK of a task here). */
export const LOCAL_AGENT = 'local-agent';
/** Did an agent make this request (its task's `api` tool, or a local process identity.ts found to be an agent)? */
export const byAgent = (ctx: Ctx): boolean => ctx.actor.kind === 'agent' || !!ctx.via;
