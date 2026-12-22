// Where a link opens when the server is on the Dreamshift network (docs/mesh.md, "Pages and links"): one rule for the
// web, the iPhone and the Android app (`web/netlinks.cases.json`; iOS `NetLinks.swift`, Android `NetLinks.kt` run every
// case). A device on the Dreamshift network reaches only the server, through its app's proxy: a share link
// (server/meshshare.ts) or a page of the server itself must open in the app, never in a browser that cannot reach it.

import { LINK_SCHEME, canonicalLink } from './deeplink.ts';

/** A network-only share link's id: 12 to 32 lowercase hex digits (meshshare.ts `SHARE_ID_RE`). */
const SHARE_ID = /^[a-f0-9]{12,32}$/;

/** What a link is, for the apps:
 *  - `share`: a share link (`taskdesk://netshare/<id>`, the older `taskdesk://share/<id>`, `/s/<id>/…` on the server,
 *    `http://<id>.share.<host>/…`); `path` is the page in it (starts with `/`).
 *  - `preview`: a task's files on the server (`/preview/<token>/…`); `path` as on the server.
 *  - `port`: Dreamshift network only, a page of the server on another port (an old `https://<server>.ts.net:5173/`):
 *    the app shares that port first (`POST /api/mesh/shares`), then opens the share.
 *  - `server`: Dreamshift network only, any other page of the server: only the desktop app or a browser on the server's
 *    network opens it.
 *  - `web`: any other link; it opens as before. */
export type NetLink =
  | { kind: 'share'; id: string; path: string }
  | { kind: 'local-browser'; path: string }
  | { kind: 'port'; port: number; path: string }
  | { kind: 'server'; path: string }
  | { kind: 'web' };

/** `mesh`: the device is paired over the Dreamshift network (then every `*.ts.net` page counts as the server's: it can
 *  reach no other). `hosts`: the server's own host names as the device knows them (no port). */
export type NetCtx = { mesh: boolean; hosts: string[] };

const WEB: NetLink = { kind: 'web' };

/** The page part of a link: path (with a leading `/`), query and fragment. */
const pageOf = (path: string, search = '', hash = '') => `${path.startsWith('/') ? path : `/${path}`}${search}${hash}`;

/** `/s/<id>` or `/s/<id>/rest` → the share, else null. */
function sharePathOf(path: string, search: string, hash: string): NetLink | null {
  const m = /^\/s\/([^/]+)(\/.*)?$/.exec(path);
  if (!m || !SHARE_ID.test(m[1])) return null;
  return { kind: 'share', id: m[1], path: pageOf(m[2] ?? '/', search, hash) };
}

export function routeLink(raw: string, ctx: NetCtx): NetLink {
  // dreamshift:// is the same link as its taskdesk:// form (deeplink.ts).
  const s = canonicalLink(String(raw ?? '').trim());
  if (!s) return WEB;
  // The app's deep link. `taskdesk://share?id=…` (no id in the path) is the iPhone share extension's: not ours.
  const deep = /^taskdesk:\/\/(netshare|share)\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/i.exec(s);
  if (deep) {
    const id = deep[2].toLowerCase();
    return SHARE_ID.test(id) ? { kind: 'share', id, path: pageOf(deep[3] ?? '/', deep[4] ?? '', deep[5] ?? '') } : WEB;
  }
  // A path on the server (as an agent's tool keeps it).
  if (s.startsWith('/') && !s.startsWith('//')) {
    const m = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(s);
    const path = m?.[1] ?? s;
    const share = sharePathOf(path, m?.[2] ?? '', m?.[3] ?? '');
    if (share) return share;
    if (path.startsWith('/local-browser/') || path.startsWith('/preview/')) return { kind: 'local-browser', path: pageOf(path, m?.[2] ?? '', m?.[3] ?? '') };
    return WEB;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return WEB;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return WEB;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  // A share's own origin: `<id>.share.localhost` (the desktop app's proxy) or `<id>.share.<the server's mesh name>`.
  const own = /^([a-f0-9]{12,32})\.share\.[a-z0-9.-]+$/.exec(host);
  if (own) return { kind: 'share', id: own[1], path: pageOf(u.pathname, u.search, u.hash) };
  const known = ctx.hosts.map((h) => h.trim().toLowerCase().replace(/\.$/, '').replace(/:\d+$/, '')).filter(Boolean);
  const isServer = known.includes(host) || (ctx.mesh && host.endsWith('.ts.net'));
  if (!isServer) return WEB;
  const share = sharePathOf(u.pathname, u.search, u.hash);
  if (share) return share;
  if (u.pathname.startsWith('/local-browser/') || u.pathname.startsWith('/preview/')) return { kind: 'local-browser', path: pageOf(u.pathname, u.search, u.hash) };
  if (!ctx.mesh) return WEB;
  const port = u.port ? Number(u.port) : 0;
  if (port && port !== 443 && port !== 80) return { kind: 'port', port, path: pageOf(u.pathname, u.search, u.hash) };
  return { kind: 'server', path: pageOf(u.pathname, u.search, u.hash) };
}

/** The only app link the chat's Markdown keeps (md.tsx; DOMPurify drops other `taskdesk:` addresses): a share link,
 *  with an optional page path. */
export const SHARE_HREF = /^(?:taskdesk|dreamshift):\/\/(?:netshare|share)\/[a-f0-9]{12,32}([/?#][^\s"'<>]*)?$/; // either name and link form (deeplink.ts)

/** The canonical share link (server/meshshare.ts `shareDeepLink`): opens in every app. */
export const shareLink = (id: string) => `${LINK_SCHEME}://netshare/${id}`;

/**
 * Where this web page (the desktop app or a browser) opens a share: the desktop app on the Dreamshift network talks to
 * its proxy on 127.0.0.1, which gives each share its own origin (`<id>.share.localhost:<port>`); everywhere else the
 * server's `/s/<id>/` on this page's own origin, which sends it on to the share's own origin or
 * serves it in a sandbox (index.ts).
 */
export function shareUrlHere(id: string, path: string, origin: string): string {
  const u = new URL(origin);
  const p = path.startsWith('/') ? path : `/${path}`;
  if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', 'taskdesk.localhost', 'dreamshift.localhost'].includes(u.hostname)) return `http://${id}.share.localhost${u.port ? `:${u.port}` : ''}${p}`;
  return `${u.origin}/s/${id}${p}`;
}

/** A link as this web page opens it in the local browser: a share link (any form) becomes its address here; anything else
 *  stays as it is. */
export function previewUrlHere(url: string, origin: string): string {
  const r = routeLink(url, { mesh: false, hosts: [safeHost(origin)] });
  return r.kind === 'share' ? shareUrlHere(r.id, r.path, origin) : url;
}

function safeHost(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return '';
  }
}
