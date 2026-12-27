// Server mode: a link the person clicks for a task that runs on the server opens where they choose: the server
// browser (the live view: the server's sign-ins, the page the agent sees), the browser on this device or (desktop
// app) the preview next to the chat. Without a remembered choice (`linkChoice`, Settings › App › Open links in) a
// click asks; ⌥-click always asks; ⌘, Ctrl, ⇧ or the middle button open it on this device. Tasks on the person's
// computer keep opening links here.
import type { Task } from './api.ts';
import { LOCAL_RE } from './panellinks.ts';

/** A page of Dreamshift itself (`#/settings/voice`, `#/todos`, …): opens here in the app, never in a new window (where the
 *  desktop app hands it to the system browser on 127.0.0.1 and nothing opens). Link chips and Markdown links alike. */
export const appPage = (href: string | null | undefined): boolean => !!href && href.startsWith('#/');

/** Schemes an agent-supplied link may use. Rejects `javascript:`, `vbscript:`, `data:`, `blob:`, `file:`, etc. */
const SAFE_SCHEMES = new Set(['https:', 'http:', 'mailto:', 'taskdesk:', 'dreamshift:']); // the app's links under both names (deeplink.ts)
const CTRL_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validates an agent-supplied URL before it is stored, rendered as `<a href>`, or passed to `window.open`.
 * Allows `https:`, `http:`, `mailto:`, `taskdesk:` (and `dreamshift:`), internal `#/...` app routes, and Dreamshift's own `/local-browser/...` (and legacy `/preview/...`) and
 * `/s/...` paths; returns null for everything else (including `javascript:`, `vbscript:`, `data:`, control characters).
 */
export function safeHref(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || CTRL_RE.test(s)) return null;
  if (s.startsWith('#/') || s.startsWith('/local-browser/') || s.startsWith('/preview/') || s.startsWith('/s/')) return s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  return SAFE_SCHEMES.has(u.protocol) ? s : null;
}

/** Opens an external URL in a new tab only when it passes `safeHref` (and is not an internal `#/` route). */
export function openExternal(url: string | null | undefined, features = 'noopener,noreferrer'): Window | null {
  const safe = safeHref(url);
  if (!safe || appPage(safe)) return null;
  return window.open(safe, '_blank', features);
}

/** The place id of the person's Mac in server mode (server/macplace.ts). */
const MAC_PLACE = 'my-mac';

/** Whether this task's links open in the server browser. */
export function linksInServerBrowser(server: boolean, task: Task | null | undefined, mine: boolean): boolean {
  return server && !!task && mine && task.place !== MAC_PLACE;
}

/** A web address that belongs in the server browser: http(s), not Dreamshift's own pages and files. */
export function serverBrowserUrl(href: string | null | undefined, origin: string): string | null {
  if (!href) return null;
  let u: URL;
  try {
    u = new URL(href, origin);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.origin === origin) return null;
  return u.href;
}

/** A plain left click: a modified one opens on this device as before. */
export const plainClick = (e: Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>) =>
  e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

/**
 * The pages the desktop app's preview next to the chat may load: claude.ai, pages on this computer (localhost,
 * 127.0.0.1), an old chat's *.ts.net page and the Dreamshift network's share links on the app's own proxy
 * (`http://<id>.share.localhost:<port>`, server/meshshare.ts). The same rule as WEBVIEW_OK in electron/main.cjs, which
 * blocks every other page.
 */
export const PREVIEW_OK =
  /^(https:\/\/((?:[\w-]+\.)*claude\.ai|(?:[\w-]+\.)*claude\.site|[\w-]+\.[\w-]+\.ts\.net)(:\d+)?|https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?|http:\/\/[a-f0-9]{12,32}\.share\.localhost(:\d+)?)(\/|$)/;

/** Whether a task's localhost is the person's Mac: a task on the Mac (server mode: the place \`my-mac\`, Mac mode: this Mac). */
export function localhostIsMac(server: boolean, task: Pick<Task, 'place'> | null | undefined): boolean {
  if (!task) return false;
  return server ? task.place === MAC_PLACE : !task.place || task.place === 'mac';
}

/** A link a click opens in the local browser next to the chat: a claude.ai page (or an old chat's *.ts.net one), a share link of the Dreamshift
 *  network, or localhost when it is the computer's. */
export function previewable(url: string, macLocalhost: boolean): boolean {
  return PREVIEW_OK.test(url) && (macLocalhost || !LOCAL_RE.test(url));
}

/** Asks App to open a link in the local browser (Mac app, a previewable page); false when App did not take it. */
export const PREVIEW_LINK = 'taskdesk:preview-link';
export function previewLink(l: { label: string; url: string }): boolean {
  return !window.dispatchEvent(new CustomEvent(PREVIEW_LINK, { detail: l, cancelable: true }));
}

/** Opens a link the way a click would (the number keys, the link picker): App routes it. */
export const LINK_EVENT = 'taskdesk:link';
export function openLink(url: string) {
  const safe = safeHref(url);
  if (safe) window.dispatchEvent(new CustomEvent(LINK_EVENT, { detail: safe }));
}

/** Server mode: where a link chip opens. The person picks it in a small popup, once, for the session or for good:
 *  the server browser, a new tab on this device, or (desktop app) the preview next to the chat of the open task. */
export type LinkHow = 'server' | 'here' | 'app';
export type LinkRemember = 'once' | 'session' | 'forever';
const CHOICE_KEY = 'taskdesk:link-choice';
export const isHow = (v: string | null): v is LinkHow => v === 'server' || v === 'here' || v === 'app';

/** Asks App to open a link in the local browser of the open task (the "Local browser (integrated)" choice); false when App did not take it
 *  (no open task). */
export const APP_LINK = 'taskdesk:app-link';
function appLink(url: string): boolean {
  return !window.dispatchEvent(new CustomEvent(APP_LINK, { detail: url, cancelable: true }));
}

/** The remembered choice: this session first, then the one kept for good. */
export function linkChoice(): LinkHow | null {
  try {
    const s = sessionStorage.getItem(CHOICE_KEY);
    if (isHow(s)) return s;
    const l = localStorage.getItem(CHOICE_KEY);
    return isHow(l) ? l : null;
  } catch {
    return null;
  }
}

export function rememberLinkChoice(how: LinkHow, remember: LinkRemember) {
  try {
    if (remember === 'session') sessionStorage.setItem(CHOICE_KEY, how);
    if (remember === 'forever') {
      localStorage.setItem(CHOICE_KEY, how);
      sessionStorage.removeItem(CHOICE_KEY);
    }
  } catch {
    // storage off: the popup simply asks again
  }
}

export function forgetLinkChoice() {
  try {
    sessionStorage.removeItem(CHOICE_KEY);
    localStorage.removeItem(CHOICE_KEY);
  } catch {
    // nothing kept
  }
}

/** Opens a link where the person chose: the server browser (live view), the preview next to the chat (an open task) or a new tab on this device (also when the preview cannot take it). */
export function openLinkAs(url: string, how: LinkHow) {
  const safe = safeHref(url);
  if (!safe) return;
  if (how === 'server') window.dispatchEvent(new CustomEvent('taskdesk:browser', { detail: safe }));
  else if (how === 'app' && appLink(safe)) return;
  else openExternal(safe, 'noreferrer');
}

/** ⌘← back, ⌘→ forward, ⌘↑ the page the agent opened (outside text fields; ⌘[ / ⌘] are Back and Forward between tasks;
 *  inside the page itself Electron's main still takes ⌘[ / ⌘] like a browser). */
export function previewNavKey(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>): 'back' | 'forward' | 'start' | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return null;
  if (e.key === 'ArrowLeft') return 'back';
  if (e.key === 'ArrowRight') return 'forward';
  if (e.key === 'ArrowUp') return 'start';
  return null;
}
