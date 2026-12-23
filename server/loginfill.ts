// Types a login into a tab over CDP (website logins, sitelogins.ts): of the server browser through Dreamshift's own mux client,
// or of the person's own Chrome through the extension bridge (chromebridge.ts bridgeFill). It
// attaches to the tab, makes an isolated world in its main frame (the page's scripts cannot see it or its source)
// and calls one function there with the values as an argument. That function checks the page's own address again
// (exactly the host the server checked: a navigation since the server's check gets nothing), fills the fields with
// input/change events (React, Vue and plain forms all see them) and, if asked, submits the form. It returns only
// which kinds of fields it filled, never a value. No Runtime.enable on the page (bot checks see it).
import { randomBytes } from 'node:crypto';
import { getDomain } from 'tldts';
import type { CdpCaller } from './cdpmux.ts';
import { hostMatch, idpOf } from './sitelogins.ts';

export type FillValues = { username?: string; password?: string; otp?: string };
/** `tabHost`: the exact host the server checked (`fillAllowed`); the page then fills only on that host. Without it the
 *  page uses the item's hosts (the same host or a subdomain of one). */
/** `sites`: the registrable domains the form may send to besides `tabHost` and `hosts` (sitelogins.ts `siteOf`, made
 *  on the server: the page has no Public Suffix List). */
/** `frameHost`: set by `fillTarget` per frame from the frame tree, never by a caller: the frame's exact host when it
 *  may get the login (`sameSiteFrame`: https and the same registrable domain as `tabHost`, and a host of the item,
 *  `hostMatch`); the page uses it only in a child frame under an https top page on `tabHost`. */
/** `tabSite`: set by `fillTarget` too: the registrable domain of `tabHost` (the page has no Public Suffix List); every
 *  frame between the child frame and the top page must be https on it. */
export type FillRequest = FillValues & { hosts: string[]; tabHost?: string; sites?: string[]; frameHost?: string; tabSite?: string; submit: boolean };
/** `notSent`: the fields were filled but the form was not sent, because it sends to this address (another site, or
 *  not https). `frame`: the answer of a child frame. `blocked`: no frame filled, and a frame of this host has login
 *  fields but may not get this item (fillTab). */
export type FillResult = { ok: boolean; host: string; filled: ('username' | 'password' | 'otp')[]; fields: { username: boolean; password: boolean; otp: boolean }; submitted: boolean; error?: 'host' | 'nofields'; notSent?: string; frame?: boolean; blocked?: string };

/** Runs in the page's isolated world. Exported for the tests (they run it on a fake document). */
export const FILL_FN = `function (req) {
  const norm = (h) => String(h || '').toLowerCase().replace(/\\.$/, '').replace(/^www\\./, '');
  const host = norm(location.hostname);
  const raw = String(location.hostname || '').toLowerCase().replace(/\\.$/, '');
  const local = /^(localhost|\\d+\\.\\d+\\.\\d+\\.\\d+)$|:|\\.localhost$/.test(raw);
  const itemHost = (r) => req.hosts.some((h) => {
    const i = String(h || '').toLowerCase().replace(/\\.$/, '');
    return i && (i === r || norm(i) === norm(r) || (!i.startsWith('www.') && r.endsWith('.' + i)));
  });
  const tabRaw = req.tabHost ? String(req.tabHost).toLowerCase().replace(/\\.$/, '') : '';
  // A child frame (not the tab's page itself). No window (the tests' fake page): the top frame.
  let child = false;
  try { child = typeof window !== 'undefined' && window.top !== window; } catch (e) { child = true; }
  // A sign-in widget the site embeds from another host of its own site (idmsa.apple.com on appstoreconnect.apple.com):
  // only a child frame on the exact frameHost the server allowed for this frame (sameSiteFrame), and only while the
  // tab's top page is still https on tabHost.
  // The top origin's scheme and host, like the server's check (fillAllowed): an origin carries a port only when it is
  // not 443.
  const anc = location.ancestorOrigins ? [...location.ancestorOrigins] : [];
  let topOk = false;
  try { const t = new URL(anc[anc.length - 1]); topOk = t.protocol === 'https:' && t.hostname.toLowerCase().replace(/\\.$/, '') === tabRaw; } catch (e) { topOk = false; }
  // Every frame between this one and the top too (like card_fill): https on the tab's registrable domain, which the
  // server computed (tabSite), so the tab's own widget nested in a third-party frame gets nothing.
  const site = String(req.tabSite || '').toLowerCase();
  const allOnSite = !!site && anc.length > 0 && anc.every((a) => {
    try { const u = new URL(a); const h = u.hostname.toLowerCase().replace(/\\.$/, ''); return u.protocol === 'https:' && (h === site || h.endsWith('.' + site)); } catch (e) { return false; }
  });
  const frameOk = child && !!tabRaw && !!req.frameHost && String(req.frameHost).toLowerCase() === raw && topOk && allOnSite;
  // The checked host itself counts only for the tab's page: a child frame on tabHost passes the frame checks above like
  // any other frame of the site (never under a third-party frame, never under another top page).
  const okHost = !local && (frameOk || (!child && (tabRaw ? raw === tabRaw : itemHost(raw))));
  const okProto = location.protocol === 'https:';
  const out = { ok: false, host, filled: [], fields: { username: false, password: false, otp: false }, submitted: false };
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !e.disabled && !e.readOnly; };
  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const text = (e) => [e.name, e.id, e.getAttribute('aria-label'), e.placeholder, e.getAttribute('autocomplete'), ...[...(e.labels || [])].map((l) => l.textContent)].join(' ');
  // Also TANs (smsTAN, mTAN, pushTAN: banks, TK) and the German words for a code.
  const otpRe = /one-time|otp|totp|2fa|mfa|two.?factor|verification.?code|security.?code|auth.*code|passcode|^code$|(^|[^a-z])(sms|m|push|i|chip|photo)?tan([^a-z]|$)|best(ä|ae|a)tigungs.?code|sicherheits.?code|einmal.?(code|kennwort|passwort)|freischalt.?code|pr(ü|ue|u)f.?code|(^|[^a-z])enter.{0,20}code|\\d.?digit.?code|code.?eingeben/i;
  // Codes that are no one-time code ("Enter promo code", "Postal code").
  const notOtpRe = /promo|coupon|voucher|gift.?(card|code)|referral|discount|postal|zip|post.?code|(country|area|calling|sort|invit\\w*|activation|customer|cost.?cent\\w*).?code|captcha|image|gutschein|rabatt|postleitzahl|plz/i;
  const isOtp = (e) => e.autocomplete === 'one-time-code' || (['text', 'tel', 'number', ''].includes(e.type) && otpRe.test(text(e)) && !notOtpRe.test(text(e)));
  const userRe = /user|e-?mail|login|account|identifier|benutzer|anmelde/i;
  const isUser = (e) => ['email', 'text', 'tel', ''].includes(e.type) && !isOtp(e) && (e.autocomplete === 'username' || e.autocomplete === 'email' || e.type === 'email' || userRe.test(text(e)));
  const pws = inputs.filter((e) => e.type === 'password' && e.autocomplete !== 'new-password');
  const users = inputs.filter(isUser);
  const otps = inputs.filter(isOtp);
  out.fields = { username: users.length > 0, password: pws.length > 0, otp: otps.length > 0 };
  // Not this item's place: nothing is typed. A child frame says whether it has fields (never a value), so the agent
  // hears that the form sits in a frame of another host instead of "open the sign-in form".
  if (!okHost || !okProto) return Object.assign(out, { error: 'host' }, child ? { frame: true } : {});
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const put = (e, v) => {
    e.focus();
    setter.call(e, v);
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  };
  let last = null;
  if (pws.length && req.password) {
    const pw = pws[0];
    // The username field that belongs to it: in its form, else the last one before it on the page.
    const before = users.filter((u) => u.compareDocumentPosition(pw) & 4);
    const user = (pw.form && users.find((u) => u.form === pw.form)) || before[before.length - 1];
    if (user && req.username && user.value !== req.username) { put(user, req.username); out.filled.push('username'); }
    put(pw, req.password); out.filled.push('password');
    last = pw;
  } else if (otps.length && req.otp) {
    // One field, or one box per digit.
    let boxes = otps.filter((e) => e.maxLength === 1);
    // Often only the first box says it is a code ("Digit 2" does not): then the one-character boxes right after it.
    if (boxes.length < req.otp.length && otps[0].maxLength === 1) {
      const after = inputs.slice(inputs.indexOf(otps[0]));
      const end = after.findIndex((e) => e.maxLength !== 1 || e.form !== otps[0].form || !['text', 'tel', 'number', ''].includes(e.type));
      boxes = end < 0 ? after : after.slice(0, end);
    }
    if (boxes.length >= req.otp.length) boxes.slice(0, req.otp.length).forEach((e, i) => put(e, req.otp[i]));
    else put(otps[0], req.otp);
    out.filled.push('otp');
    last = otps[0];
  } else if (users.length && req.username && !pws.length) {
    // A first step that asks only for the username (Google, Microsoft, …).
    put(users[0], req.username); out.filled.push('username');
    last = users[0];
  }
  if (!last) return Object.assign(out, { error: 'nofields' });
  out.ok = true;
  if (req.submit) {
    const form = last.form;
    const btn = (form || document).querySelector('button[type=submit], input[type=submit]') || (form ? form.querySelector('button:not([type=button])') : null);
    // Where the form sends the values: the button's formaction, else the form's action (attributes, so an input named
    // "action" cannot hide it), else this page. Only https and the same site as the tab (the tab's host, the item's
    // hosts, or the same registrable domain); else the fields stay filled and nothing is sent.
    const owner = btn && vis(btn) ? btn.form : form;
    const target = (btn && vis(btn) && btn.getAttribute('formaction')) || (owner && owner.getAttribute('action')) || '';
    let dest = null;
    try { dest = new URL(target || location.href, document.baseURI); } catch (e) { dest = null; }
    const dh = dest ? String(dest.hostname || '').toLowerCase().replace(/\\.$/, '') : '';
    const sameSite = (h) => !!h && (h === raw || itemHost(h) || (req.sites || []).some((s) => { const x = String(s || '').toLowerCase(); return x && (h === x || h.endsWith('.' + x)); }));
    if (!dest || dest.protocol !== 'https:' || !sameSite(dh)) { out.notSent = dest ? dest.protocol + '//' + dh : String(target).slice(0, 80); return out; }
    if (btn && vis(btn)) { btn.click(); out.submitted = true; }
    else if (form && form.requestSubmit) { form.requestSubmit(); out.submitted = true; }
    else { last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })); out.submitted = true; }
  }
  return out;
}`;

type FrameTree = { frame: { id: string; url?: string }; childFrames?: FrameTree[] };

/** The host of a child frame that has login fields but was refused for this item, else undefined. */
const blockedHost = (r: FillResult | null): string | undefined =>
  r && r.error === 'host' && r.frame && (r.fields.username || r.fields.password || r.fields.otp) ? r.host : undefined;
const NONE: FillResult = { ok: false, host: '', filled: [], fields: { username: false, password: false, otp: false }, submitted: false, error: 'nofields' };

/** The registrable domain by the Public Suffix List, private suffixes included (vercel.app, github.io, pages.dev,
 *  s3.amazonaws.com are suffixes, so each tenant is its own site); null when there is none (a suffix itself,
 *  localhost, an IP address). */
export function registrable(host: string): string | null {
  return getDomain(host.toLowerCase().replace(/\.$/, ''), { allowPrivateDomains: true }) || null;
}

/** A child frame of a tab on `tabHost` may get the login when it is on https and on the same registrable domain as
 *  `tabHost` (Apple's idmsa.apple.com sign-in widget in appstoreconnect.apple.com: both apple.com). Never across a
 *  public suffix (alice.github.io and bob.github.io are two sites), never a lookalike (apple.com.evil.io). Returns the
 *  frame's exact host, which the page checks again (FILL_FN), else undefined. Pure, tested. */
export function sameSiteFrame(frameUrl: string | undefined, tabHost: string | undefined): string | undefined {
  if (!frameUrl || !tabHost) return undefined;
  let u: URL;
  try {
    u = new URL(frameUrl);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:') return undefined;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const site = registrable(host);
  return site && site === registrable(tabHost) ? host : undefined;
}

/** The frames of the tab, main frame first, then its child frames breadth-first (a code field in a dialog's iframe,
 *  e.g. TK's smsTAN). Each frame checks its own address in FILL_FN, so a frame of another site fills nothing. */
export function framesOf(tree: FrameTree): { id: string; url?: string }[] {
  const out: { id: string; url?: string }[] = [];
  const queue = [tree];
  while (queue.length && out.length < 20) {
    const t = queue.shift()!;
    out.push({ id: t.frame.id, url: t.frame.url });
    queue.push(...(t.childFrames ?? []));
  }
  return out;
}

type TargetInfo = { targetId: string; type: string; parentId?: string };

/** The tab's out-of-process iframes (Chrome gives some origins their own process, e.g. payments.google.com in a
 *  dialog on chrome.google.com): they are targets of their own, missing from the tab's frame tree. Children of
 *  children too, breadth-first, at most 10. */
export function childFrameTargets(targets: TargetInfo[], targetId: string): string[] {
  const out: string[] = [];
  const parents = [targetId];
  while (parents.length && out.length < 10) {
    const p = parents.shift()!;
    for (const t of targets) {
      if (t.type !== 'iframe' || t.parentId !== p || out.includes(t.targetId) || out.length >= 10) continue;
      out.push(t.targetId);
      parents.push(t.targetId);
    }
  }
  return out;
}

/** One target (the tab, or one of its out-of-process iframes): per frame an isolated world and one call, until one
 *  frame filled. */
async function fillTarget(cdp: CdpCaller, targetId: string, req: FillRequest): Promise<FillResult | null> {
  const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  try {
    const tree = await cdp.call<{ frameTree: FrameTree }>('Page.getFrameTree', {}, sessionId);
    let first: FillResult | null = null;
    let blocked: string | undefined;
    for (const { id: frameId, url } of framesOf(tree.frameTree)) {
      // Set here for each frame, so a caller's own value never counts. A frame of the tab's site gets the login only when
      // its host also fits the item (the rule a top page passes): on a provider's sign-in tab (appleid.apple.com with an
      // icloud.com login) another apple.com frame gets nothing, but the provider's own sign-in frame (idmsa.apple.com,
      // a fixed host of the same provider, idpOf) gets it as the top page would.
      const same = sameSiteFrame(url, req.tabHost);
      const idp = same && req.tabHost ? idpOf(req.tabHost) : null;
      const fits = !!same && (req.hosts.some((h) => hostMatch(h, same) > 0) || (!!idp && idpOf(same) === idp));
      const frameHost = fits ? same : undefined;
      const frameReq: FillRequest = { ...req, frameHost, tabSite: req.tabHost ? (registrable(req.tabHost) ?? undefined) : undefined };
      let r: FillResult;
      try {
        const { executionContextId } = await cdp.call<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId, worldName: `w${randomBytes(6).toString('hex')}`, grantUniveralAccess: false }, sessionId);
        const out = await cdp.call<{ result: { value?: FillResult }; exceptionDetails?: unknown }>(
          'Runtime.callFunctionOn',
          { functionDeclaration: FILL_FN, executionContextId, arguments: [{ value: frameReq }], returnByValue: true, userGesture: true },
          sessionId,
        );
        // Never pass on exception details: they could quote the argument.
        r = out.exceptionDetails || !out.result?.value ? NONE : out.result.value;
      } catch {
        // A frame of another process has no world here: it is reached as its own target (fillTab).
        continue;
      }
      if (r.ok) return r;
      first ??= r;
      blocked ??= blockedHost(r);
    }
    return first && blocked ? { ...first, blocked } : first;
  } finally {
    await cdp.call('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}

/** Fills the tab: its own frames first (main frame first), then its out-of-process iframes, until one filled. Each
 *  frame checks its own address in FILL_FN, so a frame of another site fills nothing. */
export async function fillTab(cdp: CdpCaller, targetId: string, req: FillRequest): Promise<FillResult> {
  const main = await fillTarget(cdp, targetId, req);
  // The page moved to another host since the server's check: nothing is typed, also not in its frames.
  if (main?.ok || main?.error === 'host') return main!;
  let children: string[] = [];
  try {
    const { targetInfos } = await cdp.call<{ targetInfos: TargetInfo[] }>('Target.getTargets', {});
    children = childFrameTargets(targetInfos ?? [], targetId);
  } catch {
    // No list: the tab's own frames answered.
  }
  let blocked = main?.blocked;
  for (const child of children) {
    let r: FillResult | null = null;
    try {
      r = await fillTarget(cdp, child, req);
    } catch {
      // The frame went away meanwhile.
      continue;
    }
    if (r?.ok) return r;
    blocked ??= r?.blocked ?? blockedHost(r);
  }
  // The main frame's answer counts when no frame fills (its host, or "no fields"), with a refused frame if any.
  const out = main ?? NONE;
  return blocked ? { ...out, blocked } : out;
}

/** Which tab a login fill goes to: the one asked for (`want`), else of the server browser's and the computer's the one
 *  the task's agent used last (`at`); a tab without a time loses against one with. Pure, tested. */
export function pickTab<T extends { at?: number }>(server: T | null, computer: T | null, want?: 'server' | 'computer'): T | null {
  if (want === 'server') return server;
  if (want === 'computer') return computer;
  if (server && computer) return (computer.at ?? 0) > (server.at ?? 0) ? computer : server;
  return server ?? computer;
}
