// Pure parts of the Local browser rows (web/artifacts.ts, the Artifacts tab), tested in server/localbrowser-list.test.ts.
import { clip } from './imagerefs.ts';
import { canonicalLink } from './deeplink.ts';
import { previewUrlHere } from './netlinks.ts';

const SHARE_HOST = /^[a-f0-9]{12,32}\.share\.localhost$/i;

/** What a local browser row says: the agent's label, else the page's host and path. A host name is cut to its first label
 *  (host.example.com: host); an IP address stays whole, or 127.0.0.1 would show as "127". */
export function localBrowserName(p: { url: string; label: string }): string {
  if (p.label.trim()) return p.label.trim();
  // A share link the agent opened without a label: say what it is, not "netshare/<id>/".
  const share = /^taskdesk:\/\/(?:net)?share\/[a-f0-9]{12,32}(\/[^?#]*)?([?#].*)?$/i.exec(canonicalLink(p.url));
  if (share) {
    const rest = `${share[1] && share[1] !== '/' ? share[1] : ''}${share[2] ?? ''}`;
    return rest ? `Shared page ${rest}` : 'Shared page';
  }
  try {
    const u = new URL(p.url);
    if (SHARE_HOST.test(u.hostname)) {
      const rest = `${u.pathname !== '/' ? u.pathname : ''}${u.search}${u.hash}`;
      return rest ? `Shared page ${rest}` : 'Shared page';
    }
    const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname) || u.hostname.startsWith('[');
    return `${ip ? u.hostname : u.hostname.split('.')[0]}${u.port ? `:${u.port}` : ''}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return p.url;
  }
}

/** The Local browser tab's name for the page it shows, short like a browser tab's: the agent's label without a trailing
 *  "(…)" note or a file's extension; without a label, a site by its name ("Google" for www.google.com/search?…),
 *  a page on this computer by host and port. At most TAB_NAME_MAX characters, then "…". */
export const TAB_NAME_MAX = 24;
export function localBrowserTabName(p: { url: string; label: string }): string {
  let name = p.label.trim().replace(/\s*\([^()]*\)$/, '').replace(/\.(html?|pdf|md|svg|png|jpe?g|webp|gif|docx?|xlsx?|pptx?|csv|txt)$/i, '');
  if (!name) {
    try {
      const u = new URL(p.url);
      if (SHARE_HOST.test(u.hostname)) {
        name = localBrowserName(p);
      } else {
        const local = /^(localhost|127\.|\[|\d{1,3}(\.\d{1,3}){3}$)/.test(u.hostname);
        if (/^https?:$/.test(u.protocol) && !local) {
          const parts = u.hostname.replace(/^www\./, '').split('.');
          // example.co.uk: the name is before the two-part ending.
          const two = parts.length > 2 && parts[parts.length - 1].length === 2 && /^(co|com|org|net|gov|ac|edu)$/.test(parts[parts.length - 2]);
          const site = parts[Math.max(0, parts.length - (two ? 3 : 2))];
          name = site.charAt(0).toUpperCase() + site.slice(1);
        } else name = local ? u.host : localBrowserName(p);
      }
    } catch {
      name = localBrowserName(p);
    }
  }
  // Never through an emoji: half a surrogate pair shows as a replacement character in the tab.
  return name.length > TAB_NAME_MAX ? `${clip(name, TAB_NAME_MAX - 1).trimEnd()}…` : name;
}

/** Returns `where` only when the webview navigated away from `shownUrl` (comparing against its resolved client URL too,
 *  so a `taskdesk://netshare/<id>` rendered at `http://<id>.share.localhost:<port>/` keeps its tab label). */
export function localBrowserMoved(shownUrl: string, where: string | undefined, origin: string): string {
  if (!where) return '';
  const cur = where.split('#')[0];
  if (cur === shownUrl.split('#')[0]) return '';
  let resolved = previewUrlHere(shownUrl, origin);
  try {
    resolved = new URL(resolved, origin).href;
  } catch {
    // keep as it is
  }
  return cur === resolved.split('#')[0] ? '' : where;
}

/** How long ago, short: now, 5 min, 2 h, 3 d. */
export function localBrowserAgo(at: number, now: number): string {
  const m = Math.round((now - at) / 60_000);
  if (m < 1) return 'now';
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/** Why a page in the local browser did not load, from the webview's error: `local` a page on the person's computer,
 *  `stopped` nothing listens at its address any more (its dev server ended, or its task closed the port when it was
 *  done; a proxy in front answers HTTP 502 with an empty body when the local port is closed), `gone` a share link that
 *  no longer exists (HTTP 404 from the share proxy), `other` the rest (or when the dev server is known to be running
 *  and the failure is an HTTP/upstream error). */
export function localBrowserFailure(url: string, error: string, serverRunning = false): 'local' | 'stopped' | 'gone' | 'other' {
  if (isTaskFilePath(url) || /^https?:\/\/[^/]+\/(?:local-browser|preview)\//i.test(url)) return 'other';
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(url);
  if (local) return serverRunning ? 'other' : 'local';
  if (error === 'HTTP_404_SHARE') return 'gone';
  if (serverRunning) return 'other';
  return /ERR_CONNECTION_REFUSED|ERR_ADDRESS_UNREACHABLE|HTTP_50[234]/.test(error) ? 'stopped' : 'other';
}

/** The message "Ask the agent to start it" sends to the chat. */
export function restartAsk(p: { url: string; label: string; detail?: string }): string {
  const detail = p.detail?.trim();
  if (detail) {
    return `The page "${localBrowserName(p)}" (${p.url}) did not load: ${detail}. Please fix it and open it in the local browser.`;
  }
  return `The page "${localBrowserName(p)}" (${p.url}) does not load any more: nothing answers at its address. Please start its server again and open it in the local browser.`;
}

/** The address a page shows under "not running": host and port of a page, nothing for a task's own files or internal share origins. */
export function localBrowserAddress(url: string): string {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.pathname.startsWith('/local-browser/') || u.pathname.startsWith('/preview/')) return '';
    if (/^[a-f0-9]{12,32}\.share\./i.test(u.hostname) || /^\/s\/[a-f0-9]{12,32}(\/|$)/i.test(u.pathname)) return '';
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return '';
  }
}

/** How many pages a Local browser list shows at first, and how many more each "Show more" adds (the phone apps too). */
export const PAGE_STEP = 8;

const isTaskFilePath = (url: string) => url.startsWith('/local-browser/') || url.startsWith('/preview/');

/** What kind of page a row is: a task's own file (server/localbrowser.ts), a share link of the server, or a web page. */
export function localBrowserKind(url: string): 'file' | 'share' | 'web' {
  if (isTaskFilePath(url) || url.startsWith('/') || url.startsWith('file://')) return 'file';
  return canonicalLink(url).startsWith('taskdesk://netshare/') ? 'share' : 'web';
}

/** A small picture for a row, only where there is one: a task's image file shows itself, a widget page (the agent's
 *  `widget` tool, `<id>.widget.html`) a scaled-down view of the page. Null for every other page (the row's icon). */
export function localBrowserThumb(url: string): 'image' | 'page' | null {
  if (!isTaskFilePath(url)) return null;
  const p = url.split(/[?#]/)[0];
  if (/\.widget\.html$/.test(p)) return 'page';
  return /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(p) ? 'image' : null;
}

/** The quiet second part of a row: the file's name, "Shared page", or host:port and path. */
export function localBrowserDetail(url: string): string {
  const kind = localBrowserKind(url);
  if (localBrowserThumb(url) === 'page') return 'Page';
  if (kind === 'share') return 'Shared page';
  if (kind === 'file') {
    const clean = url.split(/[?#]/)[0];
    const m = /^\/(?:local-browser|preview)\/[\w-]+\/(.*)$/.exec(clean);
    const rest = m ? m[1] : clean.replace(/^file:\/\//, '');
    const name = rest.split('/').filter(Boolean).pop() ?? '';
    try {
      return decodeURIComponent(name) || 'Files of this chat';
    } catch {
      return name || 'Files of this chat';
    }
  }
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url;
  }
}

/** The page that should open (or load again) beside the chat now: the task's newest page in `Task.localBrowserPages`, of any
 *  kind (a widget, a file, a web page the agent opened), when this device has not shown that version yet (`seen`: the
 *  time of the newest one it showed for this task; `since`: when this device started the rule, so pages from before it
 *  stay where they are). An entry's `at` grows when the agent opens it again or writes its file
 *  (server/previewwatch.ts), so a changed page comes back once more. The same rule as the phone apps' "unseen" page
 *  (ios/Dreamshift/LocalBrowser.swift `unseen`), so a page shows wherever the person comes to its task: also after another
 *  task, a reload or another device. */
/** A page the person opened themselves (`byPerson`: a path clicked in the chat, server/openpath.ts) never opens by
 *  itself on another device: the newest page the agent opened counts. */
export function pageToOpen<P extends { url: string; at: number; byPerson?: boolean }>(pages: P[] | undefined, seen: number | undefined, since: number): P | null {
  const p = pages?.find((x) => !x.byPerson);
  if (!p) return null;
  return p.at > Math.max(seen ?? 0, since) ? p : null;
}

/** The pages this device has shown, per task (the newest one's time), after one more: this window's copy merged with
 *  what is stored now (`stored`, raw JSON), the newer time of each task winning. Another window of the app writes the
 *  same key; a plain write of one window's copy dropped the other's entries, and those pages opened again. */
export function mergeSeen(mine: Record<string, number>, stored: string | null, taskId: string, at: number): Record<string, number> {
  let theirs: Record<string, unknown> = {};
  try {
    const v = JSON.parse(stored ?? "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) theirs = v as Record<string, unknown>;
  } catch {
    // broken: this window's copy alone
  }
  const out: Record<string, number> = { ...mine };
  for (const [k, v] of Object.entries(theirs)) if (typeof v === "number" && !(out[k] >= v)) out[k] = v;
  if (!(out[taskId] >= at)) out[taskId] = at;
  return out;
}
