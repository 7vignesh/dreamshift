// Cloudflare checks in the server browser. Cloudflare rejects a "Verify you are human" click that comes over DevTools
// (the live view and the agents both click that way), so its check loops forever in the headless server browser.
// A real X11 click in a headed Chrome passes, and the cookie it earns works in the headless browser too (same binary,
// user agent and IP). So when a tab shows the check, Dreamshift opens a short-lived headed Chrome on its own Xvfb display
// (empty profile), clicks the checkbox with xdotool, and copies only the Cloudflare cookies back; then it reloads the tab.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { CdpCaller, PipeTransport, type CdpMux } from './cdpmux.ts';
import { siteOf, onSite, type Cookie } from './sitefilter.ts';
import { applyWebRtcPolicy } from './browsernet.ts';
import { applyPersona } from './uapersona.ts';

/** The title of Cloudflare's check page ("Just a moment..."; the browser runs in English). */
export const isChallengeTitle = (title: string) => /^just a moment\.{3}$/i.test(title.trim());

/** Cloudflare's own bot cookies: bound to this browser and IP, never a person's session. */
export const isCloudflareCookie = (name: string) => /^(cf_clearance|__cf_bm|_cfuvid|__cflb|cf_chl_.*)$/.test(name);

/** The Cloudflare cookies of one site, cut down to what Storage.setCookies takes. */
export function cloudflareCookies(all: Cookie[], site: string): Cookie[] {
  return all
    .filter((c) => c && typeof c.name === 'string' && typeof c.domain === 'string' && isCloudflareCookie(c.name) && onSite(c.domain, site))
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      ...(c.session || !c.expires || c.expires < 0 ? {} : { expires: c.expires }),
      httpOnly: !!c.httpOnly,
      secure: !!c.secure,
      ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
    }));
}

/** Where to click in a widget box (CSS pixels): the checkbox sits at its left edge, vertically centred. */
export function checkboxPoint(quad: number[]): { x: number; y: number } {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const h = Math.max(...ys) - top;
  return { x: left + 28, y: top + h / 2 };
}

/** Finds the Turnstile iframe in a DOM tree (DOM.getDocument with pierce: shadow roots and frames included). */
export function findTurnstileFrame(node: any): number | null {
  if (!node || typeof node !== 'object') return null;
  if (node.nodeName === 'IFRAME' && Array.isArray(node.attributes)) {
    for (let i = 0; i + 1 < node.attributes.length; i += 2) {
      if (node.attributes[i] === 'src' && /^https:\/\/challenges\.cloudflare\.com\//.test(node.attributes[i + 1])) return node.backendNodeId ?? null;
    }
  }
  for (const k of ['children', 'shadowRoots']) {
    for (const c of (node[k] as any[]) ?? []) {
      const f = findTurnstileFrame(c);
      if (f) return f;
    }
  }
  if (node.contentDocument) {
    const f = findTurnstileFrame(node.contentDocument);
    if (f) return f;
  }
  return null;
}

const have = (bin: string) => process.env.PATH?.split(':').some((d) => d && fs.existsSync(path.join(d, bin))) ?? false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** extraArgs: the browser's proxy and language (browsernet.ts): the helper must use the same IP, or its cookie is worthless. */
export type SolverOpts = { profile: string; bin: string; userAgent: string | null; sandbox: boolean; env: NodeJS.ProcessEnv; extraArgs?: string[] | (() => string[]); persona?: () => Record<string, unknown> | null;
  /** A site that shows a check and is not careful yet moves to careful mode first (true: moved; the tab then reloads
   *  through the careful exit, no browser restart: the local proxy takes the route at once, browserproxy.ts). */
  toCareful?: (site: string, targetId?: string) => Promise<boolean>;
};
type Result = { ok: boolean; why: string; cookies: Cookie[] };

/** Starts Xvfb on a free display; resolves with its number. */
function startXvfb(): Promise<{ proc: ChildProcess; display: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1366x900x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    let out = '';
    const t = setTimeout(() => (proc.kill('SIGKILL'), reject(new Error('Xvfb did not start'))), 10_000);
    (proc.stdio[3] as NodeJS.ReadableStream).on('data', (d: Buffer) => {
      out += d.toString();
      const m = /(\d+)\s*$/.exec(out);
      if (m && out.includes('\n')) {
        clearTimeout(t);
        resolve({ proc, display: `:${m[1]}` });
      }
    });
    proc.on('error', (e) => (clearTimeout(t), reject(e)));
    proc.on('exit', () => (clearTimeout(t), reject(new Error('Xvfb exited'))));
  });
}

const xdotool = (display: string, args: string[]) =>
  new Promise<void>((resolve, reject) => execFile('xdotool', args, { env: { ...process.env, DISPLAY: display }, timeout: 10_000 }, (e) => (e ? reject(e) : resolve())));

/** Solves the check for one URL in a headed Chrome; returns the Cloudflare cookies it earned. */
export async function solveInHeaded(url: string, o: SolverOpts): Promise<Result> {
  const site = siteOf(new URL(url).hostname);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cfsolve-'));
  let xvfb: ChildProcess | null = null;
  let chrome: ChildProcess | null = null;
  try {
    applyWebRtcPolicy(dir);
    const x = await startXvfb();
    xvfb = x.proc;
    const args = [
      '--remote-debugging-pipe',
      `--user-data-dir=${dir}`,
      '--window-position=0,0',
      '--window-size=1280,860',
      '--no-first-run',
      '--no-default-browser-check',
      '--password-store=basic',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-blink-features=AutomationControlled',
      // WebGL without a GPU (Xvfb has none): a browser without WebGL never passes.
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      ...(o.userAgent ? [`--user-agent=${o.userAgent}`] : []),
      ...(typeof o.extraArgs === 'function' ? o.extraArgs() : (o.extraArgs ?? [])),
      ...(o.sandbox ? [] : ['--no-sandbox']),
      'about:blank',
    ];
    chrome = spawn(o.bin, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { ...o.env, DISPLAY: x.display } });
    const transport = new PipeTransport(chrome.stdio[3] as NodeJS.WritableStream, chrome.stdio[4] as NodeJS.ReadableStream);
    const cdp = new CdpCaller((t) => transport.send(t));
    chrome.on('error', (e) => cdp.failAll(`the helper browser did not start: ${e.message}`));
    transport.on('message', (m: string) => cdp.receive(m));
    transport.on('close', () => cdp.failAll('the helper browser exited'));
    await cdp.call('Browser.getVersion', {}, undefined, 20_000);
    const { targetInfos } = await cdp.call<{ targetInfos: { targetId: string; type: string }[] }>('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page');
    if (!page) return { ok: false, why: 'no tab in the helper browser', cookies: [] };
    const { sessionId: s } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    // The same persona as the server browser (uapersona.ts): its cookie only works when both look alike.
    const persona = o.persona?.();
    if (persona) await applyPersona(cdp, s, persona);
    await cdp.call('Page.navigate', { url }, s);
    const ev = async <T>(expression: string): Promise<T | null> => {
      const r = await cdp.call<{ result?: { value?: T } }>('Runtime.evaluate', { expression, returnByValue: true }, s, 10_000).catch(() => null);
      return r?.result?.value ?? null;
    };
    const started = Date.now();
    let clicks = 0;
    let lastClick = 0;
    let sawCheck = false;
    while (Date.now() - started < 60_000) {
      await sleep(1_500);
      const title = (await ev<string>('document.title')) ?? '';
      const onCheck = isChallengeTitle(title);
      sawCheck ||= onCheck;
      if (!onCheck && title && (await ev<boolean>('document.readyState === "complete"'))) {
        // Passed (or the helper never saw the check: the cookie it got is good all the same).
        const all = (await cdp.call<{ cookies: Cookie[] }>('Storage.getCookies')).cookies;
        const cookies = cloudflareCookies(all, site);
        return { ok: cookies.some((c) => c.name === 'cf_clearance') || !sawCheck, why: sawCheck ? `passed after ${clicks} click(s)` : 'no check in the helper', cookies };
      }
      // Give the widget a moment: it often passes without a click. Then click at most every 6 s, 4 times.
      if (!onCheck || Date.now() - started < 4_000 || Date.now() - lastClick < 6_000 || clicks >= 4) continue;
      const doc = await cdp.call<{ root: any }>('DOM.getDocument', { depth: -1, pierce: true }, s).catch(() => null);
      const frame = doc ? findTurnstileFrame(doc.root) : null;
      if (!frame) continue;
      const box = await cdp.call<{ model: { border: number[] } }>('DOM.getBoxModel', { backendNodeId: frame }, s).catch(() => null);
      if (!box) continue;
      const p = checkboxPoint(box.model.border);
      const win = await ev<number[]>('[screenX, screenY, outerHeight - innerHeight, (outerWidth - innerWidth) / 2]');
      if (!win) continue;
      const X = Math.round(win[0] + win[3] + p.x + Math.random() * 4);
      const Y = Math.round(win[1] + win[2] + p.y + Math.random() * 3);
      // A short path to the box, then a real click: an X11 event, not a DevTools one.
      await xdotool(x.display, ['mousemove', String(X - 90), String(Y + 30), 'sleep', '0.15', 'mousemove', String(X - 25), String(Y + 6), 'sleep', '0.12', 'mousemove', String(X), String(Y), 'sleep', '0.2', 'click', '1']);
      clicks++;
      lastClick = Date.now();
    }
    return { ok: false, why: `still on the check after 60 s (${clicks} click(s))`, cookies: [] };
  } finally {
    try {
      chrome?.kill('SIGKILL');
    } catch {}
    try {
      xvfb?.kill('SIGKILL');
    } catch {}
    setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 2_000);
  }
}

/** Per site: one solve at a time, and at most 3 in 10 minutes (a check that keeps coming back is not looped on). */
const RECENT_MS = 10 * 60_000;

export class ChallengeWatcher {
  private readonly busy = new Set<string>();
  private readonly recent = new Map<string, number[]>();
  private warned = false;
  private readonly o: SolverOpts;
  constructor(o: SolverOpts) {
    this.o = o;
  }

  /** Watches one Chrome (call at each start with its mux). */
  async watch(mux: CdpMux) {
    const { client, cdp } = await mux.caller('internal');
    cdp.on('event', (method: string, params: any) => {
      if (method !== 'Target.targetCreated' && method !== 'Target.targetInfoChanged') return;
      const t = params?.targetInfo;
      if (t?.type === 'page' && isChallengeTitle(t.title ?? '') && /^https:\/\//.test(t.url ?? '')) void this.solve(mux, t.targetId, t.url);
    });
    mux.once('dead', () => client.close());
    await cdp.call('Target.setDiscoverTargets', { discover: true });
  }

  private async solve(mux: CdpMux, targetId: string, url: string) {
    let site: string;
    try {
      site = siteOf(new URL(url).hostname);
    } catch {
      return;
    }
    if (this.busy.has(site)) return;
    // Careful mode first (residential IP, browsernet.ts): a check from the VPN exit rarely passes, from there it often
    // passes by itself. The tab reloads on the new route.
    if (this.o.toCareful) {
      this.busy.add(site);
      try {
        if (await this.o.toCareful(site, targetId)) {
          console.log(`[browser ${this.o.profile}] Cloudflare check on ${site}: moved the site to careful mode`);
          await this.reload(mux, targetId);
          return;
        }
      } catch (e) {
        console.error(`[browser ${this.o.profile}] Cloudflare check on ${site}: careful mode: ${(e as Error).message}`);
      } finally {
        this.busy.delete(site);
      }
    }
    const now = Date.now();
    const times = (this.recent.get(site) ?? []).filter((t) => now - t < RECENT_MS);
    if (times.length >= 3) return;
    if (!have('Xvfb') || !have('xdotool')) {
      if (!this.warned) console.error(`[browser ${this.o.profile}] a Cloudflare check on ${site}: Xvfb and xdotool are needed to pass it (apt install xvfb xdotool)`);
      this.warned = true;
      return;
    }
    this.busy.add(site);
    this.recent.set(site, [...times, now]);
    const t0 = Date.now();
    try {
      // The tab may pass by itself (the check often clears without a click): give it a few seconds first.
      await sleep(5_000);
      if (!(await this.stillOnCheck(mux, targetId))) return;
      const r = await solveInHeaded(url, this.o);
      if (!r.ok || !r.cookies.length) {
        console.error(`[browser ${this.o.profile}] Cloudflare check on ${site} not passed: ${r.why}`);
        return;
      }
      const { client, cdp } = await mux.caller('internal');
      try {
        try {
          await cdp.call('Storage.setCookies', { cookies: r.cookies });
        } catch {
          await cdp.call('Storage.setCookies', { cookies: r.cookies.filter((c) => !c.partitionKey) });
        }
        const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
        await cdp.call('Page.reload', {}, sessionId).catch(() => {});
      } finally {
        client.close();
      }
      console.log(`[browser ${this.o.profile}] Cloudflare check on ${site} passed in ${Math.round((Date.now() - t0) / 1000)} s (${r.why})`);
    } catch (e) {
      console.error(`[browser ${this.o.profile}] Cloudflare check on ${site}: ${(e as Error).message}`);
    } finally {
      this.busy.delete(site);
    }
  }

  /** Loads the tab again (after a route change: through the new exit). */
  private async reload(mux: CdpMux, targetId: string) {
    if (mux.dead) return;
    const { client, cdp } = await mux.caller('internal');
    try {
      const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      await cdp.call('Page.reload', {}, sessionId).catch(() => {});
    } catch {
      // the tab is gone
    } finally {
      client.close();
    }
  }

  private async stillOnCheck(mux: CdpMux, targetId: string): Promise<boolean> {
    if (mux.dead) return false;
    const { client, cdp } = await mux.caller('internal');
    try {
      const { targetInfos } = await cdp.call<{ targetInfos: { targetId: string; title: string }[] }>('Target.getTargets');
      const t = targetInfos.find((x) => x.targetId === targetId);
      return !!t && isChallengeTitle(t.title);
    } finally {
      client.close();
    }
  }
}
