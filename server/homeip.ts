// The residential IP: a residential or ISP proxy (IPRoyal recommended) as the server browser's "careful" exit, so the sites of
// hardsites.ts see a residential internet address instead of a datacenter, and agents act at a person's pace there
// (careful.ts). An admin sets it up in the app (Settings › Agent browser › Residential IP): paste the proxy's address with its
// login, Dreamshift checks it and puts our whole recommended list on it; each site can be taken off again, or every site
// sent through it ("Every site"). The login lives only in `<data>/browser/home-ip.json` (service only, 600) and in the
// local proxy (browserproxy.ts); nothing shows it again.
//
// A server whose own settings already name a careful exit (TASKDESK_BROWSER_EXITS, e.g. Dreamshift Cloud's dedicated
// ISP proxy, or `browser-exit.sh forward`) counts as set up: no login field, the same site list. Either way the
// recommended list goes on once per list version (`seeded`), never a site the admin took off (`off`).
import tls from 'node:tls';
import { browserExits, loadHomeIp, loadSiteRoutes, normalSite, saveHomeIp, saveSiteRoute } from './browsernet.ts';
import { openUpstream } from './browserproxy.ts';
import { HARD_HELPERS, HARD_LIST_VERSION, HARD_SITES, homeIpSet, recommendedSites } from './hardsites.ts';
import { askEvents, listTasks, patchEvent } from './store.ts';

export const HOME_IP_PROVIDER = { name: 'IPRoyal', product: 'Static residential (ISP) proxy', url: 'https://iproyal.com/isp-proxies/' };

/** A proxy address as people paste it: http(s) or socks5, host and port, and the login (URL-encoded where needed). */
const UPSTREAM = /^(http|https|socks5|socks5h):\/\/([A-Za-z0-9._~%-]+:[A-Za-z0-9._~%-]+@)?[A-Za-z0-9.-]+:(\d{1,5})$/i;
const validPort = (p: string) => {
  const n = Number(p);
  return n >= 1 && n <= 65535;
};

/** URL-encoded login part, also escaping ! ' ( ) * (encodeURIComponent leaves them, the proxy check does not take them). */
const encodeLogin = (part: string) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Cleans what was pasted: IPRoyal's "host:port:user:pass" form becomes a URL too. Null when it is no proxy. */
export function parseUpstream(input: string): string | null {
  const s = String(input ?? '').trim();
  const four = /^([A-Za-z0-9.-]+):(\d{1,5}):([^:@\s]+):(\S+)$/.exec(s);
  if (four) return validPort(four[2]) ? `http://${encodeLogin(four[3])}:${encodeLogin(four[4])}@${four[1]}:${Number(four[2])}` : null;
  const url = /^[a-z0-9]+:\/\//i.test(s) ? s : `http://${s}`;
  const m = UPSTREAM.exec(url);
  if (!m || !validPort(m[3])) return null;
  return `${m[1].toLowerCase()}${url.slice(m[1].length)}`;
}

/** host:port of an upstream, without the login. */
const shownHost = (up: string) => up.replace(/^[a-z0-9]+:\/\//i, '').replace(/^[^@]*@/, '');

export type HomeIpStatus = {
  /** a residential IP exists (then Dreamshift never warns about the hard sites) */
  set: boolean;
  /** app: set up here; server: the server's own settings (an admin's env file, Dreamshift Cloud) */
  source: 'app' | 'server' | null;
  /** host:port of the proxy, never the login */
  host: string | null;
  /** every site goes through it */
  always: boolean;
  sites: { site: string; who: string; why: 'locks' | 'blocks'; on: boolean }[];
  helpers: string[];
  provider: typeof HOME_IP_PROVIDER;
  canEdit: boolean;
};

export function homeIpStatus(canEdit: boolean, env: NodeJS.ProcessEnv = process.env): HomeIpStatus {
  const file = loadHomeIp(env);
  const careful = browserExits(env).careful ?? null;
  const fromApp = !!file.upstream && careful === file.upstream;
  const routes = loadSiteRoutes(env);
  return {
    set: !!careful,
    source: careful ? (fromApp ? 'app' : 'server') : null,
    host: careful ? shownHost(careful) : null,
    always: !!careful && !!file.always,
    sites: HARD_SITES.map((s) => ({ ...s, on: !!careful && (file.always || routes[s.site] === 'careful') })),
    helpers: HARD_HELPERS,
    provider: HOME_IP_PROVIDER,
    canEdit,
  };
}

/**
 * Puts the recommended sites on the residential IP once per list version: every site not taken off by the admin and not
 * routed elsewhere already. Returns the sites it added (none when no residential IP exists).
 */
export function seedHomeIp(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!homeIpSet(env)) return [];
  const file = loadHomeIp(env);
  if ((file.seeded ?? 0) >= HARD_LIST_VERSION) return [];
  const routes = loadSiteRoutes(env);
  const off = new Set(file.off ?? []);
  const added: string[] = [];
  for (const site of recommendedSites()) {
    if (off.has(site) || routes[site]) continue;
    saveSiteRoute(site, 'careful', env);
    added.push(site);
  }
  saveHomeIp({ ...loadHomeIp(env), seeded: HARD_LIST_VERSION }, env);
  return added;
}

/** A site on the list moved by hand: taken off the residential IP, it stays off when the list is put on again. */
export function noteRouteChoice(site: string, exit: string | null, env: NodeJS.ProcessEnv = process.env) {
  const s = normalSite(site);
  if (!s || !recommendedSites().includes(s)) return;
  const file = loadHomeIp(env);
  const off = new Set(file.off ?? []);
  if (exit === 'careful') off.delete(s);
  else off.add(s);
  if (off.size === (file.off ?? []).length && [...off].every((x) => file.off?.includes(x))) return;
  saveHomeIp({ ...file, off: [...off].sort() }, env);
}

/** Every site through the residential IP, or only the sites on it. */
export function setAlways(on: boolean, env: NodeJS.ProcessEnv = process.env) {
  if (on && !homeIpSet(env)) throw new Error('Set up a residential IP first.');
  saveHomeIp({ ...loadHomeIp(env), always: on }, env);
}

/**
 * Checks a proxy: a TLS connection through it to a public "what is my IP" page, with the login. Returns the address
 * the sites will see. Throws in plain words when it does not work.
 */
export async function testUpstream(upstream: string, timeoutMs = 15_000): Promise<string> {
  const host = 'api.ipify.org';
  const work = (async () => {
    const raw = await openUpstream(upstream, host, 443);
    return await new Promise<string>((resolve, reject) => {
      const s = tls.connect({ socket: raw, servername: host }, () => s.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      let buf = '';
      s.on('data', (d) => (buf += d.toString('latin1')));
      s.on('end', () => {
        const body = buf.split('\r\n\r\n').slice(1).join('').trim();
        const ip = /^[0-9a-f.:]+$/i.test(body) ? body : (/(\d{1,3}(\.\d{1,3}){3})/.exec(body)?.[1] ?? '');
        if (ip) resolve(ip);
        else reject(new Error('the proxy connected, but the test page did not answer with an address'));
      });
      s.on('error', reject);
    });
  })();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('the proxy did not answer within 15 seconds')), timeoutMs)));
  try {
    return await Promise.race([work, timeout]);
  } catch (e) {
    const m = (e as Error).message;
    throw new Error(/407|login/i.test(m) ? 'The proxy refused the login. Check the user name and password.' : `The proxy does not work: ${m}.`);
  } finally {
    clearTimeout(timer);
  }
}

/** Saves the residential IP set up in the app (after testUpstream) and puts the recommended list on it. */
export function saveUpstream(upstream: string, by: string | null, env: NodeJS.ProcessEnv = process.env): string[] {
  const file = loadHomeIp(env);
  // A new residential IP gets the recommended list again (minus what the admin took off before).
  saveHomeIp({ ...file, upstream, setAt: new Date().toISOString(), setBy: by ?? undefined, seeded: 0 }, env);
  return seedHomeIp(env);
}

/** Removes the residential IP set up in the app (the server's own settings stay). Sites on it go out the default way again. */
export function removeUpstream(env: NodeJS.ProcessEnv = process.env) {
  const { upstream: _gone, setAt: _a, setBy: _b, ...rest } = loadHomeIp(env);
  saveHomeIp({ ...rest, always: false }, env);
}

/** The tasks whose card waits for a residential IP (the person chose Set up a residential IP, or a warning card is still open). */
export function waitingForHomeIp(): { task: string; event: string; kind: string; host: string; open: boolean }[] {
  const out: { task: string; event: string; kind: string; host: string; open: boolean }[] = [];
  for (const t of listTasks()) {
    if (t.archivedAt) continue;
    for (const e of askEvents(t.id)) {
      if (e.kind !== 'ask') continue;
      const p = (e as { proposal?: { kind: string; host?: string; setup?: boolean; told?: boolean } }).proposal;
      if (!p || (p.kind !== 'risky-login' && p.kind !== 'hard-site' && p.kind !== 'site-blocked') || p.told || (p.kind === 'site-blocked' && !normalSite(p.host ?? ''))) continue;
      const open = !e.answered && !e.closed;
      if (p.setup || (open && p.kind === 'risky-login')) out.push({ task: t.id, event: e.id, kind: p.kind, host: p.host ?? '', open });
    }
  }
  return out;
}

/** Marks those cards done (an open one closes: the residential IP answers it) and returns them, for the agents' messages. */
export function markHomeIpReady(): ReturnType<typeof waitingForHomeIp> {
  const list = waitingForHomeIp();
  for (const w of list) {
    const e = askEvents(w.task).find((x) => x.id === w.event) as { proposal?: Record<string, unknown> } | undefined;
    patchEvent(w.task, w.event, { ...(w.open ? { answered: true, closed: 'A residential IP is set up now' } : {}), proposal: { ...(e?.proposal ?? {}), told: true } });
  }
  return list;
}
