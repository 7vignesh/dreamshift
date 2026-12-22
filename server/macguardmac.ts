// Mac guard, the Mac's end (Mac mode, used by macagent.ts): a setting of this Mac. While it is on, the Mac runs a job
// of the server (a command, a named action, a script, a session, a tool process) only under a grant: one made here
// with Touch ID (askHere), or one the paired iPhone signed for this Mac, within its scopes and before its end. The
// check happens here, with this Mac's own clock and the key it trusts; the server only carries the signed text
// (macguardsig.ts).
//
// On and off are decided here: the person turns it on or off on this Mac, each time confirmed with Touch ID (or the
// Mac's password) in the helper (setGuardHere), or pairs an iPhone (which turns it on). Off again only with Touch ID
// here or the paired iPhone's signed unpair; the server can ask, but never decide. Pairing an iPhone is optional: it
// adds a second place to approve. Without one, requests go to the Touch ID dialog here only.
//
// Pairing is confirmed here on the Mac: a dialog shows the code of the key the server forwarded; the person clicks
// Trust only if their iPhone shows the same code. So a server that swaps the key in between is found out. The
// trusted key and this Mac's guard id live in ~/.taskdesk/mac-guard.json (600); the channel's file.read/write and
// unguarded jobs cannot reach it. Live grants are kept there too (they are signed and end by themselves), so an update
// of Dreamshift on the Mac does not ask the person again; a revoke, a new pairing or Turn off removes them.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setAside } from './setaside.ts';
import { type GrantPayload, type GuardScope, ALL_TASKS, GUARD_SCOPES, HERE_REASON, REASON_MAX, jobReason, isPairCommit, isPairNonce, pairCode, pairCommit, publicKeyOf, readGrant, readRevoke, readUnpairOf, scopeOf } from './macguardsig.ts';
import { homeData } from './datahome.ts';
import { actionLabel } from './macactions.ts';

const FILE = process.env.TASKDESK_MAC_GUARD_FILE || path.join(homeData(), 'mac-guard.json');
type Saved = {
  mac: string;
  /** The guard is on (set here with Touch ID, or by a pairing). Missing in files from before 28.11.2026: on while an
   *  iPhone is paired (guardOn). */
  on?: boolean;
  key?: string;
  pairedAt?: number;
  /** The website-logins key this pairing bound (pairing v2: its code covered it), or null. */
  loginsKey?: string | null;
  grants?: GrantPayload[];
  /** How long an approval made here on the Mac lasts (minutes, 0 = this step only): the last choice in its dialog. */
  window?: number;
};

/** The guard's file, read on every call. A missing one is a first start (the guard off); one that does not read is kept
 *  aside (setaside.ts) and the new one starts with the guard ON and no phone: it goes off only with Touch ID here or
 *  the paired phone's signed unpair, never by a broken file. */
function load(): Saved {
  let broken = false;
  try {
    const v = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Saved | null;
    if (typeof v?.mac === 'string' && v.mac.length >= 16) return v;
    throw new Error('no Mac id in it');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      setAside(FILE, e);
      broken = true;
    }
  }
  const v: Saved = { mac: randomBytes(12).toString('hex'), ...(broken ? { on: true } : {}) };
  save(v);
  return v;
}
/** Through a temp file and a rename, so a stop in the middle of a save leaves the old file, not a cut-off one. */
function save(v: Saved) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, FILE);
}

export const guardFile = () => FILE;
/** The iPhone's Mac guard key this Mac trusts (null: not paired). */
export const trustedPhoneKey = (): string | null => load().key ?? null;
const guardOn = (s: Saved) => s.on ?? !!s.key;
/** Whether the guard is on (this Mac's setting), whether an iPhone is paired (and its public key, so the phone can
 *  tell whether it is the one), this Mac's guard id and its live grants, for the hello. */
export function guardInfo(): { on: boolean; paired: boolean; phone?: string; mac: string; grants: string[]; window: number } {
  const s = load();
  const on = guardOn(s);
  return { on, paired: !!s.key, ...(s.key ? { phone: s.key } : {}), mac: s.mac, grants: on ? [...live().keys()] : [], window: macWindow() };
}

let grants: Map<string, GrantPayload> | null = null;
/** The live grants (read once from the file; ended ones dropped). */
function live(now = Date.now()): Map<string, GrantPayload> {
  if (!grants) grants = new Map((load().grants ?? []).map((g) => [g.id, g]));
  for (const [id, g] of grants) if (g.notAfter <= now) grants.delete(id);
  return grants;
}
function keep() {
  const s = load();
  save({ ...s, grants: guardOn(s) ? [...live().values()] : [] });
}

/** Asks on this Mac whether to trust the iPhone key with this code. Resolves true only on "Trust". */
export type Confirm = (code: string, withLogins?: boolean) => Promise<boolean>;
export const dialogConfirm: Confirm = (code, withLogins) =>
  new Promise((resolve) => {
    const what = withLogins ? 'From then on, this computer runs nothing for the Dreamshift server without an approval on that phone, and website logins on request can be approved here with Touch ID too.' : 'From then on, this computer runs nothing for the Dreamshift server without an approval on that phone.';
    const text = `Dreamshift: trust your phone with the code\\n\\n${code}\\n\\nOnly click Trust when your phone shows exactly this code. ${what}`;
    const script = `display dialog "${text}" with title "Dreamshift Computer guard" buttons {"Cancel", "Trust"} default button "Cancel" cancel button "Cancel" with icon caution giving up after 300`;
    execFile('osascript', ['-e', script], { timeout: 310_000 }, (err, out) => resolve(!err && /button returned:Trust/.test(String(out)) && !/gave up:true/.test(String(out))));
  });

/** The open pairing (step 1 done): the phone's commitment and this Mac's nonce. One at a time, 6 minutes, used once. */
let opening: { commit: string; macNonce: string; loginsKey: string | null; at: number } | null = null;
const OPEN_MS = 6 * 60_000;

/** Pairing, step 1: keeps the phone's commitment, answers with this Mac's logins key and a fresh nonce of its own. */
export function pairBegin(commit: unknown, loginsKey: string | null, now = Date.now()): { ok: boolean; loginsKey?: string | null; macNonce?: string; error?: string } {
  if (!isPairCommit(commit)) return { ok: false, error: 'No valid pairing commitment: update Dreamshift on the phone.' };
  opening = { commit, macNonce: randomBytes(16).toString('base64'), loginsKey, at: now };
  return { ok: true, loginsKey, macNonce: opening.macNonce };
}

/**
 * Pairing, step 2: the iPhone's public key and nonce, which must fit the commitment of step 1, confirmed on this Mac.
 * The code covers this Mac's own logins key (from step 1, read here from the helper, never taken from the server) and
 * both nonces (macguardsig.ts pairCode), so the one comparison also tells the iPhone which logins key is this Mac's.
 * Without step 1 (an older iPhone) nothing is paired: its short code could be ground by a server in between.
 */
export async function pair(publicKey: unknown, confirm: Confirm = dialogConfirm, nonce?: unknown, now = Date.now()): Promise<{ ok: boolean; code?: string; error?: string; loginsKey?: string | null }> {
  const o = opening;
  opening = null;
  if (typeof publicKey !== 'string') return { ok: false, error: 'No key.' };
  try {
    publicKeyOf(publicKey);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (!o || now - o.at > OPEN_MS) return { ok: false, error: 'Start the pairing again on the phone (update Dreamshift there if it stays so).' };
  if (!isPairNonce(nonce) || pairCommit(publicKey, nonce) !== o.commit) return { ok: false, error: 'The key does not fit the pairing that was started: start again on the phone.' };
  const code = pairCode(publicKey, o.loginsKey, nonce, o.macNonce);
  if (!(await confirm(code, !!o.loginsKey))) return { ok: false, code, error: 'Not confirmed on the computer.' };
  const s = load();
  grants = new Map();
  // Linking the phone does not turn the guard on (its own switch, setGuardHere): it stays as it was. A file of before
  // without `on` counts as on while a phone was paired (guardOn), so that stays on too.
  save({ ...s, on: guardOn(s), key: publicKey, pairedAt: Date.now(), loginsKey: o.loginsKey, grants: [] });
  return { ok: true, code, loginsKey: o.loginsKey };
}

/** A grant the iPhone signed: kept until its end when it is for this Mac and the signature holds. */
export function addGrant(text: unknown, signature: unknown, now = Date.now()): { ok: boolean; error?: string } {
  const s = load();
  if (!s.key) return { ok: false, error: 'No phone paired with this computer.' };
  const g = readGrant(s.key, s.mac, String(text ?? ''), String(signature ?? ''), now);
  if (!g) return { ok: false, error: 'The grant is not valid for this computer (signature, Mac or time).' };
  live(now).set(g.id, g);
  keep();
  return { ok: true };
}

export function revokeGrant(text: unknown, signature: unknown): { ok: boolean; error?: string } {
  const s = load();
  if (!s.key) return { ok: false, error: 'No phone paired with this computer.' };
  const r = readRevoke(s.key, s.mac, String(text ?? ''), String(signature ?? ''));
  if (!r) return { ok: false, error: 'Not a valid revoke.' };
  live().delete(r.id);
  keep();
  return { ok: true };
}

/** End now from the person's app (web or desktop app, server/liveaccess.ts): no signature, since it only takes a grant
 *  away. A server can already refuse every job; ending one early can neither make nor stretch anything here. */
export function endGrantHere(id: unknown): { ok: boolean; error?: string } {
  if (typeof id !== 'string' || !/^mac_[a-f0-9]{6,32}$/.test(id)) return { ok: false, error: 'No such grant.' };
  if (live().delete(id)) keep();
  return { ok: true };
}

/** An unpair signed before this long before the pairing it would end is refused (clocks of phone and Mac differ). */
const UNPAIR_SKEW_MS = 2 * 60_000;
/**
 * Forgets the paired iPhone: only with that phone's signature (the server alone cannot). It turns the guard off too,
 * unless the phone asked to keep it (its "Unpair this iPhone"): then the guard stays on and asks here with Touch ID.
 */
export function unpair(text: unknown, signature: unknown): { ok: boolean; error?: string } {
  const s = load();
  if (!s.key) return { ok: true };
  const u = readUnpairOf(s.key, s.mac, String(text ?? ''), String(signature ?? ''));
  if (!u) return { ok: false, error: 'Not a valid signature of the paired phone.' };
  if (u.at < (s.pairedAt ?? 0) - UNPAIR_SKEW_MS) return { ok: false, error: 'This unpair is older than the pairing it would end.' };
  grants = new Map();
  save({ mac: s.mac, on: u.keep ? guardOn(s) : false, ...(s.window !== undefined ? { window: s.window } : {}), grants: [] });
  return { ok: true };
}

/** Says yes only after the person confirmed on this Mac (the helper's Touch ID). Tests replace it. */
export type ConfirmHere = (o: { title: string; info: string; button: string }) => Promise<boolean>;
const helperConfirm: ConfirmHere = (o) =>
  new Promise((resolve) => {
    const p: Pending = {
      id: `confirm-${randomBytes(4).toString('hex')}`,
      rev: 0,
      run: async () => resolve((await shown(p, o)).ok),
    };
    queue.push(p);
    next();
  });
let confirmHere: ConfirmHere = helperConfirm;
export const _setConfirm = (fn: ConfirmHere | null) => void (confirmHere = fn ?? helperConfirm);
/** One change at a time: a second ask while the dialog is open gets the same answer. */
let changing: Promise<{ ok: boolean; error?: string }> | null = null;
function once(fn: () => Promise<{ ok: boolean; error?: string }>) {
  if (changing) return changing;
  changing = fn().finally(() => (changing = null));
  return changing;
}

/**
 * Turns the guard on or off: the person's own step on this Mac, confirmed here with Touch ID (or the Mac's password).
 * The server (the app's switch, ⌘K) can only ask for it; the dialog's text is this Mac's own, not the server's.
 */
export function setGuardHere(on: unknown): Promise<{ ok: boolean; error?: string }> {
  if (typeof on !== 'boolean') return Promise.resolve({ ok: false, error: 'on must be true or false.' });
  if (guardOn(load()) === on) return Promise.resolve({ ok: true });
  if (confirmHere === helperConfirm && !hasHelper()) return Promise.resolve({ ok: false, error: 'The Touch ID helper is missing on this computer: run Dreamshift\'s install.sh there.' });
  return once(async () => {
    const paired = !!load().key;
    const yes = await confirmHere(
      on
        ? { title: 'Dreamshift: turn the Computer guard on?', info: `From then on, this computer runs nothing for the Dreamshift server (commands, sessions, tools) without your approval: here with Touch ID${paired ? ' or on your paired phone' : ''}.`, button: 'Turn on with Touch ID' }
        : { title: 'Dreamshift: turn the Computer guard OFF?', info: `The Dreamshift server may then run commands, sessions and tools on this computer without asking you.${paired ? ' Your iPhone stays paired.' : ''}`, button: 'Turn off with Touch ID' },
    );
    if (!yes) return { ok: false, error: 'Not confirmed on the computer.' };
    const s = load();
    grants = new Map();
    save({ ...s, on, grants: [] });
    return { ok: true };
  });
}

/** Forgets the paired iPhone right here (Touch ID): for a pairing that broke or a phone that is gone. The guard stays
 *  as it is (on: approvals then only here). */
export function forgetPhoneHere(): Promise<{ ok: boolean; error?: string }> {
  if (!load().key) return Promise.resolve({ ok: true });
  if (confirmHere === helperConfirm && !hasHelper()) return Promise.resolve({ ok: false, error: 'The Touch ID helper is missing on this computer: run Dreamshift\'s install.sh there.' });
  return once(async () => {
    const yes = await confirmHere({ title: 'Dreamshift: forget the paired phone?', info: 'This computer then no longer takes approvals from that phone, and website logins are no longer approved here. The Computer guard stays as it is; pair again on the phone any time.', button: 'Forget with Touch ID' });
    if (!yes) return { ok: false, error: 'Not confirmed on the computer.' };
    const s = load();
    grants = new Map();
    save({ mac: s.mac, on: guardOn(s), ...(s.window !== undefined ? { window: s.window } : {}), grants: [] });
    return { ok: true };
  });
}

/** Ends every grant now (the person's own step on the Mac). */
export const endAll = () => ((grants = new Map()), keep());

/**
 * May this job of the server run? With the guard off: yes (as before). With it on: only a job that needs no scope,
 * or one under a live grant (Touch ID here, or signed by the paired iPhone) that covers its scope.
 */
export function allowed(m: { t?: string; name?: unknown; args?: unknown; command?: unknown; cwd?: unknown; argv?: unknown; script?: unknown; grant?: unknown }, now = Date.now()): { ok: true } | { ok: false; error: string; scope: GuardScope } {
  const s = load();
  const scope = scopeOf(m);
  if (!guardOn(s) || !scope) return { ok: true };
  const g = typeof m.grant === 'string' ? live(now).get(m.grant) : undefined;
  if (g && g.scopes.includes(scope) && (!g.once || coversJob(g.reason, m))) {
    // "Every time": the grant covers this one job.
    if (g.once) live(now).delete(g.id), keep();
    return { ok: true };
  }
  return { ok: false, scope, error: `This computer needs an approval for ${scope} (Computer guard: Touch ID on the computer${s.key ? ' or the paired phone' : ''}).` };
}

/** Whether a one-job grant's text (what the person saw and the phone or Touch ID here signed) is this job's: a command
 *  or action only under the text of exactly that job (macguardsig.ts jobReason, built here from what arrived), the
 *  computer's update from Settings under its own; a command's approval never covers a job of another kind. */
function coversJob(reason: string, m: { t?: string; name?: unknown; args?: unknown; command?: unknown; cwd?: unknown }): boolean {
  if (m.t === 'run' || m.t === 'action') {
    if (m.t === 'action' && m.name === 'taskdesk.update' && reason === `Settings: ${actionLabel({ name: 'taskdesk.update' })}`) return true;
    return reason === jobReason(m.t === 'run' ? { command: m.command, cwd: m.cwd } : { name: m.name, args: m.args });
  }
  return !reason.startsWith('run_on_mac');
}

/** For tests. */
export const _grants = () => live();

// ---------- approval on this Mac (Touch ID) ----------
//
// Besides the iPhone, the person can approve a request right here: the server sends the open request ("guard-ask"),
// the helper native/macguard.swift (built by install.sh into ~/.taskdesk/bin/taskdesk-guard) asks for Touch ID at once
// (macOS's own sheet), for as long as this computer's setting says (2 hours at first; ⇧D › Approve commands first). The grant is made here and kept like a signed
// one; the server only hears the answer. One dialog at a time; a request the iPhone answered first closes it.

export const helperPath = () => process.env.TASKDESK_GUARD_HELPER || path.join(homeData(), 'bin', 'taskdesk-guard');
export const hasHelper = () => fs.existsSync(helperPath());
export const WINDOWS = [0, 15, 60, 120, 240, 480, 1440];
export const macWindow = () => {
  const w = load().window;
  return typeof w === 'number' && WINDOWS.includes(w) ? w : 120;
};
/**
 * How long one approval here lasts (0 = this step only): the computer's own setting, picked in the app (⇧D › Approve
 * commands first). The Touch ID sheet names it, so a longer one set from the server is never approved unseen.
 */
export function setWindowHere(minutes: unknown): { ok: boolean; error?: string } {
  if (typeof minutes !== 'number' || !WINDOWS.includes(minutes)) return { ok: false, error: `minutes must be one of ${WINDOWS.join(', ')}.` };
  save({ ...load(), window: minutes });
  return { ok: true };
}

/** Shows one dialog: resolves {ok, minutes}. Tests replace it. */
export type Ask = (o: { title: string; info: string; window?: number; button?: string }, started: (p: ChildProcess) => void) => Promise<{ ok: boolean; minutes?: number }>;
let ask: Ask = (o, started) =>
  new Promise((resolve) => {
    // button: a plain yes/no step of the person (the guard on or off, forget the iPhone), no time.
    const args = o.button ? ['--title', o.title, '--info', o.info, '--confirm', o.button] : ['--title', o.title, '--info', o.info, '--window', String(o.window ?? 120)];
    let out = '';
    let p: ChildProcess;
    try {
      p = spawn(helperPath(), args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve({ ok: false });
    }
    started(p);
    p.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    p.on('error', () => resolve({ ok: false }));
    p.on('close', () => {
      try {
        const r = JSON.parse(out.trim().split('\n').pop() || '{}') as { ok?: boolean; minutes?: number };
        resolve({ ok: r.ok === true, minutes: typeof r.minutes === 'number' ? r.minutes : undefined });
      } catch {
        resolve({ ok: false });
      }
    });
  });
export const _setAsk = (fn: Ask) => void (ask = fn);

type Pending = { id: string; rev: number; run: () => Promise<void>; proc?: ChildProcess; gone?: boolean; cancel?: () => void };
/** The dialog's answer, or "no" as soon as the request is over (closed from outside). */
function shown(p: Pending, o: Parameters<Ask>[0]): Promise<{ ok: boolean; minutes?: number }> {
  return Promise.race([ask(o, (proc) => (p.proc = proc)), new Promise<{ ok: boolean }>((resolve) => (p.cancel = () => resolve({ ok: false })))]);
}
const queue: Pending[] = [];
let showing: Pending | null = null;
function next() {
  if (showing) return;
  const p = queue.shift();
  if (!p) return;
  showing = p;
  void p.run().finally(() => {
    showing = null;
    next();
  });
}

export type LocalAnswer = { id: string; rev: number; ok: boolean; until?: number; allTasks?: boolean; once?: boolean; scopes?: GuardScope[] };
/** A request of the server, shown here. Calls back with the answer (not when it was closed because it is over). */
export function askHere(req: { id: unknown; rev?: unknown; task: unknown; taskTitle: unknown; reason: unknown; scopes: unknown }, answer: (a: LocalAnswer) => void): boolean {
  const s = load();
  if (!guardOn(s) || typeof req.id !== 'string' || !/^mac_[a-f0-9]{6,32}$/.test(req.id) || typeof req.task !== 'string' || !hasHelper()) return false;
  const rev = typeof req.rev === 'number' && req.rev > 0 ? req.rev : 1;
  // The same revision is shown or queued already; a newer one (another command of the task) replaces the dialog.
  const had = [...queue, ...(showing ? [showing] : [])].find((q) => q.id === req.id && !q.gone);
  if (had && had.rev >= rev) return true;
  if (had) dismissHere(req.id);
  const id = req.id;
  const task = req.task;
  const scopes = (Array.isArray(req.scopes) ? req.scopes : []).filter((x): x is GuardScope => GUARD_SCOPES.includes(x as GuardScope));
  if (!scopes.length) return false;
  const p: Pending = {
    id,
    rev,
    run: async () => {
      if (p.gone) return;
      const r = await shown(p, { title: 'Dreamshift: use this computer?', info: `${String(req.reason ?? '').slice(0, 1200)}\n\n${String(req.taskTitle ?? '').slice(0, 120)}`, window: macWindow() });
      if (p.gone) return;
      if (!r.ok || typeof r.minutes !== 'number') return answer({ id, rev, ok: false });
      const now = Date.now();
      const minutes = [0, 15, 60, 120, 240, 480, 1440].includes(r.minutes) ? r.minutes : 120;
      save({ ...load(), window: minutes });
      const g: GrantPayload =
        minutes > 0
          ? { v: 1, kind: 'grant', id, mac: s.mac, task: ALL_TASKS, scopes: [...GUARD_SCOPES], notAfter: now + minutes * 60_000, reason: HERE_REASON }
          : { v: 1, kind: 'grant', id, mac: s.mac, task, scopes, notAfter: now + 10 * 60_000, reason: String(req.reason ?? '').slice(0, REASON_MAX) || HERE_REASON, once: true };
      live(now).set(id, g);
      keep();
      answer({ id, rev, ok: true, until: g.notAfter, allTasks: g.task === ALL_TASKS, once: !!g.once, scopes: g.scopes });
    },
  };
  queue.push(p);
  next();
  return true;
}

/** The request is over (answered on the iPhone, covered, expired): its dialog closes. */
export function dismissHere(id: unknown) {
  for (const p of [...queue, ...(showing ? [showing] : [])]) {
    if (p.id !== id) continue;
    p.gone = true;
    p.proc?.kill('SIGTERM');
    p.cancel?.();
  }
  const i = queue.findIndex((p) => p.id === id);
  if (i >= 0) queue.splice(i, 1);
}
