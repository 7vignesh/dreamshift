// Dreamshift Chrome Bridge: emulates a browser-level CDP endpoint on top of chrome.debugger.
// Protocol with the Dreamshift server (/chromebridge, through the desktop app's relay or on this computer):
//   in:  {cid, label?, id, method, params, sessionId} | {cid, helloClient:{label}} | {cid, clientGone:true} | {reload:true} | {pong:1}
//        | {ctl:n, listTabs:true} | {ctl:n, cid, shareTab:tabId} | {ctl:n, cid, unshareTab:tabId} | {ctl:n, wakeTab:tabId}
//   out: {cid, id, result|error} | {cid, method, params, sessionId} | {hello:...} | {tabs:n} | {claims:[...]} | {ping:1}
//        | {ctlReply:n, result|error}
// Several clients (agents) can connect at once; per-tab claims keep two agents from driving the same tab simultaneously.
// A client sees only the tabs it opened (and their popups). The person's other tabs stay invisible to it until the
// server shares one with it (shareTab, asked for by the agent through Dreamshift's API); unshareTab takes it back.
import { CONFIG } from './config.js'
import { bridgeProof, closeReason, isRelay, linkState, shouldRetry, validServer } from './shared.js'

const CLAIM_IDLE_MS = 5 * 60_000
const PING_MS = 20_000
const STALE_WS_MS = 50_000

let ws = null
let tabCount = 0
let reconnectTimer = null
let lastRx = 0
const clients = new Map() // cid -> {label, discover, autoAttach, sessions: Map<sessionId, tabId>, tabSession: Map<tabId, sessionId>, own: Set<tabId>, shared: Set<tabId>, via: Map<popup tabId, shared tabId it came from>}
const claims = new Map() // tabId -> {cid, label, since, lastAt, targetId, title, url}
const attached = new Set() // tabIds the debugger is attached to
const childTab = new Map() // child (oopif) sessionId -> tabId
const known = new Map() // tabId -> targetId, for destroyed events
const log = (...a) => console.log('[taskdesk-bridge]', ...a)

// wsReady: the connection is open and, through the desktop app's relay, its challenge answered (nothing else goes out before).
let wsReady = false
// Why the last connection ended before or after it was ready (shared.js closeReason), for the popup and the confirm
// page: '' while connected or never tried.
let lastError = ''
function send(o) { if (ws && ws.readyState === 1 && wsReady) ws.send(JSON.stringify(o)) }
// A client sees and uses only the tabs it opened (and their popups) and the tabs shared with it (and their popups, for
// as long as the share lasts: an OAuth or payment window of a shared tab goes back with it).
const mayUse = (s, tabId) => !!s && (s.own.has(tabId) || s.shared.has(tabId) || s.shared.has(s.via.get(tabId)))
function state(cid, label) {
  if (!clients.has(cid)) clients.set(cid, { label: label || '', discover: false, autoAttach: false, sessions: new Map(), tabSession: new Map(), own: new Set(), shared: new Set(), via: new Map() })
  const s = clients.get(cid)
  if (label) s.label = label
  return s
}

// Where to connect: what the confirm page saved (chrome.storage.local {server, token}), else a config.js written by
// a developer install (the store build ships an empty one). Disconnect saves {off: true}: then config.js is ignored too.
let cfg = { server: '', token: '' }
let cfgLoaded = false
async function loadCfg() {
  const s = await chrome.storage.local.get(['server', 'token', 'off', 'stopped'])
  if (s.off) cfg = { server: '', token: '' }
  else if (s.server && s.token) cfg = { server: s.server, token: s.token }
  else if (CONFIG.server && CONFIG.token) cfg = { server: CONFIG.server, token: CONFIG.token }
  else cfg = { server: '', token: '' }
  if (!cfgLoaded && !lastError && typeof s.stopped === 'string' && !shouldRetry(s.stopped)) lastError = s.stopped
  cfgLoaded = true
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !('server' in changes || 'token' in changes || 'off' in changes)) return
  void chrome.storage.local.remove('stopped').catch(() => {}).then(loadCfg).then(() => {
    closeBridge(4003, 'config changed')
    lastError = ''
    connect()
  })
})

function wsUrl() {
  const base = String(cfg.server || '').replace(/\/+$/, '')
  // The desktop app's relay (Dreamshift network): no token in the address; the server asks a challenge (onAuth).
  if (isRelay(base)) return base
  // The Dreamshift service on this computer (loopback only, validServer): the token in the address never leaves it.
  return `${base}?token=${encodeURIComponent(cfg.token || '')}`
}
function configured() {
  return !!(cfg.server && cfg.token && validServer(cfg.server))
}

// --- connection ---------------------------------------------------------------
function resetBridge() {
  wsReady = false
  tabCount = 0
  for (const cid of [...clients.keys()]) dropClient(cid)
  claims.clear()
  for (const tabId of [...attached]) maybeDetach(tabId)
}
function closeBridge(code, reason) {
  const cur = ws
  ws = null
  resetBridge()
  if (cur) { try { cur.close(code, reason) } catch {} }
}
function connect() {
  clearTimeout(reconnectTimer)
  if (!cfgLoaded) { void loadCfg().then(connect); return }
  if (!configured()) {
    closeBridge(4003, 'not configured')
    return
  }
  if (!shouldRetry(lastError)) return
  if (ws) {
    if (ws.readyState === 1 && Date.now() - lastRx > STALE_WS_MS) {
      closeBridge(4002, 'stale')
    } else if (ws.readyState <= 1) {
      return
    }
  }
  try { ws = new WebSocket(wsUrl()) } catch { return retry() }
  lastRx = Date.now()
  const relay = isRelay(cfg.server)
  const token = cfg.token
  const hostPort = relay ? new URL(cfg.server.replace(/^ws/, 'http')).host : ''
  let authed = !relay
  wsReady = false
  const sock = ws
  const ready = async () => {
    if (ws !== sock || sock.readyState !== 1) return
    wsReady = true
    lastError = ''
    void chrome.storage.local.remove('stopped').catch(() => {})
    log('connected')
    const tabs = await pageTargets().catch(() => [])
    if (ws !== sock || sock.readyState !== 1) return
    for (const t of tabs) known.set(t.tabId, t.id)
    send({
      hello: {
        version: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] ?? 'Chrome',
        userAgent: navigator.userAgent,
        extensionVersion: chrome.runtime.getManifest().version,
        tabCount: tabs.length,
      },
    })
    tabCount = tabs.length
    publishClaims()
  }
  ws.onopen = () => {
    if (ws !== sock) return
    lastRx = Date.now()
    if (authed) void ready()
  }
  ws.onmessage = (e) => {
    if (ws !== sock) return
    lastRx = Date.now()
    let m; try { m = JSON.parse(e.data) } catch { return }
    if (!authed) {
      // Relay: first the server's challenge, answered with the proof (never the token), then {authed}.
      if (typeof m?.challenge === 'string' && /^[0-9a-f]{64}$/.test(m.challenge)) {
        void bridgeProof(token, m.challenge, hostPort).then((auth) => { if (ws === sock) try { sock.send(JSON.stringify({ auth })) } catch {} })
      } else if (m?.authed === true) {
        authed = true
        void ready()
      }
      return
    }
    onMessage(m)
  }
  const me = ws
  ws.onclose = (e) => {
    log('closed', e?.code)
    if (ws !== me) return // replaced by a newer connection (config changed)
    lastError = closeReason(e?.code)
    ws = null
    resetBridge()
    if (shouldRetry(lastError)) retry()
    else void chrome.storage.local.set({ stopped: lastError }).catch(() => {})
  }
  ws.onerror = () => {}
}
function retry() { clearTimeout(reconnectTimer); reconnectTimer = setTimeout(connect, 3000) }
setInterval(() => {
  if (ws && ws.readyState === 1) {
    if (!wsReady) return
    if (Date.now() - lastRx > STALE_WS_MS) {
      try { ws.close(4002, 'stale') } catch {}
      return
    }
    send({ ping: 1 })
  } else {
    connect()
  }
}, PING_MS)
chrome.alarms.create('reconnect', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener(() => connect())
chrome.runtime.onStartup.addListener(connect)
chrome.runtime.onInstalled.addListener(connect)
connect()

// --- the popup and the confirm page ask for the status (only the extension's own pages can send this) -------------
// 'reconnect' (the confirm page right after pairing): load the saved config and connect now, also when the saved
// values did not change (storage.onChanged does not fire then).
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return
  if (m?.type === 'reconnect') {
    void chrome.storage.local.remove('stopped').catch(() => {}).then(loadCfg).then(() => {
      if (ws && !wsReady) closeBridge(4003, 'reconnect')
      lastError = ''
      connect()
      reply({ ok: true })
    })
    return true
  }
  if (m?.type !== 'status') return
  const statusPayload = () => {
    const now = Date.now()
    const inUse = [...claims.values()].filter((c) => now - c.lastAt < CLAIM_IDLE_MS && clients.has(c.cid))
    return {
      configured: configured(),
      server: cfg.server,
      // Connected only once the server accepted this Chrome (shared.js linkState).
      ...linkState(ws?.readyState, wsReady),
      error: lastError,
      tabs: tabCount,
      claims: inUse.map((c) => ({ label: c.label || 'An agent', url: c.url || '' })),
    }
  }
  if (!cfgLoaded) {
    void loadCfg().then(() => reply(statusPayload()), () => reply(statusPayload()))
    return true
  }
  reply(statusPayload())
})

// --- targets & claims ---------------------------------------------------------
async function pageTargets() {
  const all = await chrome.debugger.getTargets()
  // Chrome refuses debugger access to its own pages and other extensions' pages, so those are not offered
  return all.filter((t) => t.type === 'page' && t.tabId != null && !/^(chrome|chrome-extension|chrome-untrusted|devtools|edge|about:(?!blank)|view-source|chrome-search)/.test(t.url))
}
const info = (t, openerId) => ({ targetId: t.id, type: 'page', title: t.title, url: t.url, attached: Boolean(t.attached), canAccessOpener: false, browserContextId: 'default', ...(openerId ? { openerId } : {}) })
async function targetForTab(tabId, tries = 10) {
  for (let i = 0; i < tries; i++) {
    const t = (await pageTargets()).find((x) => x.tabId === tabId)
    if (t) return t
    await new Promise((r) => setTimeout(r, 150))
  }
}
async function targetById(id) { return (await pageTargets()).find((t) => t.id === id) }

function publishClaims() {
  const now = Date.now()
  const list = []
  for (const [tabId, c] of claims) {
    if (now - c.lastAt >= CLAIM_IDLE_MS || !clients.has(c.cid)) {
      claims.delete(tabId)
      continue
    }
    list.push({ tabId, targetId: c.targetId, title: c.title, url: c.url, cid: c.cid, label: c.label, since: c.since })
  }
  send({ claims: list })
}

let tabCountTimer = null
function scheduleTabCount() {
  if (tabCountTimer) return
  tabCountTimer = setTimeout(async () => {
    tabCountTimer = null
    const tabs = await pageTargets().catch(() => null)
    if (tabs) { tabCount = tabs.length; send({ tabs: tabs.length }) }
  }, 500)
}

function acquireClaim(tabId, cid, label, meta) {
  const now = Date.now()
  const s = state(cid, label)
  const existing = claims.get(tabId)
  if (existing) {
    if (existing.cid === cid) {
      existing.lastAt = now
      if (s.label) existing.label = s.label
      if (meta?.id) existing.targetId = meta.id
      if (meta?.title != null) existing.title = meta.title
      if (meta?.url != null) existing.url = meta.url
      return
    }
    const holderAlive = clients.has(existing.cid) && (now - existing.lastAt < CLAIM_IDLE_MS)
    if (holderAlive) {
      const who = existing.label || `agent #${existing.cid}`
      const tabDesc = meta?.title || existing.title || meta?.url || existing.url
      const what = tabDesc ? `Tab "${tabDesc}"` : 'This tab'
      throw new Error(`${what} is currently claimed by another agent (${who}). Open a new tab or wait until it finishes.`)
    }
    // Stale claim: detach old client cleanly before handing the tab over.
    const old = clients.get(existing.cid)
    const oldSid = old?.tabSession.get(tabId)
    if (old && oldSid) {
      old.sessions.delete(oldSid)
      old.tabSession.delete(tabId)
      send({ cid: existing.cid, method: 'Target.detachedFromTarget', params: { sessionId: oldSid, reason: 'claim_expired' } })
    }
  }
  claims.set(tabId, {
    cid,
    label: s.label,
    since: now,
    lastAt: now,
    targetId: meta?.id || known.get(tabId) || '',
    title: meta?.title || '',
    url: meta?.url || '',
  })
  publishClaims()
}

function releaseClaim(tabId, cid) {
  const existing = claims.get(tabId)
  if (!existing) return
  if (cid != null && existing.cid !== cid) return
  claims.delete(tabId)
  publishClaims()
}

function newSession(cid, tabId) {
  const s = state(cid)
  const existing = s.tabSession.get(tabId)
  if (existing) return existing
  const sessionId = `c${cid}t${tabId}`
  s.sessions.set(sessionId, tabId); s.tabSession.set(tabId, sessionId)
  return sessionId
}
function clearChildTabs(tabId) {
  for (const [sid, t] of childTab) if (t === tabId) childTab.delete(sid)
}
function tabInUse(tabId) {
  for (const s of clients.values()) if (s.tabSession.has(tabId)) return true
  return false
}
const attaching = new Map() // tabId -> the attach in flight
async function ensureAttached(tabId) {
  if (attached.has(tabId)) return
  // Clients send several commands at once to a new session (Network.enable, Page.enable, ...): they all wait for one
  // attach. A second chrome.debugger.attach fails with "Another debugger is already attached".
  let p = attaching.get(tabId)
  if (!p) {
    p = chrome.debugger.attach({ tabId }, '1.3').then(() => {
      attached.add(tabId)
      if (!tabInUse(tabId)) {
        void maybeDetach(tabId)
        return
      }
      // keep timers/rendering running although the tab is in the background
      chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
    }).finally(() => attaching.delete(tabId))
    attaching.set(tabId, p)
  }
  await p
  if (!attached.has(tabId)) throw new Error('detached')
}
async function maybeDetach(tabId) {
  if (tabInUse(tabId)) return
  clearChildTabs(tabId)
  if (attached.delete(tabId)) chrome.debugger.detach({ tabId }).catch(() => {})
}
function dropClient(cid) {
  const s = clients.get(cid); if (!s) return
  clients.delete(cid)
  let changed = false
  for (const [tabId, c] of [...claims]) {
    if (c.cid === cid) { claims.delete(tabId); changed = true; maybeDetach(tabId) }
  }
  for (const tabId of s.tabSession.keys()) maybeDetach(tabId)
  if (changed) publishClaims()
}
async function virtualAttach(cid, t, openerId) {
  const s = state(cid)
  const had = s.tabSession.get(t.tabId)
  if (had) return had // announced already (createTarget and onCreated both get here for an agent's own new tab)
  const sessionId = newSession(cid, t.tabId)
  send({ cid, method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { ...info(t, openerId), attached: true }, waitingForDebugger: false } })
  return sessionId
}

// --- sharing the person's own tabs (asked for by the server, never by a client) -------------------------------
function claimHolder(tabId, cid) {
  const c = claims.get(tabId)
  if (!c || c.cid === cid || !clients.has(c.cid) || Date.now() - c.lastAt >= CLAIM_IDLE_MS) return null
  return c
}
async function listTabs() {
  const ok = new Map((await pageTargets()).map((t) => [t.tabId, t]))
  const tabs = await chrome.tabs.query({})
  const now = Date.now()
  return tabs.filter((tab) => ok.has(tab.id)).map((tab) => {
    const c = claims.get(tab.id)
    const live = c && clients.has(c.cid) && now - c.lastAt < CLAIM_IDLE_MS
    return { id: tab.id, targetId: ok.get(tab.id).id, title: tab.title || '', url: tab.url || '', active: !!tab.active, ...(tab.discarded || tab.frozen ? { asleep: true } : {}), ...(live ? { claimedBy: { cid: c.cid, label: c.label || '' } } : {}) }
  })
}
async function shareTab(cid, tabId) {
  const s = clients.get(cid); if (!s) throw new Error('unknown client')
  const holder = claimHolder(tabId, cid)
  if (holder) throw new Error(`Tab "${holder.title || holder.url || tabId}" is in use by another agent (${holder.label || `agent #${holder.cid}`}). Share another tab or wait until it finishes.`)
  const t = await targetForTab(tabId, 2)
  if (!t) throw new Error(`No tab ${tabId} that Chrome lets an agent control (it is closed, or a chrome:// or extension page).`)
  const woke = await wakeTab(tabId)
  s.shared.add(tabId)
  // Announced now, but no claim and no debugger yet: those come with the client's first command to the tab.
  if (s.autoAttach) await virtualAttach(cid, t)
  return { tabId, targetId: t.id, title: t.title, url: t.url, ...(woke ? { woke: true } : {}) }
}
// A tab Chrome put to sleep (Memory Saver discards it, Energy Saver freezes it) answers no page script until it
// loads again: Runtime calls hang. Sharing it is a request to work in it now, so it loads again first (a discarded
// tab has lost its page state already; Chrome reloads it the same way when the person clicks it).
async function wakeTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab || !(tab.discarded || tab.frozen)) return false
  await chrome.tabs.reload(tabId)
  const until = Date.now() + 6000 // under the server's 8 s control timeout
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 300))
    const t = await chrome.tabs.get(tabId).catch(() => null)
    if (!t || (t.status === 'complete' && !t.discarded && !t.frozen)) break
  }
  return true
}
function unshareTab(cid, tabId) {
  const s = clients.get(cid); if (!s) return { ok: true }
  s.shared.delete(tabId)
  // The tab and the popups that came from it; a tab the agent opened itself stays its own.
  const gone = [tabId, ...[...s.via].filter(([, root]) => root === tabId).map(([popup]) => popup)]
  for (const t of gone) {
    s.via.delete(t)
    if (s.own.has(t)) continue
    const sid = s.tabSession.get(t)
    if (sid) {
      s.sessions.delete(sid); s.tabSession.delete(t)
      send({ cid, method: 'Target.detachedFromTarget', params: { sessionId: sid, reason: 'unshared' } })
    }
    releaseClaim(t, cid)
    maybeDetach(t)
  }
  return { ok: true }
}
async function onCtl(m) {
  const tabId = Number(m.shareTab ?? m.unshareTab ?? m.wakeTab)
  try {
    let result
    if (m.listTabs) result = await listTabs()
    else if (m.shareTab != null) result = await shareTab(m.cid, tabId)
    else if (m.unshareTab != null) result = unshareTab(m.cid, tabId)
    else if (m.wakeTab != null) result = { woke: await wakeTab(tabId) }
    else throw new Error('unknown control request')
    send({ ctlReply: m.ctl, result })
  } catch (e) {
    send({ ctlReply: m.ctl, error: String(e?.message ?? e) })
  }
}

// --- command handling ---------------------------------------------------------
async function onMessage(m) {
  if (m.ping || m.pong) return
  if (m.reload) return chrome.runtime.reload()
  if (m.ctl != null) return onCtl(m)
  if (m.helloClient && m.cid != null) { state(m.cid, m.helloClient.label); return }
  if (m.clientGone) return dropClient(m.cid)
  const { cid, label, id, method, params = {}, sessionId } = m
  const reply = (result) => send({ cid, id, result })
  const fail = (e) => send({ cid, id, error: { code: -32000, message: String(e?.message ?? e) } })
  const s = state(cid, label)
  try {
    if (sessionId) {
      const tabId = s.sessions.get(sessionId) ?? childTab.get(sessionId)
      if (tabId == null || !s.tabSession.has(tabId) || !mayUse(s, tabId)) throw new Error('unknown session ' + sessionId)
      acquireClaim(tabId, cid, s.label)
      if (method === 'Page.bringToFront') return reply({}) // never steal focus
      try {
        await ensureAttached(tabId)
        const target = s.sessions.has(sessionId) ? { tabId } : { tabId, sessionId }
        return reply(await chrome.debugger.sendCommand(target, method, params))
      } catch (e) {
        // a tab Chrome does not let us control (restricted page): answer enable-style calls so clients do not give up
        if (/Cannot access|Cannot attach|not allowed/i.test(String(e?.message)) && /\.(enable|setAutoAttach|runIfWaitingForDebugger)$/.test(method)) return reply({})
        throw e
      }
    }
    switch (method) {
      case 'Browser.getVersion':
        return reply({ protocolVersion: '1.3', product: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] ?? 'Chrome', revision: '', userAgent: navigator.userAgent, jsVersion: '' })
      case 'Target.setDiscoverTargets':
        s.discover = params.discover
        reply({})
        if (s.discover) for (const t of await pageTargets()) if (mayUse(s, t.tabId)) send({ cid, method: 'Target.targetCreated', params: { targetInfo: info(t) } })
        return
      case 'Target.setAutoAttach':
        s.autoAttach = params.autoAttach
        reply({})
        // existing tabs are only discovered, not auto-attached: attach happens lazily when a client asks for one
        // (keeps the 'debugging' banner and CPU cost off the tabs nobody works on). Tabs the server shared with this
        // client before it got here are announced now.
        if (s.autoAttach) {
          for (const tabId of s.shared) {
            if (claimHolder(tabId, cid)) continue
            const t = await targetForTab(tabId, 2)
            if (t) await virtualAttach(cid, t)
            else s.shared.delete(tabId)
          }
        }
        return
      case 'Target.getTargets':
        return reply({ targetInfos: (await pageTargets()).filter((t) => mayUse(s, t.tabId)).map((t) => info(t)) })
      case 'Target.getTargetInfo': {
        const mine = (await pageTargets()).filter((t) => mayUse(s, t.tabId))
        const t = params.targetId ? mine.find((x) => x.id === params.targetId) : mine[0]
        if (!t) throw new Error('no such target')
        return reply({ targetInfo: info(t) })
      }
      case 'Target.attachToTarget': {
        const t = await targetById(params.targetId); if (!t || !mayUse(s, t.tabId)) throw new Error('no such target')
        acquireClaim(t.tabId, cid, s.label, t)
        const sid = newSession(cid, t.tabId)
        reply({ sessionId: sid })
        return
      }
      case 'Target.detachFromTarget': {
        const tabId = s.sessions.get(params.sessionId)
        if (tabId != null) {
          s.sessions.delete(params.sessionId)
          s.tabSession.delete(tabId)
          releaseClaim(tabId, cid)
          maybeDetach(tabId)
        }
        return reply({})
      }
      case 'Target.createTarget': {
        const tab = await chrome.tabs.create({ url: params.url || 'about:blank', active: false })
        s.own.add(tab.id)
        acquireClaim(tab.id, cid, s.label, { url: params.url || 'about:blank' })
        const t = await targetForTab(tab.id)
        if (!t) { releaseClaim(tab.id, cid); throw new Error('tab did not appear') }
        acquireClaim(tab.id, cid, s.label, t)
        reply({ targetId: t.id })
        if (s.autoAttach) await virtualAttach(cid, t)
        return
      }
      case 'Target.closeTarget': {
        const t = await targetById(params.targetId); if (!t || !mayUse(s, t.tabId)) throw new Error('no such target')
        acquireClaim(t.tabId, cid, s.label, t)
        await chrome.tabs.remove(t.tabId)
        releaseClaim(t.tabId)
        return reply({ success: true })
      }
      case 'Target.activateTarget': return reply({}) // background only: never switch the user's tab
      case 'Target.getBrowserContexts': return reply({ browserContextIds: [] })
      case 'Target.createBrowserContext': return reply({ browserContextId: 'default' })
      default:
        log('browser-level method not handled, answering {}:', method)
        return reply({})
    }
  } catch (e) { fail(e) }
}

// --- events: debugger -> clients ----------------------------------------------
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId; if (tabId == null) return
  if (method === 'Target.attachedToTarget' && params?.sessionId) childTab.set(params.sessionId, tabId)
  if (method === 'Target.detachedFromTarget' && params?.sessionId) childTab.delete(params.sessionId)
  for (const [cid, s] of clients) {
    const top = s.tabSession.get(tabId); if (!top) continue
    send({ cid, method, params, sessionId: source.sessionId ?? top })
  }
})
chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId; attached.delete(tabId)
  clearChildTabs(tabId)
  releaseClaim(tabId)
  for (const [cid, s] of clients) {
    const top = s.tabSession.get(tabId); if (!top) continue
    send({ cid, method: 'Target.detachedFromTarget', params: { sessionId: top, reason } })
    s.sessions.delete(top); s.tabSession.delete(tabId)
  }
})

// --- events: tabs -> clients --------------------------------------------------
chrome.tabs.onCreated.addListener(async (tab) => {
  scheduleTabCount()
  const t = await targetForTab(tab.id); if (!t) return
  known.set(t.tabId, t.id)
  const opener = tab.openerTabId != null ? claims.get(tab.openerTabId)?.cid ?? null : null
  const openerId = tab.openerTabId != null ? known.get(tab.openerTabId) : undefined
  for (const [cid, s] of clients) {
    // Only the agent's own tabs: the ones it opened, popups of a tab it drives, and tabs shared with it. A tab the
    // person opens stays theirs: no agent sees it unless it is shared.
    if (opener === cid && mayUse(s, tab.openerTabId)) {
      if (s.own.has(tab.openerTabId)) s.own.add(tab.id)
      else s.via.set(tab.id, s.via.get(tab.openerTabId) ?? tab.openerTabId)
    }
    if (!mayUse(s, tab.id)) continue
    if (s.discover) send({ cid, method: 'Target.targetCreated', params: { targetInfo: info(t, openerId) } })
    if (s.autoAttach) await virtualAttach(cid, t, openerId)
  }
})
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (!change.url && !change.title) return
  const t = await targetForTab(tabId, 2); if (!t) return
  known.set(t.tabId, t.id)
  const c = claims.get(tabId)
  if (c && (change.url || change.title)) {
    if (t.title) c.title = t.title
    if (t.url) c.url = t.url
    publishClaims()
  }
  for (const [cid, s] of clients) if (s.discover && mayUse(s, tabId)) send({ cid, method: 'Target.targetInfoChanged', params: { targetInfo: info(t) } })
})
chrome.tabs.onRemoved.addListener((tabId) => {
  scheduleTabCount()
  attached.delete(tabId)
  clearChildTabs(tabId)
  releaseClaim(tabId)
  for (const [cid, s] of clients) {
    const top = s.tabSession.get(tabId)
    if (top) { s.sessions.delete(top); s.tabSession.delete(tabId) }
    const was = mayUse(s, tabId)
    s.own.delete(tabId); s.shared.delete(tabId); s.via.delete(tabId)
    const targetId = known.get(tabId)
    if (was && s.discover && targetId) send({ cid, method: 'Target.targetDestroyed', params: { targetId } })
  }
  known.delete(tabId)
})
setInterval(async () => { for (const t of await pageTargets().catch(() => [])) known.set(t.tabId, t.id) }, 5000)
