// Dev servers (server/devservers.ts, docs/devservers.md): which configured dev server a preview page belongs to, so the
// pane can start or restart it in one click. Pure, tested in devservers.test.ts.

import { PREVIEW_OK } from "./links.ts";
import { clipDots } from "../shared/text/clip.ts";
import { previewUrlHere, routeLink } from "./netlinks.ts";

export type DevServer = { name: string; port: number | null; url: string | null; running: boolean; startedAt: number | null; configured: boolean };
export type DevServerList = { root: string | null; servers: DevServer[]; errors: string[] };
export type DevServerStart = { ok: boolean; name: string; url: string | null; port: number | null; error?: string; log?: string };

const portOf = (u: URL) => (u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80);
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

/** The dev server a preview address belongs to: the same address (origin), else the same port on this server's own name
 *  or a local address. Only configured ones (a server whose config is gone cannot be started again). */
export function devServerFor(pageUrl: string, servers: DevServer[]): DevServer | null {
  // A dev server on the Dreamshift network shows through its share link (server/devservers.ts): the same share id, in
  // any of its forms (the deep link, `/s/<id>/`, `<id>.share.localhost`), is the same server.
  let host = '';
  try {
    host = new URL(pageUrl).hostname;
  } catch {
    // a path or a deep link
  }
  const shared = routeLink(pageUrl, { mesh: false, hosts: host ? [host] : [] });
  if (shared.kind === 'share') {
    for (const s of servers) {
      if (!s.configured || !s.url) continue;
      const r = routeLink(s.url, { mesh: false, hosts: [] });
      if (r.kind === 'share' && r.id === shared.id) return s;
    }
  }
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return null;
  }
  if (page.protocol !== 'http:' && page.protocol !== 'https:') return null;
  const mine = servers.filter((s) => s.configured);
  for (const s of mine) {
    if (!s.url) continue;
    try {
      if (new URL(s.url).origin === page.origin) return s;
    } catch {
      // a bad url in the config: only the port can match
    }
  }
  const port = portOf(page);
  const byPort = mine.filter((s) => s.port === port);
  if (byPort.length !== 1) return null;
  const s = byPort[0];
  if (LOCAL.has(page.hostname)) return s;
  try {
    return s.url && new URL(s.url).hostname === page.hostname ? s : null;
  } catch {
    return null;
  }
}

/** The last lines of a log for the pane (at most `n`, empty lines at the end dropped). */
export function logTail(log: string | undefined, n = 12): string {
  const lines = (log ?? '').replace(/\s+$/, '').split('\n');
  return lines.slice(-n).join('\n');
}

/** Where the preview should navigate after `devServerStart` / `devServerRestart`: null to keep reloading the current
 *  address, or the new client-side URL when the server moved to a different port or share link (e.g. `autoPort`). */
export function devStartTarget(returnedUrl: string | null | undefined, currentUrl: string, origin: string): string | null {
  if (!returnedUrl) return null;
  const resolved = previewUrlHere(returnedUrl, origin);
  if (!resolved || resolved === currentUrl || !PREVIEW_OK.test(resolved)) return null;
  try {
    return new URL(resolved).origin !== new URL(currentUrl).origin ? resolved : null;
  } catch {
    return null;
  }
}

/** Extracts a short plain-text upstream error message from a 502/503/504 response body (e.g. `server/meshshare.ts`
 *  `shareUpstreamError`). Ignores HTML pages and empty/oversized bodies. */
export function shareErrorDetail(body: string | null | undefined): string {
  const text = (body ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 500 || /^<!doctype\b|^<html\b/i.test(text)) return '';
  // clip, not slice: the cut never leaves half an emoji before the "…".
  return clipDots(text, 240);
}

/** Whether a plain-text proxy error explicitly says nothing is listening on the target port. */
export function isNotListeningDetail(detail: string): boolean {
  return /^Nothing is listening on port \d+\.?$/i.test(detail.trim());
}

/** The message "Ask the agent to fix it" sends to the chat when a dev server failed to start or answer. */
export function devFixAsk(p: { name: string; url: string; error: string; log: string; running?: boolean }): string {
  const log = p.log.trim() ? `\n\nIts last log lines:\n\`\`\`\n${p.log.trim()}\n\`\`\`` : '';
  if (p.running) {
    return `The dev server "${p.name}" (${p.url}) is running, but the page did not load: ${p.error}${log}\n\nPlease fix it, restart it if needed and open it in the local browser.`;
  }
  return `The dev server "${p.name}" (${p.url}) did not start: ${p.error}${log}\n\nPlease fix it, start it again and open it in the local browser.`;
}
