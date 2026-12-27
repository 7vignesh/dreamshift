// Dreamshift service: HTTP API, WebSocket updates, terminals. Listens on 127.0.0.1 only.
// Server mode: still 127.0.0.1 only; the Dreamshift network's node (mesh.ts) in front forwards the server's name on
// the network, which TASKDESK_PUBLIC_HOSTS adds to the Host and Origin checks (routes/router.ts).
// TASKDESK_SOCKET: also listen on this unix socket (the mesh node's serve forwards to it); the host checks there use X-Forwarded-Host.
// TASKDESK_ADMIN_SOCKET: one more unix socket (0600) for the service's own scripts (doctor, smoke tests, cutover):
// there, and only there, X-Taskdesk-Person (a person id) or a Dreamshift network login in Tailscale-User-Login names the
// person a request acts as.
// A connection an agent opens (localcaller.ts unixCallerOf) is the agent's on both sockets, never a person's.
// The API itself is in routes/: one module per topic, each registers its handlers on the router.
//
// Multiplayer (people.json, see people.ts): every request of a person must come over the unix socket with the
// Dreamshift network login (identity.ts); anything else gets 403. Only /mcp stays on 127.0.0.1, with a token per task (authz.ts).
// What a person may do to a task is in authz.ts.
// First: TASKDESK_* and DREAMSHIFT_* hold the same values before any module reads them (envalias.ts).
import './envalias.ts';
// Then: on a Mac without Apple's Command Line Tools, no module may reach /usr/bin/git (its install dialog).
import { startPreviewWatch } from './previewwatch.ts';
import { AVATAR_PATH, OWNER_AVATAR, serveAvatar } from './avatars.ts';
import './cltshim.ts';
import { startOpenModelRefresh } from './openmodels.ts';
import './codexfresh.ts';
import './agyfresh.ts';
import { refreshService } from './auth/refresh.ts';
import { toWire } from './publictask.ts';
import { streamTexts } from './streamtext.ts';
import { toItem, type ItemEvent } from '../shared/items/chatitem.ts';
import { handleMacUpgrade, macStatusOf } from './macchannel.ts';
import { MAC_PLACE } from './macplace.ts';
import { setMcpDispatch } from './mcpdispatch.ts';
import { handleChromeBridgePair, handleChromeBridgeUpgrade } from './chromebridge.ts';
import { handleGateway, singleGatewayPort } from './gatewayroute.ts';
import { systemdFd } from '../kit/lib/loopowner.mjs';
import { serverMcp, startMacAgent } from './macagent.ts';
import fs from 'node:fs';
import { assetEncodings } from './assetencoding.ts';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { WebSocketServer } from 'ws';
import { recover, startTimers, handleMcp, drain, nameJobs, careSweep } from './runner.ts';
import { startGithubRefresh } from './github.ts';
import { handleVaultMcp } from './vaultmcp.ts';
import { engineSafeAnswer, handleEngineMcp } from './enginemcp.ts';
import { migrateUndoFields, runMigrations } from './migrate.ts';
import { DATA_DIR, broadcast, getEvents, getTask, indexPrs, listTasks, onChange, ownerOnlyTask } from './store.ts';
import { noteStopping, restartNotice } from './serverupdate.ts';
import { hiddenRow } from '../shared/items/hiddenrows.ts';
import { syncOfferCard } from './handover.ts';
import { attachTerminal, isPersonTerminal, killPersonTerminals } from './terminal.ts';
import { isRevealPath, startMobile } from './mobile.ts';
import { startSigninReturn } from './signinreturn.ts';
import { notifyPerson, notifyTodo, startPush } from './push.ts';
import { startMeshWatch } from './meshwatch.ts';
import { startWhatsApp } from './whatsapp.ts';
import { notifyChat, startChannels } from './channels.ts';
import { startAwake } from './awake.ts';
import { startSystem } from './system.ts';
import { computerSample, setComputerSource, startLoadHistory } from './loadhistory.ts';
import { startCleanup } from './cleanup.ts';
import { isServer } from './mode.ts';
import { handleLiveView, planBrowsers, startBrowsers, stopBrowsers } from './browser.ts';
import { LOCAL_CTX, byAgent, type Ctx } from './ctx.ts';
import { checksLocalCaller, ctxOfCaller, forwardedHost, fromThisMachine, localRefused, resolveCtx, viaUnixSocket } from './identity.ts';
import { callerOf, unixCallerKnown, unixCallerOf } from './localcaller.ts';
import { callerRules, exactCtx } from './localctx.ts';
import { getPerson, isMultiplayer, listPeople, onPersonRemoved, personByLogin } from './people.ts';
import { asPerson } from './settings.ts';
import { MCP_TOKEN_HEADER, can, canAttachTerminal, isAdmin, mcpAllowed, visibleTo } from './authz.ts';
import { isLocalBrowserPath, localBrowserAccess, serveLocalBrowser } from './localbrowser.ts';
import { SHARE_HEADER, SHARE_PREFIX, canAccessShare, endShareConnections, getShare, parseSharePath, shareIdOf, proxyShare, proxyShareUpgrade, sendShareNotFound, shareOriginUrl } from './meshshare.ts';
import { DEMO, DIST, Router, allowedHost, allowedOrigin, failed, json, markSocketConn, meshName, readBody, requestHost, requestUrl, viaSocket } from './routes/router.ts';
import { serveMedia, sendMedia } from './routes/media.ts';
import { MAIL_IMG, serveMailImage } from './mailimg.ts';
import * as tasks from './routes/tasks.ts';
import * as accounts from './routes/accounts.ts';
import * as connectors from './routes/connectors.ts';
import * as connectorCatalogRoutes from './routes/connectorcatalog.ts';
import { ICON_PREFIX, serveIcon } from './connectoricons.ts';
import { startConnectorIndex } from './connectorindex.ts';
import * as logins from './routes/logins.ts';
import { setLoginsIo, startLogins } from './logins.ts';
import { handleKitApi } from './kitlink.ts';
import * as secretRoutes from './routes/secrets.ts';
import { startSecretMoves } from './secretmigrate.ts';
import { startComputerKeys } from './computerkey.ts';
import * as places from './routes/places.ts';
import * as browser from './routes/browser.ts';
import * as system from './routes/system.ts';
import * as speechRoutes from './routes/speech.ts';
import { speechFirstRun } from './dictate.ts';
import * as settings from './routes/settings.ts';
import * as mac from './routes/mac.ts';
import * as media from './routes/media.ts';
import * as agents from './routes/agents.ts';
import * as notify from './routes/notify.ts';
import * as errorRoutes from './routes/errors.ts';
import * as clipboardRoutes from './routes/clipboard.ts';
import * as peopleAdminRoutes from './routes/peopleadmin.ts';
import { dropInvited, watchAddStatus } from './invites.ts';
import * as reportRoutes from './routes/reports.ts';
import { startReportTimers } from './bugreport.ts';
import { startSiteReports } from './sitereport.ts';
import * as mobilePair from './routes/mobile.ts';
import * as siteLogins from './routes/sitelogins.ts';
import * as passwordRoutes from './routes/passwords.ts';
import * as todosRoutes from './routes/todos.ts';
import * as soundRoutes from './routes/sounds.ts';
import * as inboxRoutes from './routes/inbox.ts';
import { guardTick, offerToUpdatedServer } from './securityguard.ts';
import * as inboxSendRoutes from './routes/inboxsend.ts';
import * as snippetRoutes from './routes/snippets.ts';
import * as issuesRoutes from './routes/issues.ts';
import * as whatsappRoutes from './routes/whatsapp.ts';
import * as channelRoutes from './routes/channels.ts';
import { startTelegram } from './telegram.ts';
import { startSlack } from './slack.ts';
import { startDiscord } from './discord.ts';
import { startEmail } from './email.ts';
import * as usageRoutes from './routes/usage.ts';
import * as botRoutes from './routes/bots.ts';
import * as setupRoutes from './routes/setup.ts';
import * as updateRoutes from './routes/update.ts';
import * as meshRoutes from './routes/mesh.ts';
import { allMeshNodes, meshConfig, notAPersonText } from './mesh.ts';
import * as publishRoutes from './routes/publish.ts';
import * as memoryRoutes from './routes/memory.ts';
import * as careRoutes from './routes/care.ts';
import * as sessionImportRoutes from './routes/sessionimport.ts';
import * as computerImportRoutes from './routes/computerimport.ts';
import * as joinHandoverRoutes from './routes/joinhandover.ts';
import * as devServerRoutes from './routes/devservers.ts';
import { watchDevServers } from './devservers.ts';
import * as webhookRoutes from './routes/webhooks.ts';
import * as approvalRoutes from './routes/approvals.ts';
import { WEBHOOK_PREFIX } from './webhooks.ts';
import { flushUsage, forgetDeletedChats } from './usagelog.ts';
import { startPrices } from './prices.ts';
import { startPlanPrices } from './fees.ts';
import { startTodoReminders } from './todos.ts';
import { watchTasks } from './issues.ts';
import { watchTaskApprovals } from './taskapprovals.ts';
import { startStreams } from './streams.ts';
import { startOverlap } from './overlap.ts';
import { ensureRetro } from './retro.ts';
import { startTaskTmpSweep } from './tasktmp.ts';
import { send as sendToTask, chatContextFor, CHAT_CONTEXT } from './runner.ts';
import { noteClient } from './setupitems.ts';
import { dropWindow, noteWindow } from './desktopwindows.ts';
import { endOpStrays } from './onepass.ts';
import { stopConnectors } from './mcpproxy.ts';
import { idempotent, IDEMPOTENCY_HEADER, tapBody } from './idempotency.ts';
import { claimSocketPath, probeSocket, socketFileState, socketIdOf, statOrNull, type SocketId } from './unixsocket.ts';

// Many calls start work in the background (`void send(…)`, `void summarize(…)`). One that rejects must not end the
// service with every running task in it: log it and go on (Node's default for an unhandled rejection is to exit).
process.on('unhandledRejection', (e) => console.error(`[unhandled] ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));

const PORT = Number(process.env.TASKDESK_PORT ?? 5270);
const SOCKET = process.env.TASKDESK_SOCKET?.trim() || '';
const ADMIN_SOCKET = process.env.TASKDESK_ADMIN_SOCKET?.trim() || '';
const SECOND_INSTANCE_HINT = 'A second (test) instance must never use the service\'s sockets: start it with env -u TASKDESK_SOCKET -u TASKDESK_ADMIN_SOCKET.';
// Another process (the running service) still listens on our main socket: this is a second instance that inherited
// the service's variables. Stop before anything starts (migrations, sessions, timers); listenSocket checks again below.
if (SOCKET && (await probeSocket(SOCKET)) === 'live') {
  console.error(`[socket] another process listens on ${SOCKET}; not starting. ${SECOND_INSTANCE_HINT}`);
  process.exit(1);
}

const router = new Router();
for (const m of [publishRoutes, devServerRoutes, tasks, system, speechRoutes, media, accounts, places, clipboardRoutes, settings, mac, connectorCatalogRoutes, connectors, logins, browser, agents, notify, mobilePair, siteLogins, passwordRoutes, todosRoutes, soundRoutes, inboxSendRoutes, inboxRoutes, snippetRoutes, issuesRoutes, whatsappRoutes, channelRoutes, usageRoutes, botRoutes, setupRoutes, updateRoutes, errorRoutes, peopleAdminRoutes, reportRoutes, meshRoutes, memoryRoutes, careRoutes, computerImportRoutes, joinHandoverRoutes, webhookRoutes, sessionImportRoutes, secretRoutes, approvalRoutes]) m.register(router);

/** Server-wide changes that are the admin's in multiplayer (in route modules that do not check it themselves). */
const adminOnly = (method: string, parts: string[]) => parts[1] === 'places' && method !== 'GET';

/** The API for this app (and the iPhone listener), as the person of the request. */
const api = (ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
  if (!isAdmin(ctx) && adminOnly(req.method ?? 'GET', url.pathname.split('/').filter(Boolean))) {
    json(res, 403, { error: 'Only an admin can change this.' });
    return Promise.resolve();
  }
  noteClient(ctx.person, req.headers['user-agent']);
  // Settings, places and terminals of the request are the caller's (multiplayer; single-user: the server's own).
  return asPerson(ctx.person, () => router.handle(ctx, req, res, url));
};

/** Connections on TASKDESK_ADMIN_SOCKET. */
const adminConns = new WeakSet<net.Socket>();
const viaAdmin = (req: http.IncomingMessage) => adminConns.has(req.socket);
const PERSON_HEADER = 'x-taskdesk-person';

/** The value of exactly one header (sent twice or empty: null). */
function oneHeader(req: http.IncomingMessage, name: string): string | null {
  const values: string[] = [];
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name) values.push(req.rawHeaders[i + 1]);
  return values.length === 1 && values[0].trim() ? values[0].trim() : null;
}

/** Who sent a request. The admin socket (only the service's user and root can connect): the person named in
 *  X-Taskdesk-Person, else by the Dreamshift network login in Tailscale-User-Login (multiplayer), the local person otherwise. But a process of the
 *  service's own user that Dreamshift started or that carries a task (an agent on a single-user server, which runs as
 *  that user) is an agent there too, like on the TCP port (localcaller.ts unixCallerOf): never a person. Everywhere
 *  else: identity.ts, where X-Taskdesk-Person is never read and the login header only on the serve socket. */
function ctxOf(req: http.IncomingMessage, opts: { allowLocal?: boolean } = {}): Ctx | 'forbidden' {
  if (viaAdmin(req)) {
    const peer = unixCallerKnown(req.socket);
    if (peer?.kind === 'agent') return isMultiplayer() ? 'forbidden' : ctxOfCaller(peer);
    if (!isMultiplayer()) return LOCAL_CTX;
    const id = oneHeader(req, PERSON_HEADER);
    const login = id ? null : oneHeader(req, 'tailscale-user-login');
    const p = id ? getPerson(id) : login ? personByLogin(login) : undefined;
    return p ? { person: p.id, actor: { kind: 'person', person: p.id } } : 'forbidden';
  }
  return resolveCtx(req, opts);
}

const isLoopback = (req: http.IncomingMessage) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

// While `vite build` rewrites dist/ (pnpm watch, install.sh), index.html is gone for a moment: a short page that
// tries again, never a blank window.
const BUILDING_PAGE = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="1"><title>Dreamshift</title>
<meta name="color-scheme" content="light dark"><style>body{background:#ffffff;color:#52525b}@media (prefers-color-scheme:dark){body{background:#09090b;color:#a1a1aa}}</style>
<body style="font:14px -apple-system,sans-serif;display:grid;place-items:center;height:100vh;margin:0">Loading the new version…</body>`;

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  let file = path.join(DIST, pathname);
  const exists = file.startsWith(DIST) && fs.existsSync(file) && !fs.statSync(file).isDirectory();
  // A missing file with an extension (an old build's /assets/index-<hash>.js) is a 404. Sending index.html in its
  // place makes the browser refuse the module script (wrong MIME type) and the window stays white.
  if (!exists && path.extname(pathname)) {
    res.writeHead(404, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  if (!exists) file = path.join(DIST, 'index.html');
  if (!fs.existsSync(file)) {
    res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(BUILDING_PAGE);
    return;
  }
  // Hashed assets never change; index.html must always come fresh, else a cached one points at deleted assets.
  const cache = pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  const ext = path.extname(file);
  if (pathname.startsWith('/assets/') && (ext === '.js' || ext === '.css')) {
    res.setHeader('vary', 'Accept-Encoding');
    for (const encoding of assetEncodings(req.headers['accept-encoding'])) {
      const sibling = file + (encoding === 'br' ? '.br' : '.gz');
      if (!fs.existsSync(sibling)) continue;
      file = sibling;
      res.setHeader('content-encoding', encoding);
      break;
    }
  }
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': cache });
  pipeline(fs.createReadStream(file), res, () => {});
}

const onRequest: http.RequestListener = (req, res) => {
  const url = requestUrl(req);
  if (!url) {
    res.writeHead(400).end();
    return;
  }
  if (url.pathname.startsWith('/mcp/')) return handleMcpRequest(req, res, url);
  if (url.pathname.startsWith('/vaultmcp/')) return handleMcpRequest(req, res, url, true);
  if (url.pathname.startsWith('/servermcp/')) return handleServerMcpRequest(req, res, url);
  // The kit's reads and writes of the person's secrets (kitlink.ts): loopback only, the person's kit key.
  if (url.pathname.startsWith('/kitapi/')) {
    void handleKitApi(req, res, url).catch(() => res.headersSent || json(res, 500, { error: 'Kit call failed.' }));
    return;
  }
  // Incoming webhooks (routes/webhooks.ts): authenticated by per-person secret token so external tools can trigger
  // tasks through a reverse proxy, where no person's login comes along. Off by default.
  if (url.pathname === '/webhook' || url.pathname.startsWith(WEBHOOK_PREFIX)) {
    void webhookRoutes.handleIncomingWebhook(req, res, url).catch(() => res.headersSent || json(res, 500, { error: 'Webhook failed.' }));
    return;
  }
  const ctx = ctxOf(req, { allowLocal: url.pathname.startsWith('/oauth/cb/') });
  // A connector sign-in finished in the server browser on a node without an owner (tagged): no login to name, so
  // only the started sign-in's state can make it a person's (routes/connectors.ts oauthCallback, takeSignin).
  if (ctx === 'forbidden' && url.pathname.startsWith('/oauth/cb/') && isMultiplayer() && fromThisMachine(req)) {
    void connectors.oauthCallback(LOCAL_CTX, req, res, url).catch(() => res.headersSent || res.writeHead(500).end());
    return;
  }
  if (ctx === 'forbidden') {
    // Server mode: a request through serve that started on this machine (identity.ts localRefused).
    if (localRefused(req) && !viaAdmin(req)) {
      if (url.pathname.startsWith('/api/')) json(res, 403, { error: 'Forbidden: requests that start on this server do not act as a person. Use the admin socket or a task token.' });
      else {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: open Dreamshift from your own device, not from the server itself.');
      }
      return;
    }
    // Multiplayer: not over the mesh node's serve socket, or a login that is not a person of people.json.
    // The way in is an invite link to the Dreamshift network (notAPersonText).
    if (url.pathname.startsWith('/api/')) json(res, 403, { error: notAPersonText(true, !!meshConfig()) });
    else {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(notAPersonText(false, !!meshConfig()));
    }
    return;
  }
  // Per-share origin (`<id>.share.localhost` / `<id>.share.<meshname>`, #1240): isolated from Dreamshift's own origin
  // so shared page scripts can never call `/api` or open `/ws`. Routes every path directly to the shared port.
  const shareHostId = shareIdOf(requestHost(req), req.headers[SHARE_HEADER], meshName());
  if (shareHostId) {
    const share = getShare(shareHostId);
    if (!share) {
      sendShareNotFound(req, res);
      return;
    }
    if (!canAccessShare(share, ctx.person, isMultiplayer())) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Forbidden');
      return;
    }
    proxyShare(req, res, share, url.pathname, url.search, { prefix: false, multi: isMultiplayer(), person: ctx.person });
    return;
  }
  if (url.pathname.startsWith(MAIL_IMG)) {
    // A mail's remote image through Dreamshift (mailimg.ts): an <img> in the mail frame cannot send the x-taskdesk
    // header, so the Host check and the signature made for this person are the key.
    if (!allowedHost(req)) {
      res.writeHead(403).end();
      return;
    }
    void serveMailImage(ctx.person, req, res, url.pathname).catch(() => res.headersSent || res.writeHead(502).end());
    return;
  }
  if (url.pathname.startsWith(AVATAR_PATH) && req.method === 'GET') {
    // A person's profile picture (avatars.ts): an <img> cannot send the x-taskdesk header, so the Host check and a
    // person of this server (ctx above) are the key. Pictures are not secret among the people of the server.
    // Alone there is no people list: only the owner's own picture (OWNER_AVATAR) is served.
    if (!allowedHost(req) || (!isMultiplayer() && url.pathname !== `${AVATAR_PATH}${OWNER_AVATAR}`)) {
      res.writeHead(isMultiplayer() ? 403 : 404).end();
      return;
    }
    serveAvatar(res, url.pathname);
    return;
  }
  if (url.pathname.startsWith(ICON_PREFIX) && req.method === 'GET') {
    // A catalog entry's icon from outside Dreamshift (connectoricons.ts): an <img> cannot send the x-taskdesk header,
    // so only the Host check, like the built-in icons in /connectors/. Only addresses the catalog named are fetched.
    if (!allowedHost(req)) {
      res.writeHead(403).end();
      return;
    }
    void serveIcon(res, url.pathname).catch(() => res.headersSent || res.writeHead(500).end());
    return;
  }
  if (url.pathname === '/media') {
    serveMedia(ctx, req, res, url);
    return;
  }
  if (url.pathname.startsWith(SHARE_PREFIX)) {
    // Network-only share links (meshshare.ts, #1240): served only over Dreamshift's authenticated surface to the
    // link's owner or named people on this server; never exposed publicly. Redirects to the isolated per-share
    // origin (`<id>.share.*`) whenever the host supports it, or sandboxes in an opaque origin as fallback so
    // shared page scripts can never act on Dreamshift's own origin.
    if (!allowedHost(req)) {
      res.writeHead(403).end();
      return;
    }
    const parsed = parseSharePath(url.pathname);
    const share = parsed ? getShare(parsed.id) : undefined;
    if (!parsed || !share) {
      sendShareNotFound(req, res);
      return;
    }
    if (!canAccessShare(share, ctx.person, isMultiplayer())) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Forbidden');
      return;
    }
    const isolated = shareOriginUrl(share.id, forwardedHost(req), meshName());
    if (isolated) {
      res.writeHead(302, { location: `${isolated}${parsed.rest}${url.search}`, 'cache-control': 'no-store' }).end();
      return;
    }
    proxyShare(req, res, share, parsed.rest, url.search, { prefix: true, sandbox: true, multi: isMultiplayer(), person: ctx.person });
    return;
  }
  if (isLocalBrowserPath(url.pathname)) {
    // A task's files in the local browser (localbrowser.ts): the token is the key, the page runs in a sandbox. Only the Host
    // check here: an <iframe> or webview cannot send the x-taskdesk header.
    if (!allowedHost(req)) {
      res.writeHead(403).end();
      return;
    }
    // Whoever may read the task (everyone of a shared server, except another person's WhatsApp chat): a teammate
    // only the files the agent opened, the owner the whole folder (localBrowserAccess).
    serveLocalBrowser(req, res, url, (root) => localBrowserAccess(ctx, root));
    return;
  }
  if (url.pathname.startsWith('/oauth/cb/') || url.pathname.startsWith('/oauth/google/')) {
    // A connector's sign-in comes back here as a browser redirect (routes/connectors.ts), or a Google account's
    // sign-in page (googlesignin.ts, a ticket from the API): no x-taskdesk header possible, so only the Host check;
    // the person is the one the Dreamshift network names.
    if (!allowedHost(req)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    api(ctx, req, res, url).catch((err) => failed(res, err));
    return;
  }
  // The Chrome extension's confirm page trades a one-time connect code for the bridge token (chromebridge.ts). It
  // sends Origin chrome-extension://<id> and no x-taskdesk header; the Host check stops DNS rebinding.
  if (url.pathname === '/chromebridge/pair' && isServer()) {
    if (!allowedHost(req)) {
      res.writeHead(403).end();
      return;
    }
    void handleChromeBridgePair(req, res, ctx).catch(() => res.headersSent || res.writeHead(500).end());
    return;
  }
  // The person's own connector gateway for their computer (gatewayroute.ts): over the Dreamshift network the desktop
  // app's proxy reaches only this port. Bearer key, no x-taskdesk header (Claude Code calls it); the Host check stops
  // DNS rebinding, and only the caller's own gateway.
  if (url.pathname.startsWith('/gateway/') && isServer()) {
    handleGateway(req, res, url, ctx.person, { allowed: allowedHost, multi: isMultiplayer(), portOf: (id) => getPerson(id)?.gateway?.port, userOf: (id) => getPerson(id)?.linuxUser, singlePort: singleGatewayPort() });
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    // Tasks run with full rights: only this app may call the API. The Host check stops DNS rebinding;
    // the custom header stops other websites (a cross-site request with it needs CORS, which we never allow).
    if (!allowedHost(req) || req.headers['x-taskdesk'] !== '1') {
      json(res, 403, { error: 'Forbidden' });
      return;
    }
    // A send the web repeats after it lost the answer (Retry on "Not sent", Start again; same Idempotency-Key) gets
    // the first answer again instead of running twice, as on the phone listener (idempotency.ts, #2979, #2973). The
    // body's hash starts now, before anything awaits.
    if (req.headers[IDEMPOTENCY_HEADER]) tapBody(req);
    // A local process (a computer, a single-user server) acts as the person only when it is theirs (identity.ts).
    exactCtx(req, ctx)
      // A key's value (Keys › Show/Copy) is never kept for a repeat (mobile.ts isRevealPath).
      .then((c) => (isRevealPath(url.pathname.split('/').filter(Boolean)) ? api(c, req, res, url) : idempotent(c.person ?? '', req, res, () => api(c, req, res, url))))
      .catch((err) => failed(res, err));
    return;
  }
  // Server mode: the UI too only under a known name (the Mac serves it to any Host, as before).
  if (isServer() && !allowedHost(req)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  serveStatic(req, res, url.pathname);
};

/** The Dreamshift tools (ask_user, report_done, …) for Codex tasks, as an MCP server over HTTP. Same guard as the API,
 *  but on the 127.0.0.1 port only: never over a unix socket (that is the proxy in front or the admin's scripts, not
 *  a task). Multiplayer: every local user can reach that port, so the request must carry its task's token
 *  (authz.ts mcpTokenFor, header MCP_TOKEN_HEADER). */
/** One MCP message (or a batch) for a task's endpoint: its tools, one of its connectors, or a protected connector.
 *  Null: only notifications (HTTP 202). Also what an agent on the person's computer sends over the channel. */
async function dispatchMcp(taskId: string, connector: string, body: unknown, vault = false): Promise<unknown> {
  const batch = Array.isArray(body) ? (body as Parameters<typeof handleMcp>[1][]) : [body as Parameters<typeof handleMcp>[1]];
  // engineSafeAnswer: a tool schema Gemini refuses would fail every turn of an Antigravity task (enginemcp.ts).
  const out = (await Promise.all(batch.map(async (m) => engineSafeAnswer(m, await (vault ? handleVaultMcp(taskId, connector, m) : connector ? handleEngineMcp(taskId, connector, m) : handleMcp(taskId, m)))))).filter((r) => r !== null);
  return out.length ? (Array.isArray(body) ? out : out[0]) : null;
}
setMcpDispatch((taskId, connector, body) => dispatchMcp(taskId, connector, body));

/**
 * On the person's computer: an agent of a task that runs here for the server (Antigravity, an ACP agent; runner.ts
 * acpTurn on the "my computer" place) reaches its Dreamshift tools through this computer's service, which passes the
 * message over the channel (macagent.ts serverMcp); the server checks the task's owner and token. Loopback only.
 */
function handleServerMcpRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const [taskId, raw] = url.pathname.slice('/servermcp/'.length).split('/');
  const host = requestHost(req);
  if (viaSocket(req) || viaUnixSocket(req) || !isLoopback(req) || !['127.0.0.1', 'localhost'].includes(host) || req.headers['x-taskdesk'] !== '1' || typeof req.headers[MCP_TOKEN_HEADER] !== 'string') {
    json(res, 403, { error: 'Forbidden' });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' }).end();
    return;
  }
  let connector = '';
  try {
    connector = decodeURIComponent(raw ?? '');
  } catch {
    json(res, 400, { error: 'Bad connector name' });
    return;
  }
  readBody(req)
    .then(async (body) => {
      const r = await serverMcp(taskId, connector, String(req.headers[MCP_TOKEN_HEADER]), body);
      // 504, not 502: the bridge repeats a 502, and the server may have run the call before the channel went down.
      if (!r) return json(res, 504, { error: 'The connection to the Dreamshift server dropped during this call; it may have run.' });
      if (r.busy === true) return json(res, 429, { error: r.error });
      if (r.forbidden === true) return json(res, 403, { error: r.error });
      if (typeof r.error === 'string') return json(res, 500, { error: r.error });
      if (r.body === null || r.body === undefined) res.writeHead(202).end();
      else json(res, 200, r.body);
    })
    .catch((err) => json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : String(err) } }));
}

function handleMcpRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL, vault = false) {
  const host = requestHost(req);
  // /vaultmcp/<task>/<connector>: a protected connector of the task's person (vaultmcp.ts).
  // /mcp/<task>/<connector>: one of the task's connectors for Codex and Antigravity (enginemcp.ts).
  const [taskId, rawConnector] = (vault ? url.pathname.slice(10) : url.pathname.slice(5)).split('/');
  let connector = '';
  try {
    connector = decodeURIComponent(rawConnector ?? '');
  } catch {
    json(res, 400, { error: 'Bad connector name' });
    return;
  }
  if (viaSocket(req) || viaUnixSocket(req) || !isLoopback(req) || !['127.0.0.1', 'localhost'].includes(host) || req.headers['x-taskdesk'] !== '1') {
    json(res, 403, { error: 'Forbidden' });
    return;
  }
  if (!mcpAllowed(taskId, req.headers[MCP_TOKEN_HEADER])) {
    json(res, 403, { error: 'Forbidden: wrong or missing task token.' });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' }).end();
    return;
  }
  // A chat task's Codex after a compaction (kit/hooks/chat-context.mjs): its context, like Claude Code's chatHooks.
  if (!vault && connector === CHAT_CONTEXT) {
    req.resume();
    const context = chatContextFor(taskId);
    json(res, context === null ? 404 : 200, context === null ? { error: 'Not a chat' } : { context });
    return;
  }
  readBody(req)
    .then(async (body) => {
      const out = await dispatchMcp(taskId, connector, body, vault);
      if (out === null) res.writeHead(202).end();
      else json(res, 200, out);
    })
    .catch((err) => json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : String(err) } }));
}
const server = http.createServer(onRequest);
// Each connection on the TCP port is looked up once, starting as it opens (localcaller.ts); keep-alive spares new ones.
server.on('connection', (sock: net.Socket) => {
  if (checksLocalCaller({ socket: sock } as http.IncomingMessage)) void callerOf(sock, callerRules);
});
server.keepAliveTimeout = 60_000;
server.headersTimeout = 65_000;

const wss = new WebSocketServer({ noServer: true });
const browserWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
/** The app windows with the person each one belongs to. */
const clients = new Map<import('ws').WebSocket, Ctx>();
// A person removed from the server (Settings › Team): their open windows get no more live messages.
onPersonRemoved((id) => {
  for (const [c, ctx] of clients) if (ctx.person === id) c.close(4003, 'removed');
  // Every other connection they opened before (terminals, the browser live view, the computer's channel, the Chrome
  // bridge, shared dev servers) ends too, and so do the terminals that run as them: a check at the upgrade alone
  // would leave them open.
  for (const s of personSockets.get(id) ?? []) s.destroy();
  personSockets.delete(id);
  // Their open streams through shared app links (a plain HTTP response, not an upgrade) end as well.
  endShareConnections({ person: id });
  killPersonTerminals(id);
  dropInvited(id);
});
/** Each person's upgraded connections, so that removing them from the server ends them all (onPersonRemoved). */
const personSockets = new Map<string, Set<import('node:stream').Duplex>>();
/** Notes an upgrade of a person's connection; false (and the socket refused) when they are no longer on the server,
 *  e.g. removed while the connection was still opening. */
function keepUpgrade(ctx: Ctx, socket: import('node:stream').Duplex): boolean {
  const id = ctx.person;
  if (!id) return true;
  if (isMultiplayer() && !getPerson(id)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    return false;
  }
  let set = personSockets.get(id);
  if (!set) personSockets.set(id, (set = new Set()));
  set.add(socket);
  socket.once('close', () => {
    set.delete(socket);
    if (!set.size && personSockets.get(id) === set) personSockets.delete(id);
  });
  return true;
}
// A person added in Settings › Team: root's status says done, so people.json has them: read it again now, without a
// restart (invites.ts). Only on a shared server.
if (isMultiplayer()) watchAddStatus();
const ownerOf =(taskId: string) => getTask(taskId)?.owner;
// Hook for live messages: a message with a `person` field goes to that person only; `ui` to the task's owner
// (authz.ts visibleTo). Terminals and the browser live view have their own sockets, checked below.
/** The slash-command list each task's live message last carried. A task changes many times a turn (its Now line,
 *  busy, costs) and the list (about 34 KB) rarely, so a `task` message carries it only when it changed; the app keeps
 *  the one it has (App.tsx). An empty list says it is gone. A window that connects later reads the whole task when it
 *  opens it (GET /api/tasks/<id>). */
const sentCommands = new Map<string, unknown>();
/** Whether a new or changed event is a row the chat leaves out (shared/items/hiddenrows.ts), as the event lists do.
 *  Only Dreamshift's own messages need the event before them, so only those read the chat. */
function liveHidden(taskId: string | undefined, ev: ItemEvent): boolean {
  const t = taskId ? getTask(taskId) : undefined;
  const limitBanner = t?.pending === 'limit' && t.status === 'input';
  const opts = { limitLogin: limitBanner && !!t?.limitLogin, limitBanner };
  if (ev.kind === 'error') return hiddenRow(ev, null, opts);
  if (ev.kind === 'assistant') return hiddenRow(ev, null, opts);
  if (ev.kind !== 'status' && (ev.kind !== 'user' || ev.by !== 'system')) return false;
  if (hiddenRow(ev, null, opts)) return true;
  if (!taskId) return false;
  const list = getEvents(taskId);
  let i = list.length - 1;
  while (i >= 0 && list[i].id !== ev.id) i--;
  return i > 0 && hiddenRow(ev, list[i - 1], opts);
}
function liveTask(msg: unknown): unknown {
  const m = msg as { type?: string; id?: string; taskId?: string; task?: { id: string; commands?: unknown[] }; event?: ItemEvent };
  // A new or changed event goes out with its typed item (shared/items/chatitem.ts) next to its older fields.
  if (m.type === 'event' && m.event) {
    if (liveHidden(m.taskId, m.event)) return null;
    const item = toItem(m.event);
    return item ? { ...m, event: { ...m.event, item } } : msg;
  }
  if (m.type === 'task-deleted' && m.id) sentCommands.delete(m.id);
  if (m.type !== 'task' || !m.task) return msg;
  const now = m.task.commands?.length ? m.task.commands : undefined;
  if (sentCommands.get(m.task.id) === now && sentCommands.has(m.task.id)) {
    const { commands: _, ...rest } = m.task;
    return { ...m, task: rest };
  }
  sentCommands.set(m.task.id, now);
  return now ? msg : { ...m, task: { ...m.task, commands: [] } };
}
/** Does this window get the live message? authz.ts `visibleTo`, and the WhatsApp chat's and an Inbox conversation's
 *  task and events reach only its owner's app. Also for the text of the moment a window gets when it connects. */
function liveVisible(ctx: Ctx, msg: unknown): boolean {
  const m = msg as { taskId?: string; task?: { id?: string }; id?: string };
  const hidden = getTask(m.taskId ?? m.task?.id ?? m.id ?? '');
  const privateTo = ownerOnlyTask(hidden) ? (hidden?.owner ?? null) : undefined;
  return visibleTo(ctx, msg, ownerOf) && (privateTo === undefined || privateTo === null || ctx.person === null || ctx.person === privateTo);
}
forgetDeletedChats();
onChange((msg) => {
  if (!clients.size) return;
  const live = liveTask(msg);
  if (live === null) return;
  const data = toWire(live);
  for (const [c, ctx] of clients) if (liveVisible(ctx, msg)) sendLive(c, data);
});

/** Windows that take their live messages in batches (`/ws?batch=1`, web/App.tsx): while agents work the service sends
 *  hundreds of messages a second (each streamed piece of text, each tool call and Now line), and one frame each was a
 *  write per window and message and a render per message in the window. A batch is a JSON array of the messages of
 *  BATCH_MS, in order. Windows of an older app get one message per frame as before. */
const batches = new Map<import('ws').WebSocket, string[]>();
const BATCH_MS = 40;
let batchTimer: NodeJS.Timeout | null = null;
function sendLive(c: import('ws').WebSocket, data: string) {
  const queue = batches.get(c);
  if (!queue) return void c.send(data);
  queue.push(data);
  if (queue.length >= 500) flushLive(c, queue);
  batchTimer ??= setTimeout(flushBatches, BATCH_MS);
}
function flushLive(c: import('ws').WebSocket, queue: string[]) {
  if (!queue.length) return;
  const frame = queue.length === 1 ? queue[0] : `[${queue.join(',')}]`;
  queue.length = 0;
  try {
    c.send(frame);
  } catch {}
}
function flushBatches() {
  batchTimer = null;
  for (const [c, queue] of batches) flushLive(c, queue);
}

const onUpgrade = (req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
  // Node takes its own error listener off an upgraded socket: without one, a client that drops during the caller
  // lookup (or before a refusal is written) ends the whole service.
  socket.on('error', () => {});
  const url = requestUrl(req);
  if (!url) {
    socket.destroy();
    return;
  }
  const first = ctxOf(req);
  if (first === 'forbidden') {
    socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  // A local process acts as the person only when it is theirs (identity.ts), here too.
  exactCtx(req, first)
    .then((ctx) => upgradeAs(ctx, req, socket, head, url))
    .catch(() => socket.destroy());
};

function upgradeAs(ctx: Ctx, req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer, url: URL) {
  if (!keepUpgrade(ctx, socket)) return;
  // Per-share origin WebSocket upgrades (`<id>.share.*`): route strictly to the shared port, never Dreamshift's `/ws`.
  const shareHostId = shareIdOf(requestHost(req), req.headers[SHARE_HEADER], meshName());
  if (shareHostId) {
    const share = getShare(shareHostId);
    if (!share) {
      socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    if (!canAccessShare(share, ctx.person, isMultiplayer())) {
      socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    proxyShareUpgrade(req, socket, head, share, { multi: isMultiplayer(), person: ctx.person });
    return;
  }
  const origin = req.headers.origin ?? '';
  // The person's Chrome extension connects here (server mode, through the desktop app's relay on the Dreamshift network; chromebridge.ts).
  // Checked before allowedOrigin because Chrome extensions send Origin: chrome-extension://<id>.
  if (url.pathname === '/chromebridge') {
    if (!isServer()) {
      socket.destroy();
      return;
    }
    handleChromeBridgeUpgrade(req, socket, head, ctx);
    return;
  }
  // Only pages served from this service may connect (no other website in the browser).
  if (origin && !allowedOrigin(origin)) {
    socket.destroy();
    return;
  }
  // The person's Mac opens its channel here (server mode; macchannel.ts checks which Mac it is).
  if (url.pathname === '/macchannel') {
    if (!isServer() || origin) {
      socket.destroy();
      return;
    }
    void handleMacUpgrade(req, socket, head, ctx);
    return;
  }
  // The live view of the server browser: only from a page of this service (an Origin is required) with a ticket from the API.
  if (url.pathname.startsWith('/browser/')) {
    if (!isServer() || !origin || !allowedHost(req)) {
      socket.destroy();
      return;
    }
    // Multiplayer: a person's server browser profile is named after them; only they may watch and drive it.
    let profile: string | null;
    try {
      profile = decodeURIComponent(url.pathname.split('/')[2] ?? '');
    } catch {
      profile = null; // a bad %-escape
    }
    if (profile === null || (ctx.person !== null && profile !== ctx.person)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    browserWss.handleUpgrade(req, socket, head, (ws) => handleLiveView(ws, url, ctx));
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    // A bad frame (invalid UTF-8, too large) emits 'error' on the socket; without a listener that ends the service.
    ws.on('error', () => {});
    if (url.pathname === '/ws') {
      clients.set(ws, ctx);
      // A person an admin invited signs in for the first time: no longer "Invited" on the Team page (invites.ts).
      if (ctx.person && ctx.actor.kind === 'person') dropInvited(ctx.person);
      noteWindow(ws, ctx.person, req.headers['user-agent']);
      if (url.searchParams.get('batch') === '1') batches.set(ws, []);
      // First, in this same tick: the text each chat's agent writes right now (streamtext.ts), so every later piece
      // follows it. Also when there is none: the window drops text left from an answer that ended while it was away.
      const texts = Object.fromEntries([...streamTexts()].filter(([taskId]) => liveVisible(ctx, { type: 'delta', taskId })));
      sendLive(ws, toWire({ type: 'streams', texts }));
      alive.add(ws);
      ws.on('pong', () => alive.add(ws));
      // The window's own check that this connection still carries (web/liveprobe.ts: browsers cannot send or see
      // pings): `{"type":"ping","id":n}` gets `{"type":"pong","id":n}` at once, outside any batch. Anything else a
      // window sends is ignored, as before.
      ws.on('message', (d, binary) => {
        if (binary || (d as Buffer).length > 100) return;
        let m: { type?: unknown; id?: unknown };
        try {
          m = JSON.parse(String(d));
        } catch {
          return;
        }
        if (m?.type !== 'ping') return;
        alive.add(ws);
        try {
          ws.send(JSON.stringify({ type: 'pong', id: typeof m.id === 'number' ? m.id : 0 }));
        } catch {}
      });
      ws.on('close', () => {
        clients.delete(ws);
        dropWindow(ws);
        batches.delete(ws);
        alive.delete(ws);
      });
    } else if (url.pathname.startsWith('/pty/')) {
      const id = url.pathname.slice(5);
      // A terminal runs code as its owner: only they see its output and type into it. One the person opened runs as
      // the person (localcaller.ts): an agent may not type into it.
      if (!canAttachTerminal(ctx, id) || (byAgent(ctx) && isPersonTerminal(id))) ws.close(4403, 'forbidden');
      else attachTerminal(id, ws);
    } else ws.close();
  });
}
server.on('upgrade', onUpgrade);

// Heartbeat of the app windows' sockets. A window whose network went away (sleep, Wi-Fi switch, VPN down) leaves a
// half-open socket that never closes by itself: a ping finds it and frees it. The `hb` message lets the page see a
// dead socket too (browsers do not expose pings): no message for a while means it reconnects (web/App.tsx).
const alive = new Set<import('ws').WebSocket>();
const HEARTBEAT_MS = 20_000;
setInterval(() => {
  for (const ws of clients.keys()) {
    if (!alive.has(ws)) {
      ws.terminate();
      continue;
    }
    alive.delete(ws);
    try {
      ws.ping();
      ws.send('{"type":"hb"}');
    } catch {}
  }
}, HEARTBEAT_MS).unref();

// Multiplayer: old tasks get their owner (the first admin) before anything serves or runs them (recover, timers).
try {
  await runMigrations();
} catch (e) {
  console.error(`migrate: ${(e as Error).message}`);
}
// Tasks from before the one Undo record (store.ts `undo`) move their old fields into it.
migrateUndoFields();

// Mac mode: what tasks left behind ends; sessions left from the last run end before recover() resumes them (cleanup.ts).
if (!isServer() && !DEMO) await startCleanup();

// A busy port: one clear line and exit 1 instead of a raw stack trace.
server.once('error', (e: NodeJS.ErrnoException) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(`Port ${PORT} is in use (another Dreamshift running?). Set TASKDESK_PORT to another port.`);
  process.exit(1);
});
// A server's systemd socket (deploy/taskdesk.socket) holds the port while the service restarts, so no other Linux user
// can take it and collect the keys the kits send (kit/lib/loopowner.mjs); without one (a computer, a test instance) as before.
const sdFd = systemdFd();
const onListening = () => {
  console.log(`Dreamshift on http://127.0.0.1:${PORT}${sdFd === null ? '' : ' (systemd socket)'}`);
  // What 1Password's op left behind in an earlier run of the service (op daemon, dbus-daemon; issue #249).
  if (isServer() && !DEMO) {
    const n = endOpStrays();
    if (n) console.log(`Ended ${n} process(es) an earlier 1Password call left behind.`);
  }
  startStreams();
  startOverlap();
  // Sessions that resume now wait for the server browser (browserReady in runner.ts), so they keep their browser tools.
  if (isServer() && !DEMO) planBrowsers();
  recover();
  // Before the timers: a reminder that came due while the service was off fires in their first tick and must notify.
  if (!DEMO) startPush();
  startTimers();
  // A new device on a person's Dreamshift network is told to them on all their devices (meshwatch.ts).
  if (!DEMO && meshConfig()) startMeshWatch({ nodes: allMeshNodes, file: path.join(DATA_DIR, 'mesh-seen.json'), notify: (p, t, b) => notifyPerson(p, t, b, null), broadcast });
  // Open previews reload when the agent writes their file again (server/previewwatch.ts).
  startPreviewWatch();
  // An offer made before the takeover card existed gets its card now (handover.ts syncOfferCard; a no-op otherwise).
  for (const t of listTasks()) if (t.ownerOffer && !t.ownerOffer.taken) syncOfferCard(t.id);
  // GitHub App tokens last 8 hours: renewed every 30 minutes for every person (github.ts).
  if (!DEMO) startGithubRefresh();
  // Older tasks' PR links for the search (Task.prs, web/prs.ts), once, in the background.
  setTimeout(() => void indexPrs().catch((e) => console.error('[prs] index failed', e)), 30_000);
  inboxRoutes.startInboxTimer();
  // Server Security's bot wakes only when the hourly scan found something new (securityguard.ts guardTick).
  if (isServer() && !DEMO) {
    const tick = () => void guardTick((id, text) => sendToTask(id, text, 'continue', 'system', undefined, { origin: { kind: 'automation', jobId: 'server-security' } })).catch((e) => console.error(`[server-security] ${(e as Error).message}`));
    // A server updated from before Server Security gets its three choices once (#5178, offerToUpdatedServer). Remove
    // after 2027-06-30, with offerToUpdatedServer and wantsUpdateOffer: every server is past that update by then.
    const offer = () => void offerToUpdatedServer().catch((e) => console.error(`[server-security] offer: ${(e as Error).message}`));
    setTimeout(offer, 150_000).unref();
    setInterval(offer, 5 * 60_000).unref();
    setTimeout(tick, 120_000).unref();
    setInterval(tick, 5 * 60_000).unref();
  }
  // The MCP Registry's index for the connector catalog (connectorindex.ts): read now, fetched in the background.
  if (!DEMO) startConnectorIndex();
  // Model prices for Settings › AI cost, fetched again every 12 hours (prices.ts).
  startPrices(DATA_DIR);
  startPlanPrices(DATA_DIR);
  // A fresh server with no speech to text downloads the recommended local model once (dictate.ts speechFirstRun).
  if (!DEMO) setTimeout(() => void speechFirstRun().catch((e) => console.error('[speech] first run failed', e)), 60_000).unref();
  startReportTimers();
  startSiteReports();
  startOpenModelRefresh();
  if (!DEMO) refreshService.start(3_600_000, 60_000); // every provider's logins renewed on schedule (server/auth/refresh.ts)
  // Every person's nightly care task (retro.ts; new people too, so it checks again every hour).
  // Care (care.ts): stuck Bots go into their owner's failure log, checked every hour too.
  const retro = () => { try { ensureRetro(); } catch (e) { console.error('retro:', e); } try { careSweep(); } catch (e) { console.error('care:', e); } };
  retro();
  setInterval(retro, 3_600_000).unref();
  // Shared server: the /tmp folders of archived and deleted tasks go (tasktmp.ts).
  startTaskTmpSweep();
  // The server's own sign-in address on its Dreamshift network's public name (signinreturn.ts), when mesh.sh set it up.
  if (isServer() && !DEMO) startSigninReturn();
  startMobile(api, sendMedia, (req, socket, head, url, ctx) => void (keepUpgrade(ctx, socket) && browserWss.handleUpgrade(req, socket, head, (ws) => handleLiveView(ws, url, ctx))));
  // WhatsApp chats (whatsapp.ts): the links saved before connect again. Off with TASKDESK_WHATSAPP=off.
  if (!DEMO && process.env.TASKDESK_WHATSAPP !== 'off') startWhatsApp(isMultiplayer() ? listPeople().map((p) => p.id) : [null]);
  // The assistant chat on every messenger (channels.ts): the other adapters connect again too.
  if (!DEMO) {
    startChannels();
    startTelegram();
    startSlack();
    startDiscord();
    startEmail();
  }
  // Scheduled jobs without a title get one (a small-model call each, once).
  if (!DEMO) setTimeout(() => void nameJobs().catch(() => {}), 30_000).unref();
  // Issues follow their tasks (issues.ts): title, Done on Archive, the Bots' companies as groups.
  watchTasks();
  watchTaskApprovals();
  watchDevServers();
  // To-do reminders (todos.ts): a push to the person's phones and a note in the open apps.
  if (!DEMO)
    startTodoReminders((n) => {
      broadcast({ type: 'todo-due', person: n.person, title: n.title, body: n.body, ref: n.ref });
      notifyTodo(n).catch((e) => console.error(`[push] ${(e as Error).message}`));
    });
  if (!DEMO) {
    setLoginsIo({ push: notifyPerson, chat: notifyChat });
    startLogins();
    startSecretMoves(PORT);
    // The person's computer as a device of its own for their vaults: once linked, its vaults go to the phone too.
    if (isServer()) startComputerKeys();
  }
  startAwake();
  // Mac mode: the channel to the Dreamshift server, when one is set (macagent.ts).
  if (!isServer() && !DEMO) startMacAgent();
  if (!DEMO) startSystem(); // the demo keeps its made-up numbers
  // Server mode: each person's paired computer, while online, gets its own history (the page's "Your computer").
  if (isServer() && !DEMO)
    setComputerSource(() =>
      (isMultiplayer() ? listPeople().map((p) => p.id) : [null]).flatMap((person) => {
        const st = macStatusOf(person);
        if (!st.online || !st.info) return [];
        const there = listTasks().filter((t) => t.place === MAC_PLACE && (t.owner ?? null) === person && t.status === 'working').length;
        const sample = computerSample(st.info, there);
        return sample ? [{ person, sample }] : [];
      }),
    );
  if (!DEMO) startLoadHistory(); // one sample a minute for Settings › Load (loadhistory.ts)
  if (isServer() && !DEMO) void startBrowsers().catch((e) => {
    planBrowsers(false);
    console.error(`[browser] ${(e as Error).message}`);
  });
};
if (sdFd === null) server.listen(PORT, '127.0.0.1', onListening);
else server.listen({ fd: sdFd }, onListening);

// Server mode: a stop or restart of the service (deploy, `systemctl restart`) lets go of each session that runs behind
// the relay (deploy/taskdesk-relay.mjs): Claude Code, Codex and Antigravity go on in their units and recover() attaches
// to them again after the start (`detach`/`reattach` in runner.ts). Other sessions (incognito, other places) finish their
// current tool call first and end; recover() resumes them. The web UI keeps answering meanwhile
// (new messages wait for the restart). TASKDESK_DRAIN_SECONDS (default 30) caps the wait; deploy/taskdesk.service
// gives the service TimeoutStopSec on top of it. A second signal ends at once. The Mac keeps its old behavior.
if (isServer()) {
  let stopping = false;
  const onStop = (sig: NodeJS.Signals) => {
    if (stopping) process.exit(0);
    stopping = true;
    const secs = Number(process.env.TASKDESK_DRAIN_SECONDS ?? 30);
    console.log(`${sig}: ending sessions after their current tool call (at most ${secs}s)`);
    // The open apps hear it first, so they show "Updating your server…" (or "Dreamshift is restarting…") while it is
    // away instead of an error (serverupdate.ts restartNotice). Out at once, not in the next batch.
    try {
      const notice = restartNotice();
      noteStopping(notice);
      broadcast(notice);
      flushBatches();
    } catch (e) {
      console.error(`restart notice: ${(e as Error).message}`);
    }
    refreshService.stop();
    void drain(Math.max(0, secs) * 1000)
      .then((r) => console.log(`Stopped: ${r.detached} session(s) keep running in their unit and are attached again after the start; ${r.parked} at a safe point, ${r.forced} in a tool call go on after the start.`))
      .catch((e) => console.error(`drain: ${(e as Error).message}`))
      // Then the server browser closes properly (fresh sign-ins are written to the profile), at most 8 s.
      .then(() => Promise.race([stopBrowsers().catch(() => {}), new Promise((r) => setTimeout(r, 8_000))]))
      // Local connectors (chrome-devtools-mcp, …) end before the service does, not in its cgroup after it (issue #249).
      .then(() => stopConnectors().catch(() => 0))
      .finally(() => {
        flushUsage();
        // op's helpers are in sessions of their own; ended here, they cannot trip systemd's final kill (issue #249).
        endOpStrays({ all: true });
        process.exit(0);
      });
  };
  process.on('SIGTERM', onStop);
  process.on('SIGINT', onStop);
}

/** Runs `go` once the process on the other end of a unix socket connection is known (at once off Linux). */
function afterPeer(req: http.IncomingMessage, go: () => void) {
  const p = unixCallerOf(req.socket, callerRules);
  if (!p || unixCallerKnown(req.socket)) return go();
  void p.then((c) => {
    if (c.kind === 'agent' && c.failed) console.log(`[callers] a connection on a unix socket acts as an agent: ${c.why}`);
    go();
  });
}

/** The unix sockets this process listens on: the server and the socket file it bound (device + inode). */
const boundSockets = new Map<string, { admin: boolean; server: http.Server | null; id: SocketId | null }>();

/** TASKDESK_SOCKET: the same service on a unix socket too (0600), for a proxy on this machine (the mesh node's serve).
 *  `admin`: TASKDESK_ADMIN_SOCKET (X-Taskdesk-Person instead of the login header; Host as on the TCP port).
 *  Never takes a socket over: a socket file someone still accepts on stays (false, logged); only a dead one goes
 *  (unixsocket.ts). Processes started for agents and terminals get neither variable (env.ts). */
async function listenSocket(file: string, admin = false): Promise<boolean> {
  const entry = boundSockets.get(file) ?? { admin, server: null, id: null };
  boundSockets.set(file, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const claim = await claimSocketPath(file);
  if (!claim.ok) {
    console.error(`[socket] NOT listening on ${file}${admin ? ' (admin)' : ''}: ${claim.reason}. ${SECOND_INSTANCE_HINT}`);
    return false;
  }
  // An earlier server of ours on this path (its file is gone or stale): close it first. Node (libuv) removes the
  // path when a unix socket server closes, so closing it after the new listen would delete the new file.
  if (entry.server) {
    entry.server.close();
    entry.server = null;
    entry.id = null;
  }
  // Who connected (unixCallerOf) is known before the first request of a connection is looked at.
  const sock = http.createServer((req, res) => afterPeer(req, () => onRequest(req, res)));
  sock.on('connection', (c: net.Socket) => {
    if (admin) adminConns.add(c);
    else markSocketConn(c);
    void unixCallerOf(c, callerRules);
  });
  sock.on('upgrade', (req: http.IncomingMessage, s: import('node:stream').Duplex, head: Buffer) => {
    s.on('error', () => {});
    afterPeer(req, () => onUpgrade(req, s, head));
  });
  return new Promise((resolve) => {
    sock.once('error', (e) => {
      console.error(`[socket] cannot listen on ${file}: ${(e as Error).message}`);
      resolve(false);
    });
    // Created with 0600 right away (no moment where others could connect), then made sure with chmod.
    const umask = process.umask(0o177);
    try {
      sock.listen(file, () => {
        sock.on('error', (e) => console.error(`[socket] ${(e as Error).message}`));
        fs.chmodSync(file, 0o600);
        const st = statOrNull(file);
        entry.server = sock;
        entry.id = st ? socketIdOf(st) : null;
        console.log(`Dreamshift on ${file}${admin ? ' (admin)' : ''}`);
        resolve(true);
      });
    } finally {
      process.umask(umask);
    }
  });
}

/** Once a minute: is the file at each socket path still the socket we bound? Removed or replaced (another process
 *  took the path, or left a dead file there): bind it again the same safe way (a live listener there is only logged). */
async function checkSockets() {
  for (const [file, entry] of boundSockets) {
    const state = entry.id ? socketFileState(statOrNull(file), entry.id) : 'missing';
    if (state === 'ok') continue;
    console.error(`[socket] ${file} is ${!entry.id ? 'not bound' : state === 'missing' ? 'gone' : 'no longer our socket'}: binding it again`);
    if (await listenSocket(file, entry.admin)) console.log(`[socket] ${file} is ours again`);
  }
}

if (SOCKET && !(await listenSocket(SOCKET))) {
  console.error(`[socket] exiting: ${SOCKET} belongs to another running process`);
  process.exit(1);
}
if (ADMIN_SOCKET) await listenSocket(ADMIN_SOCKET, true);
if (boundSockets.size) setInterval(() => void checkSockets().catch((e) => console.error(`[socket] ${(e as Error).message}`)), 60_000).unref();
