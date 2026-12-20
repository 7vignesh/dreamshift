#!/usr/bin/env node
// The port audit and the status file of the server's security hardening (scripts/server/secure.sh runs it as root;
// server/serversecurity.ts reads the file and is the spec of its fields). No dependencies: node:fs and node:child_process.
//
//   node secure.mjs status --out FILE [--state S] [--action A] [--message M] [--network N] [--ssh S]
//                         [--revert-at MS] [--hardened 0|1]
//
// It reads the rest itself: every listening port (`ss -H -tulnp`) against the firewall (`ufw status`): a port the
// internet reaches is `open`, one ufw drops is `blocked`, one only on loopback or the private network is `private`.
// Also the firewall, automatic updates and fail2ban. The file is written atomically, root-owned, readable by all
// (it names ports and programs only, never a secret).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The server's own Dreamshift network node is a tailscaled (deploy/taskdesk-mesh.service, --port=41642): name it so,
 *  so a report or an agent never calls it "Tailscale" (Dreamshift does not use Tailscale, TAS-298). Pure. */
export function listenerName(what, proto, port) {
  return what === 'tailscaled' && proto === 'udp' && port === 41642 ? 'Dreamshift network (tailscaled)' : what;
}

/** `ss -H -tulnp` → listening sockets {proto, addr, port, what?}. Pure. */
export function parseSs(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5) continue;
    const proto = f[0] === 'tcp' || f[0] === 'udp' ? f[0] : null;
    if (!proto) continue;
    const local = f[4];
    const m = /^(.*):(\d+|\*)$/.exec(local);
    if (!m || m[2] === '*') continue;
    let addr = m[1];
    if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
    addr = addr.replace(/%.*$/, '');
    const port = Number(m[2]);
    const what = listenerName(/users:\(\("([^"]+)"/.exec(line)?.[1] ?? '', proto, port);
    out.push({ proto, addr: addr || '*', port, ...(what ? { what } : {}) });
  }
  return out;
}

/** `ufw status` → {active, allow: [{proto|null, from, to, iface|null}]} (inbound ALLOW rules from anywhere). Pure. */
export function parseUfw(text) {
  const lines = String(text || '').split('\n');
  const active = lines.some((l) => /^Status:\s*active\b/.test(l));
  const allow = [];
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    const m = /^(.+?)\s{2,}(ALLOW(?: IN)?)\s{2,}(.+)$/.exec(line);
    if (!m) continue;
    const to = m[1].replace(/\s*\(v6\)$/, '').trim();
    if (!/^Anywhere/.test(m[3].trim())) continue;
    const iface = / on (\S+)/.exec(to)?.[1] ?? null;
    const target = to.replace(/ on \S+/, '').trim();
    if (target === 'Anywhere') {
      allow.push({ proto: null, from: 1, to: 65535, iface });
      continue;
    }
    const p = /^(\d+)(?::(\d+))?(?:\/(tcp|udp))?$/.exec(target);
    if (p) allow.push({ proto: p[3] ?? null, from: Number(p[1]), to: Number(p[2] ?? p[1]), iface });
  }
  return { active, allow };
}

const isLoopback = (a) => /^(::ffff:)?127\./.test(a) || a === '::1' || a === 'localhost';
/** The Dreamshift network's addresses (its Headscale hands out 100.64.0.0/10 and fd7a:115c:a1e0::/48): never from the internet. */
const isPrivateNet = (a) => {
  const m = /^100\.(\d+)\./.exec(a);
  if (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return true;
  return /^fd7a:115c:a1e0:/i.test(a);
};

/** Whether the internet reaches each listening port. Pure. */
export function audit(sockets, ufw) {
  const seen = new Set();
  const rows = [];
  for (const s of sockets) {
    let exposure;
    if (isLoopback(s.addr) || isPrivateNet(s.addr)) exposure = 'private';
    else if (!ufw.active) exposure = 'open';
    else {
      // A rule for every interface wins over one for a single interface ("Anywhere on tailscale0", which every
      // Tailscale server has and which would else make every port look private).
      const fits = ufw.allow.filter((r) => (r.proto === null || r.proto === s.proto) && s.port >= r.from && s.port <= r.to);
      exposure = fits.some((r) => !r.iface) ? 'open' : fits.length ? 'private' : 'blocked';
    }
    const key = `${s.proto}/${s.port}/${exposure}/${s.what ?? ''}`;
    if (seen.has(key)) continue; // the same port on 0.0.0.0 and [::]
    seen.add(key);
    rows.push({ proto: s.proto, port: s.port, addr: s.addr, exposure, ...(s.what ? { what: s.what.slice(0, 64) } : {}) });
  }
  const rank = { open: 0, blocked: 1, private: 2 };
  return rows.sort((a, b) => rank[a.exposure] - rank[b.exposure] || a.port - b.port || a.proto.localeCompare(b.proto)).slice(0, 200);
}

/** Automatic updates on: unattended-upgrades enabled in apt's periodic config. Pure. */
export function updatesOn(text) {
  return /APT::Periodic::Unattended-Upgrade\s+"1"/.test(String(text || ''));
}

/** The args of `status` → the status object (with what was read here). Pure. */
export function statusOf(args, read) {
  const out = { at: Date.now() };
  for (const k of ['state', 'action', 'message', 'network', 'ssh']) if (args[k]) out[k] = String(args[k]).slice(0, 600);
  if (args['revert-at'] && Number(args['revert-at']) > 0) out.revertAt = Number(args['revert-at']);
  out.hardened = args.hardened === '1';
  out.firewall = read.ufw.active;
  out.updates = read.updates;
  out.fail2ban = read.fail2ban;
  out.ports = audit(read.sockets, read.ufw);
  return out;
}

function sh(bin, args) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 });
  } catch (e) {
    return String(e?.stdout ?? '');
  }
}

function argsOf(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)$/.exec(argv[i]);
    if (m) out[m[1]] = argv[++i] ?? '';
  }
  return out;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== 'status') {
    console.error('usage: secure.mjs status --out FILE [--state S] [--action A] [--message M] [--network N] [--ssh S] [--revert-at MS] [--hardened 0|1]');
    process.exit(2);
  }
  const args = argsOf(rest);
  if (!args.out) throw new Error('--out is needed');
  let auto = '';
  try {
    auto = fs.readFileSync('/etc/apt/apt.conf.d/20auto-upgrades', 'utf8');
  } catch {}
  const read = {
    sockets: parseSs(sh('ss', ['-H', '-tulnp'])),
    ufw: parseUfw(sh('ufw', ['status'])),
    updates: updatesOn(auto),
    fail2ban: sh('systemctl', ['is-active', 'fail2ban']).trim() === 'active',
  };
  const status = statusOf(args, read);
  fs.mkdirSync(path.dirname(args.out), { recursive: true, mode: 0o755 });
  const tmp = `${args.out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, args.out);
  const open = status.ports.filter((p) => p.exposure === 'open');
  console.log(`firewall ${status.firewall ? 'on' : 'off'}, updates ${status.updates ? 'on' : 'off'}, fail2ban ${status.fail2ban ? 'on' : 'off'}; open to the internet: ${open.map((p) => `${p.port}/${p.proto}${p.what ? ` (${p.what})` : ''}`).join(', ') || 'nothing'}`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
