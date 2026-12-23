// Multiplayer (a shared server with people.json): who I am, the other people, whose task is whose and what a
// teammate may do. App sets it once /api/me answers; components read it while they render (like mode.ts).
// Single-user (the Mac, or a server without people.json): nothing changes, every helper says "mine" and "allowed".
import { useSyncExternalStore } from 'react';
import type { ChatEvent, KitConnector, Task } from './api.ts';
import { inBotTeam, needsPerson, offeredTo, viewOf, type PeopleTask, type ViewTask } from './view.ts';
import { t as tr } from './i18n.ts';

/** `avatar`: the address of the person's profile picture (server/avatars.ts), when they have one; else the initial. */
export type PersonInfo = { id: string; name: string; color?: string; admin: boolean; avatar?: string };
export type Me = { /** a shared server's one-time notice is still open (server/teammatemsg.ts) */ sharedChats?: boolean; person: string | null; name?: string; admin?: boolean; avatar?: string; multiplayer: boolean; people?: PersonInfo[]; workingChip?: boolean; brandRevealed?: boolean; /** Managed Dreamshift Cloud account management URL (e.g. https://app.taskdesk.dev). */ cloudUrl?: string; /** Admins: the server's automatic switch to the Dreamshift network (server/meshswitch.ts, serverinfo.ts meshNotice). */ meshSwitch?: import('./serverinfo.ts').MeshSwitchFacts };

const SINGLE: Me = { person: null, multiplayer: false };
let me: Me = SINGLE;

const meSubs = new Set<() => void>();

export function setMe(m: Me | null | undefined) {
  const next = m && m.multiplayer && m.person ? { ...m, people: m.people ?? [] } : SINGLE;
  if (JSON.stringify(next) === JSON.stringify(me)) return;
  me = next;
  for (const fn of [...meSubs]) fn();
}
export const getMe = () => me;
/** Listens for changes of who I am and the people (`setMe`); returns the unsubscribe. */
export function subscribeMe(fn: () => void): () => void {
  meSubs.add(fn);
  return () => {
    meSubs.delete(fn);
  };
}
/** Who I am and the people, for a memo component (TaskRow.tsx, Chat.tsx) that reads them while it renders: it draws
 *  again when they change, also when its own props did not. */
export const useMe = (): Me => useSyncExternalStore(subscribeMe, getMe);
export const isMultiplayer = () => me.multiplayer;
export const myId = () => me.person;
/** Server-wide settings (places, the server's name, "let an agent fix it"): the admin's in multiplayer. */
export const amAdmin = () => !me.multiplayer || me.admin === true;

export const personOf = (id: string | null | undefined): PersonInfo | undefined => (id ? me.people?.find((p) => p.id === id) : undefined);
/** The address of a person's profile picture, or undefined (draw the initial). */
export const personAvatar = (id: string | null | undefined): string | undefined => personOf(id)?.avatar;
export const personName = (id: string | null | undefined): string => (id ? (personOf(id)?.name ?? id) : 'the admin');

// A calm colour per person when people.json gives none (stable for the id).
const PALETTE = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#14b8a6', '#ef4444'];
export function personColor(id: string | null | undefined): string {
  const c = personOf(id)?.color;
  if (c && /^#[0-9a-f]{3,8}$/i.test(c)) return c;
  let h = 0;
  for (const ch of id ?? '') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
/** The first character of a name, whole: an emoji or an astral letter is one character, not half of one. */
export const firstChar = (text: string | null | undefined) => [...String(text ?? '').trim()][0] ?? '';
export const initial = (id: string | null | undefined) => (firstChar(personName(id)) || '?').toUpperCase();

/** My task (or single-user, where everything is). A task without an owner is the admin's. */
export function isMine(t: Pick<Task, 'owner'>): boolean {
  if (!me.multiplayer) return true;
  return t.owner ? t.owner === me.person : me.admin === true;
}

/** Whether a sidebar row shows its owner's avatar: everyone's when viewing Everyone (except own Bots in Bots view),
 *  and always a teammate's chat (e.g. a pinned chat of a teammate while filtered to Mine). */
export function showRowOwner(t: Pick<Task, 'owner'>, who: Who, botsMode = false): boolean {
  if (!me.multiplayer || !t.owner) return false;
  return (who === 'all' && !botsMode) || !isMine(t);
}

/** Things only the owner of a task may do (server/authz.ts). Reply, answer, next step, stop and resume are shared. */
export type OwnerAction = 'archive' | 'unarchive' | 'delete' | 'rename' | 'remind' | 'schedule' | 'model' | 'place' | 'command' | 'terminal' | 'open-claude' | 'browser';

export const canDo = (t: (Pick<Task, 'owner'> & { channel?: Task['channel'] } & PeopleTask) | null | undefined, action: OwnerAction): boolean =>
  !t ||
  isMine(t) ||
  (action === 'unarchive' && !!me.person && offeredTo(t, me.person)) ||
  ((action === 'archive' || action === 'unarchive') && !!t.bot && !t.channel && !!me.person && (t.bot.manager === me.person || !!t.bot.team?.includes(me.person)));

// One sentence per action (one key each, so German can order the words its own way).
const ONLY: Record<OwnerAction, string> = {
  archive: 'Only {name} can archive this chat.',
  unarchive: 'Only {name} can unarchive this chat.',
  delete: 'Only {name} can delete this chat.',
  rename: 'Only {name} can rename this chat.',
  remind: 'Only {name} can set a reminder on this chat.',
  schedule: 'Only {name} can change the schedule of this chat.',
  model: 'Only {name} can change the model of this chat.',
  place: 'Only {name} can move this chat.',
  command: 'Only {name} can run commands of this chat.',
  terminal: 'Only {name} can open a terminal of this chat.',
  'open-claude': 'Only {name} can open this chat in the CLI.',
  browser: 'Only {name} can use the browser of this chat.',
};

/** "Only Alice can archive this task." */
export const onlyText = (t: Pick<Task, 'owner'>, action: OwnerAction) => tr(ONLY[action], { name: t.owner ? personName(t.owner) : tr('the admin') });

export type Who = 'all' | 'mine';
/** Next filter on the O key: Mine, Everyone, Mine. */
export const nextWho = (w: Who): Who => (w === 'mine' ? 'all' : 'mine');
/**
 * The task list for the filter. Single-user: all. "Everyone": all, also the Bots a teammate works with.
 * "Mine": only the tasks I own; a teammate's Bot only in Needs you,
 * and only when it asks me (view.ts `needsPerson`). A teammate's task or Bot offered to me (handover.ts) too, until I
 * take it or say no: its takeover card is only for me.
 */
export const filterTasks = <T extends Pick<Task, 'owner'> & PeopleTask & ViewTask>(tasks: T[], who: Who): T[] => {
  if (!me.multiplayer || who === 'all') return tasks;
  const p = me.person;
  return tasks.filter((t) => (p && offeredTo(t, p)) || (t.bot && p && viewOf(t) === 'input' ? needsPerson(t, p) : isMine(t)));
};
/** A Bot I see in my Bots: mine or one I am on the team of. */
export const myBot = (t: PeopleTask) => !me.multiplayer || !me.person || inBotTeam(t, me.person) || (!t.owner && me.admin === true);

type UserEv = Extract<ChatEvent, { kind: 'user' }>;
const isPersonEv = (e: ChatEvent): e is ChatEvent & UserEv => e.kind === 'user' && e.by === 'person';

/** Who wrote a person's message: its `person`, else (old events) the task's owner. */
/** Who wrote a person's message. Events from before multiplayer name nobody: the owner's. A message of mine not on the
 *  service yet (`local`) is mine, never the owner's (a teammate's message on someone else's task). */
export const authorOf = (e: UserEv, task: Pick<Task, 'owner'>): string | undefined => e.person ?? (e.local && me.person ? me.person : task.owner);

/**
 * Who answered a question card: the first message a person wrote after it. The service marks the card answered
 * when a person replies (to that card or, without a card, the newest); the reply is the next person message.
 */
export function answeredBy(events: ChatEvent[], askId: string, task: Pick<Task, 'owner'>): string | undefined {
  const i = events.findIndex((e) => e.id === askId);
  const ask = events[i];
  if (i === -1 || ask.kind !== 'ask' || !ask.answered || ask.byOrchestrator) return undefined;
  // A teammate's held message: only its owner answers it, and the message after it is the teammate's own.
  if (ask.proposal?.kind === 'teammate') return ask.proposal.to;
  for (const e of events.slice(i + 1)) if (isPersonEv(e)) return authorOf(e, task);
  return undefined;
}

/** "you" for me, else the name. */
export const nameOrYou = (id: string | null | undefined) => (id && id === me.person ? 'you' : personName(id));

/**
 * A teammate wrote on one of my tasks (a reply or an answer to its question): the line to tell me, else null.
 * Only in multiplayer, only for my tasks, only for messages a person other than me wrote.
 */
export function teammateNote(ev: ChatEvent, task: Pick<Task, 'owner' | 'title'> | undefined, wasOpenAsk = false): string | null {
  if (!me.multiplayer || !task || !isPersonEv(ev)) return null;
  if (!task.owner || task.owner !== me.person) return null;
  const by = ev.person;
  if (!by || by === me.person) return null;
  return wasOpenAsk ? tr('{name} answered “{title}”', { name: personName(by), title: task.title }) : tr('{name} replied on “{title}”', { name: personName(by), title: task.title });
}

// --- Connectors and accounts (pure helpers for Team.tsx) -------------------------------------------------------------

/** "in 3 days", "in 5h", "expired" for an ISO time. */
export function untilText(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const left = t - now;
  if (left <= 0) return 'expired';
  const h = Math.round(left / 3600_000);
  if (h < 1) return tr('in {n} min', { n: Math.max(1, Math.round(left / 60_000)) });
  if (h < 48) return tr('in {h}h', { h });
  return tr('in {n} days', { n: Math.round(h / 24) });
}

/** What a connector needs now, in words, and whether it is ready. `keys`: the names of the keys I have. */
export function connectorState(c: KitConnector, keys: string[], now = Date.now()): { ok: boolean; text: string } {
  if (c.state === 'waiting') {
    const missing = c.waitsFor.filter((k) => !keys.includes(k));
    return { ok: false, text: tr('Waits for {keys}', { keys: (missing.length ? missing : c.waitsFor).join(', ') || tr('a key') }) };
  }
  if (c.off) return { ok: true, text: tr('Never for agents') };
  if (c.protected) return { ok: true, text: tr('Asks you · sign-in on your phone') };
  // "Asks you": not registered for sessions (Dreamshift hands it over after the approval), but its sign-in still counts.
  if (c.asks && c.kind === 'login' && (!c.signedIn || untilText(c.expiresAt, now) === 'expired')) return { ok: false, text: c.signedIn ? tr('Sign-in expired') : tr('Not signed in') };
  if (c.asks) return { ok: true, text: tr('Asks you · on your phone') };
  if (c.state !== 'registered') return { ok: false, text: tr('Not set up') };
  if (c.kind === 'login') {
    if (!c.signedIn) return { ok: false, text: tr('Not signed in') };
    const until = untilText(c.expiresAt, now);
    if (until === 'expired') return { ok: false, text: tr('Sign-in expired') };
    return { ok: true, text: until ? (c.renews === false ? tr('Signed in · ends {until}', { until }) : tr('Signed in · renews {until}', { until })) : tr('Signed in') };
  }
  return { ok: true, text: tr('Ready') };
}

/** Moves one account up (-1) or down (+1) in my order; unchanged at the ends. */
export function moveInOrder(ids: string[], id: string, delta: number): string[] {
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i === -1 || j < 0 || j >= ids.length) return ids;
  const next = ids.slice();
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/** The accounts in my order (rank 0 first); ones without a rank keep the server's order after the ranked ones. */
export const sortByRank = <T extends { rank: number | null }>(list: T[]): T[] =>
  list
    .map((a, i) => ({ a, k: a.rank ?? 1000 + i }))
    .sort((x, y) => x.k - y.k)
    .map((x) => x.a);
