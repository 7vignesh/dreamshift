// Access to a person's account of a provider. The source stays fixed when ownership changes.
// Grants govern account discovery and shared execution (auth token copied per run into the member's own unit).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { COMPANY, mayManage, mayUse, orderedAccounts, type RegPerson } from './serveraccounts.ts';
import { DATA_DIR } from './store.ts';

export type ProviderAccountGrant = {
  id: string;
  source: string;
  owner: string;
  sharedWith: string[];
  email?: string;
};
/** `chosen`: an admin set this sharing in Models. Without it, company-wide sharing is the old default (see `privateByDefault`). */
type Entry = ProviderAccountGrant & { provider: string; chosen?: true };

/**
 * A person's account starts private. Until this rule, every new account started owned by the company and shared with
 * everyone, so an entry like that without an admin's choice on record is made private to its person again. An admin's
 * earlier choice of exactly that sharing looks the same and is made private too (the safe side); an admin shares it
 * again in Models. Any other sharing an admin set (named people, another owner) stays.
 */
export function privateByDefault(entries: Entry[]): boolean {
  let changed = false;
  for (const e of entries) {
    if (e.chosen || e.owner !== COMPANY || e.sharedWith.length !== 1 || e.sharedWith[0] !== '*') continue;
    e.owner = e.source;
    e.sharedWith = [];
    changed = true;
  }
  return changed;
}

export class ProviderAccountSharing {
  private readonly file: string;
  constructor(file: string) { this.file = file; }

  private read(): Entry[] {
    try {
      const entries: Entry[] = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (privateByDefault(entries)) this.write(entries);
      return entries;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  }

  private write(entries: Entry[]) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(entries), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  /** Record an actual account only after its own person checks its status. A new account starts private: its person owns
   *  it and nobody else may use it until an admin shares it. Another identity of the same person (a new email) gets a new id but keeps the owner and grants an admin set. */
  observe(provider: string, source: string, email?: string) {
    const clean = email?.trim() || undefined;
    const entries = this.read();
    const old = entries.find((e) => e.provider === provider && e.source === source);
    if (old) {
      if (!clean || old.email?.trim().toLowerCase() === clean.toLowerCase()) return;
      if (!old.email) {
        old.email = clean;
        this.write(entries);
        return;
      }
      entries.splice(entries.indexOf(old), 1);
    }
    entries.push({ id: randomUUID(), provider, source, owner: old?.owner ?? source, sharedWith: old ? [...old.sharedWith] : [], ...(old?.chosen ? { chosen: true as const } : {}), ...(clean ? { email: clean } : {}) });
    this.write(entries);
  }

  /** Administrators manage all grants. Other members receive only their own and explicitly granted accounts. */
  list(provider: string, viewer: RegPerson, people: RegPerson[]): ProviderAccountGrant[] {
    const members = new Set(people.map((p) => p.id));
    const person = people.find((p) => p.id === viewer.id);
    if (!person) return [];
    return this.read().filter((e) => e.provider === provider && members.has(e.source)
      && (e.owner === COMPANY || members.has(e.owner)) && (mayManage(e, person, 'sharing') || mayUse(e, viewer.id)))
      .map(({ provider: _provider, chosen: _chosen, ...grant }) => grant);
  }

  /** Usable grants for `viewer` in their preference order (pin/saved order first, then own, then company, then shared). */
  orderedFor(provider: string, viewer: RegPerson, people: RegPerson[], order: string[] = []): ProviderAccountGrant[] {
    const usable = this.list(provider, viewer, people).filter((a) => mayUse(a, viewer.id));
    return orderedAccounts(usable, viewer.id, order, (key) => usable.find((a) => a.id === key));
  }

  /** A pin takes precedence; a revoked, missing or unavailable choice falls through. A health check may
   * wait on the provider, so read grants once more before accepting its result. No credential is returned. */
  async select(provider: string, viewer: RegPerson, people: () => RegPerson[], order: string[], pin: string | null,
    isAvailable: (account: ProviderAccountGrant) => Promise<boolean>): Promise<ProviderAccountGrant | null> {
    const accounts = this.list(provider, viewer, people());
    const eligible = orderedAccounts(accounts, viewer.id, pin ? [pin, ...order] : order, (key) => accounts.find((a) => a.id === key));
    for (const candidate of eligible) {
      const current = () => this.list(provider, viewer, people()).find((a) => a.id === candidate.id && mayUse(a, viewer.id));
      if (!current() || !await isAvailable(candidate)) continue;
      const verified = current();
      if (verified) return verified;
    }
    return null;
  }

  change(provider: string, accountId: string, editor: RegPerson, people: RegPerson[], patch: { owner?: unknown; sharedWith?: unknown }) {
    const member = (id: unknown): id is string => typeof id === 'string' && people.some((p) => p.id === id);
    if (!people.find((p) => p.id === editor.id)?.admin) throw new Error('Only an admin can change account sharing.');
    const entries = this.read();
    const account = entries.find((e) => e.provider === provider && e.id === accountId);
    if (!account || !member(account.source)) throw new Error('Unknown provider account.');
    const owner = patch.owner ?? account.owner;
    if (owner !== COMPANY && !member(owner)) throw new Error('Unknown account owner.');
    const shared = patch.sharedWith ?? (patch.owner === COMPANY && account.sharedWith.length === 0 ? ['*'] : account.sharedWith);
    if (!Array.isArray(shared) || !shared.every((id) => id === '*' || member(id))) throw new Error('Unknown sharing recipient.');
    account.owner = owner;
    account.sharedWith = shared.includes('*') ? ['*'] : [...new Set(shared)].filter((id) => id !== owner);
    account.chosen = true;
    this.write(entries);
  }

  forget(provider: string, source?: string) {
    const entries = this.read();
    const kept = entries.filter((e) => e.provider !== provider || (source !== undefined && e.source !== source));
    if (kept.length !== entries.length) this.write(kept);
  }
}

export const providerShares = new ProviderAccountSharing(path.join(DATA_DIR, 'provider-account-grants.json'));

/**
 * The one credential a member uses for a provider: the first grant that is not blocked, else the first grant
 * (so a full window still has a record to show). A stub sign-in is not a grant, so it cannot come first.
 * An own sign-in and a shared sign-in stay two records; a block on one does not drop the other.
 */
export function pickCredential<T extends { source: string }>(grants: T[], blocked: (grant: T) => boolean = () => false): T | null {
  if (!grants.length) return null;
  return grants.find((g) => !blocked(g)) ?? grants[0];
}
