#!/usr/bin/env node
// Server Security's broker (docs/server-security.md, "The broker"): the only way the Server Security bot (or the app)
// changes anything on the server. Run as root by deploy/taskdesk-security-broker.{path,service} when the service leaves
// a request in <data>/security/requests/. No dependencies.
//
//   node broker.mjs run --data DIR [--state DIR]     # handle every waiting request, then exit
//
// The bot never gets root. It asks for one action from a fixed list; root checks each request here against that list,
// the settings and its own fresh facts (scan.json, updates.json), never against what the request claims. An emergency
// (skip the delay, close a port, stop a container) counts only when root itself finds, in its own scan, a finding in
// the CISA KEV list that the internet reaches and that this action fixes. Everything it does goes into actions.jsonl
// (append only) with the reason, who asked, and how to undo it. It never opens the firewall, never touches SSH, never
// removes software and never adds a package source: those stay the person's own clicks elsewhere.
//
// Who asked (`by`): the service sets it from the caller, `person` for an admin's click, `bot` for an agent. On a server
// with several people the agents run as their own Linux users and cannot write here; on a single-user server they share
// the service's user (docs/security-model.md), so requests there always get the agent policy.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSettings } from './securitysettings.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const ACTIONS = ['upgrade', 'rescan', 'restart-service', 'ignore', 'unignore', 'reboot', 'close-port', 'open-port', 'stop-container', 'start-container'];
/** Ports Dreamshift itself needs from the internet, and SSH: never closed by the broker (closing them cuts people off). */
export const KEEP_OPEN = new Set(['tcp/22', 'tcp/443', 'udp/3478', 'udp/41641', 'udp/41642', 'tcp/8444', 'tcp/8443']);
const PKG = /^[a-z0-9][a-z0-9+.-]{0,100}$/;
const VERSION = /^[0-9][a-zA-Z0-9.+:~_-]{0,199}$/;
const UNIT = /^(taskdesk|taskdesk-browser|taskdesk-mesh|taskdesk-headscale|taskdesk-pages|taskdesk-gateway@(taskdesk|td-[a-z0-9-]{1,40}))\.service$/;
const CONTAINER = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const OWNER = /^(root|taskdesk|td-[a-z0-9-]{1,40})$/;
const MAX_REQUEST = 4096;
const SCAN_FRESH = 3 * HOUR;

/** A request file's text → a checked request, or an error text. Pure. */
export function parseRequest(text, file) {
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    return 'not JSON';
  }
  if (!r || typeof r !== 'object') return 'not an object';
  const id = path.basename(file, '.json');
  if (!/^[a-z0-9]{8,40}$/.test(id) || r.id !== id) return 'the id must match the file name';
  if (!ACTIONS.includes(r.action)) return `unknown action ${String(r.action).slice(0, 40)}`;
  if (r.by !== 'bot' && r.by !== 'person') return 'by must be bot or person';
  const reason = typeof r.reason === 'string' ? r.reason.trim().slice(0, 500) : '';
  if (reason.length < 3) return 'a reason is needed';
  const args = r.args && typeof r.args === 'object' && !Array.isArray(r.args) ? r.args : {};
  return { id, action: r.action, by: r.by, reason, args, ...(typeof r.person === 'string' && OWNER.test(r.person) ? { person: r.person } : {}) };
}

/**
 * Root's own emergency check: a KEV finding the internet reaches, in a scan of the last hours, that `match` says this
 * action fixes. Returns the finding, or null. Pure.
 */
export function emergencyFor(ctx, match) {
  if (!ctx.settings.emergency) return null;
  const scan = ctx.scan;
  if (!scan || !scan.ok || scan.at > ctx.now || !(ctx.now - scan.at < SCAN_FRESH)) return null;
  return (scan.findings ?? []).find((f) => f.kev?.length && f.exposed && match(f)) ?? null;
}

const refuse = (message) => ({ ok: false, message });

/**
 * One request → what to do: {ok, message, run: [[cmd, ...args], ...], undo?, emergency?, after?} or a refusal.
 * Pure: everything it needs is in ctx {now, settings, scan, updates, installed: {pkg: version}, containers,
 * rebootRequired, ignores}. Nothing in the request is trusted beyond its checked fields.
 */
export function decide(req, ctx) {
  const s = ctx.settings;
  if (s.mode === 'off') return refuse('Server Security is off on this server');
  const bot = req.by === 'bot' || !ctx.trustPerson;
  if (bot && s.mode !== 'full' && req.action !== 'rescan') return refuse('the Server Security bot is off (base layer only)');
  if (s.pausedUntil > ctx.now && req.action !== 'rescan') return refuse('Server Security is paused');
  const a = req.args;
  switch (req.action) {
    case 'rescan':
      return { ok: true, message: 'a new scan has started', run: [['systemctl', 'start', '--no-block', 'taskdesk-security-scan.service']] };

    case 'upgrade': {
      const pkg = String(a.pkg ?? '');
      if (!PKG.test(pkg)) return refuse('not a package name');
      if (!ctx.installed[pkg]) return refuse(`${pkg} is not installed`);
      const u = ctx.updates;
      if (!u?.on || !(ctx.now - u.at < SCAN_FRESH)) return refuse('no fresh update list: wait for the next scan (or ask for rescan)');
      const ready = (u.now ?? []).find((x) => x.pkg === pkg);
      const waits = (u.waiting ?? []).find((x) => x.pkg === pkg);
      if (!ready && !waits) return refuse(`no update for ${pkg} from the server's own package sources`);
      if (!VERSION.test((ready ?? waits).to)) return refuse('the update list does not contain a valid package version');
      // Select precisely the audited version. An emergency must not disable the holds for unrelated packages.
      const apt = (version) => ['env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', 'install', '-y', '-q', '--only-upgrade', '--no-remove', '-o', 'Dpkg::Options::=--force-confold', `${pkg}=${version}`];
      const undo = { how: `sudo apt-get install --allow-downgrades ${pkg}=${ctx.installed[pkg]} (if that version is still offered)` };
      if (ready) return { ok: true, message: `${pkg} ${ctx.installed[pkg]} → ${ready.to}`, run: [apt(ready.to)], undo, after: 'delay' };
      // Still within the delay: only for an emergency root finds itself (KEV, reachable, this host package).
      const e = emergencyFor(ctx, (f) => (f.kind === 'host' || f.kind === 'kernel') && f.pkg === pkg);
      if (!e) return refuse(`${pkg} ${waits.to} waits until ${new Date(waits.until).toISOString().slice(0, 16)}Z (the safety delay); only a known exploited vulnerability the internet reaches skips it`);
      return { ok: true, message: `${pkg} ${ctx.installed[pkg]} → ${waits.to} at once: ${e.kev.join(', ')} is known exploited and reachable (${e.why})`, run: [apt(waits.to)], undo, emergency: { cves: e.kev, finding: e.id }, after: 'delay' };
    }

    case 'restart-service': {
      const unit = String(a.unit ?? '');
      if (!UNIT.test(unit)) return refuse('only Dreamshift’s own services can be restarted');
      return { ok: true, message: `${unit} restarted`, run: [['systemctl', 'restart', unit]] };
    }

    case 'ignore': {
      const id = String(a.id ?? '');
      const why = String(a.reason ?? req.reason).trim();
      const f = (ctx.scan?.findings ?? []).find((x) => x.id === id);
      if (!f) return refuse('no such finding in the last scan');
      if (f.kev?.length) return refuse('a known exploited vulnerability is never ignored');
      if (why.length < 10) return refuse('say why in a sentence');
      if ((ctx.ignores ?? []).filter((x) => x.until > ctx.now).length >= 200) return refuse('200 ignore entries at most');
      return { ok: true, message: `${f.pkg} in ${f.image ?? f.target} ignored for 30 days: ${why.slice(0, 200)}`, ignore: { id, reason: why.slice(0, 300), until: ctx.now + 30 * DAY, by: req.by }, undo: { action: 'unignore', args: { id } } };
    }
    case 'unignore': {
      const id = String(a.id ?? '');
      if (!(ctx.ignores ?? []).some((x) => x.id === id)) return refuse('no such ignore entry');
      return { ok: true, message: 'ignore entry removed', unignore: id };
    }

    case 'reboot': {
      if (!ctx.rebootRequired) return refuse('no reboot is pending');
      if (!bot) return { ok: true, message: 'the server reboots in 1 minute', run: [['systemd-run', '--quiet', '--unit=taskdesk-security-reboot', '--on-active=60', 'systemctl', 'reboot']] };
      // The bot: outside the window only when the running kernel is known exploited (KEV); else the window does it.
      const e = emergencyFor(ctx, (f) => f.kind === 'kernel' && f.fixed?.length > 0);
      if (!e) return refuse('reboots happen in the reboot window when no chat works; outside it only the person, or a known exploited kernel');
      return { ok: true, message: `the server reboots in 10 minutes: the running kernel has ${e.kev.join(', ')} (known exploited), ${e.fixed[0]} fixes it`, run: [['systemd-run', '--quiet', '--unit=taskdesk-security-reboot', '--on-active=600', 'systemctl', 'reboot']], emergency: { cves: e.kev, finding: e.id } };
    }

    case 'close-port':
    case 'open-port': {
      const proto = a.proto === 'udp' ? 'udp' : a.proto === 'tcp' ? 'tcp' : null;
      const port = Number(a.port);
      if (!proto || !Number.isInteger(port) || port < 1 || port > 65535) return refuse('a port and tcp or udp are needed');
      const key = `${proto}/${port}`;
      if (req.action === 'open-port') {
        // Only undoes the broker's own block; opening again is the person's choice.
        if (bot) return refuse('opening a port again is the person’s choice');
        return { ok: true, message: `${key} no longer blocked by Server Security`, run: [['ufw', 'delete', 'deny', `${port}/${proto}`]] };
      }
      if (KEEP_OPEN.has(key)) return refuse(`${key} is how people reach this server (SSH or the Dreamshift network): never closed by Server Security`);
      const open = (ctx.scan?.ports ?? []).some((p) => p.proto === proto && p.port === port && p.exposure === 'open');
      if (!open) return refuse(`${key} is not open to the internet`);
      let e = null;
      if (bot) {
        e = emergencyFor(ctx, (f) => f.kind !== 'image' && new RegExp(`\\b${port}/${proto}\\b`).test(f.why ?? ''));
        if (!e) return refuse('the bot closes a port only for a known exploited vulnerability behind it; ask the person');
      }
      return { ok: true, message: `${key} closed to the internet${e ? `: ${e.kev.join(', ')} (known exploited) listens there` : ''}`, run: [['ufw', 'insert', '1', 'deny', `${port}/${proto}`]], undo: { action: 'open-port', args: { proto, port } }, ...(e ? { emergency: { cves: e.kev, finding: e.id } } : {}) };
    }

    case 'stop-container':
    case 'start-container': {
      const name = String(a.name ?? '');
      const owner = String(a.owner ?? 'root');
      if (!CONTAINER.test(name) || !OWNER.test(owner)) return refuse('a container name and its owner are needed');
      const c = (ctx.containers ?? []).find((x) => x.name === name && x.owner === owner);
      const cmd = owner === 'root' ? ['docker'] : ['runuser', '-u', owner, '--', 'env', `DOCKER_HOST=unix:///run/user/${ctx.uids?.[owner] ?? 'x'}/docker.sock`, 'docker'];
      if (owner !== 'root' && !ctx.uids?.[owner]) return refuse(`no such user ${owner}`);
      if (req.action === 'start-container') {
        if (bot) return refuse('starting a container again is the person’s choice');
        return { ok: true, message: `container ${name} (${owner}) started again`, run: [[...cmd, 'start', name]] };
      }
      if (!c) return refuse('no such running container');
      if (bot) {
        const e = emergencyFor(ctx, (f) => f.kind === 'image' && (f.images ?? [f.image]).includes(c.image));
        if (!e) return refuse('the bot stops a container only for a known exploited vulnerability the internet reaches; it belongs to someone, ask them');
        return { ok: true, message: `container ${name} (${owner}) stopped: ${e.kev.join(', ')} (known exploited) in ${c.image}, reachable from the internet`, run: [[...cmd, 'stop', name]], undo: { action: 'start-container', args: { name, owner } }, emergency: { cves: e.kev, finding: e.id } };
      }
      return { ok: true, message: `container ${name} (${owner}) stopped`, run: [[...cmd, 'stop', name]], undo: { action: 'start-container', args: { name, owner } } };
    }
  }
  return refuse('unknown action');
}

// ---- the root side -------------------------------------------------------------------------------------------------

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
function writeAtomic(file, text, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}
function sh(cmd, args, timeout = 30_000) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, env: { ...process.env, LC_ALL: 'C' } });
}

function installedVersions() {
  const out = {};
  try {
    for (const line of sh('dpkg-query', ['-W', '-f', '${Package}\t${Version}\t${db:Status-Abbrev}\n']).split('\n')) {
      const [p, v, st] = line.split('\t');
      if (p && v && /^ii/.test(st ?? '')) out[p] = v;
    }
  } catch {}
  return out;
}
function uidsOf() {
  const out = {};
  try {
    for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const [name, , uid] = line.split(':');
      if (OWNER.test(name ?? '')) out[name] = uid;
    }
  } catch {}
  return out;
}

/** Handles every request in <data>/security/requests, oldest first; one at a time (the unit runs one broker). */
export function runAll({ data, state, trustPerson = false }) {
  const dir = path.join(data, 'security', 'requests');
  for (const p of [data, path.join(data, 'security'), dir]) {
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${p} is a link: refused`);
  }
  fs.mkdirSync(path.join(state, 'results'), { recursive: true, mode: 0o755 });
  const names = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => n.endsWith('.json')).slice(0, 50);
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    let text = '';
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (fs.fstatSync(fd).isFile()) {
          const bytes = Buffer.alloc(MAX_REQUEST + 1);
          const size = fs.readSync(fd, bytes);
          if (size <= MAX_REQUEST) text = bytes.subarray(0, size).toString('utf8');
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
    fs.rmSync(file, { force: true });
    const req = parseRequest(text, file);
    const now = Date.now();
    const id = typeof req === 'string' ? (/^[a-z0-9]{8,40}$/.test(path.basename(name, '.json')) ? path.basename(name, '.json') : crypto.randomBytes(6).toString('hex')) : req.id;
    let result;
    if (typeof req === 'string') {
      result = { id, at: now, ok: false, message: `refused: ${req}` };
    } else {
      result = handle(req, { data, state, now, trustPerson });
    }
    writeAtomic(path.join(state, 'results', `${id}.json`), `${JSON.stringify(result)}\n`, 0o644);
    fs.appendFileSync(path.join(state, 'actions.jsonl'), `${JSON.stringify(result)}\n`, { mode: 0o644 });
    console.log(`${result.ok ? 'done' : 'refused'}: ${result.action ?? '?'} ${result.message}`);
  }
  // Results older than 30 days go; the log stays (rotated by size).
  for (const n of fs.readdirSync(path.join(state, 'results'))) {
    const f = path.join(state, 'results', n);
    if (Date.now() - fs.statSync(f).mtimeMs > 30 * DAY) fs.rmSync(f, { force: true });
  }
  const log = path.join(state, 'actions.jsonl');
  if (fs.existsSync(log) && fs.statSync(log).size > 4_000_000) {
    fs.renameSync(log, `${log}.1`);
  }
}

function handle(req, { data, state, now, trustPerson }) {
  const ignoresFile = path.join(state, 'ignores.json');
  const ignores = readJson(ignoresFile) ?? [];
  const ctx = {
    now,
    trustPerson,
    settings: readSettings(path.join(data, 'security', 'settings.json'), now),
    scan: readJson(path.join(state, 'scan.json')),
    updates: readJson(path.join(state, 'updates.json')),
    installed: installedVersions(),
    containers: readJson(path.join(state, 'scan.json'))?.containers ?? [],
    rebootRequired: fs.existsSync('/var/run/reboot-required'),
    ignores,
    uids: uidsOf(),
  };
  const d = decide(req, ctx);
  const base = { id: req.id, at: now, action: req.action, args: req.args, by: req.by, ...(req.person ? { person: req.person } : {}), reason: req.reason };
  if (!d.ok) return { ...base, ok: false, message: d.message };
  try {
    for (const [command, ...args] of d.run ?? []) sh(command, args, 30 * 60_000);
    if (d.ignore) writeAtomic(ignoresFile, `${JSON.stringify([...ignores.filter((x) => x.id !== d.ignore.id && x.until > now), d.ignore])}\n`, 0o644);
    if (d.unignore) writeAtomic(ignoresFile, `${JSON.stringify(ignores.filter((x) => x.id !== d.unignore))}\n`, 0o644);
  } catch (e) {
    const err = String(e?.stderr || e?.message || e).slice(-1500);
    return { ...base, ok: false, message: `${d.message}: failed: ${err}`, ...(d.emergency ? { emergency: d.emergency } : {}) };
  }
  // After an upgrade: the delay's pins again, then a new scan; and whether Dreamshift itself still runs.
  if (d.after === 'delay') {
    try {
      sh('systemctl', ['start', '--no-block', 'taskdesk-security-scan.service']);
    } catch {}
  }
  let health = '';
  try {
    health = sh('systemctl', ['is-active', 'taskdesk.service']).trim();
  } catch (e) {
    health = String(e?.stdout ?? 'unknown').trim();
  }
  return { ...base, ok: true, message: d.message, ...(d.undo ? { undo: d.undo } : {}), ...(d.emergency ? { emergency: d.emergency } : {}), health: { taskdesk: health } };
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
  const args = argsOf(rest);
  if (cmd !== 'run' || !args.data) {
    console.error('usage: broker.mjs run --data DIR [--state DIR]');
    process.exit(2);
  }
  if (process.getuid?.() !== 0) {
    console.error('run as root');
    process.exit(2);
  }
  runAll({ data: args.data, state: args.state || process.env.TASKDESK_SECURITY_DIR || '/var/lib/taskdesk-security', trustPerson: process.env.TASKDESK_SECURITY_TRUST_PERSON === '1' });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
