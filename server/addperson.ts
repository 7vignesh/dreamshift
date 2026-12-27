// Adding a person to a shared server from the app (Settings › Team), done by root. The service runs as the
// unprivileged user `taskdesk` and never gets root, so it works like the server updates (serverupdate.ts) and the
// security hardening (serversecurity.ts): the two sides talk through files only.
//
// - the request, written here into <data>/people/request.json (the service's own folder): who to add, already checked
//   here. A path unit (deploy/taskdesk-people.path) starts deploy/taskdesk-people.service, which runs
//   scripts/server/people-request.sh as root: it reads the file without following a link, checks every field again with
//   its own rules, runs scripts/add-person.sh (the account; the service gets the new home by ACL without a restart),
//   scripts/person-gateway.sh and makes the person's first invite link to the Dreamshift network. Seconds, no
//   restart: the service reads people.json again when the status says done (invites.ts syncAddStatus).
// - the state, written by that script into /var/lib/taskdesk-people/status.json (root-owned, readable here): running
//   (with its step: account, gateway, invite), done (with the invite link) or failed (with
//   the last lines of what went wrong).
//
// Who: an admin's own click (never an agent). The invite link is for the new person's first device: valid 30 minutes.
//
// Removing a person (Settings › Team › Remove from server, removeperson.ts) uses the same two files: the service does
// what it may itself at once (people.json, sessions, phone token, network devices) and leaves a request with
// `kind: "remove"` for the root part (scripts/remove-person.sh: gateway, wrapper lists, the Linux user's processes);
// the status then carries `kind: "remove"` too. A role change needs no root: the admin flag lives in people.json,
// which the service writes (people.ts setAdmin).
import fs from 'node:fs';
import path from 'node:path';
import { asciiFold } from '../kit/lib/letters.mjs';
import { meshLogin, SOLO_USER } from './mesh.ts';
import { cleanName, nameFree, type PersonId } from './people.ts';
import { DATA_DIR } from './store.ts';
import { secretsDir } from './tokenstore.ts';
import { canonicalLink } from '../web/deeplink.ts';
import { clip } from '../web/imagerefs.ts';
import reserved from '../shared/people/reserved-ids.json' with { type: 'json' };

export const PEOPLE_STATUS = process.env.TASKDESK_PEOPLE_STATUS ?? '/var/lib/taskdesk-people/status.json';
export const PEOPLE_DIR = path.join(DATA_DIR, 'people');
export const REQUEST_FILE = path.join(PEOPLE_DIR, 'request.json');

/** Ids the app never gives a new person, from shared/people/reserved-ids.json (the root scripts read the same file):
 *  `never` is no person's id at all, not even one root picks ('local' is the single person's folder key, channels.ts
 *  keyOf); `app` are words Dreamshift itself uses for something else (root may still pick one, like the first person's 'owner'). */
export const RESERVED_IDS: readonly string[] = [...reserved.never, ...reserved.app];
const ID = /^[a-z][a-z0-9-]{0,29}$/;

export type NewPerson = { name: string; admin?: boolean };
export type PersonRequest = { rid: string; id: PersonId; name: string; login: string; admin: boolean; mesh: boolean };
/** The root part of a removal: the person is out of people.json already (the root script checks that). */
export type RemoveRequest = { kind: 'remove'; rid: string; id: PersonId; name: string };

type Member = { id: string; admin: boolean };
/** Why an admin may not change this person's role, or null. `me`: the admin who clicks. Pure.
 *  Never your own role (another admin does that, so nobody locks themselves out by a slip), never the last admin. */
export function checkRoleChange(me: string, id: string, admin: boolean, people: Member[]): string | null {
  const p = people.find((x) => x.id === id);
  if (!p) return 'This person is not on this server.';
  if (id === me) return 'You cannot change your own role. Ask another admin.';
  if (!admin && p.admin && people.filter((x) => x.admin).length <= 1) return 'This server needs at least one admin.';
  return null;
}
/** Why an admin may not remove this person, or null. Never yourself, never the last admin. Pure. */
export function checkRemove(me: string, id: string, people: Member[]): string | null {
  const p = people.find((x) => x.id === id);
  if (!p) return 'This person is not on this server.';
  if (id === me) return 'You cannot remove yourself. Ask another admin.';
  if (p.admin && people.filter((x) => x.admin).length <= 1) return 'This server needs at least one admin.';
  return null;
}

/** A display name as an id: ASCII letters and digits, dashes between words, starting with a letter. '' when nothing is left. Pure. */
export function idFromName(name: string): string {
  const base = asciiFold(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[0-9-]+/, '');
  return base.slice(0, 24).replace(/-+$/, '');
}

/** The first free id for a name: `ana`, then `ana-2`, `ana-3`. */
export function freeId(base: string, taken: string[]): string {
  const used = new Set([...taken, ...RESERVED_IDS]);
  if (!used.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const id = `${base}-${i}`;
    if (!used.has(id)) return id;
  }
  return '';
}

/**
 * The request for a new person, or a sentence that says what to change. `mesh`: the Dreamshift network is set up on this
 * server, the only way people reach it: the person's login is made from their id (`<id>@taskdesk.invalid`) and they
 * join with a code. Without it nobody could sign in, so nobody is added. Pure.
 */
export function checkNewPerson(
  input: NewPerson,
  existing: { id: string; name: string }[],
  mesh: boolean,
  rid: string,
): { ok: true; request: PersonRequest } | { ok: false; error: string } {
  if (!mesh) return { ok: false, error: 'Set up the Dreamshift network on this server first: people join it with a code.' };
  const name = cleanName(input.name);
  if (!name) return { ok: false, error: 'Write the name of the person.' };
  if (/^-/.test(name)) return { ok: false, error: 'The name cannot start with a dash.' };
  if (!nameFree('', name, existing)) return { ok: false, error: 'Another person has this name, or it is reserved. Use a different one.' };
  const base = idFromName(name);
  if (!base) return { ok: false, error: 'The name needs at least one letter (a to z).' };
  const id = freeId(base, existing.map((p) => p.id));
  if (!id || !ID.test(id)) return { ok: false, error: 'Dreamshift could not make an id from this name. Use a simpler name.' };
  return { ok: true, request: { rid, id, name, login: meshLogin(id), admin: input.admin === true, mesh } };
}

/** Where a person's things stay after they are removed: folders whose entries are person ids (their data, keys,
 *  passwords, uploads, messenger links), their homes (td-<id>) and root's accounts folder, which the service may only
 *  ask for one name (0711). */
function personDirs() {
  const keys = secretsDir();
  let channels: string[] = [];
  try {
    channels = fs.readdirSync(path.join(DATA_DIR, 'channels')).map((c) => path.join(DATA_DIR, 'channels', c));
  } catch {
    /* no messenger links */
  }
  const folders = [PEOPLE_DIR, path.join(DATA_DIR, 'passwords'), path.join(DATA_DIR, 'uploads', 'people'), path.join(keys, 'providers'), path.join(keys, 'onepassword'), ...channels];
  return { homes: process.env.TASKDESK_PEOPLE_HOME ?? '/home', accounts: '/var/lib/taskdesk-accounts', folders };
}

/** The ids of people removed earlier: a new person never gets one of them, so never what is left of theirs ("Ana" then
 *  becomes ana-2). Their home (/home/td-<id>, kept as an archive by scripts/remove-person.sh) may be gone (an admin's
 *  userdel -r) while their chats and the rest stay. `base`: the id a new name starts from (idFromName), for the
 *  accounts folder. Taken ids only, no name. scripts/server/people-request.sh checks again as root. */
export function removedIds(now: Set<string>, owners: Iterable<string | null | undefined>, base = '', dirs = personDirs()): { id: string; name: string }[] {
  const ids = new Set<string>();
  for (const o of owners) if (o) ids.add(o);
  for (const [dir, prefix] of [[dirs.homes, 'td-'] as const, ...dirs.folders.map((d) => [d, ''] as const)]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      /* nothing to read */
    }
    for (const n of names) if (n.startsWith(prefix)) ids.add(n.slice(prefix.length));
  }
  for (let i = 1; base && i < 100; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (fs.existsSync(path.join(dirs.accounts, `td-${id}`))) ids.add(id);
  }
  return [...ids].filter((id) => ID.test(id) && !now.has(id)).map((id) => ({ id, name: '' }));
}

export type AddState = 'running' | 'done' | 'failed';
export type AddStatus = {
  /** The root side is set up on this server (install-server.sh has run since it existed). */
  installed: boolean;
  /** What the last run did: add a person (also when missing: runs from before removals existed) or remove one. */
  kind?: 'add' | 'remove';
  rid?: string;
  state?: AddState;
  /** How far a running add got: the account (Linux user, access, people.json), the connector gateway, the invite link. */
  step?: AddStep;
  id?: string;
  name?: string;
  /** A one-time invite link for the person's first device. */
  code?: string;
  /** What went wrong (the last lines of the run) or a short note. */
  message?: string;
  /** When the run ended (or started, while it runs), ms. */
  at?: number;
};

const STATES: AddState[] = ['running', 'done', 'failed'];
export type AddStep = 'account' | 'gateway' | 'invite';
const STEPS: AddStep[] = ['account', 'gateway', 'invite'];

/** The status file as the root script writes it; anything odd in it is left out, never trusted as is. Pure. */
export function parseAddStatus(text: string | null): AddStatus {
  if (text === null) return { installed: false };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { installed: true };
  }
  const out: AddStatus = { installed: true };
  const str = (v: unknown, max: number) => (typeof v === 'string' && v ? clip(v, max) : undefined);
  const rid = str(raw.rid, 32);
  if (rid && /^[0-9a-f]{8,32}$/.test(rid)) out.rid = rid;
  if (raw.kind === 'add' || raw.kind === 'remove') out.kind = raw.kind;
  if (STATES.includes(raw.state as AddState)) out.state = raw.state as AddState;
  if (out.state === 'running' && STEPS.includes(raw.step as AddStep)) out.step = raw.step as AddStep;
  const id = str(raw.id, 40);
  if (id && ID.test(id)) out.id = id;
  const name = str(raw.name, 60);
  if (name) out.name = name;
  const code = canonicalLink(str(raw.code, 1000) ?? ''); // a dreamshift:// invite is the same link
  if (code && /^taskdesk:\/\/join\?[\w%.=&:~+\-]+$/.test(code)) out.code = code;
  const message = str(raw.message, 1500);
  if (message) out.message = message;
  if (typeof raw.at === 'number' && Number.isFinite(raw.at) && raw.at > 0) out.at = raw.at < 1e12 ? raw.at * 1000 : raw.at;
  return out;
}

export function addStatus(): AddStatus {
  let text: string | null = null;
  try {
    text = fs.readFileSync(PEOPLE_STATUS, 'utf8');
  } catch {
    /* not installed here */
  }
  const st = parseAddStatus(text);
  // The folder install-server.sh makes for the requests also says the root side is there, before the first run.
  if (!st.installed && fs.existsSync(PEOPLE_DIR) && fs.existsSync(path.dirname(PEOPLE_STATUS))) st.installed = true;
  return st;
}

/** Whether a request still waits for root (one at a time). */
export const requestWaiting = (): boolean => fs.existsSync(REQUEST_FILE);

/** Leaves the request for root. Throws a sentence when one is already waiting or the folder is missing. */
export function writeRequest(req: PersonRequest | RemoveRequest): void {
  if (!fs.existsSync(PEOPLE_DIR)) throw new Error('This server cannot add people from the app yet: an admin runs scripts/install-server.sh once.');
  if (fs.existsSync(REQUEST_FILE)) throw new Error('Another person is being added. Wait until it is done.');
  const tmp = `${REQUEST_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(req)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, REQUEST_FILE);
}

/** The way from a server for one person (no people.json) to a team server: the commands an admin runs once over SSH.
 *  Settings › Team shows them as copy lines on every app (SETUP.md, "From a server for one person"). Pure, tested.
 *
 *  1. `mesh-first.sh` with the person id `owner`: the Dreamshift network (set up, or kept as it is), the person as the
 *     first admin (`add-person.sh owner --admin`, Linux user td-owner), several-people mode and a restart. `owner` is
 *     the network user of the one person of such a server (SOLO_USER in mesh.ts), so the devices that are in already
 *     sign in as that admin. At its start the service gives every chat and the settings to them (migrate.ts).
 *     WITH_HARDEN=0: only this change, no firewall or SSH change on the side.
 *  2. The repos: the agents ran as the service user (its home `home`) and from now on run as td-owner, who cannot read
 *     that home. Connectors, keys and sign-ins stay there too; the page says to set them up again. */
export function soloToTeamCommands(o: { name: string; home: string; deployDir?: string }): string[] {
  const dir = o.deployDir ?? '/opt/taskdesk-deploy';
  // The name goes into a shell line: letters (with their vowel signs, \p{M}: "अमित", not "अमत"), digits, spaces, dots
  // and dashes only, in single quotes.
  const clean = clip(o.name.normalize('NFC').replace(/[^\p{L}\p{M}\p{N} .-]/gu, '').replace(/\s+/g, ' ').trim(), 40).trim();
  const user = `td-${SOLO_USER}`;
  return [
    `sudo TASKDESK_OWNER_ID=${SOLO_USER}${clean ? ` TASKDESK_OWNER_NAME='${clean}'` : ''} WITH_HARDEN=0 ${dir}/scripts/server/mesh-first.sh`,
    `sudo cp -R ${o.home}/Source/. /home/${user}/Source/ && sudo chown -R ${user}:${user} /home/${user}/Source`,
  ];
}
