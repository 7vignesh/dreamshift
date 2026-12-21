// Idle tabs of the server browser are frozen (Page.setWebLifecycleState): their timers, animations and scripts stop,
// so they cost no CPU. The server browser's Chrome runs with background throttling off (agents work in background
// tabs), so without this every open tab keeps running at full speed: 40 tabs took about 22 % of a core, frozen about
// 2 % (scripts/load/chrome-tabs.mjs). A tab nobody used (no agent, no live viewer, no Dreamshift call) for
// TASKDESK_TAB_FREEZE_MIN minutes (default 5; 0 or off: never) is frozen; the mux (cdpmux.ts) makes it active again
// before any client's message that needs the page running reaches it (an agent's setup on attach does not: NO_THAW in
// cdpmux.ts). Never frozen: a visible page (the window's front tab: a frozen page stays hidden after the thaw, with no
// animation frames, even when activated again), the tab someone watches, a tab with a call still running, a page
// still loading, a page playing sound, a page with an open dialog, a download's tab (also one started in an iframe). A
// tab thawed in the background is shown once more before a client first brings it to the front (redraw in cdpmux.ts):
// one that never painted could otherwise stay without frames there. Freezing adds nothing to
// the page: no Runtime.enable, no script in its world (the check runs in an isolated world of its own); the page only
// sees the standard freeze and resume events, as in any Chrome that freezes background tabs itself.
import { randomBytes } from 'node:crypto';
import type { CdpCaller, CdpMux, MuxClient } from './cdpmux.ts';
import { keepable } from './browsertabs.ts';

/** How often idle tabs are looked for. */
export const FREEZE_TICK_MS = 60_000;
/** The page check before a freeze waits this long (an open alert() holds it: the tab then stays active). */
const CHECK_MS = 2_000;

/** How long a tab must be unused before it is frozen (ms; 0: never). TASKDESK_TAB_FREEZE_MIN, default 5 minutes. */
export function freezeIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.TASKDESK_TAB_FREEZE_MIN?.trim();
  if (!v) return 5 * 60_000;
  if (/^(0|off|false|no)$/i.test(v)) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 60_000) : 5 * 60_000;
}

export type FreezeTab = { id: string; url: string; lastUse: number };

/** Which tabs to freeze now: web pages unused for idleMs, not kept, not frozen already and without a running call. */
export function tabsToFreeze(tabs: FreezeTab[], o: { now: number; idleMs: number; keep: Set<string>; frozen: (id: string) => boolean; busy: (id: string) => boolean }): string[] {
  if (o.idleMs <= 0) return [];
  return tabs.filter((t) => keepable(t.url) && !o.keep.has(t.id) && !o.frozen(t.id) && !o.busy(t.id) && o.now - t.lastUse >= o.idleMs).map((t) => t.id);
}

/**
 * True when the page may be frozen: hidden (a background tab; a frozen page that was visible stays hidden after the
 * thaw, with no animation frames, even when it is activated again), loaded, and no media element playing with sound.
 * Runs in an isolated world.
 */
const CHECK_JS = `(() => document.visibilityState === 'hidden' && document.readyState === 'complete' && ![...document.querySelectorAll('video, audio')].some((m) => !m.paused && !m.ended && !m.muted && m.volume > 0))()`;

type FreezerOpts = {
  mux: CdpMux;
  idleMs: number;
  /** Tabs never to freeze now (the watched one, the one of a running agent call, a download's tab). */
  keep: () => string[];
  /** Frames with a download running: a tab that has one of them is not frozen (a download started in an iframe). */
  busyFrames?: () => string[];
  onLog?: (line: string) => void;
  tickMs?: number;
};

export class TabFreezer {
  private client: MuxClient | null = null;
  private cdp: CdpCaller | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly pages = new Map<string, string>();
  /** Tabs that were open when the freezer started: maybe frozen by the last run, maybe not. Frozen again when idle. */
  private readonly unsure = new Set<string>();
  /** The freezer's own session per tab (kept while the tab is open) and its check world's context (per document). */
  private readonly sessions = new Map<string, Promise<string>>();
  private readonly worlds = new Map<string, number>();
  private readonly worldName = `f${randomBytes(6).toString('hex')}`;
  private running: Promise<number> | null = null;
  private readonly o: FreezerOpts;

  constructor(o: FreezerOpts) {
    this.o = o;
  }

  /** Follows the tabs and freezes idle ones every tick. Tabs open now may be frozen from an earlier run of the service
   *  (the browser host kept Chrome): they count as frozen, so the first message for one makes it active. */
  async start() {
    const { mux } = this.o;
    const { client, cdp } = await mux.caller('internal');
    client.exempt = true;
    this.client = client;
    this.cdp = cdp;
    const now = Date.now();
    cdp.on('event', (method: string, params: any) => {
      const t = params?.targetInfo;
      if ((method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') && t?.type === 'page') {
        const was = this.pages.get(t.targetId);
        this.pages.set(t.targetId, t.url);
        // A new tab or a new address is use (the page moved by itself, or a click in the window); a new document has
        // no check world yet.
        if (was !== t.url) {
          mux.lastUse.set(t.targetId, Date.now());
          this.worlds.delete(t.targetId);
        }
      } else if (method === 'Target.targetDestroyed') {
        this.pages.delete(params.targetId);
        this.unsure.delete(params.targetId);
        this.sessions.delete(params.targetId);
        this.worlds.delete(params.targetId);
        mux.forgetTab(params.targetId);
      } else if (method === 'Target.detachedFromTarget' && typeof params?.targetId === 'string') {
        this.sessions.delete(params.targetId);
        this.worlds.delete(params.targetId);
      }
    });
    await cdp.call('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdp.call<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
    for (const t of targetInfos) {
      if (t.type !== 'page') continue;
      this.pages.set(t.targetId, t.url);
      if (!mux.lastUse.has(t.targetId)) mux.lastUse.set(t.targetId, now);
      if (!keepable(t.url)) continue;
      this.unsure.add(t.targetId);
      mux.markFrozen(t.targetId, () => this.setState(t.targetId, 'active'));
    }
    client.on('close', () => this.stop());
    if (this.o.idleMs > 0) {
      this.timer = setInterval(() => void this.tick().catch(() => {}), this.o.tickMs ?? FREEZE_TICK_MS);
      this.timer.unref();
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.client?.close();
    this.client = null;
    this.cdp = null;
    this.sessions.clear();
    this.worlds.clear();
  }

  /** Freezes the tabs idle long enough; returns how many. */
  tick(): Promise<number> {
    return (this.running ??= (async () => {
      const { mux, idleMs } = this.o;
      const now = Date.now();
      const keep = new Set(this.o.keep());
      const tabs = [...this.pages].map(([id, url]) => ({ id, url, lastUse: mux.lastUse.get(id) ?? now }));
      let n = 0;
      for (const id of tabsToFreeze(tabs, { now, idleMs, keep, frozen: (x) => mux.isFrozen(x) && !this.unsure.has(x), busy: (x) => (mux.inFlight.get(x) ?? 0) > 0 })) {
        if (await this.freeze(id).catch(() => false)) n++;
      }
      if (n) this.o.onLog?.(`froze ${n} idle tab${n === 1 ? '' : 's'}`);
      return n;
    })().finally(() => (this.running = null)));
  }

  /** Freezes one tab when its page allows it now. */
  async freeze(id: string): Promise<boolean> {
    const { mux, idleMs } = this.o;
    const cdp = this.cdp;
    if (!cdp) return false;
    const sessionId = await this.session(id);
    if (!(await this.pageAllows(cdp, id, sessionId))) return false;
    if (await this.downloading(cdp, sessionId)) return false;
    // Used meanwhile, or now kept (a viewer opened it): it stays active. Checked right before the tab counts as frozen:
    // from then on every message for it waits for the thaw, which runs after the freeze is through.
    const since = Date.now() - (mux.lastUse.get(id) ?? 0);
    if (since < idleMs || (mux.inFlight.get(id) ?? 0) > 0 || this.o.keep().includes(id) || (mux.isFrozen(id) && !this.unsure.has(id)) || !this.pages.has(id)) return false;
    let freezing: Promise<unknown> = Promise.resolve();
    mux.markFrozen(id, async () => {
      await freezing.catch(() => {});
      await this.setState(id, 'active');
    });
    freezing = cdp.call('Page.setWebLifecycleState', { state: 'frozen' }, sessionId, 5_000);
    await freezing;
    this.unsure.delete(id);
    return true;
  }

  /** The freezer's session on a tab: attached once, kept while the tab is open. */
  private session(id: string): Promise<string> {
    let s = this.sessions.get(id);
    if (!s) {
      const cdp = this.cdp;
      if (!cdp) return Promise.reject(new Error('the freezer stopped'));
      s = cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: id, flatten: true }, undefined, 5_000).then((r) => r.sessionId);
      this.sessions.set(id, s);
      s.catch(() => this.sessions.delete(id));
    }
    return s;
  }

  /** Hidden, loaded and no sound playing (an open dialog holds the check: false then). One check world per document. */
  private async pageAllows(cdp: CdpCaller, id: string, sessionId: string): Promise<boolean> {
    const run = async (contextId: number) => (await cdp.call<{ result: { value?: unknown } }>('Runtime.evaluate', { expression: CHECK_JS, contextId, returnByValue: true }, sessionId, CHECK_MS)).result.value === true;
    const fresh = async () => {
      // A page target's main frame has the target's id.
      const { executionContextId } = await cdp.call<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: id, worldName: this.worldName, grantUniveralAccess: false }, sessionId, CHECK_MS);
      this.worlds.set(id, executionContextId);
      return executionContextId;
    };
    try {
      const known = this.worlds.get(id);
      if (known !== undefined) {
        try {
          return await run(known);
        } catch (e) {
          // a new document (its context is gone): a world in it; a check that hung (a dialog) stays false
          if (/timed out/.test((e as Error).message)) return false;
        }
      }
      return await run(await fresh());
    } catch {
      return false;
    }
  }

  /** A download runs in one of this tab's frames (busyFrames: frames of every running download). */
  private async downloading(cdp: CdpCaller, sessionId: string): Promise<boolean> {
    const frames = (this.o.busyFrames?.() ?? []).filter((f) => !this.pages.has(f));
    if (!frames.length) return false;
    type Tree = { frame: { id: string }; childFrames?: Tree[] };
    try {
      const { frameTree } = await cdp.call<{ frameTree: Tree }>('Page.getFrameTree', {}, sessionId, CHECK_MS);
      const ids = new Set<string>();
      const walk = (t: Tree) => (ids.add(t.frame.id), t.childFrames?.forEach(walk));
      walk(frameTree);
      return frames.some((f) => ids.has(f));
    } catch {
      return true;
    }
  }

  /** Sets a tab's lifecycle state through the freezer's own session. */
  private async setState(id: string, state: 'active' | 'frozen'): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    await cdp.call('Page.setWebLifecycleState', { state }, await this.session(id), 5_000);
  }
}
