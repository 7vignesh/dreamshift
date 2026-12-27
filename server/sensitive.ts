// Sensitive sites in the server browser: production dashboards (DNS, servers, payments, phone numbers, VPN admin,
// Google admin, mail, and what an admin adds, e.g. the product's own admin) never stay signed in. The agent signs in with `login_fill` (or the
// person in the live view), works, and afterwards Dreamshift wipes the site's cookies and storage: at the end of a
// turn, after 30 minutes without an open tab on the site, and once at startup. Never while a tab on the site is open
// (the person may be signing in right now), nor while a sign-in to it is in progress: a tab that left it for its
// identity provider (SiteTrail) or the person's open sign-in card (cardHolds). Always on, for every profile (no switch).
// The list lives in `<data>/browser/sensitive-sites.json`. Pure parts here (tested); the CDP and disk
// parts are in browser.ts (`wipeSensitive`).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { siteHost } from './browserproxy.ts';
import { bareHost, type Cookie } from './sitefilter.ts';
import { setAside } from './setaside.ts';
import { homeData } from './datahome.ts';

/** The default list: each entry covers the host and all its subdomains. A server adds its own product's admin
 *  (for example app.example.com) to the list in its data file (POST /api/browser/sensitive, admins). */
export const DEFAULT_SENSITIVE = [
  'cloudflare.com',
  'ovhcloud.com',
  'ovh.com',
  'digitalocean.com',
  'stripe.com',
  'telnyx.com',
  'tailscale.com',
  'admin.google.com',
  'resend.com',
];

/** Hosts inside a sensitive site that hold no sign-in and are never wiped: Cloudflare's bot check (Turnstile) runs on
 *  challenges.cloudflare.com for every site behind Cloudflare; wiping it would only bring the checks back. */
export const KEEP_HOSTS = ['challenges.cloudflare.com'];

/** A site with no open tab is wiped by the timer after this long. */
export const IDLE_WIPE_MS = 30 * 60_000;

/** The storage Storage.clearDataForOrigin clears (cookies go separately, by exact domain). */
export const STORAGE_TYPES = 'local_storage,indexeddb,cache_storage,service_workers,file_systems';

/** A site pattern the person may type ("https://Dash.Cloudflare.com/x" → "dash.cloudflare.com"), or null. Keeps
 *  subdomains (admin.google.com stays itself), drops a leading "*." or ".". */
export function normPattern(input: string): string | null {
  let h = String(input ?? '').trim().toLowerCase();
  if (!h) return null;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(h)) h = new URL(h).hostname;
  } catch {
    return null;
  }
  return siteHost(h.replace(/[/:?#].*$/, '').replace(/^\*?\./, '').replace(/\.$/, ''));
}

/** The pattern a host belongs to (the pattern itself or a subdomain of it), or null. KEEP_HOSTS never match. */
export function sensitiveSiteOf(host: string, sites: string[]): string | null {
  const h = bareHost(host);
  if (!h || KEEP_HOSTS.some((k) => h === k || h.endsWith(`.${k}`))) return null;
  // The most specific pattern wins (admin.google.com before a google.com someone added).
  let best: string | null = null;
  for (const s of sites) if ((h === s || h.endsWith(`.${s}`)) && (!best || s.length > best.length)) best = s;
  return best;
}

/** The pattern a page URL belongs to (http/https only), or null. */
export function sensitiveSiteOfUrl(url: string, sites: string[]): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? sensitiveSiteOf(u.hostname, sites) : null;
  } catch {
    return null;
  }
}

export type SensitiveConf = { sites: string[] };

export function sensitiveFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.TASKDESK_DATA ?? homeData(), 'browser', 'sensitive-sites.json');
}

/** The list (the default when the file has none). Always on for every profile; an old `on` map in the file is ignored. */
export function loadSensitive(env: NodeJS.ProcessEnv = process.env): SensitiveConf {
  try {
    const raw = JSON.parse(fs.readFileSync(sensitiveFile(env), 'utf8')) as { sites?: unknown };
    const sites = Array.isArray(raw.sites) ? [...new Set(raw.sites.map((s) => normPattern(String(s))).filter((s): s is string => !!s))] : [...DEFAULT_SENSITIVE];
    return { sites };
  } catch (e) {
    // Only a missing file is the default list; one that does not read is kept aside (setaside.ts), so the next save
    // does not write the defaults over the person's own sites.
    setAside(sensitiveFile(env), e);
    return { sites: [...DEFAULT_SENSITIVE] };
  }
}

/** The sites of `current` that `next` leaves out (after normalising), e.g. to refuse an agent that takes one off. */
export function droppedSites(current: string[], next: string[]): string[] {
  const keep = new Set(next.map((s) => normPattern(s)).filter(Boolean));
  return current.filter((s) => !keep.has(s));
}

/** Changes the list and saves the file. Returns the new state. */
export function saveSensitive(change: { sites?: string[] }, env: NodeJS.ProcessEnv = process.env): SensitiveConf {
  const conf = loadSensitive(env);
  if (change.sites) {
    const sites: string[] = [];
    for (const s of change.sites) {
      const p = normPattern(s);
      if (!p) throw new Error(`Not a site: ${s}`);
      if (!sites.includes(p)) sites.push(p);
    }
    conf.sites = sites;
  }
  const file = sensitiveFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(conf, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return conf;
}

export type WipeReason = 'start' | 'turn' | 'timer';

export type WipePlan = {
  /** Sites to wipe now, with their cookies (exact domain, name, path, partition) and the https origins to clear. */
  wipe: { site: string; cookies: Cookie[]; origins: string[] }[];
  /** Sites with something stored but a tab open on them: left alone this time. */
  open: string[];
  /** Sites with cookies and no tab whose 30 minutes are not up yet (timer only). */
  waiting: string[];
};

/**
 * What to wipe in one profile now. `cookies`: all cookies of the profile; `tabs`: the URLs of its open tabs; `hosts`:
 * hosts with storage found on disk (no cookie needed); `noTabSince`: per site, since when it had no open tab (kept by
 * the caller across calls; this function updates it); `held`: sites a sign-in in progress holds (they count as open). The timer only wipes a site after IDLE_WIPE_MS without a tab;
 * start, turn and on wipe every site without a tab at once.
 */
export function planWipe(a: { cookies: Cookie[]; tabs: string[]; held?: string[]; hosts?: string[]; sites: string[]; reason: WipeReason; now: number; noTabSince: Map<string, number> }): WipePlan {
  // A held site (a sign-in in progress: SiteTrail, cardHolds) counts as open.
  const tabSites = new Set(a.tabs.map((u) => sensitiveSiteOfUrl(u, a.sites)).filter((s): s is string => !!s));
  const openSites = new Set([...tabSites, ...(a.held ?? [])]);
  const bySite = new Map<string, { cookies: Cookie[]; hosts: Set<string> }>();
  const entry = (site: string) => {
    let e = bySite.get(site);
    if (!e) bySite.set(site, (e = { cookies: [], hosts: new Set() }));
    return e;
  };
  for (const c of a.cookies) {
    if (!c || typeof c.domain !== 'string' || typeof c.name !== 'string') continue;
    const site = sensitiveSiteOf(c.domain, a.sites);
    if (!site) continue;
    const e = entry(site);
    e.cookies.push(c);
    e.hosts.add(bareHost(c.domain));
  }
  for (const h of a.hosts ?? []) {
    const site = sensitiveSiteOf(h, a.sites);
    if (site) entry(site).hosts.add(bareHost(h));
  }
  const plan: WipePlan = { wipe: [], open: [], waiting: [] };
  for (const site of a.sites) {
    if (openSites.has(site)) {
      // A held site (no tab on it) keeps counting toward the timer's 30 minutes: the hold only delays a wipe.
      if (tabSites.has(site)) a.noTabSince.delete(site);
      else if (bySite.has(site) && !a.noTabSince.has(site)) a.noTabSince.set(site, a.now);
      if (bySite.has(site)) plan.open.push(site);
      continue;
    }
    const e = bySite.get(site);
    if (!e) {
      a.noTabSince.delete(site);
      continue;
    }
    if (a.reason === 'timer') {
      const since = a.noTabSince.get(site);
      if (since === undefined) a.noTabSince.set(site, a.now);
      if (since === undefined || a.now - since < IDLE_WIPE_MS) {
        if (e.cookies.length) plan.waiting.push(site);
        continue;
      }
    }
    a.noTabSince.delete(site);
    // The site's own origins always, plus every host that had a cookie or storage on it.
    const hosts = new Set([site, `www.${site}`, ...e.hosts]);
    plan.wipe.push({
      site,
      cookies: e.cookies,
      origins: [...hosts].filter((h) => !h.startsWith('www.www.')).flatMap((h) => [`https://${h}`, `http://${h}`]),
    });
  }
  return plan;
}

/** How long a tab that left a sensitive site still holds it (while it stays open): a sign-in leaves the site for a
 *  while ("Sign in with Google", a passkey or 2FA page of another host, a redirect chain) and comes back. */
export const SIGNIN_HOLD_MS = 10 * 60_000;

/**
 * Per profile: the sensitive site each open tab was on last. The "never while a tab on the site is open" rule alone
 * missed a sign-in in progress: on "Sign in with Google" the tab is on accounts.google.com for a moment, and when any
 * task of the same person ended its turn then, the wipe took the site's half-done sign-in (its state cookies), so the
 * sign-in failed. Fed from the tab events (browsertabs.ts `onUrl`/`onClosed`).
 */
export class SiteTrail {
  private tabs = new Map<string, { site: string; left: number | null }>();
  /** A tab is at `url` now. */
  visit(tab: string, url: string, sites: string[], now = Date.now()) {
    const site = sensitiveSiteOfUrl(url, sites);
    if (site) this.tabs.set(tab, { site, left: null });
    else {
      const r = this.tabs.get(tab);
      if (r && r.left === null) r.left = now;
    }
  }
  close(tab: string) {
    this.tabs.delete(tab);
  }
  /** The sites a tab is on, or left less than SIGNIN_HOLD_MS ago. */
  held(now = Date.now()): string[] {
    const out = new Set<string>();
    for (const [tab, r] of this.tabs) {
      if (r.left === null || now - r.left < SIGNIN_HOLD_MS) out.add(r.site);
      else this.tabs.delete(tab);
    }
    return [...out];
  }
}

/** How long an open card that asks the person to sign in (ask_user `browser`) holds its site at most. */
export const CARD_HOLD_MS = 2 * 60 * 60_000;

/** After a card hold ends, how long a site stays without one before a new sign-in card can hold it again. */
export const CARD_COOLDOWN_MS = 2 * 60 * 60_000;

/** A sign-in card for the person (ask_user `browser`): open (not answered or closed) or not. */
export type SignInCard = { url: string; at: number; open: boolean };

/**
 * The sensitive sites the person's open sign-in cards point at (ask_user `browser`): the turn ended when the card went
 * up, and the person signs in for the agent; their sign-in must still be there when the agent goes on. `cards` are all
 * the person's recent sign-in cards, of every task. The hold lasts CARD_HOLD_MS from the first card for the site, and a
 * new card (of any task: a side chat or a new task too) does not renew it: cards before the run's first card +
 * CARD_HOLD_MS + CARD_COOLDOWN_MS belong to the same run. So a site is held at most 2 h in any 4 h.
 */
export function cardHolds(cards: SignInCard[], sites: string[], now = Date.now()): string[] {
  const runs = new Map<string, { start: number; open: boolean }[]>();
  for (const c of [...cards].sort((a, b) => a.at - b.at)) {
    const site = sensitiveSiteOfUrl(c.url, sites);
    if (!site) continue;
    let list = runs.get(site);
    if (!list) runs.set(site, (list = []));
    const run = list.at(-1);
    if (run && c.at < run.start + CARD_HOLD_MS + CARD_COOLDOWN_MS) run.open ||= c.open;
    else list.push({ start: c.at, open: c.open });
  }
  const out: string[] = [];
  for (const [site, list] of runs) if (list.some((r) => r.open && now - r.start < CARD_HOLD_MS)) out.push(site);
  return out;
}

/** Hosts with IndexedDB folders in a profile. */
function idbHosts(profileDir: string): string[] {
  try {
    return fs.readdirSync(path.join(profileDir, 'Default', 'IndexedDB')).map((f) => /^https?_(.+)_\d+\.indexeddb\.(leveldb|blob)$/.exec(f)?.[1]?.toLowerCase() ?? '').filter(Boolean);
  } catch {
    return [];
  }
}

/** Hosts named in Local Storage's leveldb files (the origin keys are plain text there). Best effort. */
function localStorageHosts(profileDir: string): string[] {
  const out = new Set<string>();
  try {
    const dir = path.join(profileDir, 'Default', 'Local Storage', 'leveldb');
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(log|ldb)$/.test(f)) continue;
      const text = fs.readFileSync(path.join(dir, f)).toString('latin1');
      for (const m of text.matchAll(/https?:\/\/([a-z0-9.-]+\.(xn--[a-z0-9-]+|[a-z]{2,63}))/gi)) out.add(m[1].toLowerCase());
    }
  } catch {}
  return [...out];
}

/** Hosts whose names show in a profile's storage on disk (IndexedDB folders, Local Storage). Best effort. */
export function storageHostsOnDisk(profileDir: string): string[] {
  return [...new Set([...idbHosts(profileDir), ...localStorageHosts(profileDir)])];
}

/** One log line for a wipe: site, profile, reason and counts; never a cookie name or value. */
export function wipeLog(profile: string, reason: WipeReason, site: string, cookies: number, origins: number, how = ''): string {
  return `[browser ${profile}] sensitive site ${site}: wiped ${cookies} cookie(s) and the storage of ${origins} origin(s) (${reason}${how ? `, ${how}` : ''})`;
}

/** Whether a Chrome holds this profile directory now (its SingletonLock points at a live process of this machine). */
export function profileInUse(profileDir: string): boolean {
  try {
    const target = fs.readlinkSync(path.join(profileDir, 'SingletonLock')); // "<hostname>-<pid>"
    const m = /^(.*)-(\d+)$/.exec(target);
    if (!m || m[1] !== os.hostname()) return true; // another machine's lock: do not touch
    process.kill(Number(m[2]), 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A profile whose Chrome does not run (e.g. the single-user "default" kept after the move to multiplayer): its
 * sensitive cookies are deleted from the Cookies database and its IndexedDB folders of sensitive origins removed.
 * Local Storage cannot be cut per origin without Chrome: what is left there is counted, and Chrome's own wipe clears
 * it at that profile's next start. Returns per site what went; nothing when a Chrome holds the profile.
 */
export async function wipeOffline(profileDir: string, sites: string[]): Promise<{ site: string; cookies: number; folders: number; leftStorage: number }[] | null> {
  if (profileInUse(profileDir)) return null;
  const out = new Map<string, { site: string; cookies: number; folders: number; leftStorage: number }>();
  const row = (site: string) => {
    let r = out.get(site);
    if (!r) out.set(site, (r = { site, cookies: 0, folders: 0, leftStorage: 0 }));
    return r;
  };
  const db = path.join(profileDir, 'Default', 'Cookies');
  if (fs.existsSync(db)) {
    const { DatabaseSync } = await import('node:sqlite');
    const d = new DatabaseSync(db);
    try {
      const hosts = d.prepare('SELECT host_key AS h, COUNT(*) AS n FROM cookies GROUP BY host_key').all() as { h: string; n: number }[];
      const del = d.prepare('DELETE FROM cookies WHERE host_key = ?');
      for (const { h, n } of hosts) {
        const site = sensitiveSiteOf(h, sites);
        if (!site) continue;
        del.run(h);
        row(site).cookies += Number(n);
      }
    } finally {
      d.close();
    }
  }
  const idb = path.join(profileDir, 'Default', 'IndexedDB');
  try {
    for (const f of fs.readdirSync(idb)) {
      const m = /^https?_(.+)_\d+\.indexeddb\.(leveldb|blob)$/.exec(f);
      const site = m ? sensitiveSiteOf(m[1], sites) : null;
      if (!site) continue;
      fs.rmSync(path.join(idb, f), { recursive: true, force: true });
      row(site).folders++;
    }
  } catch {}
  for (const h of new Set(localStorageHosts(profileDir))) {
    const site = sensitiveSiteOf(h, sites);
    if (site) row(site).leftStorage++;
  }
  return [...out.values()];
}
