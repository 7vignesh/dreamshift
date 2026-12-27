// The server browser (server mode), the Chrome extension bridge, and the Dreamshift Chrome profile on the Mac.
import { byAgent } from '../ctx.ts';
import type { Router } from './router.ts';
import { json, meshName, readBody, requestHost, route } from './router.ts';
import { linkedServer, meshHeaders } from '../linkedserver.ts';
import { caps, isServer, publicHosts } from '../mode.ts';
import { applyBrowserNetwork, browserRoutes, browserStatus, hasProfile, importInto, issueTicket, ownedProfile, sensitiveStatus, setBrowserRoute, setSensitive } from '../browser.ts';
import { getConf as macBrowserConf, listSites, macBrowserStatus, openChrome, preview as previewLogin, saveConf as saveMacBrowser, sendTarget, sendToServer, startShare, stopShare } from '../macbrowser.ts';
import { NO_RELAY_TEXT, PHONE_NO_RELAY_TEXT, RELAY_HEADER, bridgeUrlFor, phoneBridgeUrl, chromeBridgeOnline, chromeStoreId, chromeStoreUrl, isRelayUrl, pairOffer, pairedStoreId, chromeBridgeStatus, extensionExtra, extensionFiles, extensionZip, getOrCreateBridgeToken, listChromeTabs, reloadBridgeExtension, rotateBridgeToken, shareChromeTab, unshareChromeTab } from '../chromebridge.ts';
import { extFeatureOn, notInStoreText, refreshStoreVersion, storeChannel, storeChecked, storeVersion } from '../chromestore.ts';
import { getTask } from '../store.ts';
import { serverUpdate } from '../serverupdate.ts';
import { can, isAdmin } from '../authz.ts';
import { homeIpStatus, markHomeIpReady, parseUpstream, removeUpstream, saveUpstream, setAlways, testUpstream } from '../homeip.ts';
import { userName } from '../settings.ts';
import { type MacBrowserOp, computerChromePort, installChromeOnMac, macBrowserOnMac, macStatus, macStatusOf, openChromeStoreOnMac, pairedComputers } from '../macchannel.ts';
import { viaPhoneListener } from './webhooks.ts';
import { framable } from '../framecheck.ts';

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    // GET /api/frame-check?url=…: whether a site may show in the local browser's frame (framecheck.ts), every client.
    if (parts[1] === 'frame-check' && parts.length === 2 && method === 'GET') {
      const address = url.searchParams.get('url') ?? '';
      if (!/^https?:\/\//i.test(address) || address.length > 4000) return json(res, 400, { error: 'url must be an http(s) address' });
      return json(res, 200, { ok: await framable(address) });
    }
    // Server browser (server mode): status, a live view ticket, "Send login to server" from the Mac. Multiplayer: each
    // person only their own profile ("default" means it); another person's live view and imports are refused.
    if (parts[1] === 'browser' && isServer()) {
      if (method === 'GET' && parts.length === 2) return json(res, 200, await browserStatus(ctx));
      // Which exit a site goes through (browsernet.ts), and moving a site to one: e.g. "careful" (careful.ts).
      if (method === 'GET' && parts[2] === 'routes' && parts.length === 3) return json(res, 200, browserRoutes(ctx));
      if (method === 'POST' && parts[2] === 'routes' && parts.length === 3) {
        const body = await readBody(req);
        const exit = typeof body.exit === 'string' && body.exit && body.exit !== 'default' ? body.exit.toLowerCase() : null;
        // The table is the whole server's: anyone (and their agent) may move a site to careful, every other move is an admin's own.
        if (exit !== 'careful' && (!isAdmin(ctx) || byAgent(ctx))) return json(res, 403, { error: 'Only an admin of this server moves a site to another exit or back, by their own hand in Settings › Agent browser. A site with a bot check may go to careful.' });
        try {
          return json(res, 200, await setBrowserRoute(ctx, String(body.site ?? ''), exit));
        } catch (e) {
          return json(res, 400, { error: (e as Error).message });
        }
      }
      // The residential IP (homeip.ts): a residential proxy as the careful exit, the recommended sites of hardsites.ts on it.
      // An admin changes it; its login only by the person's own hand (an agent may switch sites and "Every site").
      if (parts[2] === 'home-ip' && parts.length === 3) {
        const person = ctx.actor.kind !== 'agent' && !ctx.via;
        if (method === 'GET') return json(res, 200, homeIpStatus(isAdmin(ctx) && person));
        if (method !== 'POST') return json(res, 405, { error: 'GET or POST' });
        if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin of this server sets up the residential IP.' });
        const body = await readBody(req);
        try {
          if (typeof body.upstream === 'string' || body.remove === true) {
            if (!person) return json(res, 403, { error: `Only ${userName()} sets the residential IP's login, by their own hand in Settings › Agent browser › Residential IP.` });
            if (body.remove === true) {
              removeUpstream();
              await applyBrowserNetwork();
              return json(res, 200, homeIpStatus(true));
            }
            const upstream = parseUpstream(String(body.upstream));
            if (!upstream) return json(res, 400, { error: 'Paste the proxy as http://user:password@host:port (or host:port:user:password).' });
            const ip = await testUpstream(upstream);
            const added = saveUpstream(upstream, ctx.person);
            await applyBrowserNetwork();
            // Cards that waited for a residential IP: their agents go on now.
            const { send } = await import('../runner.ts');
            for (const w of markHomeIpReady()) {
              if (w.kind === 'site-blocked') {
                // A site that is not on the list yet: the person chose Set up a residential IP for it, so it goes on it now.
                const { keepOnHomeIp, siteOfHost } = await import('../siteblock.ts');
                keepOnHomeIp(siteOfHost(w.host));
                await applyBrowserNetwork();
              }
              void send(w.task, w.kind === 'risky-login'
                ? `[Dreamshift: a residential IP is set up now, so ${w.host} goes through a residential internet address and agents act at a person's pace there. Call login_fill again now.]`
                : `[Dreamshift: a residential IP is set up now: ${w.host} and similar sites go through a residential internet address. Reload the tab if a page there did not work.]`, 'continue', 'system');
            }
            return json(res, 200, { ...homeIpStatus(true), ip, added: added.length });
          }
          if (typeof body.always === 'boolean') {
            setAlways(body.always);
            await applyBrowserNetwork();
            return json(res, 200, homeIpStatus(person));
          }
          if (typeof body.site === 'string' && typeof body.on === 'boolean') {
            await setBrowserRoute(ctx, body.site, body.on ? 'careful' : null);
            return json(res, 200, homeIpStatus(person));
          }
          return json(res, 400, { error: 'Send upstream, remove, always, or site with on.' });
        } catch (e) {
          return json(res, 400, { error: (e as Error).message });
        }
      }
      // Sensitive sites (sensitive.ts): the list (always on for everyone); their sign-ins are wiped after use.
      if (method === 'GET' && parts[2] === 'sensitive' && parts.length === 3) return json(res, 200, sensitiveStatus(ctx));
      if (method === 'POST' && parts[2] === 'sensitive' && parts.length === 3) {
        const body = await readBody(req);
        try {
          return json(res, 200, setSensitive(ctx, { sites: body.sites }));
        } catch (e) {
          return json(res, 400, { error: (e as Error).message });
        }
      }
      if (method === 'POST' && parts[2] === 'ticket') {
        const body = await readBody(req);
        const profile = ownedProfile(ctx, String(body.profile || 'default'));
        if (!profile) return json(res, 403, { error: 'Only its owner can open this browser.' });
        if (!hasProfile(profile)) return json(res, 404, { error: 'The server browser is off or this profile does not exist.' });
        const ticket = issueTicket(profile, typeof body.url === 'string' ? body.url : undefined, ctx.person);
        return json(res, 200, { ticket, path: `/browser/${encodeURIComponent(profile)}?ticket=${ticket}` });
      }
      if (method === 'POST' && parts[3] === 'import' && parts.length === 4) {
        const profile = ownedProfile(ctx, decodeURIComponent(parts[2]));
        if (!profile) return json(res, 403, { error: 'Only its owner can send logins into this browser.' });
        try {
          return json(res, 200, await importInto(profile, await readBody(req, 16 * 1024 * 1024)));
        } catch (e) {
          return json(res, 400, { error: (e as Error).message });
        }
      }
    }
    // Built-in Chrome extension bridge (server mode): status, one-click install to the paired computer, remote reload,
    // token rotation, and preconfigured ZIP download for manual setup.
    if (parts[1] === 'chromebridge' && isServer()) {
      const agent = byAgent(ctx);
      // A request without a Host (an agent's in-process call) still gets the server's public name, not wss:///.
      const host = requestHost(req) || publicHosts()[0] || '';
      // From the phone app (Connect, Developer install, Update & reload there): the address the computer's Chrome
      // reaches, never the phone listener's own (chromebridge.ts phoneBridgeUrl).
      const phone = viaPhoneListener(req);
      const wssUrl = phone ? phoneBridgeUrl(meshName(), computerChromePort(ctx.person)) : bridgeUrlFor(host, req.headers[RELAY_HEADER], meshName());
      const noRelay = phone ? PHONE_NO_RELAY_TEXT : NO_RELAY_TEXT;
      // The store item this server points people to (chromestore.ts): beta on a beta or edge server once it is live.
      const refreshStore = () => Promise.all([refreshStoreVersion(chromeStoreId('stable')), refreshStoreVersion(chromeStoreId('beta'))]);
      const store = () => {
        const channel = storeChannel(serverUpdate().channel);
        return { channel, id: chromeStoreId(channel) };
      };
      if (method === 'GET' && parts.length === 2) {
        // The status shows the last answer and does not wait for the store, except for the first answer after a start:
        // before it the beta item counts as not live, so Settings would link the stable item and Connect (which waits)
        // a moment later target the beta one (issue #4672). The check gives up after 4 s.
        if (storeChecked(chromeStoreId('stable')) && storeChecked(chromeStoreId('beta'))) void refreshStore();
        else await refreshStore();
        const s = store();
        // The default paired computer, where the phone app's Open on my computer opens the Web Store page (null: none).
        const pc = pairedComputers(ctx.person).find((c) => c.primary) ?? null;
        const computer = pc ? { name: pc.label, platform: pc.platform, online: pc.online } : null;
        return json(res, 200, { ...chromeBridgeStatus(ctx.person), macOnline: macStatus(ctx.person).online, computer, dir: '~/.taskdesk/chrome-extension', serverUrl: wssUrl, storeUrl: chromeStoreUrl(s.channel), storeVersion: storeVersion(s.id), storeChannel: s.channel });
      }
      if (method === 'GET' && parts[2] === 'download' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person can download the Chrome extension bundle.' });
        if (!wssUrl) return json(res, 409, { error: noRelay });
        const token = getOrCreateBridgeToken(ctx.person);
        const zip = extensionZip(wssUrl, token);
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': 'attachment; filename="taskdesk-chrome-extension.zip"',
          'cache-control': 'no-store',
          'content-length': String(zip.length),
        });
        res.end(zip);
        return true;
      }
      if (method === 'POST' && parts[2] === 'install' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person can install the Chrome extension, in Settings › Agent browser › Your Chrome.' });
        if (!wssUrl) return json(res, 409, { error: noRelay });
        const body = await readBody(req);
        const token = getOrCreateBridgeToken(ctx.person);
        const files = extensionFiles(wssUrl, token);
        const wasConnected = chromeBridgeOnline(ctx.person).online;
        const openChromeWindow = typeof body.openChrome === 'boolean' ? body.openChrome : !wasConnected;
        const macId = typeof body.mac === 'string' && body.mac ? body.mac : undefined;
        const r = await installChromeOnMac(ctx.person, files, openChromeWindow, macId, undefined, extensionExtra());
        if (r.exitCode !== 0) return json(res, 400, { error: r.error || 'Could not install the Chrome extension on your computer.' });
        let meta: { dir?: string; openedChrome?: boolean; hasChrome?: boolean } = {};
        try {
          meta = JSON.parse(r.output) as typeof meta;
        } catch {}
        const reloaded = wasConnected ? reloadBridgeExtension(ctx.person) : false;
        return json(res, 200, {
          ok: true,
          dir: meta.dir ?? '~/.taskdesk/chrome-extension',
          openedChrome: !!meta.openedChrome,
          hasChrome: !!meta.hasChrome,
          reloaded,
          status: chromeBridgeStatus(ctx.person),
        });
      }
      // The phone app's Open on my computer: the extension's Chrome Web Store page (the item this server points people
      // to) opens in Chrome on the person's paired computer, where its Add to Chrome installs it. Only that one page:
      // the computer gets the item's id and builds the address itself (macchannel.ts openChromeStoreOnMac).
      if (method === 'POST' && parts[2] === 'open-store' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person can open the Chrome Web Store on their computer, in Settings › Agent browser › Your Chrome.' });
        const s = store();
        if (!s.id) return json(res, 409, { error: 'This server names no Chrome Web Store item for the extension. Use Developer install on your computer.' });
        const body = await readBody(req);
        const macId = typeof body.mac === 'string' && body.mac ? body.mac : undefined;
        const r = await openChromeStoreOnMac(ctx.person, s.id, macId);
        if (r.exitCode !== 0) return json(res, r.offline ? 409 : 400, { error: r.error || 'Could not open the Chrome Web Store on your computer.' });
        let meta: { openedChrome?: boolean; hasChrome?: boolean } = {};
        try {
          meta = JSON.parse(r.output) as typeof meta;
        } catch {}
        const st = macStatusOf(ctx.person, macId);
        const computer = ('label' in st ? st.label : null) ?? r.mac ?? null;
        return json(res, 200, { ok: true, computer, openedChrome: !!meta.openedChrome, hasChrome: !!meta.hasChrome });
      }
      if (method === 'POST' && parts[2] === 'code' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person can connect Chrome, in Settings › Agent browser › Your Chrome.' });
        if (!wssUrl) return json(res, 409, { error: noRelay });
        // Connect pairs the store extension: never hand it an address its live store version refuses (a developer
        // install, or a newer extension already connected, is fine). chromestore.ts, "the rule".
        await refreshStore();
        const s = store();
        const ext = pairedStoreId(ctx.person) || s.id; // the extension that confirms: the one paired last, else the server's
        if (isRelayUrl(wssUrl) && !extFeatureOn('relayV2', chromeBridgeStatus(ctx.person).extensionVersion, ext)) return json(res, 409, { error: notInStoreText('relayV2', ext) });
        return json(res, 200, pairOffer(ctx.person, wssUrl, Date.now(), s.channel));
      }
      if (method === 'POST' && parts[2] === 'reload' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person can reload the Chrome extension, in Settings › Agent browser › Your Chrome.' });
        return json(res, 200, { ok: reloadBridgeExtension(ctx.person) });
      }
      // The person's own tabs, opt-in per tab (an agent asks when it needs one): list them, share one with a task's
      // browser_mac, take it back. ?task=<id> or "self" (the asking agent's task, its default). Only the task's owner's
      // Chrome, and only for that owner or their own agents.
      if (parts[2] === 'tabs' && ((method === 'GET' && parts.length === 3) || ((method === 'POST' || method === 'DELETE') && parts[4] === 'share' && parts.length === 5))) {
        const raw = url.searchParams.get('task') ?? 'self';
        const taskId = raw === 'self' || raw === 'this' ? (ctx.actor.kind === 'agent' ? ctx.actor.taskId : ctx.via ?? '') : raw;
        const task = taskId ? getTask(taskId) : undefined;
        if (!task || !can(ctx, task, 'reply')) return json(res, 404, { error: 'No such chat. Call this from a chat, or pass ?task=<id>.' });
        if ((task.owner ?? null) !== (ctx.person ?? null)) return json(res, 403, { error: "Only the chat's owner can share their own Chrome tabs with it." });
        try {
          if (method === 'GET') return json(res, 200, { tabs: await listChromeTabs(ctx.person, task.id) });
          const tabId = Number(parts[3]);
          if (!Number.isInteger(tabId) || tabId < 0) return json(res, 400, { error: 'Tab id: a number from the tab list.' });
          if (method === 'POST') return json(res, 200, await shareChromeTab(ctx.person, task.id, tabId));
          return json(res, 200, await unshareChromeTab(ctx.person, task.id, tabId));
        } catch (e) {
          const err = e as Error & { status?: number };
          return json(res, err.status ?? (/not connected/i.test(err.message) ? 409 : 502), { error: err.message });
        }
      }
      if (method === 'POST' && parts[2] === 'rotate' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person can disconnect Chrome, in Settings › Agent browser › Your Chrome.' });
        rotateBridgeToken(ctx.person);
        return json(res, 200, { ok: true, status: chromeBridgeStatus(ctx.person) });
      }
    }
    // The same Dreamshift Chrome from the phone app on a server: each call runs on the person's own paired Mac over the
    // computer channel (macchannel.ts macBrowserOnMac, macagent.ts macBrowserOp). The person only, never an agent.
    // Changing the server or SSH address stays on the computer itself.
    if (parts[1] === 'macbrowser' && isServer()) {
      if (byAgent(ctx)) return json(res, 403, { error: 'Only the person can use the Dreamshift Chrome, in Settings › Agent browser.' });
      const call = async (op: MacBrowserOp, args: { site?: string; on?: boolean } = {}) => {
        const r = await macBrowserOnMac(ctx.person, op, args);
        if (r.exitCode !== 0) return json(res, r.offline ? 409 : 400, { error: r.error || 'The computer could not do it.' });
        try {
          return json(res, 200, JSON.parse(r.output));
        } catch {
          return json(res, 502, { error: 'The computer answered something else. Update Dreamshift on your computer.' });
        }
      };
      if (method === 'GET' && parts.length === 2) return call('status');
      if (method === 'GET' && parts[2] === 'sites' && parts.length === 3) return call('sites');
      if (method === 'GET' && parts[2] === 'preview' && parts.length === 3) return call('preview', { site: url.searchParams.get('site') ?? '' });
      if (method === 'POST' && parts.length === 3 && (parts[2] === 'open' || parts[2] === 'send' || parts[2] === 'share')) {
        const body = await readBody(req);
        if (parts[2] === 'open') return call('open');
        if (parts[2] === 'send') return call('send', { site: String(body.site ?? '') });
        return call('share', { on: body.on === true });
      }
      if (method === 'POST' && parts[2] === 'settings' && parts.length === 3) return json(res, 400, { error: 'Change the server and the SSH address in Dreamshift on your computer: Settings › Agent browser.' });
    }
    // The Dreamshift Chrome profile (Mac mode): send one site's login to the server, share it over a tunnel.
    // The person only, never an agent, as on a server above: it holds the person's sign-ins, and an agent that set
    // the server and pressed Send would carry a site's login cookies to an address it chose (macbrowseragent.test.ts).
    if (parts[1] === 'macbrowser' && caps.chromeLocal) {
      if (byAgent(ctx)) return json(res, 403, { error: 'Only the person can use the Dreamshift Chrome, in Settings › Agent browser.' });
      // appServer: the desktop app shows a server, so the address may stay empty (sendTarget).
      const mbStatus = async () => ({ ...(await macBrowserStatus()), appServer: !!linkedServer() });
      try {
        if (method === 'GET' && parts.length === 2) return json(res, 200, await mbStatus());
        if (method === 'POST' && parts[2] === 'settings') {
          const body = await readBody(req);
          saveMacBrowser({
            ...(typeof body.server === 'string' ? { server: body.server } : {}),
            ...(typeof body.ssh === 'string' ? { ssh: body.ssh } : {}),
            ...(typeof body.passkeyProfile === 'string' ? { passkeyProfile: body.passkeyProfile } : {}),
            ...(Array.isArray(body.passkeySites) ? { passkeySites: body.passkeySites.map(String) } : {}),
            ...(typeof body.passkeyRelayPort === 'number' ? { passkeyRelayPort: body.passkeyRelayPort } : {}),
          });
          return json(res, 200, await mbStatus());
        }
        if (method === 'POST' && parts[2] === 'open') {
          const body = await readBody(req);
          await openChrome(typeof body.url === 'string' && /^https?:\/\//.test(body.url) ? body.url : undefined);
          return json(res, 200, await mbStatus());
        }
        if (method === 'GET' && parts[2] === 'sites') return json(res, 200, await listSites());
        if (method === 'GET' && parts[2] === 'preview') return json(res, 200, await previewLogin(url.searchParams.get('site') ?? ''));
        if (method === 'POST' && parts[2] === 'send') {
          const body = await readBody(req);
          // The server set here, else the one the desktop app shows (its Dreamshift network proxy with its secret too).
          const target = sendTarget(macBrowserConf(), linkedServer(), meshHeaders);
          return json(res, 200, await sendToServer(String(body.site ?? ''), typeof body.profile === 'string' && body.profile ? body.profile : 'default', fetch, target));
        }
        if (method === 'POST' && parts[2] === 'share') {
          const body = await readBody(req);
          if (body.on) await startShare();
          else stopShare();
          return json(res, 200, await mbStatus());
        }
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
    }
    return false;
  });
}
