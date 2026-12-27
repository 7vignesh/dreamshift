// The Dreamshift network (server mode): the only way computers and phones reach a server. The server runs its own
// coordination server (Headscale) and a node of its own on it (a userspace tailscaled, the network's engine), set up by
// scripts/server/mesh.sh; the desktop and phone apps carry the client inside (mesh/, Go). docs/mesh.md is the spec.
//
// Here: who may join and how. Each person is one Headscale user named `<person id>@taskdesk.invalid` (`.invalid` can
// never be a real email domain, so no other login can look like it); `serve` on the mesh node forwards that name as
// Tailscale-User-Login, and personByLogin (people.ts) maps it to the person. Only Dreamshift makes these
// users (through Headscale's unix socket, which only root and the service may open), so the name is a fact, not a claim.
//
// An invite link carries the control URL, the server's name on the mesh and a one-time key of the person's own user,
// valid for 30 minutes. Only the person may get one (never an agent: an agent could add a machine it controls as the
// person's device). The key never goes into a log or a task event.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Ctx } from './ctx.ts';
import { isMultiplayer } from './people.ts';
import { prettyHost } from '../web/device.ts';
import { clip } from '../web/imagerefs.ts';
import { LINK_SCHEME } from '../web/deeplink.ts';
import { homeData } from './datahome.ts';

export const MESH_DOMAIN = 'taskdesk.invalid';
/** The Headscale user of the single person of a server without people.json. */
export const SOLO_USER = 'owner';

/** The mesh is set up on this server: the control URL (https://<public host>) and the server's name on it. */
export function meshConfig(env = process.env): { control: string; target: string; mobileTarget: string } | null {
  const control = env.TASKDESK_MESH_CONTROL?.trim();
  const name = env.TASKDESK_MESH_NAME?.trim();
  if (!control || !name || !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(control) || !/^[a-z0-9.-]+$/i.test(name)) return null;
  return { control, target: `${name}:80`, mobileTarget: `${name}:${Number(env.TASKDESK_MOBILE_PORT ?? 5272)}` };
}

/** Why a request that names no person of this server is refused (index.ts): the way in is an invite link to the
 *  server's Dreamshift network (`api`: the JSON error, else the page's text); without the network nobody gets in. Pure. */
export function notAPersonText(api: boolean, mesh: boolean): string {
  if (mesh)
    return api
      ? 'Forbidden: this device is not on this server\'s Dreamshift network as one of its people. Connect to it with an invite link from Settings › Environments › Add on a device that is in already.'
      : 'Forbidden: open Dreamshift in the desktop app or the phone app after connecting to this server\'s Dreamshift network with an invite link from Settings › Environments › Add on a device that is in already.';
  return 'Forbidden: this server has no Dreamshift network yet. An admin sets it up (scripts/server/mesh.sh, docs/mesh.md); then people join with an invite link.';
}

/** The login the mesh node names for a person's devices. */
export const meshLogin = (personId: string) => `${personId}@${MESH_DOMAIN}`;

/** The person id a mesh login stands for, or null (not a mesh login). */
export function personOfMeshLogin(login: string): string | null {
  const m = /^([a-z0-9][a-z0-9-]{0,62})@taskdesk\.invalid$/.exec(login.toLowerCase());
  return m ? m[1] : null;
}

/** Runs the Headscale CLI (JSON output). Tests swap it. */
export type Headscale = (args: string[]) => Promise<unknown>;
const HEADSCALE_BIN = () => process.env.TASKDESK_HEADSCALE_BIN || '/usr/local/bin/headscale';
const realHeadscale: Headscale = (args) =>
  new Promise((resolve, reject) => {
    execFile(HEADSCALE_BIN(), [...args, '-o', 'json', '--force'], { timeout: 15_000, env: { PATH: '/usr/bin:/bin' } }, (err, out, errOut) => {
      if (err) return reject(new Error(`headscale ${args[0]} ${args[1] ?? ''}: ${String(errOut || err.message).trim().split('\n')[0]}`));
      try {
        resolve(JSON.parse(String(out) || 'null'));
      } catch {
        reject(new Error(`headscale ${args[0]}: unexpected output`));
      }
    });
  });
let headscale: Headscale = realHeadscale;
export function setHeadscaleForTest(fn: Headscale | null) {
  headscale = fn ?? realHeadscale;
}

type HsUser = { id: number | string; name: string };
type HsNode = { id: number | string; name?: string; given_name?: string; givenName?: string; user?: { name?: string }; ip_addresses?: string[]; ipAddresses?: string[]; last_seen?: unknown; lastSeen?: unknown; online?: boolean; expiry?: unknown; tags?: string[]; pre_auth_key?: { id?: number | string } | null; preAuthKey?: { id?: number | string } | null };

/** An agent (or another task's agent through `api`) asks: never for joining or removing devices. Single-user: the
 *  person's own clicks act as 'system' (LOCAL_CTX), an agent as 'agent' or with `via`. */
const byAgent = (ctx: Ctx) => ctx.actor.kind === 'agent' || !!ctx.via;

/** The Headscale user of a context (the person, or the one owner of a server without people.json). */
function userFor(ctx: Ctx): string | null {
  if (isMultiplayer()) return ctx.person ? meshLogin(ctx.person) : null;
  return ctx.person === null ? meshLogin(SOLO_USER) : null;
}

async function userId(name: string, create: boolean): Promise<string | null> {
  const users = ((await headscale(['users', 'list'])) as HsUser[] | null) ?? [];
  const hit = users.find((u) => u.name === name);
  if (hit) return String(hit.id);
  if (!create) return null;
  const made = (await headscale(['users', 'create', name])) as HsUser;
  return String(made.id);
}

export type JoinResult = { ok: true; code: string; control: string; target: string; expires: string; keyId?: string } | { ok: false; status: number; error: string };

/** An invite link for one new device of the person. `kind`: which server address the device needs (the phone apps
 *  talk to the phone listener). */
export async function joinCode(ctx: Ctx, kind: 'desktop' | 'phone' = 'desktop', now = Date.now()): Promise<JoinResult> {
  const cfg = meshConfig();
  if (!cfg) return { ok: false, status: 409, error: 'The Dreamshift network is not set up on this server (scripts/server/mesh.sh).' };
  if (byAgent(ctx)) return { ok: false, status: 403, error: 'Only the person can add a device: Settings › Environments › Add.' };
  const user = userFor(ctx);
  if (!user) return { ok: false, status: 403, error: 'Forbidden' };
  const id = await userId(user, true);
  const key = (await headscale(['preauthkeys', 'create', '--user', String(id), '--expiration', '30m'])) as { key?: string; id?: number | string };
  if (!key?.key) return { ok: false, status: 502, error: 'Headscale made no key.' };
  if (key.id != null) rememberKey(String(key.id), { user, kind, at: now });
  const target = kind === 'phone' ? cfg.mobileTarget : cfg.target;
  const q = new URLSearchParams({ control: cfg.control, target, key: key.key });
  return { ok: true, code: `${LINK_SCHEME}://join?${q.toString()}`, control: cfg.control, target, expires: new Date(now + 30 * 60_000).toISOString(), ...(key.id != null ? { keyId: String(key.id) } : {}) };
}

/**
 * A new invite link for a person an admin added who has not joined yet (Settings › Team › New invite link; the route
 * checks the admin's own click and that the person has no device yet). The same one-time desktop code root makes for a
 * person's first device (mesh.sh --join), so the computer that joins with it is that person's at once, like with root's.
 */
export async function inviteCode(personId: string, now = Date.now()): Promise<JoinResult> {
  const cfg = meshConfig();
  if (!cfg) return { ok: false, status: 409, error: 'The Dreamshift network is not set up on this server (scripts/server/mesh.sh).' };
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(personId)) return { ok: false, status: 400, error: 'Forbidden' };
  const user = meshLogin(personId);
  const id = await userId(user, true);
  const key = (await headscale(['preauthkeys', 'create', '--user', String(id), '--expiration', '30m'])) as { key?: string; id?: number | string };
  if (!key?.key) return { ok: false, status: 502, error: 'Headscale made no key.' };
  if (key.id != null) rememberKey(String(key.id), { user, kind: 'desktop', at: now });
  const q = new URLSearchParams({ control: cfg.control, target: cfg.target, key: key.key });
  return { ok: true, code: `${LINK_SCHEME}://join?${q.toString()}`, control: cfg.control, target: cfg.target, expires: new Date(now + 30 * 60_000).toISOString() };
}

/** The people (ids) with at least one device on the network: they have joined. No network here: none. */
export async function peopleWithDevices(): Promise<Set<string>> {
  if (!meshConfig()) return new Set();
  const nodes = ((await headscale(['nodes', 'list'])) as HsNode[] | null) ?? [];
  const out = new Set<string>();
  for (const n of nodes) {
    if ((n.tags ?? []).length) continue;
    const id = personOfMeshLogin(n.user?.name ?? '');
    if (id) out.add(id);
  }
  return out;
}

// Which keys the person made themselves (key id → user, kind, when; never the key). A computer that joins with one of
// their desktop keys is theirs by their own click (the code is the person's only, never an agent's), so the channel to
// it is paired at once instead of asking again (macchannel.ts ownJoin). Kept 30 days, far past a key's 30 minutes.
type KeyNote = { user: string; kind: 'desktop' | 'phone'; at: number };
const KEYS_FILE = () => path.join(process.env.TASKDESK_DATA ?? homeData(), 'mesh-keys.json');
const KEEP_MS = 30 * 24 * 3600_000;
/** The desktop codes root made for a person's first device (scripts/server/mesh.sh --join: the code on the setup page
 *  of a new server, taskdesk-claim's fresh ones, `sudo taskdesk-join`). The service never writes it. Only root makes
 *  these codes and only for the person named, so a computer that joined with one is that person's as surely as with a
 *  code from the app (before this file, the first computer of every new server asked for an OK nobody expected). */
const ROOT_KEYS_FILE = () => path.join(path.dirname(KEYS_FILE()), 'mesh-join-keys.json');
function readFileKeys(file: string): Record<string, KeyNote> {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, KeyNote>) : {};
  } catch {
    return {};
  }
}
const readKeys = (): Record<string, KeyNote> => readFileKeys(KEYS_FILE());
/** Every code the person made: the app's and root's. */
const allKeys = (): Record<string, KeyNote> => ({ ...readFileKeys(ROOT_KEYS_FILE()), ...readKeys() });
function rememberKey(id: string, note: KeyNote) {
  const keys = readKeys();
  for (const [k, v] of Object.entries(keys)) if (!(note.at - v.at < KEEP_MS)) delete keys[k];
  keys[id] = note;
  const file = KEYS_FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(keys, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * The mesh node `nodeId` is a computer the person joined with a desktop code of their own: its Headscale user is the
 * person's and the one-time key it registered with is one this server made for them as a desktop code. Anything else
 * (a node of another user, a phone code, another person's key, a key made outside Dreamshift, Headscale away): false.
 */
export async function joinedWithOwnCode(person: string | null, nodeId: string): Promise<boolean> {
  if (!meshConfig() || !/^\d+$/.test(nodeId)) return false;
  const user = isMultiplayer() ? (person ? meshLogin(person) : null) : person === null ? meshLogin(SOLO_USER) : null;
  if (!user) return false;
  let nodes: HsNode[];
  try {
    nodes = ((await headscale(['nodes', 'list'])) as typeof nodes | null) ?? [];
  } catch {
    return false;
  }
  const n = nodes.find((x) => String(x.id) === nodeId);
  if (!n || n.user?.name !== user || (n.tags ?? []).length) return false;
  const keyId = (n.pre_auth_key ?? n.preAuthKey)?.id;
  if (keyId == null) return false;
  const note = allKeys()[String(keyId)];
  return !!note && note.user === user && note.kind === 'desktop' && Date.now() - Number(note.at) < KEEP_MS;
}

/** A node registered with the one-time key `keyId` already (the code was scanned or typed and used). Headscale away
 *  or no answer: true, so a typed code behind it is refused rather than handed out (paircodes.ts). */
export async function keyUsed(keyId: string): Promise<boolean> {
  try {
    const nodes = ((await headscale(['nodes', 'list'])) as HsNode[] | null) ?? [];
    return nodes.some((n) => String((n.pre_auth_key ?? n.preAuthKey)?.id ?? '') === keyId);
  } catch {
    return true;
  }
}

/** What a device of the network is: the phone apps, a desktop app's computer, or another Dreamshift server. */
export type DeviceKind = 'phone' | 'computer' | 'server';
export type MeshDevice = { id: string; name: string; ip: string | null; ips?: string[]; online: boolean; lastSeen: string | null; kind: DeviceKind };

/**
 * The kind of a device: the code it joined with says it when the person made it here (a phone code or a desktop
 * code), else its name: the phone apps join as "iphone", "ipad" or "android-<model>" (ios MeshNet.hostname, android
 * MeshNode.hostname); everything else is a computer. A server is never one of a person's devices (the server's own
 * node is tagged), so `server` only comes from a name like "taskdesk-server".
 */
export function deviceKind(name: string, joinedWith?: 'desktop' | 'phone' | null): DeviceKind {
  if (joinedWith === 'phone') return 'phone';
  const n = name.toLowerCase();
  if (/^(iphone|ipad|android)(-|$)/.test(n)) return 'phone';
  if (joinedWith === 'desktop') return 'computer';
  if (/(^|-)taskdesk-server(-|$)/.test(n)) return 'server';
  return 'computer';
}

/**
 * How long a phone counts as online after its node was last seen. The phone apps run their node only while the app
 * is open (ios MeshNet, android MeshNode) and end it in the background, so Headscale's own flag is false almost all
 * the time for a phone in use: Settings › Environments showed "Offline · Last seen just now". A phone seen within
 * this time is online (it gets its notifications and connects as soon as it opens); an older one (a node of an
 * earlier install) stays offline with its date.
 */
export const PHONE_ONLINE_MS = 24 * 60 * 60 * 1000;

/** Online as a person means it: Headscale's flag, or for a phone, seen within PHONE_ONLINE_MS. */
export function deviceOnline(kind: DeviceKind, online: boolean, lastSeen: string | null, now = Date.now()): boolean {
  if (online) return true;
  if (kind !== 'phone' || !lastSeen) return false;
  const at = Date.parse(lastSeen);
  return Number.isFinite(at) && now - at < PHONE_ONLINE_MS;
}

/** The person's own devices on the mesh. */
/** Every device of every person on the network (no tagged nodes: the server's own), for the new-device alert
 *  (meshwatch.ts): node id, name, the person it belongs to (null: the one owner of a single-user server). */
export async function allMeshNodes(): Promise<{ id: string; name: string; person: string | null }[] | null> {
  if (!meshConfig()) return null;
  const nodes = ((await headscale(['nodes', 'list'])) as HsNode[] | null) ?? [];
  const out: { id: string; name: string; person: string | null }[] = [];
  for (const n of nodes) {
    if ((n.tags ?? []).length) continue;
    const id = personOfMeshLogin(n.user?.name ?? '');
    if (!id) continue;
    const person = !isMultiplayer() && id === SOLO_USER ? null : id;
    out.push({ id: String(n.id), name: prettyHost(String(n.given_name ?? n.givenName ?? n.name ?? '')), person });
  }
  return out;
}

/**
 * A node that signed out (the desktop app's Sign out or a new join logs its old node out, `taskdesk-net --logout`) or
 * was expired: Headscale keeps it with an expiry in the past, and it can never come back without a new invite link.
 * Nodes never expire by themselves here (`node.expiry: 0`, scripts/server/mesh.sh), so only a sign-out sets one.
 */
export function signedOut(n: { expiry?: unknown }, now = Date.now()): boolean {
  const e = n.expiry as { seconds?: number | string } | string | null | undefined;
  const at = typeof e === 'string' ? Date.parse(e) : e && e.seconds != null ? Number(e.seconds) * 1000 : NaN;
  // Go's zero time (0001-01-01) and a missing expiry: none.
  return Number.isFinite(at) && at > 0 && at <= now;
}

export async function meshDevices(ctx: Ctx): Promise<MeshDevice[]> {
  const user = userFor(ctx);
  if (!user || !meshConfig()) return [];
  const nodes = ((await headscale(['nodes', 'list'])) as HsNode[] | null) ?? [];
  const keys = allKeys();
  // A computer shows with its display name (CLAUDE.md "Rules"): the paired computer's own, else its network name made readable.
  const paired = await import('./macchannel.ts').then((m) => ({ list: m.macStatus(ctx.person ?? null).macs, same: m.sameComputer })).catch(() => null);
  const shown = (name: string, kind: DeviceKind) => (kind === 'phone' ? name : (paired?.list.find((m) => paired.same(m, { name }))?.label ?? prettyHost(name)));
  return nodes
    // A signed-out node is no device of the person's any more: it does not show as one that is offline.
    .filter((n) => n.user?.name === user && !(n.tags ?? []).length && !signedOut(n))
    .map((n) => {
      const seen = (n.last_seen ?? n.lastSeen) as { seconds?: number | string } | string | undefined;
      const lastSeen = typeof seen === 'string' ? seen : seen?.seconds ? new Date(Number(seen.seconds) * 1000).toISOString() : null;
      const name = n.given_name ?? n.givenName ?? n.name ?? '';
      const keyId = (n.pre_auth_key ?? n.preAuthKey)?.id;
      const note = keyId != null ? keys[String(keyId)] : undefined;
      const kind = deviceKind(name, note?.user === user ? note.kind : null);
      const ips = n.ip_addresses ?? n.ipAddresses ?? [];
      const ip = ips.find((x) => !x.includes(':')) ?? ips[0] ?? null;
      return { id: String(n.id), name: shown(name, kind), ip, ...(ips.length > 1 ? { ips } : {}), online: deviceOnline(kind, n.online === true, lastSeen), lastSeen, kind };
    });
}

/**
 * Which of the devices made this request ("This device" on Settings › Environments): its address on the network.
 * Over serve's socket that is the last X-Forwarded-For entry (serve appends the client's own); a phone, whose
 * requests reach the phone listener through a local forward, names its own network address in `?self=` (it knows
 * it from its node). Only for showing which row is this device, never for a permission.
 */
export function selfDeviceId(devices: MeshDevice[], ip: string | null): string | null {
  if (!ip) return null;
  const a = ip.replace(/^::ffff:/, '').toLowerCase();
  return devices.find((d) => (d.ip && d.ip.toLowerCase() === a) || (d.ips?.some((x) => x.toLowerCase() === a) ?? false))?.id ?? null;
}

const NAMES_FILE = () => path.join(path.dirname(KEYS_FILE()), 'mesh-names.json');
function readNames(): Record<string, string> {
  try {
    const v = JSON.parse(fs.readFileSync(NAMES_FILE(), 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}
function writeNames(names: Record<string, string>) {
  const file = NAMES_FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(names, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Custom name the person gave one of their mesh devices, or null if never renamed. */
export function customDeviceName(ctx: Ctx, id: string): string | null {
  const user = userFor(ctx);
  if (!user) return null;
  const v = readNames()[`${user}/${id}`];
  return typeof v === 'string' && v.trim() ? v : null;
}

/** Gives one of the person's own mesh devices a custom display name. */
export async function renameDevice(ctx: Ctx, id: string, name: string): Promise<{ ok: true; name: string } | { ok: false; status: number; error: string }> {
  if (byAgent(ctx)) return { ok: false, status: 403, error: 'Only the person can rename a device.' };
  // clip, not slice: a limit inside an emoji drops one character, never half a surrogate pair.
  const clean = clip(name.trim(), 80);
  if (!clean) return { ok: false, status: 400, error: 'The name is empty.' };
  const user = userFor(ctx);
  if (!user || !/^\d+$/.test(id)) return { ok: false, status: 404, error: 'No such device of yours.' };
  const mine = await meshDevices(ctx);
  if (!mine.some((d) => d.id === id)) return { ok: false, status: 404, error: 'No such device of yours.' };
  const names = readNames();
  names[`${user}/${id}`] = clean;
  writeNames(names);
  return { ok: true, name: clean };
}

/** Removes one of the person's own devices from the mesh (it can no longer reach the server). */
export async function removeDevice(ctx: Ctx, id: string): Promise<boolean> {
  if (byAgent(ctx) || !/^\d+$/.test(id)) return false;
  const mine = await meshDevices(ctx);
  if (!mine.some((d) => d.id === id)) return false;
  await headscale(['nodes', 'delete', '--identifier', id]);
  const user = userFor(ctx);
  if (user) {
    const names = readNames();
    if (`${user}/${id}` in names) {
      delete names[`${user}/${id}`];
      writeNames(names);
    }
  }
  return true;
}

/**
 * A person removed from the server (removeperson.ts): every device of theirs leaves the network, then their Headscale
 * user goes too, with any invite key not used yet. Returns how many devices left. No network here: 0. The caller
 * (an admin's own click) is checked by the route; the root part (scripts/remove-person.sh) does the same again.
 */
export async function removePersonDevices(personId: string): Promise<number> {
  if (!meshConfig() || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(personId)) return 0;
  const user = meshLogin(personId);
  const nodes = ((await headscale(['nodes', 'list'])) as HsNode[] | null) ?? [];
  let n = 0;
  for (const node of nodes) {
    if (node.user?.name !== user || !/^\d+$/.test(String(node.id))) continue;
    await headscale(['nodes', 'delete', '--identifier', String(node.id)]);
    n++;
  }
  // The user with its keys: an invite link made in the last 30 minutes can no longer join. Best effort (older
  // Headscale versions name the flag differently); without the person in people.json a device signs in as nobody anyway.
  const id = await userId(user, false).catch(() => null);
  if (id) await headscale(['users', 'destroy', '--identifier', id]).catch(() => {});
  return n;
}

/** A public SSH host key line we pass on: "<type> <base64>", nothing else (no comment, no options). */
const HOST_KEY = /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,3}$/;

/**
 * This server's public SSH host keys (/etc/ssh/ssh_host_*_key.pub; TASKDESK_SSH_HOSTKEY_DIR in tests), for the desktop
 * app: it writes them into mesh-live.json and the kit pins them for the server's network name (kit/lib/meshlive.mjs), so
 * ssh through the app's loopback forward never trusts a key on first use. Public keys, read over the network itself.
 */
export function sshHostKeys(dir = process.env.TASKDESK_SSH_HOSTKEY_DIR || '/etc/ssh'): string[] {
  const out: string[] = [];
  for (const kind of ['ed25519', 'ecdsa', 'rsa']) {
    try {
      const [type, b64] = fs.readFileSync(path.join(dir, `ssh_host_${kind}_key.pub`), 'utf8').trim().split(/\s+/);
      const line = `${type} ${b64}`;
      if (HOST_KEY.test(line)) out.push(line);
    } catch {}
  }
  return out;
}
