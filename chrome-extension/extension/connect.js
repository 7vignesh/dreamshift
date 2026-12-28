import { ARM_MS, bridgeErrorText, confirmState, fetchFailText, hostOf, originOf, pairUrl, permissionsPage, shouldRetry, waitConnected } from './shared.js'

const $ = (id) => document.getElementById(id)

// Inside a frame a hostile page could lay this page, invisible, over a button of its own: show nothing at all.
const framed = (() => { try { return window.top !== window } catch { return true } })()
const status = () => chrome.runtime.sendMessage({ type: 'status' }).catch(() => null)

/** Chrome's Local network access permission for this extension ('granted', 'denied', 'prompt'), '' when Chrome does not say. */
async function lnaState() {
  // Chrome 145 and newer split it; the old name stays an alias of both.
  for (const name of ['loopback-network', 'local-network-access']) {
    try { return (await navigator.permissions.query({ name })).state } catch {}
  }
  return ''
}

async function main() {
  if (framed) { document.documentElement.textContent = ''; return }
  // Read the code once and drop it from the address bar and history.
  const params = new URLSearchParams(location.hash.slice(1))
  history.replaceState(null, '', location.pathname)
  const server = params.get('s') || ''
  const code = params.get('c') || ''
  const tab = await chrome.tabs.getCurrent().catch(() => null)
  const now = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => null)
  const st = confirmState({ framed, inTab: !!tab, server, code, current: now?.configured ? now.server : '' })

  if (st.state === 'no-tab') { $('notab').hidden = false; return }
  if (st.state === 'bad') { $('bad').hidden = false; return }

  // The primary button stays off until the page was visible for ARM_MS (no fast-click into it), and again after it hid.
  let armed = null
  let timer = 0
  const arm = (btn) => {
    armed = btn
    btn.disabled = true
    clearTimeout(timer)
    if (document.visibilityState === 'visible') timer = setTimeout(() => { btn.disabled = false }, ARM_MS)
  }
  document.addEventListener('visibilitychange', () => { if (armed && !armed.dataset.busy) arm(armed) })

  $('host').textContent = originOf(server)
  $('ask').hidden = false
  if (st.state === 'replace') {
    $('replaceNote').hidden = false
    $('oldHost').textContent = st.replaces
    $('ok').textContent = 'Continue'
  }
  arm($('ok'))

  const openPerms = () => void chrome.tabs.create({ url: permissionsPage(location.origin) })
  for (const id of ['perm', 'perm2', 'perm3']) $(id).addEventListener('click', openPerms)
  const only = (id) => { for (const p of ['ask', 'replace', 'wait', 'fail', 'done']) $(p).hidden = p !== id }

  // Shows "Connected" only once the service worker's bridge connection is accepted, else what is wrong.
  const verify = async () => {
    $('waitHost').textContent = originOf(server)
    only('wait')
    // Wakes the service worker, then waits for its bridge to be accepted (shared.js waitConnected).
    await chrome.runtime.sendMessage({ type: 'reconnect' }).catch(() => null)
    const error = await waitConnected(server, status)
    if (!error) {
      $('doneHost').textContent = hostOf(server)
      only('done')
      return
    }
    $('failText').textContent = bridgeErrorText(error, server)
    // A refused key needs a new Connect from Dreamshift; replaced also stops retrying until the person asks again.
    $('failKeep').hidden = !shouldRetry(error)
    $('retry').hidden = error === 'unauthorized'
    $('perm3').hidden = error !== 'unreachable'
    only('fail')
  }
  $('retry').addEventListener('click', () => void verify())

  const pair = async (btn, err, perm) => {
    btn.dataset.busy = '1'
    btn.disabled = true
    $(err).hidden = true
    $(perm).hidden = true
    const failed = (text, lna = false) => {
      $(err).textContent = text
      $(err).hidden = false
      $(perm).hidden = !lna
      delete btn.dataset.busy
      btn.disabled = false
    }
    let r
    try {
      // text/plain keeps this a simple request (no preflight); the server answers with CORS for extension origins.
      r = await fetch(pairUrl(server), { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ code }), credentials: 'omit' })
    } catch {
      // No answer at all ("Failed to fetch"): Chrome's Local network access, or nothing listens there.
      return failed(fetchFailText(server, await lnaState()), true)
    }
    const j = await r.json().catch(() => ({}))
    if (!r.ok || typeof j.token !== 'string' || j.token.length < 32) return failed(`Could not connect: ${j.error || `Dreamshift answered ${r.status}.`}`)
    await chrome.storage.local.set({ server, token: j.token, off: false })
    armed = null
    await verify()
  }

  $('ok').addEventListener('click', () => {
    if (st.state !== 'replace') return void pair($('ok'), 'err', 'perm')
    // The second, explicit step: name both servers once more.
    $('ask').hidden = true
    $('oldHost2').textContent = st.replaces
    $('newHost2').textContent = originOf(server)
    $('replace').hidden = false
    arm($('ok2'))
  })
  $('ok2').addEventListener('click', () => void pair($('ok2'), 'err2', 'perm2'))
  for (const id of ['cancel', 'cancel2', 'close', 'close2']) $(id).addEventListener('click', () => window.close())
}

main()
