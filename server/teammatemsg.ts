// Shared chats (multiplayer): a teammate's message waits for the owner's OK (docs/cards.md "A teammate's message").
//
// Everyone on a shared Dreamshift can read the others' chats. A turn of a chat runs as its owner: their Linux user,
// their Claude account, their connectors. So whatever would start or feed a turn (a message, a card's answer, a next
// step, a decision of a stack, Resume, a side chat, …) from anyone but the owner does not run at once: it is held on a
// card in the owner's chat ("Message from Bob", Allow / Decline), and only the owner's own click on Allow sends it,
// exactly as it was sent (the chat still names its writer). Decline drops it. Stop stays open to everyone (it runs
// nothing). Admins are no owners here either. Counted as the owner: the agents of the owner's own chats and Bots (they
// act for them), and a Bot's team and manager (the owner put them there to talk to it).
import type { Ctx } from './ctx.ts';
import { addEvent, getEvents, getTask, patchEvent, updateTask, type ChatEvent, type Task } from './store.ts';
import { viewOf } from '../web/view.ts';
import { notifyPersonTask } from './push.ts';
import { getPerson, isMultiplayer } from './people.ts';
import { activity } from './activity.ts';
import { clipDots } from '../shared/text/clip.ts';

/** The replies of the card's two buttons (web/takeover.ts TEAMMATE_ALLOW, the phones' copies). */
export const TEAMMATE_ALLOW = 'teammate-allow';
export const TEAMMATE_DECLINE = 'teammate-decline';

/** The chat actions (POST /api/tasks/<id>/<action>) that start or feed a turn of the chat, or answer its cards. */
export const HELD_ACTIONS: ReadonlySet<string> = new Set([
  'reply',
  'next',
  'explain',
  'stack-ask',
  'stack-pick',
  'stack-undo',
  'stack-flush',
  'stack-close',
  'slash',
  'send-now',
  'resume',
  'start-now',
  'voice-retry',
  'voice-cancel',
  'side',
  // A Bot's work list: every wake-up reads it (tools.ts run_input), so an item is a message to the Bot.
  'work',
]);

export type HeldRequest = { action: string; body: Record<string, unknown>; actor: Ctx['actor']; via?: string };
export type TeammateProposal = { kind: 'teammate'; /** who wrote it */ from: string; /** who decides: the owner */ to: string; request: HeldRequest };

/** Whether a request of `ctx` on this chat waits for the owner's OK. Single-user, a chat without an owner, the owner
 *  (also their own agents) and a Bot's team never wait; an OK'd replay (`ctx.allowed`) neither. */
export function heldFor(ctx: Ctx, task: Pick<Task, 'id' | 'owner' | 'bot' | 'followers' | 'channel'>, action: string, body: Record<string, unknown> = {}): boolean {
  if (ctx.allowed || !HELD_ACTIONS.has(action)) return false;
  if (!isMultiplayer() || !task.owner || !ctx.person) return false;
  if (actsAsOwner(ctx.person, task)) return false;
  // A button of Dreamshift's own card (a held message's Allow, a merge, a Mac command, a budget, …) is no message: each
  // card checks who may answer it (answerProposal; only the owner allows a held message). A note along with it would
  // reach the agent, so that one waits; so does a voice message (the reply route sends it before it reaches the card).
  if (action === 'reply' && body.voice === undefined && typeof body.askId === 'string') {
    const card = getEvents(task.id).find((e) => e.id === body.askId);
    const picked = typeof body.text === 'string' ? body.text.trim() : '';
    if (card?.kind === 'ask' && card.proposal && (card.proposal.kind === 'teammate' || !str(body.note)) && card.options.some((o) => (o.reply ?? o.label) === picked)) return false;
  }
  return true;
}

/** The owner, or someone the owner put on their Bot (its team, its manager), or who follows a chat such a Bot started. */
export function actsAsOwner(person: string, task: Pick<Task, 'owner' | 'bot' | 'followers'>): boolean {
  if (person === task.owner) return true;
  if (task.bot && (task.bot.team?.includes(person) || task.bot.manager === person)) return true;
  return !!task.followers?.includes(person);
}

const nameOf = (id: string) => getPerson(id)?.name ?? id;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const cut = (t: string, n = 1500) => clipDots(t, n);

/** What the owner reads on the card: the text the teammate sent, or what their click would do. */
export function heldText(task: Pick<Task, 'id'>, action: string, body: Record<string, unknown>): string {
  const events = getEvents(task.id);
  const text = [str(body.text), str(body.note)].filter(Boolean).join('\n\n');
  const card = typeof body.askId === 'string' ? events.find((e) => e.id === body.askId && e.kind === 'ask') : undefined;
  switch (action) {
    case 'reply': {
      const voice = body.voice !== undefined ? '(A voice message.)' : '';
      const said = [text, voice].filter(Boolean).join('\n\n') || '(An empty message.)';
      return card?.kind === 'ask' ? `Answer to “${card.question}”:\n\n${said}` : said;
    }
    case 'next': {
      const done = [...events].reverse().find((e): e is Extract<ChatEvent, { kind: 'done' }> => e.kind === 'done');
      const picked = (Array.isArray(body.indices) ? (body.indices as unknown[]) : [body.index]).map(Number).map((i) => done?.nextSteps?.[i]?.label).filter(Boolean);
      return [`Next step: ${picked.join(', ') || 'one of the next steps'}`, str(body.note)].filter(Boolean).join('\n\n');
    }
    case 'explain':
    case 'stack-ask':
      return text ? `A question on a card: ${text}` : 'Explain an option of a card.';
    case 'stack-pick':
    case 'stack-undo':
    case 'stack-flush':
    case 'stack-close':
      return ['A decision on a decision stack.', str(body.note)].filter(Boolean).join('\n\n');
    case 'slash':
      return `/${str(body.name).replace(/^\//, '')}`;
    case 'resume':
    case 'start-now':
      return 'Resume this chat.';
    case 'send-now':
      return 'Send a waiting message now.';
    case 'voice-retry':
    case 'voice-cancel':
      return 'Go on with a voice message.';
    case 'side':
      return ['Open a side chat.', str(body.title), str(body.brief)].filter(Boolean).join('\n\n');
    case 'work':
      return [body.remove === true ? 'Remove an item of the work list.' : 'An item for the work list.', str(body.title), str(body.note)].filter(Boolean).join('\n\n');
    default:
      return action;
  }
}

/** Holds the request on a card in the owner's chat. The owner gets it in Needs you and a push (the card counts like a
 *  question, also while the agent works: store.ts isSuggestion); everyone who reads the chat sees the activity row. */
export function holdRequest(ctx: Ctx, task: Task, action: string, body: Record<string, unknown>): { ok: true; held: true; card: string; text: string } {
  const from = ctx.person!;
  const owner = task.owner!;
  // A stale-notification check and the client's own data are no part of the request the owner approves.
  const { taskVersion: _v, ...kept } = body;
  const request: HeldRequest = { action, body: kept, actor: ctx.actor, ...(ctx.via ? { via: ctx.via } : {}) };
  const who = nameOf(from);
  const agent = ctx.actor.kind === 'agent' ? ` (the agent of ${who}'s chat “${getTask(ctx.actor.taskId)?.title ?? 'another chat'}”)` : '';
  // Like a reply, it brings the chat back from Archive or Later: the card waits in the owner's Needs you.
  const before = viewOf(task);
  if (task.status === 'archived' || task.remindAt) updateTask(task.id, { status: task.status === 'archived' ? 'input' : task.status, remindAt: null });
  // The row first, then the card: the chat reads "Bob's message waits for Ann's OK" and below it the message.
  activity(task.id, 'reply', `${who}'s message waits for ${nameOf(owner)}'s OK`);
  const ev = addEvent(task.id, {
    kind: 'ask',
    question: `${who}${agent} wants to send this to your agent. It would run as you.`,
    context: cut(heldText(task, action, kept)),
    options: [
      { label: 'Allow', reply: TEAMMATE_ALLOW, description: 'Your agent gets it and works on it as you' },
      { label: 'Decline', reply: TEAMMATE_DECLINE, description: `It is not sent; ${who} sees that you declined` },
    ],
    links: [],
    commands: [],
    proposal: { kind: 'teammate', from, to: owner, request },
  });
  // A chat that leaves Working or Later for Needs you gets its push from push.ts; one that waited already gets one here.
  if (before !== 'working' && before !== 'reminders') void notifyPersonTask(owner, task.id, `${who} wrote in “${task.title || 'your chat'}”`, 'Their message waits for your OK: open the chat to allow or decline it.', 'question').catch(() => {});
  return { ok: true, held: true, card: ev.id, text: `Sent to ${nameOf(owner)}: it reaches the agent once they allow it.` };
}

/** The owner's click on the card. Allow replays the request as it was sent (`replay`); Decline drops it. Only the owner's
 *  own click (never an agent's, never a teammate's). */
export async function answerTeammate(
  ctx: Ctx,
  task: Task,
  card: Extract<ChatEvent, { kind: 'ask' }>,
  choice: string,
  replay: (ctx: Ctx, action: string, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>,
): Promise<{ status: number; body: unknown }> {
  const p = card.proposal as TeammateProposal;
  if (ctx.actor.kind !== 'person' || ctx.via || ctx.person !== task.owner) return { status: 403, body: { error: `Only ${nameOf(task.owner ?? p.to)} allows or declines this, by their own click.` } };
  if (card.answered || card.closed) return { status: 409, body: { error: 'This card was already answered.' } };
  if (choice !== TEAMMATE_ALLOW && choice !== TEAMMATE_DECLINE) return { status: 400, body: { error: 'Allow or Decline.' } };
  patchEvent(task.id, card.id, { answered: true });
  const who = nameOf(p.from);
  if (choice === TEAMMATE_DECLINE) {
    activity(task.id, 'reply', `${nameOf(ctx.person)} declined ${who}'s message`);
    return { status: 200, body: { ok: true, declined: true } };
  }
  activity(task.id, 'reply', `${nameOf(ctx.person)} allowed ${who}'s message`);
  const r = p.request;
  // As the teammate who sent it (the chat names them, the agent reads "[Bob wrote this, not Alice …]"), marked as
  // allowed so it is not held again.
  return replay({ person: p.from, actor: r.actor, ...(r.via ? { via: r.via } : {}), allowed: true }, r.action, r.body);
}
