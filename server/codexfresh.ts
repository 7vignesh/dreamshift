// Keeps every person's own Codex ChatGPT login fresh, so a copy of it never renews the token.
//
// A ChatGPT refresh token can be used once. Codex renews a login itself once its last renewal is 8 days old. A
// teammate's turn on a shared sign-in runs on a copy of the owner's auth.json (deploy/taskdesk-as --shared-from). If
// that copy renews, the owner's original holds a used refresh token. Both are then signed out: the owner at once, and
// the teammate when the next turn copies the used token back. So the service renews each own login here once it is
// FRESH_DAYS old, through Codex's own refresh (`account/read` with `refreshToken`, renewCodexLogin in providers.ts),
// and the copies always start younger than Codex's 8 days. The token broker (codextokens.ts) runs a teammate's
// app-server turns without a copy; only the exec transport still copies.
import { listPeople } from './people.ts';
import type { Provider } from './providers.ts';
import { accountOf, listProviders, loginFileFacts, perPerson, renewCodexLogin } from './providers.ts';
import { type Login, type RefreshService, type RenewAdapter, RenewError, refreshService } from './auth/refresh.ts';

/** Renew an own login once its last renewal is this old (Codex itself renews at 8 days). */
export const FRESH_DAYS = 6;
const DAY = 864e5;
/** Before a shared turn copies a login: renew it first once it is this old (a missed round, a fresh start). */
export const COPY_DAYS = 7;

type Facts = Record<string, string | number | boolean | null>;
export type FreshTarget = { id: string; kind: string; person: string | null };
export type FreshDeps = {
  targets: () => FreshTarget[];
  facts: (t: FreshTarget) => Promise<Facts>;
  renew: (t: FreshTarget) => Promise<boolean>;
  now: () => number;
  /** The person whose Linux user is this (shared servers). */
  personOf?: (linuxUser: string) => string | undefined;
  /** Waits between reads of the login file after a renewal (tests pass an instant one). */
  wait?: (ms: number) => Promise<void>;
};

/** After Codex answered a renewal: read its login file again up to this many times, SETTLE_MS apart, until it moved. */
export const SETTLE_READS = 5;
export const SETTLE_MS = 1_000;

/** Whether a login with these facts needs a renewal now: an own ChatGPT login (a refresh token, no API key) whose last
 *  renewal is FRESH_DAYS old or older. Pure, tested. */
export function needsRenewal(f: Facts, now: number, days = FRESH_DAYS): boolean {
  if (f.exists !== true || f.hasRefreshToken !== true || f.authMode === 'apikey') return false;
  const last = typeof f.lastRefresh === 'number' && Number.isFinite(f.lastRefresh) ? f.lastRefresh : null;
  return last === null || last > now || now - last >= days * DAY;
}

const targetOf = (l: Login): FreshTarget => ({ id: l.account, kind: 'codex', person: l.person });

/** Codex's adapter of the refresh service (server/auth/refresh.ts): every person's own ChatGPT logins, due FRESH_DAYS
 *  after their last renewal, renewed through Codex's own refresh as the person. */
export function codexRenewal(deps: FreshDeps): RenewAdapter<boolean> {
  /** The age of each login at its last check, for the sign-in log. */
  const ages = new Map<string, number | null>();
  const keyOf = (l: Login) => `${l.person ?? ''}/${l.account}`;
  const ageOf = (f: Facts) => (typeof f.lastRefresh === 'number' ? Math.round(((deps.now() - f.lastRefresh) / DAY) * 10) / 10 : null);
  return {
    provider: 'codex',
    list: () => deps.targets().map((t) => ({ provider: 'codex', account: t.id, person: t.person })),
    async dueAt(l) {
      const f = await deps.facts(targetOf(l));
      ages.set(keyOf(l), ageOf(f));
      if (!needsRenewal(f, deps.now(), 0)) return null;
      const last = typeof f.lastRefresh === 'number' && Number.isFinite(f.lastRefresh) && f.lastRefresh <= deps.now() ? f.lastRefresh : null;
      return last === null ? deps.now() : last + FRESH_DAYS * DAY;
    },
    detail: (l, why) => ({ ageDays: ages.get(keyOf(l)) ?? null, by: why.by ?? 'codexfresh' }),
    async renew(l) {
      const t = targetOf(l);
      const before = await deps.facts(t);
      ages.set(keyOf(l), ageOf(before));
      if (!needsRenewal(before, deps.now(), 0)) throw new RenewError('No ChatGPT refresh token to renew');
      const ok = await deps.renew(t);
      if (!ok) throw new RenewError('Codex did not renew the login');
      // Codex answers `account/read` before its new auth.json is on disk: read the file again for a few seconds
      // before calling it unchanged (a renewal seen live as "did not change" 1.6 s before the file moved).
      const moved = (f: Facts) => typeof f.lastRefresh === 'number' && f.lastRefresh !== before.lastRefresh;
      const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      for (let i = 0; ; i++) {
        if (moved(await deps.facts(t))) return true;
        if (i >= SETTLE_READS) throw new RenewError('Codex answered, but the login file did not change');
        await wait(SETTLE_MS);
      }
    },
  };
}

/** Before a teammate's turn or Codex call copies `p`'s login from `sourceLinuxUser` (deploy/taskdesk-as --shared-from):
 *  renews the owner's login first once it is COPY_DAYS old, so the copy cannot be the one that renews it. Never throws;
 *  waits at most for one renewal. */
export async function freshBeforeCopy(p: Pick<Provider, 'id' | 'kind'>, sourceLinuxUser: string, deps: FreshDeps = liveDeps, service: RefreshService = refreshService): Promise<void> {
  if (p.kind !== 'codex') return;
  const person = (deps.personOf ?? personOf)(sourceLinuxUser);
  if (!person) return;
  try {
    if (!needsRenewal(await deps.facts({ id: p.id, kind: p.kind, person }), deps.now(), COPY_DAYS)) return;
    await service.renew({ provider: 'codex', account: p.id, person }, { force: false, reason: 'before copy' });
  } catch (e) {
    console.warn(`[codexfresh] before copy ${person}/${p.id}: ${(e as Error).message}`);
  }
}

/** Renews `person`'s own login of `p` now, whatever its age (the token broker, codextokens.ts: Codex asked for a new
 *  token). One renewal per login at a time, shared with the schedule. True when it was renewed. Never throws. */
export async function renewNow(p: Pick<Provider, 'id' | 'kind'>, person: string, service: RefreshService = refreshService): Promise<boolean> {
  try {
    return await service.renew<boolean>({ provider: 'codex', account: p.id, person }, { force: true, reason: 'codex asked', by: 'broker' });
  } catch (e) {
    console.warn(`[codexfresh] renew now ${person}/${p.id}: ${(e as Error).message}`);
    return false;
  }
}

/** The person whose Linux user this is (a shared sign-in names its source by Linux user). */
export const personOf = (linuxUser: string) => listPeople().find((x) => x.linuxUser === linuxUser)?.id;

/** Every person's every Codex provider, on a shared server only: elsewhere no copy of a login exists, and other Codex
 *  apps on a computer use the same login. */
function targets(): FreshTarget[] {
  if (!perPerson()) return [];
  const codex = listProviders().filter((p) => p.kind === 'codex');
  return listPeople().flatMap((person) => codex.map((p) => ({ id: p.id, kind: p.kind, person: person.id })));
}

const liveDeps: FreshDeps = {
  targets,
  facts: (t) => loginFileFacts(t, t.person),
  renew: (t) => renewCodexLogin(t.person, accountOf(t)),
  now: Date.now,
};

refreshService.register(codexRenewal(liveDeps));
