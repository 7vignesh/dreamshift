// Website logins from 1Password (server/sitelogins.ts, docs/logins.md): the person's vaults and the setup.
//   GET  /api/site-logins          { available, minutes, key: { publicKey, signature, code } | null, vaults: [...] }
//                                  (names, tiers and counts; never a token)
//   POST /api/site-logins/vault    { name, account, tier: "free", token, index? } | { name, account, tier: "request",
//                                  sealed, index? }: the setup on the Mac (scripts/logins-setup.ts). A free token is
//                                  checked (it must read the vault) and stored service-only; an on-request token
//                                  only arrives sealed to the person's iPhone key.
//   POST /api/site-logins/remove   { slug }
//   POST /api/site-logins/index    { name, index?, cards? }: a new item list without a new token (logins-setup.ts
//                                  --reindex; titles, URLs, the cards' last 4 digits and expiry, nothing secret)
//   POST /api/site-logins/mac/remove   takes the Mac out (approvals stay on the iPhone)
//   POST /api/site-logins/computer { replace? }: sets up this computer as a device of its own (its logins key, made
//                                  there in the Secure Enclave; computerkey.ts)
//   POST /api/site-logins/computer/share: linking, gives the linked phone this computer's vaults (Touch ID there)
//   POST /api/site-logins/ask-mac  { id }: shows an open request in the Mac's Touch ID dialog (again)
//   POST /api/site-logins/ask-phone { id }: sends the iPhone a push that opens its approval (Face ID); also for
//                                  protected-account and SMS-code requests
// The two POSTs are the person's own: never an agent (the `api` tool, a task's via), never "nobody".
import { encodeToken, isManagerId } from '../pwmanagers.ts';
import type http from 'node:http';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { personOf } from '../requestperson.ts';
import { isMultiplayer } from '../people.ts';
import { isServer } from '../mode.ts';
import { checkFreeToken, computerByKey, denyLogin, getLoginGrant, RETRY_MS, retryLogin, setIndex, setPhoneToken, loginGrantsOf, onLoginGrantChange, overview, putVault, removeMacKey, removeVault } from '../sitelogins.ts';
import { isOwnVault } from '../pwstore.ts';
import { slugOf } from '../sitelogins.ts';
import { askOnMac, dismissAllOnMac, macCanAsk } from '../loginsonmac.ts';
import { setUpComputer, shareToPhone } from '../computerkey.ts';
import { askItemsOnMac, forgetOnMac, macCanAnswer, macNoteOf, onMacNote, syncItemVaultsNow } from '../itemsonmac.ts';
import { accountLabel, allAccountsOf, deny as denyVault, getGrant as getVaultGrant, grantOfLogin, grantsOf as vaultGrantsOf, onGrantChange as onVaultGrantChange, retry as retryVault } from '../vault.ts';
import { denyMacGrant, getMacGrant, macGrantCanAsk, macGrantsOf, macScopeText, onMacGrantChange, reaskMacGrant } from '../macguard.ts';
import { denySms, getSms, onSmsChange, smsView } from '../smscode.ts';
import { approvalBody, notifyVault } from '../push.ts';
import { broadcast } from '../store.ts';

/** The person's open requests, for the app's card (no sealed box, no token). `onMac`: the Mac's Touch ID dialog can
 *  approve it (the card's "Approve with Touch ID" shows it there); every request can be approved on the iPhone. */
const openRequests = (p: string) =>
  loginGrantsOf(p)
    .filter((g) => g.state === 'pending')
    .map((g) => ({ id: g.id, taskId: g.taskId, taskTitle: g.taskTitle, reason: g.reason, sites: g.sites, items: g.kind === 'change' ? (g.lines ?? []).slice(0, 4) : g.items.map((i) => (i.id || g.kind === 'secret' ? i.title : `Any login for ${i.host}`)), createdAt: g.createdAt, onMac: macCanAnswer(g) || (g.kind !== 'change' && macCanAsk(g)), ...(macNoteOf(g.id) ? { macError: macNoteOf(g.id) } : {}), ...(g.kind === 'card' ? { kind: 'card', ...(g.amount ? { amount: g.amount } : {}) } : g.kind === 'change' ? { kind: 'change' } : {}) }));
/** Open Computer guard requests (macguard.ts), shown on the chat's and global approval card alongside logins. */
const macGuards = (p: string) =>
  macGrantsOf(p || null)
    .filter((g) => g.state === 'pending')
    .map((g) => ({ id: g.id, kind: 'mac' as const, taskId: g.taskId, taskTitle: g.taskTitle, reason: g.reason, what: macScopeText(g.scopes), createdAt: g.createdAt, onMac: macGrantCanAsk(p || null, g) }));
/** Recently failed approvals that can be tried again from the web card (same window as retryLogin / vault.retry). */
const failedApprovals = (p: string, now = Date.now()) => {
  const logins = loginGrantsOf(p);
  const vaults = vaultGrantsOf(p);
  // Connector access the chat has asked for again since, by the person's tap or by itself (newest first).
  const again = vaults.filter((g, i) => vaults.slice(0, i).some((x) => x.taskId === g.taskId && x.account === g.account && x.mode === g.mode));
  const retriedVault = new Set(again.map((x) => x.id));
  const retriedLogin = new Set([...logins.map((x) => x.retryOf), ...again.map((x) => x.linked)].filter(Boolean));
  return [
    ...logins
      .filter((g) => g.state === 'ended' && g.endedBy === 'error' && g.retry !== false && g.kind !== 'change' && !retriedLogin.has(g.id) && now - (g.decidedAt ?? g.createdAt) <= RETRY_MS)
      .map((g) => ({
        id: g.id,
        kind: (g.kind === 'card' ? 'card' : g.kind === 'secret' ? 'secret' : 'login') as 'login' | 'card' | 'secret',
        taskId: g.taskId,
        taskTitle: g.taskTitle,
        reason: g.reason,
        what: g.sites.join(', '),
        error: g.error ?? 'Could not approve.',
        createdAt: g.decidedAt ?? g.createdAt,
      })),
    ...vaults
      .filter((g) => g.state === 'ended' && g.endedBy === 'error' && !g.linked && !retriedVault.has(g.id) && now - (g.decidedAt ?? g.createdAt) <= RETRY_MS)
      .map((g) => {
        const a = allAccountsOf(p).find((x) => x.id === g.account);
        const kind = (a?.kind === 'connector' ? 'connector' : 'protected') as 'connector' | 'protected';
        return {
          id: g.id,
          kind,
          taskId: g.taskId,
          taskTitle: g.taskTitle,
          reason: g.reason,
          what: `${a ? accountLabel(a) : 'A connector that asks you'} (${g.mode === 'write' ? 'read and write' : 'read only'})`,
          error: g.error ?? 'Could not approve.',
          createdAt: g.decidedAt ?? g.createdAt,
        };
      }),
  ];
};
/** The other open approvals that only the iPhone can give (the sign-in or the code lives there): protected accounts
 *  (protected_access, vault.ts) and SMS codes (sms_code, smscode.ts). */
const phoneOnly = (p: string) => [
  ...vaultGrantsOf(p)
    // A sealed connector's request is approved as its key request (connseal.ts), on any device: listed there.
    .filter((g) => g.state === 'pending' && !g.linked)
    .map((g) => {
      const a = allAccountsOf(p).find((x) => x.id === g.account);
      // kind connector: a kit connector at "Asks you" (its key or sign-in on the server; the phone only approves).
      const kind = a?.kind === 'connector' ? ('connector' as const) : ('protected' as const);
      return { id: g.id, kind, taskId: g.taskId, taskTitle: g.taskTitle, reason: g.reason, what: `${a ? accountLabel(a) : 'A connector that asks you'} (${g.mode === 'write' ? 'read and write' : 'read only'})`, createdAt: g.createdAt };
    }),
  ...smsView(p)
    .filter((r) => r.state === 'pending')
    .map((r) => ({ id: r.id, kind: 'sms' as const, taskId: r.taskId, taskTitle: r.taskTitle, reason: r.reason, what: `SMS code for ${r.site}`, createdAt: r.createdAt })),
];
/** The app reloads its website-logins card. */
const changed = (p: string) => broadcast({ type: 'site-logins', ...(p ? { person: p } : {}) });
onMacNote(changed);
onLoginGrantChange((g, change) => {
  if (change !== 'fill') changed(g.person);
});
onVaultGrantChange((g) => changed(g.person));
onMacGrantChange((g) => changed(g.person));
onSmsChange((r) => changed(r.person));
import { fromThisMachine } from '../identity.ts';

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'site-logins' || parts.length > 4 || (parts.length === 4 && parts[2] !== 'mac' && parts[2] !== 'computer')) return false;
    if (!isServer()) return json(res, 200, { available: false });
    const what = parts[2];
    if (!what && method === 'GET') {
      const p = personOf(ctx);
      if (p === null) return json(res, 403, { error: 'Forbidden' });
      return json(res, 200, { available: true, person: p, ...overview(p), requests: openRequests(p), phoneOnly: phoneOnly(p), macGuards: macGuards(p), failed: failedApprovals(p) });
    }
    if (method !== 'POST') return json(res, 404, { error: 'Not found' });
    const p = personOf(ctx);
    if (p === null) return json(res, 403, { error: 'Only the person themself sets up their vaults (the setup on their Mac).' });
    // Read the lists again now (a login added in 1Password since the Mac's last round): it only asks the person's Mac to
    // read its item vaults, nothing is set up or shown, so the person's agents may ask too.
    if (what === 'sync' && parts.length === 3) {
      const body = await readBody(req, 4096).catch(() => ({}) as Record<string, unknown>);
      const asked = syncItemVaultsNow(p, typeof body.vault === 'string' ? body.vault : undefined);
      return json(res, 200, { asked, mac: asked.length > 0 });
    }
    // The rest is the person's own setup and decisions. Their agents may only ask the computer or the phone again.
    if ((ctx.actor.kind === 'agent' || ctx.via) && what !== 'ask-mac' && what !== 'ask-phone') return json(res, 403, { error: 'Only the person changes their website-login setup (Settings › Passwords and keys).' });
    // Not from this server itself: there every local user (any person's agents) would count as the node's owner.
    if (isMultiplayer() && fromThisMachine(req)) return json(res, 403, { error: 'The setup runs on your Mac, not on the server.' });
    try {
      const body = await readBody(req, 4 * 1024 * 1024);
      if (what === 'vault') {
        // The person's own setup (the browser, the Mac's script), never an agent through the `api` tool.
        if (ctx.actor.kind === 'agent' || ctx.via) return json(res, 403, { error: 'Only the person sets up a vault (Settings › Passwords and keys, or the setup on their Mac).' });
        let index = Array.isArray(body.index) ? body.index : undefined;
        // Settings › Passwords and keys sends a Bitwarden or KeePassXC credential as its fields; it becomes the manager's token here.
        if (body.tier === 'free' && isManagerId(body.manager) && body.manager !== 'onepassword' && body.manager !== 'taskdesk' && body.fields && typeof body.fields === 'object') {
          const f = Object.fromEntries(Object.entries(body.fields as Record<string, unknown>).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [k, String(v).trim()]));
          body.token = encodeToken(body.manager, f);
        }
        if (body.tier === 'free') {
          if (typeof body.token !== 'string') return json(res, 400, { error: 'A free vault needs its token.' });
          // The token must read the vault it is meant for; its list is the index.
          const items = await checkFreeToken(body.token.trim(), String(body.name ?? ''));
          index = JSON.parse(JSON.stringify(items)) as unknown[];
        }
        if (isOwnVault(p, slugOf(String(body.name ?? '').trim()))) return json(res, 409, { error: 'A Dreamshift vault already has that name. Pick another name for the connected vault.' });
        const v = putVault(p, { name: body.name, account: body.account, tier: body.tier, manager: body.manager, token: body.token, sealed: body.sealed, sealedMac: body.sealedMac, tokenHash: body.tokenHash, index, cards: body.cards });
        console.log(`[logins] ${p || 'single'}: vault "${v.name}" set up (${v.tier}, ${v.index?.length ?? '?'} logins)`);
        return json(res, 200, { vault: { slug: v.slug, name: v.name, tier: v.tier, items: v.index?.length ?? null } });
      }
      if (what === 'remove') {
        if (isOwnVault(p, body.slug)) return json(res, 400, { error: 'Delete this vault in Settings › Passwords and keys.' });
        const ok = removeVault(p, body.slug, { keepOnComputer: body.keepOnComputer === true });
        // The computer forgets its token for it now (or when it connects next).
        if (ok && typeof body.slug === 'string') forgetOnMac(p, [body.slug]);
        return json(res, 200, { ok });
      }
      // An item vault's token for the iPhone (the setup on the Mac): sealed to the phone's key, never in the clear.
      if (what === 'phone-token') {
        const v = setPhoneToken(p, { name: body.name, account: body.account, sealed: body.sealed });
        console.log(`[logins] ${p || 'single'}: vault "${v.name}" can be read on the phone now`);
        return json(res, 200, { vault: { slug: v.slug, name: v.name, tier: v.tier } });
      }
      if (what === 'index') {
        const v = setIndex(p, { name: body.name, index: body.index, cards: body.cards });
        console.log(`[logins] ${p || 'single'}: vault "${v.name}" re-indexed (${v.index?.length ?? '?'} logins, ${v.cards?.length ?? 0} cards)`);
        return json(res, 200, { vault: { slug: v.slug, name: v.name, tier: v.tier, items: v.index?.length ?? null, cards: v.cards?.length ?? 0 } });
      }
      // This computer as a device of its own (computerkey.ts): its logins key, made there in the Secure Enclave.
      if (what === 'computer' && parts.length === 3) {
        if (!isServer()) return json(res, 400, { error: 'This computer is the server here: its vaults need the phone app for now.' });
        // `mac`: which computer (its channel id; Your devices lists each); none: the default computer.
        const mac = await setUpComputer(p, body.replace === true, typeof body.mac === 'string' ? body.mac : null);
        console.log(`[logins] ${p || 'single'}: ${mac.host} set up for passwords`);
        changed(p);
        return json(res, 200, { ok: true, host: mac.host });
      }
      // Linking: give the linked phone this computer's vaults now (one Touch ID there).
      if (what === 'computer' && parts[3] === 'share') {
        const r = await shareToPhone(p, true, typeof body.mac === 'string' ? body.mac : undefined);
        changed(p);
        return json(res, r.error ? 400 : 200, { ok: !r.error, ...r });
      }
      if (what === 'mac' && parts[3] === 'remove') {
        // `publicKey`: which computer (each is removed on its own; the others keep their copies and keep approving).
        const m = typeof body.publicKey === 'string' ? computerByKey(p, body.publicKey) : undefined;
        const gone = removeMacKey(p, typeof body.publicKey === 'string' ? { publicKey: body.publicKey } : {});
        dismissAllOnMac(p, m?.node ?? null, gone);
        changed(p);
        return json(res, 200, { ok: !!gone });
      }
      if (what === 'ask-mac') {
        const id = typeof body.id === 'string' ? body.id : '';
        const g = getLoginGrant(id);
        if (g && g.person === p && g.state === 'pending') {
          // A change or an item-vault login: the Mac's own dialog (itemsonmac.ts); an on-request login: loginsonmac.ts.
          return json(res, 200, { ok: askItemsOnMac(g) || askOnMac(g) });
        }
        const mg = getMacGrant(id);
        if (mg && mg.person === p && mg.state === 'pending') {
          return json(res, 200, { ok: reaskMacGrant(p || null, id) });
        }
        return json(res, 404, { error: 'No such open request.' });
      }
      if (what === 'deny') {
        // Remove an open request from the list: the agent is told no (like Deny on the iPhone).
        const id = typeof body.id === 'string' ? body.id : '';
        if (getLoginGrant(id)) denyLogin(p, id, 'mac');
        else if (getVaultGrant(id)) denyVault(p, id);
        else if (getMacGrant(id)) denyMacGrant(p || null, id);
        else if (getSms(id)) denySms(p, id);
        else return json(res, 404, { error: 'No such open request.' });
        changed(p);
        return json(res, 200, { ok: true });
      }
      if (what === 'ask-phone') {
        // The approval on the iPhone again: a push that opens its approval sheet (Face ID there).
        const id = typeof body.id === 'string' ? body.id : '';
        const g = getLoginGrant(id);
        const v = g ? undefined : getVaultGrant(id);
        const m = g || v ? undefined : getMacGrant(id);
        const r = g || v || m ? undefined : getSms(id);
        const it = g ?? v ?? m ?? r;
        if (!it || it.person !== p || it.state !== 'pending') return json(res, 404, { error: 'No such open request.' });
        const title = g ? (g.kind === 'change' ? 'Change in 1Password?' : g.kind === 'card' ? `Pay on ${g.sites.join(', ')}?` : `Login for ${g.sites.join(', ')}?`) : v ? 'Connector access?' : m ? 'Allow on your computer?' : 'SMS code?';
        const sent = await notifyVault(isMultiplayer() ? p : null, title, approvalBody(it.taskTitle, it.reason), it.id, m ? 'mac' : 'vault');
        return json(res, 200, { ok: sent > 0, sent });
      }
      if (what === 'retry') {
        // Try again after a failed approval: opens the same request once more with a new pending id. A sealed
        // connector's key request: its access is asked for again with it, as on the phone (mobile.ts), unless a
        // second try cannot help (retryLogin refuses it).
        const failed = typeof body.id === 'string' ? body.id : '';
        const id = getLoginGrant(failed)?.retry === false ? failed : grantOfLogin(p, failed)?.id ?? failed;
        if (getLoginGrant(id)) {
          const copy = retryLogin(p, id);
          changed(p);
          return json(res, 200, { ok: true, id: copy.id });
        }
        if (getVaultGrant(id)) {
          const copy = retryVault(p, id);
          changed(p);
          return json(res, 200, { ok: true, id: copy.linked ?? copy.id });
        }
        return json(res, 404, { error: 'No such failed request.' });
      }
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    return json(res, 404, { error: 'Not found' });
  });
}

/** For the tests. */
export const _personOf = personOf;
export const _openRequests = openRequests;
export const _phoneOnly = phoneOnly;
export const _macGuards = macGuards;
export const _failedApprovals = failedApprovals;
