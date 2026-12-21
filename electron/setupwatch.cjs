// The desktop app watches a new server set itself up (docs/deploy.md, "Without SSH"): every 3 s it reads the server's
// sealed report from the setup relay and opens it (setupclaim.cjs), checks from outside that the server's Dreamshift
// network is reachable (443/tcp: Headscale's /health over https; 3478/udp: a STUN binding request), and hands the invite
// link over once it is there. The rules of what it believes are setupclaim.cjs createTracker (seq grows, the server's
// host and IP are pinned from the first report except for the installer's host fallback; a 404 after a report ends it).
// No Electron here: main.cjs shows the views (the tour's setup wizard, web/ServerWizard.tsx). Tested in setupwatch.test.cjs.
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const claim = require('./setupclaim.cjs');

/** Headscale answers /health with {"status":"pass"} (hscontrol/handlers.go HealthHandler, in the pinned version). */
async function healthCheck(host, { fetchImpl = fetch, timeoutMs = 6000 } = {}) {
  try {
    const r = await fetchImpl(`https://${host}/health`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return false;
    const j = await r.json().catch(() => ({}));
    return j.status === 'pass';
  } catch {
    return false;
  }
}

/** A STUN answer from host:3478 proves that UDP reaches the server's relay (Headscale's embedded DERP's STUN). */
function stunCheck(host, { port = 3478, timeoutMs = 2500, tries = 3, dgramImpl = dgram } = {}) {
  return new Promise((resolve) => {
    const sock = dgramImpl.createSocket('udp4');
    const tx = crypto.randomBytes(12);
    let n = 0;
    let timer = null;
    const done = (ok) => {
      clearTimeout(timer);
      try {
        sock.close();
      } catch {}
      resolve(ok);
    };
    const send = () => {
      if (n++ >= tries) return done(false);
      sock.send(claim.stunRequest(tx), port, host, (err) => err && done(false));
      timer = setTimeout(send, timeoutMs);
    };
    sock.on('error', () => done(false));
    sock.on('message', (msg) => {
      if (claim.stunParse(msg, tx)) done(true);
    });
    send();
  });
}

/**
 * A watcher for one token. onView(view) after every poll; onJoin(code, view) once per new invite link (only a code for
 * the pinned server, never after the setup ended); onEnd(ended, view) once when it ends ('joined', 'expired', 'gone'
 * after a 404 that follows a report, 'tampered' when a report names another server): the watcher then stops by
 * itself and the caller forgets the token. `relay` must be https (plain http only on this computer). `deps` lets the
 * tests run it without a network.
 */
function createWatcher({ token, relay = process.env.TASKDESK_SETUP_RELAY || claim.RELAY, onView = () => {}, onJoin = () => {}, onEnd = () => {}, expect = {}, intervalMs = 3000, firewallEveryMs = 15_000, deps = {} }) {
  const fetchImpl = deps.fetch || fetch;
  const now = deps.now || Date.now;
  const health = deps.health || ((h) => healthCheck(h, { fetchImpl }));
  const stun = deps.stun || ((h) => stunCheck(h));
  const t = claim.parseToken(token);
  const tracker = claim.createTracker(expect); // expect.ip: pinned before the first report (Create my server)
  const badRelay = !claim.relayOk(relay);
  let keys = null;
  let checks = {};
  let lastFw = 0;
  let fwRunning = false;
  let lastCode = '';
  let timer = null;
  let stopped = false;
  let error = badRelay ? 'TASKDESK_SETUP_RELAY must be an https address (plain http only on this computer).' : '';

  async function firewall() {
    const st = tracker.state;
    if (fwRunning || tracker.ended || !claim.firewallDue(st, now()) || now() - lastFw < firewallEveryMs) return;
    if (checks.tcp === 'ok' && checks.udp === 'ok') return;
    // Only the pinned host (including the installer's fallback) may receive network checks.
    const host = tracker.pin.meshHost;
    if (!host || String(st.server.meshHost || '').toLowerCase() !== host) return;
    fwRunning = true;
    lastFw = now();
    if (!checks.tcp) checks = { tcp: 'checking', udp: 'checking' };
    const [tcp, udp] = await Promise.all([health(host), stun(host)]);
    if (tracker.pin.meshHost === host) checks = { tcp: tcp ? 'ok' : 'fail', udp: udp ? 'ok' : 'fail' };
    fwRunning = false;
    if (!stopped && tracker.pin.meshHost === host) onView(view());
  }

  const view = () => tracker.view({ checks, now: now(), error });

  async function poll() {
    if (stopped) return;
    if (badRelay) return void onView(view());
    try {
      keys ??= await claim.deriveKeys(t.key, t.id);
      const r = await fetchImpl(claim.stateUrl(relay, t.id), { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
      if (r.status === 404) {
        error = '';
        tracker.gone(); // nothing yet, or (after a report) deleted after the join: the end
      } else if (r.ok) {
        const j = await r.json();
        const host = tracker.pin.meshHost;
        if (tracker.report(await claim.open(j.sealed, keys, t.id)) && tracker.pin.meshHost !== host) {
          checks = {};
          lastFw = 0;
        }
        error = '';
      } else {
        error = `The setup relay answered ${r.status}. Trying again.`;
      }
    } catch (e) {
      error = /open|belongs|damaged/.test(String(e?.message)) ? e.message : 'The setup relay cannot be reached from this computer right now. Trying again.';
    }
    if (stopped) return;
    const v = view();
    onView(v);
    if (tracker.ended) {
      stopped = true;
      return void onEnd(tracker.ended, v);
    }
    if (v.phase === 'ready' && v.join.code !== lastCode) {
      lastCode = v.join.code;
      onJoin(v.join.code, v);
    }
    void firewall();
    timer = setTimeout(poll, intervalMs);
  }

  return {
    id: t.id,
    start() {
      void poll();
      return this;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    view,
    get ended() {
      return tracker.ended;
    },
  };
}

/**
 * A server Dreamshift itself created at a hosting company (Create my server: the person picked it, paid for it and knows
 * its address) joins as soon as its invite link is there, without asking again: a Cancel there would leave a new server
 * nobody reaches. Only when the report names the provider's own IPv4 of that server (the watcher pins it too). A setup
 * whose token came in a link, or a server set up by hand, keeps the question.
 */
function joinsAtOnce(made, view) {
  const ip = made && made.ip;
  return Boolean(ip && view && view.server && view.server.ip === ip && view.join && view.join.code);
}

/** A join is the setup's own only when its invite link is for the network host the watcher pinned for that server. */
function joinIsSetups(view, code) {
  const host = view && view.server && view.server.meshHost;
  return Boolean(host && claim.joinHost(code) === String(host).toLowerCase());
}

module.exports = { healthCheck, stunCheck, createWatcher, joinsAtOnce, joinIsSetups };
