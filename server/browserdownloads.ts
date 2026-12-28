// Files a page in the server browser downloads (by the person or an agent): Chrome saves them in one folder per
// profile; the live view lists them (the downloads chip) to save on the person's device or to send to the task's agent.
import fs from 'node:fs';
import path from 'node:path';
import type { CdpCaller } from './cdpmux.ts';
import { safeFileName } from './filenames.ts';
import { DATA_DIR } from './store.ts';

/** Where the server browser saves downloads: one folder per profile below it (in multiplayer the person's id). */
export const downloadsRoot = () => path.join(DATA_DIR, 'browser', 'downloads');

export type Download = {
  id: string;
  name: string;
  url: string;
  /** The task of the tab the download started in (tab-tasks), if any. */
  task?: string;
  /** The tab (frame) it started in: kept active while it runs (tabfreeze.ts). */
  tab?: string;
  at: number;
  state: 'progress' | 'done' | 'canceled';
  received: number;
  total: number;
  /** The saved file (when done). */
  path?: string;
};

/** Downloads older than this are deleted when the browser starts. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The newest downloads the view lists. */
const LIST_MAX = 20;

/** The two extensions of a packed tar (".tar.gz"), which belong together, else '' (as in electron/downloads.cjs). */
const packedTar = (name: string) => /[^.](\.tar\.(?:gz|bz2|xz|zst|lz|lzma|z))$/i.exec(name)?.[1] ?? '';

/** A safe file name, unique in dir: a second logs.tar.gz is logs (2).tar.gz. */
function freeName(dir: string, name: string): string {
  const safe = safeFileName(name, 'download', { parens: true });
  const ext = packedTar(safe) || path.extname(safe);
  const base = safe.slice(0, safe.length - ext.length);
  let out = safe;
  for (let i = 2; fs.existsSync(path.join(dir, out)); i++) out = `${base} (${i})${ext}`;
  return out;
}

function sweep(dir: string) {
  const now = Date.now();
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    try {
      if (now - fs.statSync(p).mtimeMs > KEEP_MS) fs.rmSync(p, { force: true });
    } catch {}
  }
}

/**
 * Lets Chrome save downloads into dir (a GUID name while it runs, the page's file name when done) and reports each
 * change. cdp: a client of the browser's mux that stays open while the browser runs.
 */
export async function watchDownloads(o: {
  cdp: CdpCaller;
  dir: string;
  taskOf: (frameId: string) => string | undefined;
  onChange: (list: Download[], busyFrames: string[]) => void;
}): Promise<void> {
  fs.mkdirSync(o.dir, { recursive: true });
  sweep(o.dir);
  const list: Download[] = [];
  // The view can forget a download while Chrome is still writing it.
  const active = new Map<string, Download>();
  const show = (d: Download) => {
    if (list.includes(d)) return;
    list.push(d);
    if (list.length > LIST_MAX) list.shift();
  };
  let lastSent = 0;
  const changed = (force: boolean) => {
    const now = Date.now();
    if (!force && now - lastSent < 400) return;
    lastSent = now;
    o.onChange(list.slice(), [...active.values()].flatMap(d => d.tab ? [d.tab] : []));
  };
  o.cdp.on('event', (method: string, p: any) => {
    if (method === 'Browser.downloadWillBegin' && typeof p?.guid === 'string') {
      const d: Download = { id: p.guid, name: String(p.suggestedFilename || 'download'), url: String(p.url ?? ''), task: o.taskOf(String(p.frameId ?? '')), tab: typeof p.frameId === 'string' ? p.frameId : undefined, at: Date.now(), state: 'progress', received: 0, total: 0 };
      active.set(d.id, d);
      show(d);
      changed(true);
    } else if (method === 'Browser.downloadProgress' && typeof p?.guid === 'string') {
      const d = active.get(p.guid);
      if (!d) return;
      d.received = Number(p.receivedBytes) || 0;
      d.total = Number(p.totalBytes) || 0;
      if (p.state === 'completed') {
        // Chrome says where it saved the file: an agent's own client (Playwright, Puppeteer) may have set another
        // folder that it deletes later, so the file is copied into this one.
        const src = typeof p.filePath === 'string' && p.filePath ? p.filePath : path.join(o.dir, d.id);
        const name = freeName(o.dir, d.name);
        try {
          fs.copyFileSync(src, path.join(o.dir, name));
          if (path.dirname(src) === o.dir) fs.rmSync(src, { force: true });
          d.name = name;
          d.path = path.join(o.dir, name);
        } catch {
          if (fs.existsSync(src)) d.path = src;
        }
        d.state = d.path ? 'done' : 'canceled';
      } else if (p.state === 'canceled') {
        d.state = 'canceled';
      } else return changed(false);
      active.delete(d.id);
      show(d);
      changed(true);
    }
  });
  await o.cdp.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: o.dir, eventsEnabled: true });
}

/** A finished download's bytes for the person's device (the live view sends them; same limit as uploads). */
export const SEND_MAX = 50 * 1024 * 1024;
