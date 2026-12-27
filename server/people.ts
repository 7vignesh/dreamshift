// The people of a shared server (multiplayer): who they are and which Linux user runs their code. A person signs in
// over the Dreamshift network (mesh.ts) as `<id>@taskdesk.invalid`, so their id is their login. Read from <DATA_DIR>/people.json. Without that file Dreamshift is single-user and
// behaves exactly as before.
//
// A broken file never crashes the service and never falls back to single-user mode: invalid entries are dropped
// with a log line, and a file that does not parse at all means multiplayer with nobody in it (every request is
// refused until the file is fixed).
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.ts';
import { clip } from '../web/imagerefs.ts';

export type PersonId = string;
export type Person = {
  id: PersonId;
  name: string;
  linuxUser: string;
  admin: boolean;
  color?: string;
  git: { name: string; email: string };
  /** The taskdesk gateway port of this person. */
  gateway: { port: number };
  accountOrder: string[];
  allowAgentWake: 'yes' | 'notify' | 'no';
};

export const PEOPLE_FILE = path.join(DATA_DIR, 'people.json');

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LINUX_USER = /^td-[a-z0-9-]+$/;
// An email address (git.email): no whitespace, commas or control characters.
const EMAIL = /^[^\s,\u0000-\u001f\u007f]+@[^\s,\u0000-\u001f\u007f]+$/;
const COLOR = /^#[0-9a-fA-F]{3,8}$/;
const WAKE = ['yes', 'notify', 'no'] as const;
// `logins` (sign-in names of an older version) is still in older files: allowed and ignored.
const KEYS = new Set(['id', 'name', 'logins', 'linuxUser', 'admin', 'color', 'git', 'gateway', 'accountOrder', 'allowAgentWake']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const line = (v: unknown) => typeof v === 'string' && v.trim() !== '' && !/[\u0000-\u001f\u007f]/.test(v);

/** Why this entry is not a valid Person, or null when it is. */
function invalid(p: unknown): string | null {
  if (!isObj(p)) return 'not an object';
  const unknown = Object.keys(p).filter((k) => !KEYS.has(k));
  if (unknown.length) return `unknown field ${unknown.join(', ')}`;
  if (typeof p.id !== 'string' || !ID.test(p.id)) return 'id must be lowercase letters, digits and dashes';
  if (!line(p.name)) return 'name must be a non-empty string';
  if (typeof p.linuxUser !== 'string' || !LINUX_USER.test(p.linuxUser)) return 'linuxUser must match ^td-[a-z0-9-]+$';
  if (typeof p.admin !== 'boolean') return 'admin must be true or false';
  if (p.color !== undefined && (typeof p.color !== 'string' || !COLOR.test(p.color))) return 'color must be a hex color like #3b82f6';
  if (!isObj(p.git) || Object.keys(p.git).some((k) => k !== 'name' && k !== 'email')) return 'git must be { name, email }';
  if (!line(p.git.name)) return 'git.name must be a non-empty string';
  if (typeof p.git.email !== 'string' || !EMAIL.test(p.git.email)) return 'git.email must be an email address';
  if (!isObj(p.gateway) || Object.keys(p.gateway).some((k) => k !== 'port')) return 'gateway must be { port }';
  const port = p.gateway.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return 'gateway.port must be a port number';
  if (!Array.isArray(p.accountOrder) || p.accountOrder.some((a) => !line(a))) return 'accountOrder must be a list of account names';
  if (!WAKE.includes(p.allowAgentWake as never)) return 'allowAgentWake must be yes, notify or no';
  return null;
}

/** The valid people of a people.json text and one message per dropped entry. Pure, for tests. */
export function parsePeople(text: string): { people: Person[]; errors: string[] } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { people: [], errors: [`not valid JSON (${(e as Error).message})`] };
  }
  if (!isObj(data) || !Array.isArray(data.people)) return { people: [], errors: ['expected { "people": [...] }'] };
  const errors: string[] = [];
  const extra = Object.keys(data).filter((k) => k !== 'people');
  if (extra.length) errors.push(`ignored unknown field ${extra.join(', ')}`);
  const people: Person[] = [];
  const ids = new Set<string>();
  const users = new Set<string>();
  data.people.forEach((raw, i) => {
    const where = `entry ${i}${isObj(raw) && typeof raw.id === 'string' ? ` (${JSON.stringify(raw.id)})` : ''}`;
    const why = invalid(raw);
    if (why) return void errors.push(`${where}: ${why}`);
    const p = raw as Person;
    if (ids.has(p.id)) return void errors.push(`${where}: duplicate id`);
    if (users.has(p.linuxUser)) return void errors.push(`${where}: linuxUser ${p.linuxUser} is already used`);
    ids.add(p.id);
    users.add(p.linuxUser);
    people.push(
      deepFreeze({
        id: p.id,
        name: p.name.trim(),
        linuxUser: p.linuxUser,
        admin: p.admin,
        ...(p.color !== undefined ? { color: p.color } : {}),
        git: { name: p.git.name.trim(), email: p.git.email },
        gateway: { port: p.gateway.port },
        accountOrder: [...p.accountOrder],
        allowAgentWake: p.allowAgentWake,
      }),
    );
  });
  return { people, errors };
}

function deepFreeze<T>(o: T): T {
  for (const v of Object.values(o as object)) if (typeof v === 'object' && v !== null) deepFreeze(v);
  return Object.freeze(o);
}

type State = { multiplayer: boolean; people: Person[]; byId: Map<string, Person> };
let state: State | null = null;

function load(): State {
  let text: string;
  try {
    text = fs.readFileSync(PEOPLE_FILE, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      console.error(`taskdesk: could not read ${PEOPLE_FILE} (${(e as Error).message}); nobody can sign in until it is readable`);
    // No file: single-user. A file that exists but cannot be read: multiplayer with nobody (fail closed).
    const multiplayer = (e as NodeJS.ErrnoException).code !== 'ENOENT';
    return { multiplayer, people: [], byId: new Map() };
  }
  const { people, errors } = parsePeople(text);
  for (const err of errors) console.error(`taskdesk: people.json ${err}`);
  if (people.length === 0) console.error('taskdesk: people.json has no valid person; nobody can sign in');
  return { multiplayer: true, people, byId: new Map(people.map((p) => [p.id, p])) };
}

const current = () => (state ??= load());

/** Multiplayer is on when people.json exists (even when it is broken: then nobody can sign in). */
export const isMultiplayer = (): boolean => current().multiplayer;
export const listPeople = (): Person[] => [...current().people];
export const getPerson = (id: PersonId): Person | undefined => current().byId.get(id);
/** A phone's or browser's person may still get notifications: on a shared server only someone in people.json (a person
 *  removed there gets none, push.ts, webpush.ts). One without a person (saved before accounts) gets none until it signs in. */
export const onServer = (person: PersonId | null): boolean => !isMultiplayer() || (person !== null && !!getPerson(person));
/** The people as the app may see them (for owner names and colours): no Linux users, git or ports. */
export const publicPeople = (): { id: PersonId; name: string; color?: string; admin: boolean }[] =>
  current().people.map((p) => ({ id: p.id, name: p.name, ...(p.color ? { color: p.color } : {}), admin: p.admin }));

/**
 * The person of a Dreamshift network login (mesh.ts): Dreamshift itself made the Headscale user `<id>@taskdesk.invalid`
 * for that person, so the name is the person (case-insensitive). Any other login is nobody;
 * `.invalid` is never a real email domain, so no outside account can look like one.
 */
export function personByLogin(login: string): Person | undefined {
  if (typeof login !== 'string') return undefined;
  const mesh = /^([a-z0-9][a-z0-9-]{0,62})@taskdesk\.invalid$/.exec(login.toLowerCase());
  return mesh ? current().byId.get(mesh[1]) : undefined;
}
/** Reads people.json again (after it was edited). */
export function reloadPeople(): void {
  state = load();
}
/** The same while the service runs, after root added a person (addperson.ts syncAddStatus): a shared server never
 *  turns single-user on the way. A file that is gone for a moment (root's `install` replaces it by unlink and copy)
 *  keeps the people read before; a file that does not parse keeps them too. Returns whether it read a new list. */
export function reloadPeopleLive(): boolean {
  const next = load();
  if (state?.multiplayer && (!next.multiplayer || next.people.length === 0)) return false;
  state = next;
  return true;
}

/**
 * A person's own name, changed in the app (the welcome tour's first step, Settings › Profile, the move from their
 * computer): written into people.json, the one place a shared server keeps it, so the sidebar, owner names and the
 * agents follow at once. A git name that was the old name follows too. Everything else in the file stays as it was
 * (other people, fields, mode). Returns the person as read again, or null (unknown person, a name that is not one line).
 */
/** A name as people type it, made one form: Unicode NFKC, no invisible format characters (zero-width, direction
 *  marks), one line, at most 40 characters; '' when nothing is left. Pure. */
export function cleanName(name: unknown): string {
  // clip, not slice: half an emoji is invalid text for the phone apps' decoders.
  const n = clip(String(name ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').trim(), 40).trim();
  return line(n) ? n : '';
}
/** How two names compare: the clean form, case folded. Pure. */
export const nameKey = (name: unknown) => cleanName(name).toLocaleLowerCase('en').normalize('NFKC');
/** Names nobody takes: they read like Dreamshift itself or its admin. */
export const RESERVED_NAMES = ['admin', 'taskdesk', 'dreamshift', 'system'];
/** Whether `name` may be `id`'s name: not reserved, not another person's (the same after cleanName and case). */
export function nameFree(id: PersonId, name: string, people: { id: string; name: string }[] = listPeople()): boolean {
  const k = nameKey(name);
  if (!k || RESERVED_NAMES.includes(k)) return false;
  return !people.some((p) => p.id !== id && nameKey(p.name) === k);
}

export function renamePerson(id: PersonId, name: string): Person | null {
  const next = cleanName(name);
  if (!next || !getPerson(id) || !nameFree(id, next)) return null;
  const data = readPeopleFile();
  if (!data) return null;
  const entry = data.people.find((p) => isObj(p) && p.id === id) as Record<string, unknown> | undefined;
  if (!entry) return null;
  if (entry.name === next) return getPerson(id) ?? null;
  const old = typeof entry.name === 'string' ? entry.name.trim() : '';
  entry.name = next;
  if (isObj(entry.git) && typeof entry.git.name === 'string' && entry.git.name.trim() === old) entry.git.name = next;
  writePeopleFile(data);
  return getPerson(id) ?? null;
}

/** people.json as it is on disk (all fields, also ones this version does not know), or null when it does not parse. */
function readPeopleFile(): ({ people: unknown[] } & Record<string, unknown>) | null {
  try {
    const data = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8'));
    return isObj(data) && Array.isArray(data.people) ? (data as { people: unknown[] } & Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Writes people.json whole (same mode, moved into place) and reads it again. */
function writePeopleFile(data: Record<string, unknown>): void {
  let mode = 0o640;
  try {
    mode = fs.statSync(PEOPLE_FILE).mode & 0o777;
  } catch {}
  const tmp = `${PEOPLE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, PEOPLE_FILE);
  reloadPeople();
}

/**
 * A person's role (Settings › Team, an admin's own click; the route checks who may and the last-admin rule, see
 * checkRoleChange in addperson.ts): the `admin` flag in people.json, the one place it lives. Everything else stays.
 * Takes effect at once (the file is read again). Returns the person as read again, or null (unknown person).
 */
export function setAdmin(id: PersonId, admin: boolean): Person | null {
  if (!getPerson(id)) return null;
  const data = readPeopleFile();
  const entry = data?.people.find((p) => isObj(p) && p.id === id) as Record<string, unknown> | undefined;
  if (!data || !entry) return null;
  if (entry.admin !== admin) {
    entry.admin = admin;
    writePeopleFile(data);
  }
  return getPerson(id) ?? null;
}

/** Called with the id of a person just taken out of people.json (index.ts closes their open app windows). */
const removedHooks: ((id: PersonId) => void)[] = [];
export function onPersonRemoved(fn: (id: PersonId) => void): void {
  removedHooks.push(fn);
}

/**
 * Takes a person out of people.json (Settings › Team › Remove from server): from now on no login, phone token or
 * Dreamshift network device signs in as them. Everything else in the file stays. True when they were in it.
 */
export function dropPerson(id: PersonId): boolean {
  const data = readPeopleFile();
  if (!data) return false;
  const rest = data.people.filter((p) => !(isObj(p) && p.id === id));
  if (rest.length === data.people.length) return false;
  data.people = rest;
  writePeopleFile(data);
  for (const fn of removedHooks) {
    try {
      fn(id);
    } catch (e) {
      console.error(`taskdesk: after removing ${id}: ${(e as Error).message}`);
    }
  }
  return true;
}
