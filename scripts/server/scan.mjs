#!/usr/bin/env node
// Server Security's scan report (docs/server-security.md): turns what scripts/server/scan.sh collected as root (Trivy
// JSON, apt, the kernel, listening programs, containers, the CISA KEV list) into /var/lib/taskdesk-security/scan.json,
// the one file the service, the Server Security bot and the root broker read. No dependencies.
//
//   node scan.mjs report --raw DIR --out FILE [--ignore FILE] [--ignores-json FILE] [--now MS]
//
// What a finding is: one package at one version in one place (the host, one container image, the running kernel),
// with all its CVEs. Its `level` says what it means on THIS server:
//   act    in CISA KEV (known exploited), or a fix exists and it is reachable from the internet (HIGH or CRITICAL),
//          or a CRITICAL host package with a fix
//   watch  a fix exists but nothing reaches it from the internet, or CRITICAL without a fix yet
//   info   the rest, and whatever an ignore entry covers (never a KEV finding)
// `exposed` is a fact, not a guess: a host package owns a program that listens on a port the internet reaches
// (secure.mjs's audit), or a container publishes a port on a public address (Docker's published ports bypass ufw).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit, listenerName, parseSs, parseUfw } from './secure.mjs';

export const SCAN_VERSION = 1;
const SEV = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, LOW: 0, UNKNOWN: 0 };
const sevRank = (s) => SEV[s] ?? 0;
const MAX_FINDINGS = 400;
const MAX_CVES = 20;

/** `apt list --upgradable` → {security, other}: [{pkg, to, from, suites}]. A suite named *-security marks a security update. Pure. */
export function parseApt(text) {
  const security = [];
  const other = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^([a-z0-9][a-z0-9+.-]*)\/(\S+)\s+(\S+)\s+\S+(?:\s+\[upgradable from: ([^\]]+)\])?/.exec(line.trim());
    if (!m) continue;
    const row = { pkg: m[1], to: m[3], ...(m[4] ? { from: m[4] } : {}), suites: m[2].split(',') };
    (row.suites.some((s) => /-security$/.test(s)) ? security : other).push(row);
  }
  return { security, other };
}

/** host.txt (key=value lines) → the kernel and reboot state. Pure. */
export function parseHost(text) {
  const kv = {};
  for (const line of String(text || '').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return {
    running: kv.running || '',
    newest: kv.newest || '',
    rebootRequired: kv.reboot_required === '1',
    rebootPkgs: (kv.reboot_pkgs || '').split(/\s+/).filter(Boolean).slice(0, 50),
    bootedAt: kv.booted_at || '',
  };
}

/** The CISA KEV feed → a Set of CVE ids. Pure. */
export function kevSet(json) {
  const out = new Set();
  for (const v of json?.vulnerabilities ?? []) if (typeof v?.cveID === 'string') out.add(v.cveID);
  return out;
}

/** listeners.tsv: proto, port, addr, program, exe, package (one line per listening socket with its program). Pure. */
export function parseListeners(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const [proto, port, addr, what, exe, pkg] = line.split('\t');
    if ((proto !== 'tcp' && proto !== 'udp') || !/^\d+$/.test(port || '')) continue;
    out.push({ proto, port: Number(port), addr: addr || '*', what: listenerName(what || '', proto, Number(port)), exe: exe && exe !== '-' ? exe : '', pkg: pkg && pkg !== '-' ? pkg : '' });
  }
  return out;
}

/**
 * containers.tsv: owner, name, image, image id, ports (docker ps). `published`: the ports published on an address other
 * than loopback ("0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:5432->5432/tcp" → 8080/tcp). Pure.
 */
export function parseContainers(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const [owner, name, image, id, ports] = line.split('\t');
    if (!image) continue;
    const p = ports && ports !== '-' ? ports : '';
    const published = [];
    for (const m of p.matchAll(/(\[[^\]]*\]|[0-9.]+|::):(\d+)(?:-\d+)?->\d+(?:-\d+)?\/(tcp|udp)/g)) {
      const addr = m[1].replace(/^\[|\]$/g, '');
      if (/^127\./.test(addr) || addr === '::1') continue;
      if (!published.some((x) => x.port === Number(m[2]) && x.proto === m[3])) published.push({ port: Number(m[2]), proto: m[3] });
    }
    out.push({ owner: owner || 'root', name: name || '', image, id: id || '', ports: p.slice(0, 300), published });
  }
  return out;
}

/**
 * Whether the internet reaches a container. System Docker writes its own iptables rules, so a port it publishes on a
 * public address is reachable whatever ufw says. Rootless Docker publishes through rootlesskit, an ordinary program:
 * there ufw decides (`openPorts`, from the port table). Pure.
 */
export function containerPublic(c, openPorts) {
  if (!c.published?.length) return false;
  if (c.owner === 'root') return true;
  return c.published.some((p) => openPorts.has(`${p.proto}/${p.port}`));
}

/** /etc/taskdesk/security-ignore: `<target regex> <package regex>  # why`. Bad lines are skipped. Pure. */
export function parseIgnoreFile(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const why = (/#\s*(.*)$/.exec(raw)?.[1] || '').trim();
    const parts = raw.replace(/#.*$/, '').trim().split(/\s+/).filter(Boolean);
    if (parts.length !== 2) continue;
    try {
      out.push({ target: new RegExp(parts[0]), pkg: new RegExp(`^(?:${parts[1]})$`), reason: why || 'in /etc/taskdesk/security-ignore' });
    } catch {}
  }
  return out;
}

/** ignores.json (the broker's `ignore` entries): [{id, reason, until}], only those not run out. Pure. */
export function liveIgnores(list, now) {
  return (Array.isArray(list) ? list : []).filter((x) => x && typeof x.id === 'string' && typeof x.reason === 'string' && Number(x.until) > now);
}

const fid = (...parts) => crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);

/**
 * The scan's raw parts → the report. Pure: everything it needs comes in `input`.
 * input: {now, trivy: [{kind: 'host'|'image', image?, data}], kev: Set, host, apt, listeners, ufw, containers,
 *         ignoreRules, ignores, errors, trivyVersion, dbAt, kevAt}
 */
export function buildReport(input) {
  const now = input.now ?? Date.now();
  const kev = input.kev ?? new Set();
  const host = input.host ?? parseHost('');
  const ufw = input.ufw ?? { active: false, allow: [] };
  const listeners = input.listeners ?? [];
  const containers = input.containers ?? [];
  const errors = [...(input.errors ?? [])];

  // The internet reaches these programs (same rule as the port table: ufw, loopback, the private network).
  const ports = audit(listeners.map((l) => ({ proto: l.proto, addr: l.addr, port: l.port, ...(l.what ? { what: l.what } : {}) })), ufw);
  const openPorts = new Set(ports.filter((p) => p.exposure === 'open').map((p) => `${p.proto}/${p.port}`));
  const publicExe = new Map(); // exe path or package → "443/tcp (headscale)"
  for (const l of listeners) {
    // Per socket: tailscaled on 100.x:443 is private even when headscale's 443 on the public address is open.
    if (audit([{ proto: l.proto, addr: l.addr, port: l.port }], ufw)[0]?.exposure !== 'open') continue;
    const label = `${l.port}/${l.proto}${l.what ? ` (${l.what})` : ''}`;
    if (l.exe) publicExe.set(`exe:${l.exe}`, label);
    if (l.pkg) publicExe.set(`pkg:${l.pkg}`, label);
  }
  for (const c of containers) c.public = containerPublic(c, openPorts);
  // scan.sh scans an image once, under the first name it sees. Containers that run the same image under another tag
  // have the same id, so they count for its findings too.
  const containersOf = (image) => {
    const ids = new Set(containers.filter((c) => c.image === image && c.id && c.id !== '-').map((c) => c.id));
    return containers.filter((c) => c.image === image || ids.has(c.id));
  };

  const groups = new Map();
  const kernel = { running: host.running, newest: host.newest, cves: new Set(), kev: new Set(), critical: 0, fixed: new Set() };
  const runningVer = host.running.replace(/-generic$|-aws$|-azure$|-gcp$|-oracle$|-kvm$/, '');
  for (const src of input.trivy ?? []) {
    for (const r of src.data?.Results ?? []) {
      const target = String(r.Target ?? '');
      for (const v of r.Vulnerabilities ?? []) {
        const pkg = String(v.PkgName ?? '');
        const installed = String(v.InstalledVersion ?? '');
        const cve = String(v.VulnerabilityID ?? '');
        const sev = String(v.Severity ?? 'UNKNOWN');
        const fix = String(v.FixedVersion ?? '');
        if (src.kind === 'host' && /^linux-(image|modules|headers|tools|objects|signatures|buildinfo|cloud-tools)/.test(pkg)) {
          // Only the running kernel counts; the others are headers or a newer kernel not booted yet.
          if (!runningVer || !pkg.includes(runningVer)) continue;
          kernel.cves.add(cve);
          if (kev.has(cve)) kernel.kev.add(cve);
          if (sev === 'CRITICAL') kernel.critical++;
          if (fix) kernel.fixed.add(fix);
          continue;
        }
        const key = [src.kind, src.image ?? '', target, pkg, installed].join('\u0000');
        let g = groups.get(key);
        if (!g) {
          g = { kind: src.kind, image: src.image, target, pkg, installed, cves: new Set(), kev: new Set(), sev: 'UNKNOWN', fixed: new Set(), titles: [] };
          groups.set(key, g);
        }
        g.cves.add(cve);
        if (kev.has(cve)) g.kev.add(cve);
        if (sevRank(sev) > sevRank(g.sev)) g.sev = sev;
        if (fix) for (const f of fix.split(',')) if (f.trim()) g.fixed.add(f.trim());
        if (g.titles.length < 3 && v.Title) g.titles.push(`${cve}: ${String(v.Title).slice(0, 120)}`);
      }
    }
  }

  const ignored = liveIgnores(input.ignores, now);
  const rules = input.ignoreRules ?? [];
  const findings = [];
  for (const g of groups.values()) {
    const id = fid(g.kind, g.image ?? '', g.target, g.pkg, g.installed);
    let exposed = false;
    let why = '';
    const running = g.kind === 'image' ? containersOf(g.image) : [];
    if (g.kind === 'image') {
      const names = running.filter((c) => c.public).map((c) => c.name);
      exposed = names.length > 0;
      why = exposed ? `container ${names.slice(0, 3).join(', ')} publishes a port on a public address` : 'no container of this image publishes a public port';
    } else {
      const hit = publicExe.get(`exe:${g.target.startsWith('/') ? g.target : `/${g.target}`}`) ?? publicExe.get(`pkg:${g.pkg}`);
      exposed = !!hit;
      why = exposed ? `listens on ${hit}, open to the internet` : 'no program of it listens on a port the internet reaches';
    }
    const fixable = g.fixed.size > 0;
    const kevList = [...g.kev].sort();
    let level;
    if (kevList.length) level = 'act';
    else if (fixable && exposed && sevRank(g.sev) >= SEV.HIGH) level = 'act';
    else if (fixable && g.kind === 'host' && g.sev === 'CRITICAL') level = 'act';
    else if (fixable || g.sev === 'CRITICAL') level = 'watch';
    else level = 'info';
    let ignoredWhy;
    if (!kevList.length) {
      ignoredWhy = ignored.find((x) => x.id === id)?.reason ?? rules.find((r) => r.target.test(g.target) && r.pkg.test(g.pkg))?.reason;
      if (ignoredWhy) level = 'info';
    }
    findings.push({
      id,
      kind: g.kind,
      // images: every name it runs under (the scanned one first), for the apps, the agent and the broker's stop-container.
      ...(g.image ? { image: g.image, images: [...new Set([g.image, ...running.map((c) => c.image)])], owners: [...new Set(running.map((c) => c.owner))] } : {}),
      target: g.target.slice(0, 300),
      pkg: g.pkg.slice(0, 120),
      installed: g.installed.slice(0, 80),
      fixed: [...g.fixed].sort().slice(0, 5),
      severity: g.sev,
      cves: [...g.cves].sort().slice(0, MAX_CVES),
      cveCount: g.cves.size,
      kev: kevList,
      exposed,
      why,
      level,
      ...(ignoredWhy ? { ignored: String(ignoredWhy).slice(0, 300) } : {}),
      titles: g.titles,
    });
  }

  // The running kernel: one finding of its own. A reboot into the newest installed kernel is its fix.
  const kernelFix = host.newest && host.newest !== host.running ? host.newest : '';
  if (kernel.cves.size) {
    const kevList = [...kernel.kev].sort();
    const level = kevList.length ? 'act' : kernel.critical > 0 && (kernelFix || host.rebootRequired) ? 'act' : kernelFix ? 'watch' : 'info';
    findings.push({
      id: fid('kernel', host.running),
      kind: 'kernel',
      target: `linux ${host.running}`,
      pkg: `linux-image-${host.running}`,
      installed: host.running,
      fixed: kernelFix ? [kernelFix] : [],
      severity: kernel.critical > 0 ? 'CRITICAL' : 'HIGH',
      cves: [...kernel.cves].sort().slice(0, MAX_CVES),
      cveCount: kernel.cves.size,
      kev: kevList,
      exposed: kevList.length > 0,
      why: kernelFix ? `a reboot starts the newer kernel ${kernelFix}` : 'no newer kernel installed yet',
      level,
      titles: [],
    });
  }

  const rank = { act: 0, watch: 1, info: 2 };
  findings.sort((a, b) => rank[a.level] - rank[b.level] || b.kev.length - a.kev.length || sevRank(b.severity) - sevRank(a.severity) || Number(b.exposed) - Number(a.exposed) || a.pkg.localeCompare(b.pkg));
  if (findings.length > MAX_FINDINGS) errors.push(`${findings.length} findings, only the first ${MAX_FINDINGS} are listed`);
  const listed = findings.slice(0, MAX_FINDINGS);
  const counts = { act: 0, watch: 0, info: 0, kev: 0, exposed: 0 };
  for (const f of findings) {
    counts[f.level]++;
    if (f.kev.length) counts.kev++;
    if (f.exposed) counts.exposed++;
  }
  // What the gate compares: the act and watch findings (their ids), the open ports and the reboot state.
  const fingerprint = fid(
    ...findings.filter((f) => f.level !== 'info').map((f) => `${f.id}:${f.level}`).sort(),
    ...ports.filter((p) => p.exposure === 'open').map((p) => `${p.proto}/${p.port}`).sort(),
    `reboot:${host.rebootRequired ? 1 : 0}`,
  );
  return {
    v: SCAN_VERSION,
    at: now,
    ok: errors.length === 0,
    errors: errors.slice(0, 20).map((e) => String(e).slice(0, 300)),
    ...(input.trivyVersion ? { trivy: String(input.trivyVersion).slice(0, 40) } : {}),
    ...(input.dbAt ? { dbAt: input.dbAt } : {}),
    kevCount: kev.size,
    ...(input.kevAt ? { kevAt: input.kevAt } : {}),
    host: {
      kernel: host.running,
      newestKernel: host.newest,
      rebootRequired: host.rebootRequired,
      rebootPkgs: host.rebootPkgs,
      aptSecurity: (input.apt?.security ?? []).slice(0, 200).map(({ pkg, to, from }) => ({ pkg, to, ...(from ? { from } : {}) })),
      aptOther: (input.apt?.other ?? []).slice(0, 200).map(({ pkg, to, from, suites }) => ({ pkg, to, ...(from ? { from } : {}), suite: suites[0] })),
    },
    ports,
    containers: containers.slice(0, 100).map(({ owner, name, image, public: pub }) => ({ owner, name, image, public: pub })),
    counts,
    fingerprint,
    findings: listed,
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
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

/** Reads the raw folder scan.sh filled (see there for the file names). */
export function readRaw(raw, args = {}) {
  const errors = readText(path.join(raw, 'errors.txt')).split('\n').map((l) => l.trim()).filter(Boolean);
  const trivy = [];
  for (const name of fs.existsSync(raw) ? fs.readdirSync(raw).sort() : []) {
    if (name === 'trivy-host.json') {
      const data = readJson(path.join(raw, name));
      if (data) trivy.push({ kind: 'host', data });
      else errors.push('the host scan gave no result');
    } else if (/^trivy-image-.*\.json$/.test(name)) {
      const data = readJson(path.join(raw, name));
      const image = data?.ArtifactName ?? name.slice('trivy-image-'.length, -5);
      if (data) trivy.push({ kind: 'image', image, data });
      else errors.push(`the scan of image ${image} gave no result`);
    }
  }
  const kevJson = readJson(args.kev || path.join(raw, 'kev.json'));
  if (!kevJson) errors.push('the CISA KEV list is missing: known exploited vulnerabilities cannot be marked');
  const kevAt = (() => {
    try {
      return fs.statSync(args.kev || path.join(raw, 'kev.json')).mtimeMs;
    } catch {
      return undefined;
    }
  })();
  return {
    trivy,
    kev: kevSet(kevJson),
    kevAt,
    host: parseHost(readText(path.join(raw, 'host.txt'))),
    apt: parseApt(readText(path.join(raw, 'apt-upgradable.txt'))),
    listeners: parseListeners(readText(path.join(raw, 'listeners.tsv'))),
    ufw: parseUfw(readText(path.join(raw, 'ufw.txt'))),
    containers: parseContainers(readText(path.join(raw, 'containers.tsv'))),
    ignoreRules: parseIgnoreFile(args.ignore ? readText(args.ignore) : ''),
    ignores: args['ignores-json'] ? readJson(args['ignores-json']) : [],
    trivyVersion: readText(path.join(raw, 'trivy-version.txt')).trim(),
    dbAt: Number(readText(path.join(raw, 'db-at.txt')).trim()) || undefined,
    errors,
  };
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = argsOf(rest);
  if (cmd !== 'report' || !args.raw || !args.out) {
    console.error('usage: scan.mjs report --raw DIR --out FILE [--kev FILE] [--ignore FILE] [--ignores-json FILE]');
    process.exit(2);
  }
  const input = readRaw(args.raw, args);
  if (args.now) input.now = Number(args.now);
  const report = buildReport(input);
  fs.mkdirSync(path.dirname(args.out), { recursive: true, mode: 0o755 });
  const tmp = `${args.out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(report, null, 1)}\n`, { mode: 0o644 });
  fs.chmodSync(tmp, 0o644); // readable by the service and its agents whatever the umask (names packages, never a secret)
  fs.renameSync(tmp, args.out);
  const c = report.counts;
  console.log(`act ${c.act}, watch ${c.watch}, info ${c.info}; known exploited ${c.kev}; reachable ${c.exposed}${report.ok ? '' : `; problems: ${report.errors.join('; ')}`}`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
