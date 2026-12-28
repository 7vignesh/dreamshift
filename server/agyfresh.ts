// Serialises Antigravity token-file refresh per account through the central RefreshService (login rework, phase 5).
//
// Antigravity's Google OAuth access token lasts 1 hour (`~/.gemini/antigravity-cli/antigravity-oauth-token`).
// Without serialisation, several parallel `agy acp` turns starting across the 1-hour boundary race to refresh and
// rewrite the same token file, or a shared Antigravity sign-in copies a stale token into a teammate's folder.
//
// `agyRenewal` registers Antigravity on `refreshService` (server/auth/refresh.ts):
//   - Single-flight per `(person, account)` lock ensures only ONE `agy models` call refreshes the token file at a time;
//     concurrent turns wait on that single renewal and then launch against the newly refreshed token file.
//   - Short 30 s cache of fresh expiry timestamps keeps normal turns at zero overhead.
//   - Records `renewed`, `renew_failed`, and terminal `signed_out` in `authevents.ts`.
import { AGENT_SIGNED_OUT } from './turnfailure.ts';
import { clip } from '../web/imagerefs.ts';
import { listPeople } from './people.ts';
import type { Provider } from './providers.ts';
import { accountOf, agyRun, listProviders, loginFileFacts, perPerson } from './providers.ts';
import { type Login, type RefreshService, type RenewAdapter, RenewError, refreshService } from './auth/refresh.ts';

/** Serialise before turn when the 1-hour access token is expired or within Go oauth2.ReuseTokenSource's 10 s delta. */
export const AGY_PRE_TURN_LEAD_MS = 10_000;
/** How long a known-fresh expiry avoids re-reading the token file on subsequent turns. */
const AGY_FACTS_CACHE_MS = 30_000;

type Facts = Record<string, string | number | boolean | null>;
export type AgyFreshTarget = { id: string; kind: string; person: string | null };
export type AgyFreshDeps = {
  targets: () => AgyFreshTarget[];
  facts: (t: AgyFreshTarget) => Promise<Facts>;
  renew: (t: AgyFreshTarget) => Promise<{ ok: boolean; out: string }>;
  now: () => number;
  personOf?: (linuxUser: string) => string | undefined;
};

/** Whether an Antigravity token file has a refresh token and its access token is due for refresh. Pure, tested. */
export function needsAgyRefresh(f: Facts, now: number, leadMs = AGY_PRE_TURN_LEAD_MS): boolean {
  if (f.exists !== true || f.hasRefreshToken !== true) return false;
  const exp = typeof f.expiry === 'number' && Number.isFinite(f.expiry) ? f.expiry : null;
  return exp === null || exp <= now + leadMs;
}

const targetOf = (l: Login): AgyFreshTarget => ({ id: l.account, kind: 'antigravity', person: l.person });
const cacheKey = (person: string | null, providerId: string) => `${person ?? ''}\0${providerId}`;

/** Short-lived cache of known-fresh Antigravity token expiries so normal turns don't spawn a facts check. */
const freshCache = new Map<string, { expiry: number; checkedAt: number }>();
/** Last observed token-file mtime per `(person, account)`, used as a synchronous fingerprint for RefreshService refusals. */
const observedMtime = new Map<string, number | null>();

/** Drop cached expiry (call after a fresh sign-in or sign-out). */
export function invalidateAgyFresh(person: string | null | undefined, providerId: string) {
  const k = cacheKey(person ?? null, providerId);
  freshCache.delete(k);
  observedMtime.delete(k);
}

/** Test hook. */
export function _resetAgyFresh() {
  freshCache.clear();
  observedMtime.clear();
}

const noteMtime = (person: string | null, account: string, f: Facts) => {
  observedMtime.set(cacheKey(person, account), f.exists === true && typeof f.mtime === 'number' ? f.mtime : null);
};

/** Antigravity's adapter of the central refresh service (server/auth/refresh.ts). */
export function agyRenewal(deps: AgyFreshDeps): RenewAdapter<boolean> {
  const expiries = new Map<string, number | null>();
  const keyOf = (l: Login) => `${l.person ?? ''}/${l.account}`;
  const expOf = (f: Facts) => (typeof f.expiry === 'number' && Number.isFinite(f.expiry) ? f.expiry : null);
  return {
    provider: 'antigravity',
    list: () => deps.targets().map((t) => ({ provider: 'antigravity', account: t.id, person: t.person })),
    fingerprint(l) {
      const m = observedMtime.get(cacheKey(l.person, l.account));
      return m !== undefined && m !== null ? `m:${m}` : null;
    },
    async dueAt(l) {
      const f = await deps.facts(targetOf(l));
      noteMtime(l.person, l.account, f);
      const exp = expOf(f);
      expiries.set(keyOf(l), exp);
      if (f.exists !== true || f.hasRefreshToken !== true) return null;
      // Schedule right after expiry so Go's oauth2.ReuseTokenSource actually performs the refresh.
      return exp === null ? deps.now() : exp + 5_000;
    },
    detail: (l, why) => {
      const exp = expiries.get(keyOf(l));
      return { leftMs: exp !== null && exp !== undefined ? exp - deps.now() : null, by: why.by ?? 'agyfresh' };
    },
    async renew(l) {
      const t = targetOf(l);
      const before = await deps.facts(t);
      noteMtime(l.person, l.account, before);
      const beforeExp = expOf(before);
      expiries.set(keyOf(l), beforeExp);
      if (before.exists !== true || before.hasRefreshToken !== true) throw new RenewError('No Antigravity refresh token to renew');
      const r = await deps.renew(t);
      const after = await deps.facts(t);
      noteMtime(l.person, l.account, after);
      const afterExp = expOf(after);
      expiries.set(keyOf(l), afterExp);
      const now = deps.now();
      const fresh =
        r.ok &&
        ((afterExp !== null && afterExp > now + AGY_PRE_TURN_LEAD_MS && (beforeExp === null || afterExp > beforeExp)) ||
          (afterExp !== null && afterExp > now) ||
          (typeof after.mtime === 'number' && after.mtime !== before.mtime));
      if (!fresh) {
        const terminal = AGENT_SIGNED_OUT.test(r.out) || /invalid_grant|token has been expired or revoked/i.test(r.out);
        const hint = !r.ok || terminal ? clip(r.out.trim().split('\n').pop() ?? '', 160) : '';
        throw new RenewError(hint || (r.ok ? 'Antigravity answered, but the token file did not renew' : 'Antigravity did not renew the login'), { terminal });
      }
      if (afterExp !== null && afterExp > now + AGY_PRE_TURN_LEAD_MS) freshCache.set(cacheKey(l.person, l.account), { expiry: afterExp, checkedAt: now });
      return true;
    },
  };
}

/** Before an Antigravity turn starts: if the 1-hour access token is expired or about to expire, run ONE single-flight
 *  renewal through `refreshService` so parallel turns never race on `antigravity-oauth-token`. Never throws. */
export async function freshAgyBeforeTurn(
  p: Pick<Provider, 'id' | 'kind'>,
  person: string | null,
  deps: AgyFreshDeps = liveDeps,
  service: RefreshService = refreshService,
): Promise<void> {
  if (p.kind !== 'antigravity') return;
  const now = deps.now();
  const ck = cacheKey(person, p.id);
  const hit = freshCache.get(ck);
  if (hit && now - hit.checkedAt < AGY_FACTS_CACHE_MS && hit.expiry > now + AGY_PRE_TURN_LEAD_MS) return;
  try {
    const f = await deps.facts({ id: p.id, kind: p.kind, person });
    noteMtime(person, p.id, f);
    const exp = typeof f.expiry === 'number' && Number.isFinite(f.expiry) ? f.expiry : null;
    if (!needsAgyRefresh(f, now, AGY_PRE_TURN_LEAD_MS)) {
      if (exp !== null) freshCache.set(ck, { expiry: exp, checkedAt: now });
      return;
    }
    await service.renew({ provider: 'antigravity', account: p.id, person }, { force: true, reason: 'before turn', by: 'agyfresh' });
  } catch (e) {
    console.warn(`[agyfresh] before turn ${person ?? 'local'}/${p.id}: ${(e as Error).message}`);
  }
}

/** Before a teammate's turn copies a shared Antigravity token (`deploy/taskdesk-as --shared-from`): serialise and
 *  renew the owner's token first if stale so the copy starts fresh. Never throws. */
export async function freshAgyBeforeCopy(
  p: Pick<Provider, 'id' | 'kind'>,
  sourceLinuxUser: string,
  deps: AgyFreshDeps = liveDeps,
  service: RefreshService = refreshService,
): Promise<void> {
  if (p.kind !== 'antigravity') return;
  const person = (deps.personOf ?? personOf)(sourceLinuxUser);
  if (!person) return;
  await freshAgyBeforeTurn(p, person, deps, service);
}

const personOf = (linuxUser: string) => listPeople().find((x) => x.linuxUser === linuxUser)?.id;

function targets(): AgyFreshTarget[] {
  const agys = listProviders().filter((p) => p.kind === 'antigravity');
  if (!perPerson()) return agys.map((p) => ({ id: p.id, kind: p.kind, person: null }));
  return listPeople().flatMap((person) => agys.map((p) => ({ id: p.id, kind: p.kind, person: person.id })));
}

const liveDeps: AgyFreshDeps = {
  targets,
  facts: (t) => loginFileFacts(t, t.person),
  renew: (t) => agyRun(['models'], t.person, 30_000, undefined, accountOf(t)),
  now: Date.now,
};

refreshService.register(agyRenewal(liveDeps));
