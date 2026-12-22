// The phones read GET /api/providers.inUse. Web and desktop apply the same rule to streaming vendor statuses.
import { byRoom, roomOf } from './suborder.ts';
import { providerLimit } from './vendors.ts';
import { agentIdOf, capHit } from './provideraccount.ts';
import type { ProviderStatus, SwitchMode } from './api.ts';

/** One account of an agent as the providers list shows it (an agent with one sign-in: the agent itself). */
export type InUseAccount = { id: string; ready: boolean; limited: boolean; /** room left in percent (suborder.ts roomOf), for "Most room left" */ room?: number | null };
/** An agent in the person's view: Claude (its usable account is the active Claude account) or another one. */
export type InUseAgent = { id: string; claude?: boolean; accounts: InUseAccount[] };
export type InUse = { agent: string; account: string };

/**
 * The account the next new task takes, or null when none can take one.
 * - `use`: the person's fixed default (Preferred AI model / ⇧A); null or Automatic: none.
 * - `subscriptions`: the person's providers (agent ids) in their one order: Automatic walks down this order through
 *   the accounts set to `auto`, stopping at the first usable one set to `ask` (server/fallback.ts `walkOrder`).
 * - Claude's account id is `claude`: the clients mark the active Claude account.
 * - `by`: the person's fallback rule: `order` takes the eligible `auto` providers in their order, `room` the one with
 *   the most room left first (runner.ts `pickSubscription`).
 * - `preferred`: a temporary manual pick ("Use for new chats") that holds across all providers (whether `auto` or `ask`)
 *   until that account hits its limit, without rewriting either saved order.
 * - `modes`: each provider's (or account's) effective switch mode (`auto` or `ask`; default `auto`).
 */
export function inUseOf(
  agents: readonly InUseAgent[],
  use: { provider: string } | null,
  subscriptions: readonly string[],
  by: 'order' | 'room' = 'order',
  preferred?: InUse | null,
  modes?: Readonly<Record<string, SwitchMode>>,
): InUse | null {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const of = (agent: InUseAgent, a: InUseAccount): InUse => ({ agent: agent.id, account: agent.claude ? 'claude' : a.id });
  const freeIn = (agent: InUseAgent | undefined) => (agent ? agent.accounts.filter((a) => a.ready && !a.limited).map((a) => of(agent, a)) : []);
  const modeOf = (agent: InUseAgent, a: InUseAccount): SwitchMode => modes?.[a.id] ?? modes?.[agent.id] ?? 'auto';

  if (preferred) {
    const match = freeIn(byId.get(preferred.agent)).find((a) => a.agent === 'claude' || a.account === preferred.account);
    if (match) return match;
  }

  // A temporary `use` stored only for `preferred` ends once `preferred` has no room left.
  const fixed = !preferred && use && use.provider !== 'auto' && byId.has(use.provider) ? use.provider : null;
  const own = freeIn(fixed ? byId.get(fixed) : undefined)[0];
  if (own) return own;

  // Walk the person's one order through usable `auto` accounts, stopping at the first usable `ask` account (#3865).
  // `subscriptions` may list agent ids (`claude`, `codex`) or individual account ids (`codex-3`, `antigravity-2`, `claude:<id>`).
  const accountById = new Map<string, { ag: InUseAgent; a: InUseAccount }>();
  for (const ag of agents) for (const a of ag.accounts) accountById.set(a.id, { ag, a });
  const subSet = new Set(subscriptions);
  const flatAgent = (ag: InUseAgent) => ag.accounts.length > 1 && ag.accounts.some((a) => a.id !== ag.id && subSet.has(a.id));
  const seenKey = new Set<string>();
  const ordered: { ag: InUseAgent; a: InUseAccount; pick: InUse; mode: SwitchMode }[] = [];
  for (const raw of subscriptions) {
    const id = raw.startsWith('claude:') ? 'claude' : raw;
    if (id === fixed) continue;
    const direct = accountById.get(id);
    if (direct && (!byId.has(id) || direct.ag.accounts.length === 1 || flatAgent(direct.ag))) {
      const k = `${direct.ag.id}/${direct.a.id}`;
      if (!seenKey.has(k) && direct.a.ready && !direct.a.limited) {
        seenKey.add(k);
        ordered.push({ ag: direct.ag, a: direct.a, pick: of(direct.ag, direct.a), mode: modeOf(direct.ag, direct.a) });
      }
      continue;
    }
    const ag = byId.get(id);
    if (!ag) continue;
    for (const a of ag.accounts) {
      const k = `${ag.id}/${a.id}`;
      if (seenKey.has(k) || !a.ready || a.limited) continue;
      seenKey.add(k);
      ordered.push({ ag, a, pick: of(ag, a), mode: modeOf(ag, a) });
    }
  }
  const stop = ordered.findIndex((c) => c.mode === 'ask');
  const autoFree = stop < 0 ? ordered : ordered.slice(0, stop);
  if (by === 'room' && autoFree.length > 1) {
    const key = (c: (typeof autoFree)[number]) => `${c.ag.id}/${c.a.id}`;
    const room = new Map<string, number | null>(autoFree.map((c) => [key(c), c.a.room ?? null]));
    const ranked = byRoom(autoFree.map(key), (k) => room.get(k) ?? null);
    return autoFree.find((c) => key(c) === ranked[0])!.pick;
  }
  if (autoFree[0]) return autoFree[0].pick;

  if (fixed) {
    const first = byId.get(fixed)?.accounts[0];
    return first ? { agent: fixed, account: byId.get(fixed)!.claude ? 'claude' : first.id } : null;
  }
  // No `auto` provider is configured/ready at all (e.g. an install with only an API key): defaultProvider picks the first ready provider.
  const hasAuto = agents.some((ag) => ag.accounts.some((a) => a.ready && modeOf(ag, a) === 'auto'));
  return !hasAuto ? (agents.flatMap(freeIn)[0] ?? null) : null;
}

/** Whether a row carries "In use": a Claude account row (`active` from /api/accounts) or another agent's account row.
 *  `inUse` undefined (a server from before it): the row's own old rule (`fallback`). */
export function rowInUse(inUse: InUse | null | undefined, row: { claude: true; active: boolean } | { claude?: false; id: string }, fallback: boolean): boolean {
  if (inUse === undefined) return fallback;
  if (!inUse) return false;
  return row.claude ? inUse.agent === 'claude' && row.active : inUse.account === row.id;
}

type Status = Pick<ProviderStatus, 'id' | 'ready' | 'usage' | 'limitedUntil' | 'cap' | 'accountIds'> & { accounts?: Status[]; canTakeNew?: boolean };

/**
 * inUseOf from the providers list as GET /api/providers folds it (one entry per agent, its accounts inside): an
 * account has room while it is ready, not limited and under its usage cap; Claude counts as one account, the active
 * one (`claudeRoom`: its room left, for "Most room left"). The server (routes/accounts.ts) and the web call this.
 */
export function inUseFromStatuses(
  providers: readonly Status[],
  use: { provider: string; model?: string } | null | undefined,
  subscriptions: readonly string[],
  by: 'order' | 'room',
  claudeRoom: number | null,
  now = Date.now(),
  preferred?: InUse | null,
  modes?: Readonly<Record<string, SwitchMode>>,
): InUse | null {
  const room = (a: Status) => ({ id: a.id, ready: a.ready, limited: a.canTakeNew === false || !!providerLimit(a, now) || !!capHit(a, now), room: a.id === 'claude' ? claudeRoom : roomOf(a.usage, now) });
  const agents = providers.map((p) => (p.id === 'claude' ? { id: p.id, claude: true, accounts: [room(p)] } : { id: p.id, accounts: (p.accounts?.length ? p.accounts : [p]).map(room) }));
  const fixed = use && use.provider !== 'auto' && !(use.model === 'auto' && (!use.provider || use.provider === 'claude')) ? { provider: agentIdOf(use.provider, providers) } : null;
  return inUseOf(agents, fixed, subscriptions, by, preferred, modes);
}
