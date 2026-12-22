// The window's live connection (`/ws`, web/App.tsx) finds out that it no longer carries. Browsers neither send nor show
// WebSocket pings, so the window asks itself: after 10 s without any message from the service it sends
// `{"type":"ping"}` and the service answers `{"type":"pong"}` at once (server/index.ts). No message at all within the
// deadline after a ping: the connection is dead (a lost path, a VPN that dropped, a laptop that slept) and the window
// connects again. A probe (the window comes to the front, the network comes back, a send got no answer) asks at once,
// with the same deadline: a shorter one dropped slow but working connections (a server busy for a few seconds, a big
// frame on a slow link). Every message counts as an answer, so a busy connection never pings.
//
// Before a service answered one ping, a missing answer proves nothing (an older service ignores pings): then only the
// old rule holds, no message for 50 s while the service sends its heartbeat every 20 s. Times are compared with the
// clock, never counted in timer ticks: a hidden tab runs its timers late. Pure, tested in liveprobe.test.ts.

/** A ping after this long without any message from the service. */
export const IDLE_PING_MS = 10_000;
/** The answer to a ping must come within this. */
export const PONG_DEADLINE_MS = 10_000;
/** The old rule, while the service is not known to answer pings: no message for this long with heartbeats on. */
export const SILENCE_MS = 50_000;
/** How often the window checks. */
export const CHECK_MS = 2_000;

export type Probe = {
  /** when the last message of the service came (any message, also a heartbeat or a pong) */
  lastMsg: number;
  /** when the ping that waits for an answer went out, else null */
  pingAt: number | null;
  /** this service answered a ping on this connection: a missing answer means a dead connection */
  pongs: boolean;
  /** this service sends heartbeats (`hb`) */
  heartbeats: boolean;
};

export const fresh = (now: number): Probe => ({ lastMsg: now, pingAt: null, pongs: false, heartbeats: false });

/** What to do now: nothing, send a ping, or drop the connection as dead. */
export function check(p: Probe, now: number): 'ok' | 'ping' | 'dead' {
  if (p.pingAt !== null) {
    if (p.pongs && now - p.pingAt > PONG_DEADLINE_MS) return 'dead';
  } else if (now - p.lastMsg >= IDLE_PING_MS) return 'ping';
  if (!p.pongs && p.heartbeats && now - p.lastMsg > SILENCE_MS) return 'dead';
  return 'ok';
}

/** A ping goes out now. A ping that still waits keeps its time, so probes in a row never put the verdict off. */
export function pinged(p: Probe, now: number): Probe {
  return p.pingAt !== null ? p : { ...p, pingAt: now };
}

/** A message of the service came (`pong`: it was the answer to a ping). */
export function received(p: Probe, now: number, kind?: 'pong' | 'hb'): Probe {
  return { ...p, lastMsg: now, pingAt: null, pongs: p.pongs || kind === 'pong', heartbeats: p.heartbeats || kind === 'hb' };
}
