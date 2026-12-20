// The phone apps set a server up on their own (TAS-291, docs/phone-setup.md): the same "Create my server" flow
// (createflow.cjs with cloudcreate.cjs) and the same setup watcher (setupwatch.cjs with setupclaim.cjs) as the desktop
// app, run unchanged in a hidden web view of the iPhone and Android app (electron/phoneloader.js loads these files there
// with a small require). The app draws the models this file emits and sends the person's actions back; it does the
// network calls itself (`request`: no CORS in a web view for a provider's API) and keeps three small records for it.
//
// The provider token stays in this web view's memory only, as in the desktop app: it comes in with the `token` action,
// goes only into the Authorization header of the provider's own API (makeHttp) and is dropped after the create.
// Nothing here writes it anywhere; `persist` gets the pending record (no token), the setup and the created list.
//
// host: {
//   request({url, method, headers, body}) → Promise<{status, body}>   the app's own HTTP (https only)
//   emit(msg)                    {type: 'model', model} | {type: 'watch', view} | {type: 'join', code, control, ip, auto}
//                                | {type: 'end', why, view} | {type: 'persist', key, value} | {type: 'texts', texts}
//   saved: {pending, setup, created}   what `persist` wrote before (the app hands it back at start)
//   tz, channel                  the phone's time zone; the app's update channel (stable, beta, edge)
//   now?, setTimer?, wait?       tests
// }
// Tested in phonesetup.test.cjs (a fake Hetzner and a fake relay behind `request`).
'use strict';

const cc = require('./cloudcreate.cjs');
const claim = require('./setupclaim.cjs');
const { createFlow } = require('./createflow.cjs');
const { createWatcher, healthCheck, joinsAtOnce } = require('./setupwatch.cjs');

const HOSTS_OK = /^https:\/\//;

/** A fetch on the app's HTTP: what makeHttp, the watcher and the health check need (status, ok, json, text). */
function fetchVia(request) {
  return async (url, init = {}) => {
    const u = String(url);
    if (!HOSTS_OK.test(u)) throw new Error('Only https addresses.');
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k] = String(v);
    const r = await request({ url: u, method: init.method || 'GET', headers, body: typeof init.body === 'string' ? init.body : init.body == null ? null : String(init.body) });
    const text = r && typeof r.body === 'string' ? r.body : '';
    const status = Number(r && r.status) || 0;
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      text: async () => text,
      json: async () => JSON.parse(text || 'null'),
    };
  };
}

/** A record the app keeps for us: read at once from `saved`, every change sent with `persist`. */
function kept(host, key, empty) {
  let value = host.saved && host.saved[key] != null ? host.saved[key] : empty;
  const put = (v) => {
    value = v;
    host.emit({ type: 'persist', key, value: v });
  };
  return { get: () => value, put };
}

function phoneSetup(host) {
  const fetchImpl = fetchVia(host.request);
  const pending = kept(host, 'pending', null);
  const setup = kept(host, 'setup', null);
  const createdKept = kept(host, 'created', []);
  const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const store = { read: () => clone(pending.get()), write: (r) => pending.put(clone(r)), clear: () => pending.put(null) };
  const same = (a, b) => a.provider === b.provider && String(a.id) === String(b.id);
  const created = {
    read: () => clone(createdKept.get()),
    add: (e) => createdKept.put([...createdKept.get().filter((x) => !same(x, e)), { ...e, id: String(e.id) }]),
    update: (provider, id, patch) => createdKept.put(createdKept.get().map((x) => (same(x, { provider, id }) ? { ...x, ...patch } : x))),
    remove: (provider, id) => createdKept.put(createdKept.get().filter((x) => !same(x, { provider, id }))),
  };
  let watcher = null;

  function watch(s) {
    if (watcher) watcher.stop();
    watcher = createWatcher({
      token: s.claim,
      expect: s.server && s.server.ip ? { ip: s.server.ip } : {},
      onView: (view) => host.emit({ type: 'watch', view }),
      // `auto`: a server this flow created joins without asking (joinsAtOnce); any other setup asks once.
      onJoin: (code, view) => host.emit({ type: 'join', code, control: view.join ? view.join.host : '', ip: (s.server && s.server.ip) || '', auto: joinsAtOnce(s.server, view) }),
      onEnd: (why, view) => {
        watcher = null;
        host.emit({ type: 'end', why, view });
      },
      deps: {
        fetch: fetchImpl,
        health: (h) => healthCheck(h, { fetchImpl }),
        // A web view cannot send UDP: 3478/udp is not checked from the phone and counts as open, so the screen names
        // only what it checked (443/tcp, as on the computer); the relay's UDP is only needed for direct connections.
        stun: async () => true,
        ...(host.now ? { now: host.now } : {}),
      },
    }).start();
  }

  /** The setup wizard's texts for a server Dreamshift does not rent (web/setupflow.ts S6–S9, the desktop app's
   *  tourSetupModel in electron/main.cjs): each hosting company's steps and setup text, the one command (S8) and the
   *  coding agent's prompt (S9), all for the setup token being watched. English: the app translates the steps. */
  function texts(token) {
    const channel = host.channel || '';
    const providers = claim.CREATE.map((p) => {
      const data = claim.pasteFor(token, p.id, channel);
      return { ...p, steps: claim.createSteps(p.id), userData: data, prompt: claim.agentPrompt(p.id, data) };
    });
    return { providers, line: claim.oneLine(token, channel), prompt: claim.anyPrompt(token, channel) };
  }
  const sendTexts = (s) => host.emit({ type: 'texts', texts: texts(s.claim) });

  let provider = '';
  const flow = createFlow({
    emit: (model) => {
      provider = model.provider || provider;
      host.emit({ type: 'model', model });
    },
    makeToken: () => claim.makeToken(),
    userData: (c, kind) => claim.userData(c, kind, host.channel || ''),
    publicKeys: () => [], // no SSH key on a phone: the server is reached over the Dreamshift network only
    tz: host.tz || 'UTC',
    // The words of a phone (Vultr's Any IPv4, "from this phone"): cloudcreate.cjs factsOf.
    device: 'phone',
    fetchImpl,
    store,
    created,
    onCreated: ({ claim: token, server }) => {
      const consoleUrl = cc.PROVIDERS[provider] ? cc.PROVIDERS[provider].consoleUrl(String(server.id)) : '';
      const s = { claim: token, server: { provider, id: String(server.id), name: server.name || '', ip: server.ip || '', consoleUrl }, at: host.now ? host.now() : Date.now() };
      setup.put(s);
      watch(s);
    },
    ...(host.wait ? { wait: host.wait } : {}),
    ...(host.now ? { now: host.now } : {}),
    ...(host.setTimer ? { setTimer: host.setTimer } : {}),
  });

  return {
    /** Opens the provider list (or `raw.provider`'s token step); a setup that runs already is watched again. */
    start(raw = {}) {
      const s = setup.get();
      if (s && s.claim) {
        watch(s);
        if (!s.server) sendTexts(s);
      }
      flow.start(raw);
    },
    /** The steps at another hosting company, the one command or a coding agent (S6–S9): a setup token watched from
     *  now on (the one being watched, if any) and its texts. A rented server's own setup replaces it (onCreated). */
    async setupStart() {
      let s = setup.get();
      if (!s || !s.claim) {
        s = { claim: await claim.makeToken(), server: null, at: host.now ? host.now() : Date.now() };
        setup.put(s);
      }
      if (!watcher) watch(s);
      sendTexts(s);
    },
    /** One action of the screen; `token` only with the `token` action (the pasted provider token, memory only). */
    async act(action, params = {}, token = '') {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(params || {})) p.set(k, String(v));
      return flow.act(action, p, async () => token);
    },
    /** Joined (the app paired) or given up: the setup and its server leave the lists. */
    forget({ joined = false } = {}) {
      const s = setup.get();
      if (watcher) watcher.stop();
      watcher = null;
      if (s && s.server && joined) created.remove(s.server.provider, s.server.id);
      setup.put(null);
    },
    /** What is going on: a create under way, a setup watched, the servers made and not joined. */
    state: () => ({ creating: flow.creating(), watching: !!watcher, setup: setup.get() ? { server: clone(setup.get().server) } : null, created: created.read() }),
    stop() {
      if (watcher) watcher.stop();
      watcher = null;
      flow.leave();
    },
  };
}

module.exports = { phoneSetup, fetchVia };
