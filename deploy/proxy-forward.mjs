// A local HTTP proxy that forwards to one upstream HTTP proxy and adds its login, so the server browser needs no proxy
// password (Dreamshift's exits are URLs without credentials, TASKDESK_BROWSER_EXITS). Typical use: a residential or ISP
// proxy as the "careful" exit for sites with hard bot checks. Plain Node, no dependencies.
//
// Installed by scripts/server/browser-exit.sh to /usr/local/lib/taskdesk/proxy-forward.mjs and run by
// taskdesk-exit-forward@<name>.service (deploy/), one unit per exit:
//   LISTEN       127.0.0.1:<port> (from /etc/taskdesk/exits/<name>.env); loopback only, never a public address
//   the upstream from the systemd credential "upstream" (/etc/taskdesk/exits/<name>.upstream, root 0600):
//                one line http://user:pass@host:port (user and password URL-encoded), or host:port:user:pass
// UPSTREAM in the environment works too (for a test), the credential wins.
//
// CONNECT (https) and plain http both work. The upstream login is added to every request; a login the client sends
// is dropped.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

function upstreamText() {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir) {
    try {
      return fs.readFileSync(path.join(dir, 'upstream'), 'utf8').trim();
    } catch {
      // no credential: the environment below
    }
  }
  return (process.env.UPSTREAM || '').trim();
}

/** { host, port, auth } from "http://user:pass@host:port" or "host:port:user:pass". */
export function parseUpstream(text) {
  if (/^https?:\/\//i.test(text)) {
    const u = new URL(text);
    if (!u.hostname) return null;
    const user = decodeURIComponent(u.username);
    const pass = decodeURIComponent(u.password);
    // URL drops a default port (http://host:80 gives u.port ''), as proxyPort in server/browserproxy.ts knows.
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port, auth: user ? `${user}:${pass}` : '' };
  }
  const [host, port, user, ...rest] = text.split(':');
  if (!host || !port) return null;
  return { host, port: Number(port), auth: user ? `${user}:${rest.join(':')}` : '' };
}

export function parseListen(text) {
  const m = /^(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/.exec(text || '127.0.0.1:25346');
  return m ? { host: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]) } : null;
}

function main() {
  const up = parseUpstream(upstreamText());
  if (!up || !Number.isInteger(up.port)) {
    console.error('proxy-forward: no upstream (credential "upstream" or UPSTREAM)');
    process.exit(1);
  }
  // LISTEN_PORT: the old name, a port on 127.0.0.1.
  const listen = parseListen(process.env.LISTEN || (process.env.LISTEN_PORT ? `127.0.0.1:${process.env.LISTEN_PORT}` : ''));
  if (!listen) {
    console.error('proxy-forward: LISTEN must be 127.0.0.1:<port> (loopback only)');
    process.exit(1);
  }
  const authLine = up.auth ? `Proxy-Authorization: Basic ${Buffer.from(up.auth).toString('base64')}\r\n` : '';

  net
    .createServer((client) => {
      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) {
          if (buf.length > 65536) client.destroy();
          return;
        }
        client.off('data', onData);
        const rest = buf.subarray(end + 4);
        const isConnect = /^CONNECT /i.test(buf.subarray(0, 8).toString('latin1'));
        let lines = buf.subarray(0, end).toString('latin1').split('\r\n').filter((l) => !/^proxy-authorization:/i.test(l));
        // Plain http: one request per connection, so the upstream never mixes two clients' requests.
        if (!isConnect) lines = lines.filter((l) => !/^(proxy-)?connection:/i.test(l)).concat('Connection: close');
        const head = `${lines.join('\r\n')}\r\n${authLine}\r\n`;
        const upstream = net.connect(up.port, up.host, () => {
          upstream.write(Buffer.from(head, 'latin1'));
          if (rest.length) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.setTimeout(120_000, () => upstream.destroy());
        upstream.on('error', () => client.destroy());
        upstream.on('close', () => client.destroy());
        client.on('error', () => upstream.destroy());
        client.on('close', () => upstream.destroy());
      };
      client.on('data', onData);
      client.on('error', () => {});
    })
    .listen(listen.port, listen.host, () => console.log(`proxy-forward: listening on ${listen.host}:${listen.port}`));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
