// The person's connector gateway (kit/lib/gateway.mjs) for their own computer, through Dreamshift's web port. The
// desktop app's proxy on the Dreamshift network (docs/mesh.md) reaches only the server's web port, and the gateway
// listens on loopback only. So Dreamshift forwards
//   /gateway/u/<person>/connectors and /gateway/u/<person>/mcp/<name>
// to that person's own gateway on 127.0.0.1, and nothing else: only the person the request comes from (their Dreamshift
// network login), only these two paths. The gateway still checks its bearer key (the gateway key) on every call, as
// before; Dreamshift passes it on and never reads it.
import http from 'node:http';
import { relayStatus } from './relaystatus.ts';

const PATH = /^\/gateway(\/u\/([a-z0-9][a-z0-9-]{0,62})\/(?:connectors|mcp\/[A-Za-z0-9][A-Za-z0-9._-]{0,79})\/?)$/;
export const DEFAULT_GATEWAY_PORT = 7391;

/**
 * Where a /gateway/… request goes (pure): the gateway's port and path, or null (not such a path, another person's, or no
 * gateway). Shared server: only the person's own (`person`), on their port of people.json. Server of one person: its
 * gateway's port (TASKDESK_KIT_GATEWAY_PORT, else the kit's default).
 */
export function gatewayTarget(
  pathname: string,
  search: string,
  { person, multi, portOf, singlePort = DEFAULT_GATEWAY_PORT }: { person: string | null; multi: boolean; portOf: (id: string) => number | undefined; singlePort?: number },
): { port: number; path: string } | null {
  const m = PATH.exec(pathname);
  if (!m) return null;
  let port: number | undefined;
  if (multi) {
    if (!person || m[2] !== person) return null;
    port = portOf(person);
  } else {
    if (person) return null;
    port = singlePort;
  }
  if (!port || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { port, path: `${m[1]}${search}` };
}

/** The port of the gateway of a server of one person: TASKDESK_KIT_GATEWAY_PORT, else 7391. */
export function singleGatewayPort(env = process.env): number {
  const n = Number(env.TASKDESK_KIT_GATEWAY_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_GATEWAY_PORT;
}

const HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'cookie', 'x-taskdesk-net']);

/** Forwards the request to the gateway on 127.0.0.1 and streams the answer back (MCP answers may be server-sent events). */
export function proxyGateway(req: http.IncomingMessage, res: http.ServerResponse, target: { port: number; path: string }) {
  const headers: http.OutgoingHttpHeaders = {};
  // x-taskdesk-grant*: an approval's headers come only from Dreamshift itself (vaultmcp.ts, straight to 127.0.0.1), never
  // from a client through here, so a client with the gateway key cannot pass off its own as an approval.
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k) && !k.startsWith('tailscale-') && !k.startsWith('x-taskdesk-grant')) headers[k] = v;
  headers.host = `127.0.0.1:${target.port}`;
  const fail = () => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Your connector gateway on the server does not answer.' }));
    } else {
      res.destroy();
    }
  };
  const up = http.request({ host: '127.0.0.1', port: target.port, method: req.method, path: target.path, headers }, (r) => {
    if (res.destroyed || res.writableEnded) {
      r.destroy();
      return;
    }
    r.on('error', fail);
    r.on('aborted', fail);
    res.writeHead(relayStatus(r.statusCode), r.headers);
    r.pipe(res);
  });
  up.on('error', fail);
  req.on('error', () => up.destroy());
  res.on('close', () => {
    if (!res.writableFinished) up.destroy();
  });
  req.pipe(up);
}

/**
 * The whole /gateway/… request as server/index.ts runs it: the Host check (DNS rebinding), the caller's own gateway only,
 * else 404 (the same answer for another person's path, a wrong Host and no gateway: nothing tells who is on the server).
 */
export function handleGateway(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  person: string | null,
  { allowed, multi, portOf, singlePort }: { allowed: (req: http.IncomingMessage) => boolean; multi: boolean; portOf: (id: string) => number | undefined; singlePort: number },
) {
  const target = allowed(req) ? gatewayTarget(url.pathname, url.search, { person, multi, portOf, singlePort }) : null;
  if (!target) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }
  proxyGateway(req, res, target);
}
