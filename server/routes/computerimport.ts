// Import from your computer (server/computerimport.ts is the design and the pure part). Server only.
//   GET  /api/import-computer         { available, computer: { id, name, platform, online } | null, scan, result }
//   POST /api/import-computer/scan    { mac?, passwords? }: reads what the paired computer has (names and counts) → { computer, at, parts };
//                                     `passwords: true` also looks for a password export in Downloads, Desktop and Documents
//                                     (on a Mac only then: macOS asks for each folder; the list says so before the click)
//   POST /api/import-computer/run     { parts, passwords?: { path, vault }, mac? }: imports the ticked parts → { results, summary }
//   GET  /api/import-computer/claude  { offer: { computer, email } | null, flow }: "Use Claude from <computer>" on the
//                                     AI-account screen (claudefromcomputer.ts): offered when the computer is online and
//                                     signed in to Claude Code there
//   POST /api/import-computer/claude  { mac? }: runs `claude setup-token` there → the flow (never the token)
//   POST /api/import-computer/claude/code    { id, code }: the code of the paste page (Mac and Linux computers)
//   POST /api/import-computer/claude/cancel  { id }
//   GET  /api/import-computer/signin  { computer: { id, name, platform } | null }: "Sign in on <computer>" for ChatGPT,
//                                     Google Gemini and OpenRouter (signinoncomputer.ts): the paired computer, when online
//   POST /api/import-computer/signin  { provider: codex|antigravity|openrouter, terminalId?, providerId?, mac? }: opens
//                                     that sign-in's page (read from the server's own flow: the login terminal, or a new
//                                     OpenRouter link) in the computer's default browser → { computer, code }
//   POST /api/import-computer/open    opens the list (Settings › Import from your computer) in the person's open windows;
//                                     agents may call this one (the setup agent's `import` item), it imports nothing
// Who: the person's own click only. Agents (also the person's own, through `api`) get 403: the import reads keys on the
// computer and writes the person's rules and memory, so it is never an agent's step.
import type http from 'node:http';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { byAgent, type Ctx } from '../ctx.ts';
import { isServer } from '../mode.ts';
import { isMultiplayer } from '../people.ts';
import { broadcast } from '../store.ts';
import { computerClaude, computerPlatform, resolveMac, runOnMac, spawnOnMac, type MacPurpose } from '../macchannel.ts';
import { keyCancel, keyCode, keyFlowOf, offerOf, startKeyFlow, type KeyProc, type KeyRun } from '../claudefromcomputer.ts';
import { adoptComputerAccount } from '../accounts.ts';
import { SIGNIN_PURPOSE, isSignInProvider, linkFromTerminal, openCommand, openFailure, originLink, signInLink } from '../signinoncomputer.ts';
import { actingPerson, canAttachTerminal } from '../authz.ts';
import { terminalBuffer } from '../terminal.ts';
import { listProviders } from '../providers.ts';
import { openRouterAuthorize } from './accounts.ts';
import { claudeBin } from '../runner.ts';
import { modelsReady } from '../modelready.ts';
import { githubLoginSettled } from '../github.ts';
import { memoryMode } from '../memory.ts';
import { overviewOf, importItems } from '../pwstore.ts';
import { parseImport } from '../pwimport.ts';
import { readMacFile } from './passwords.ts';
import { applyAction, loadStored, saveStored } from '../setupitems.ts';
import { IMPORTABLE, SCAN_PS, collectPs, parseWinCollect, collectScript, isPartId, kitInput, looksForPasswords, parseCollect, parseScan, partsOf, scanSh, resultsOf, runKitAs, summaryOf, type FoundPart, type HereState, type PartId, type PartResult, type RawScan } from '../computerimport.ts';
import type { ComputerPlatform } from '../../web/device.ts';
import { randomBytes } from 'node:crypto';
import { readParts } from '../winfile.ts';
import { connectorsFromClaude, sameAsScan } from '../../kit/lib/wincomputer.mjs';

/** The task id the computer's log and the Mac guard see for these reads (no task: the person's own click). */
const TASK = 'import-from-computer';
const BY = 'you (Import from your computer)';
const FRESH_MS = 30 * 60_000;

type Computer = { id: string; name: string; platform: ComputerPlatform; online: boolean };
type Scanned = { computer: Computer; at: number; raw: RawScan; parts: FoundPart[] };
const scans = new Map<string, Scanned>();
const results = new Map<string, { at: number; computer: string; results: PartResult[] }>();
const keyOf = (person: string | null) => person ?? '';

/** The person behind a request, or why not (agents never; several people: a person of this server). */
function whoOf(ctx: Ctx): { person: string | null } | { status: number; error: string } {
  if (byAgent(ctx)) return { status: 403, error: 'Import from your computer is your own click (Settings › Import from your computer); an agent cannot start it.' };
  if (!isMultiplayer()) return { person: null };
  const p = actingPerson(ctx);
  return p ? { person: p.id } : { status: 403, error: 'You are not a person of this server.' };
}

function computerOf(person: string | null, mac?: unknown): Computer | null {
  const m = resolveMac(person, typeof mac === 'string' && mac ? mac : null);
  if (!m.ok) return null;
  return { id: m.id, name: m.name, platform: computerPlatform(person, m.id) ?? 'mac', online: m.online };
}

/** A POSIX script on a Mac or Linux computer: `/bin/sh -s` with the script on stdin, so any login shell starts it. */
function shOnComputer(person: string | null, mac: string, script: string, label: string, timeoutMs: number, maxBytes = 64 << 20, purpose: MacPurpose = 'import-copy'): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawnOnMac(person, { argv: [], script: '/bin/sh -s', cwd: '~', taskId: TASK, label, mac, purpose });
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    p.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= maxBytes) out.push(d);
      else p.kill('SIGKILL');
    });
    p.stderr.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-2000)));
    p.on('error', () => {});
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.once('exit', (code: number | null) => {
      clearTimeout(timer);
      resolve({ code: size > maxBytes ? null : code, out: Buffer.concat(out).toString('utf8'), err: size > maxBytes ? 'too much output' : err });
    });
    p.stdin.end(script);
  });
}

/** Why a scan stopped: its last line that is not one of ours (an error), else a plain line. */
export function scanFailure(out: string): string {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^[a-z]+\t/.test(l));
  return (lines.pop() ?? 'the scan stopped before its end. Try again; if it fails again, update the desktop app there.').slice(0, 200);
}

const reason = (r: { err?: string; error?: string; code?: number | null; exitCode?: number | null }) => ((r.err ?? r.error ?? '').trim().split('\n').pop() || `exit ${r.code ?? r.exitCode}`).slice(0, 200);

async function hereState(ctx: Ctx, person: string | null, platform: ComputerPlatform): Promise<HereState> {
  const [model, github] = await Promise.all([modelsReady(ctx.person, claudeBin()).catch(() => ({ ready: false, which: [] })), githubLoginSettled(isMultiplayer() ? actingPerson(ctx) : undefined).catch(() => null)]);
  let vaults: HereState['vaults'] = null;
  try {
    vaults = overviewOf(person ?? '').map((v) => ({ slug: v.slug, name: v.name }));
  } catch {
    vaults = null;
  }
  return { platform, model, github, vaults, memory: memoryMode(person) !== 'off' };
}

async function scan(ctx: Ctx, person: string | null, mac?: unknown, passwords = false): Promise<Scanned> {
  const computer = computerOf(person, mac);
  if (!computer) throw new Error('No computer is paired yet. Open the desktop app on it (Mac, Windows or Linux), then trust it in Settings › Your computer (⇧D).');
  if (!computer.online) throw new Error(`${computer.name} is not connected: open the desktop app on it.`);
  // A Mac's Downloads, Desktop and Documents: only after the person's "Look for an export file" (or a look before).
  const before = scans.get(keyOf(person));
  const lookPw = looksForPasswords(computer.platform, passwords || (before?.computer.id === computer.id && before.raw.pwLooked));
  let out: string;
  if (computer.platform === 'windows') {
    const r = await runOnMac(person, TASK, { command: SCAN_PS, timeoutMs: 120_000, mac: computer.id, purpose: 'import-scan' }, BY);
    if (r.exitCode === null && !r.output) throw new Error(`Could not read ${computer.name}: ${reason(r)}`);
    out = r.output;
  } else {
    const r = await shOnComputer(person, computer.id, scanSh(lookPw), lookPw ? 'Import from your computer: what is there, and a password export in Downloads, Desktop, Documents (names only)' : 'Import from your computer: what is there (names only)', 180_000, 4 << 20, 'import-scan');
    if (r.code !== 0) throw new Error(`Could not read ${computer.name}: ${reason(r)}`);
    out = r.out;
  }
  const raw = parseScan(out);
  // A scan that did not run to its last line failed (a script error, a stop halfway): say so, never "nothing found".
  if (!raw.complete) throw new Error(`Could not read ${computer.name}: ${scanFailure(out)}`);
  const s: Scanned = { computer, at: Date.now(), raw, parts: partsOf(raw, await hereState(ctx, person, computer.platform)) };
  scans.set(keyOf(person), s);
  return s;
}

const view = (s: Scanned) => ({ computer: s.computer, at: s.at, parts: s.parts });

async function run(ctx: Ctx, person: string | null, body: Record<string, unknown>) {
  const asked = Array.isArray(body.parts) ? body.parts.filter(isPartId).filter((p) => IMPORTABLE.includes(p)) : [];
  if (!asked.length) throw new Error('Tick at least one part to import.');
  const before = scans.get(keyOf(person));
  const want = typeof body.mac === 'string' && body.mac ? body.mac : before?.computer.id;
  const s = before && before.computer.id === want && Date.now() - before.at < FRESH_MS ? before : await scan(ctx, person, want);
  const live = computerOf(person, s.computer.id);
  if (!live?.online) throw new Error(`${s.computer.name} is not connected: open the desktop app on it.`);
  // Only what the scan offered (an import of a part it said it cannot do fails here, not halfway).
  const parts = asked.filter((p) => s.parts.find((x) => x.id === p)?.importable);
  const missing: Partial<Record<PartId, string>> = {};
  const skipped: Partial<Record<PartId, string>> = {};
  for (const p of asked) if (!parts.includes(p)) skipped[p] = s.parts.find((x) => x.id === p)?.why ?? s.parts.find((x) => x.id === p)?.detail ?? 'Nothing to import';
  const kitParts = typeof s.raw.kit === 'object' ? parts.filter((p) => p === 'connectors' || p === 'memory') : [];
  let bundle: Record<string, unknown> | null = null;
  let claudeMd: string | null = null;
  if (s.computer.platform === 'windows') {
    const winParts = [...kitParts, ...(parts.includes('claudeMd') ? ['claudeMd' as const] : [])];
    if (winParts.length) {
      try {
        ({ bundle, claudeMd } = await readWindows(person, s.computer.id, winParts, typeof s.raw.kit === 'object' ? s.raw.kit.connectors : undefined));
      } catch (e) {
        for (const p of winParts) missing[p] = `Could not read it: ${(e as Error).message.slice(0, 200)}`;
      }
    }
  } else if (kitParts.length || parts.includes('claudeMd')) {
    const r = await shOnComputer(person, s.computer.id, collectScript(kitParts, parts.includes('claudeMd')), `Import from your computer: ${[...kitParts, ...(parts.includes('claudeMd') ? ['CLAUDE.md'] : [])].join(', ')}`, 300_000);
    if (r.code !== 0) for (const p of [...kitParts, 'claudeMd' as const]) missing[p] = `Could not read it: ${reason(r)}`;
    else ({ bundle, claudeMd } = parseCollect(r.out));
    if (r.code === 0 && kitParts.length && !bundle) for (const p of kitParts) missing[p] = 'Dreamshift’s command line on your computer gave no answer; update Dreamshift there and try again';
  }
  const input = kitInput({ from: s.computer.name, parts, bundle, claudeMd, raw: s.raw });
  bundle = null;
  claudeMd = null;
  let report: unknown = { parts: {} };
  if (Object.keys(input).length > 1) {
    try {
      report = await runKitAs(person, ['_import-from-computer'], JSON.stringify(input));
    } catch (e) {
      for (const p of parts) if (p !== 'passwords') missing[p] = (e as Error).message.slice(0, 300);
    }
  }
  const out = resultsOf(asked, report, missing, skipped);
  if (asked.includes('passwords')) out.push(skipped.passwords !== undefined ? { id: 'passwords', state: 'skipped', detail: skipped.passwords } : await importPasswords(person, s, body.passwords));
  const order = (r: PartResult) => IMPORTABLE.indexOf(r.id);
  out.sort((a, b) => order(a) - order(b));
  const summary = summaryOf(out);
  results.set(keyOf(person), { at: Date.now(), computer: s.computer.name, results: out });
  if (out.some((r) => r.state === 'done')) {
    saveStored(ctx.person, applyAction(loadStored(ctx.person), 'import', 'done', 'person', `From ${s.computer.name}: ${summary}`));
    broadcast({ type: 'setup-items', ...(ctx.person ? { person: ctx.person } : {}) });
  }
  return { results: out, summary, computer: s.computer };
}

/**
 * The ticked parts of a Windows PC: PowerShell writes them into a folder of its own under %TEMP% (the answer of a
 * command has room for 20 KB only), file.read takes them part by part, and the folder goes again. Key values stay in
 * memory here; the servers become the kit's connectors (kit/lib/wincomputer.mjs), the memory files go to the kit as
 * they are (it imports them like Claude Code's memory on a Mac).
 */
async function readWindows(person: string | null, mac: string, parts: PartId[], scanned?: { names: string[]; run: Record<string, string[]>; url?: Record<string, string> }): Promise<{ bundle: Record<string, unknown> | null; claudeMd: string | null }> {
  const token = randomBytes(12).toString('hex');
  {
    let b64 = await readParts({ person, taskId: TASK, mac, by: BY, purpose: 'import-copy' }, collectPs(token, parts), token);
    const w = parseWinCollect(b64);
    b64 = '';
    // Only connectors the person saw in the scan, and a local one only when it starts the same as it did then.
    const conn = parts.includes('connectors') && w.servers ? sameAsScan(connectorsFromClaude(w.servers, { values: true }), scanned) : null;
    const bundle: Record<string, unknown> = { v: 1 };
    if (conn) bundle.connectors = { connectors: conn.connectors, secrets: conn.secrets, signIn: conn.signIn, missing: conn.missing };
    if (parts.includes('memory') && w.memory) bundle.memory = { claudeFiles: w.memory };
    return { bundle, claudeMd: parts.includes('claudeMd') ? w.claudeMd : null };
  }
}

/** The export file the scan found, into the vault the person picked (the import of Settings › Passwords and keys). */
async function importPasswords(person: string | null, s: Scanned, pick: unknown): Promise<PartResult> {
  const fail = (detail: string): PartResult => ({ id: 'passwords', state: 'failed', detail });
  const p = (pick && typeof pick === 'object' ? pick : {}) as { path?: unknown; vault?: unknown };
  const file = s.raw.pwFiles.find((f) => f.path === p.path);
  if (!file) return fail('Pick one of the files the scan found.');
  const pw = person ?? '';
  const vault = overviewOf(pw).find((v) => v.slug === p.vault);
  if (!vault) return fail('Pick a vault.');
  try {
    const f = await readMacFile(person, TASK, file.path, s.computer.id, false);
    const r = parseImport(f.name.slice(0, 200), f.data, undefined);
    const done = importItems(pw, vault.slug, r.items, r.format, false);
    broadcast({ type: 'site-logins', ...(pw ? { person: pw } : {}) });
    return { id: 'passwords', state: done.added || done.updated ? 'done' : 'skipped', detail: `${file.name} into ${vault.name}: ${done.added} added, ${done.updated} updated${done.failed ? `, ${done.failed} failed` : ''}. ${r.warnings.length ? `Keep the file until what was left out is safe elsewhere: ${r.warnings.join(' ')}` : 'Delete the file on your computer now.'}` };
  } catch (e) {
    return fail((e as Error).message.slice(0, 300));
  }
}

/** The task id the computer's question and log name for the key (its own: the import's 8 h OK does not cover it). */
const KEY_TASK = 'claude-from-computer';
const KEY_BY = 'you (Use Claude from your computer)';

/** The channel's process for the key: `spawn` (Mac, Linux: a pseudo-terminal, stdin for a pasted code) or `run`
 *  (Windows: the whole output at the end). Its output stays in this flow; nothing of it is logged. */
function keyProc(person: string | null, mac: string, run: KeyRun): KeyProc {
  const outs: ((s: string) => void)[] = [];
  const exits: ((why: string | null) => void)[] = [];
  if (run.via === 'spawn') {
    const p = spawnOnMac(person, { argv: [], script: run.script, cwd: '~', taskId: KEY_TASK, label: 'Use Claude from your computer: claude setup-token', mac, purpose: 'claude-key' });
    p.stdout.on('data', (d: Buffer) => outs.forEach((f) => f(d.toString('utf8'))));
    p.stderr.setEncoding('utf8').on('data', (d: string) => outs.forEach((f) => f(d)));
    p.on('error', () => {});
    // A refusal on the computer comes as stderr text (the flow keeps it as the detail) and exit 1.
    p.once('exit', (code: number | null) => exits.forEach((f) => f(code ? `exit ${code}` : null)));
    return { onOut: (f) => outs.push(f), onExit: (f) => exits.push(f), write: (s) => void p.stdin.write(s), kill: () => void p.kill('SIGTERM') };
  }
  let gone = false;
  void runOnMac(person, KEY_TASK, { command: run.command, timeoutMs: 10 * 60_000, mac, purpose: 'claude-key' }, KEY_BY).then((r) => {
    if (gone) return;
    if (r.output) outs.forEach((f) => f(r.output));
    exits.forEach((f) => f(r.error ?? (r.exitCode ? `exit ${r.exitCode}` : null)));
  });
  return { onOut: (f) => outs.push(f), onExit: (f) => exits.push(f), write: () => {}, kill: () => void (gone = true) };
}

function keyOffer(person: string | null, mac?: unknown) {
  const computer = computerOf(person, mac);
  return offerOf({ multiplayer: isMultiplayer(), computer, claude: computer ? computerClaude(person, computer.id) : null });
}

async function claudeRoute(person: string | null, rest: string, method: string, req: http.IncomingMessage) {
  if (!person) throw new Error('This works on a shared server only.');
  if (method === 'GET' && !rest) return { offer: keyOffer(person), flow: keyFlowOf(person) };
  if (method !== 'POST') return null;
  const body = await readBody(req);
  if (!rest) {
    const offer = keyOffer(person, body.mac);
    if (!offer) throw new Error('Your computer is not connected or not signed in to Claude Code there.');
    return startKeyFlow(person, offer.computer, offer.email, {
      start: (run) => keyProc(person, offer.computer.id, run),
      save: (token, email) => adoptComputerAccount(person, { email, token }),
    });
  }
  if (rest === 'code') return keyCode(person, String(body.id ?? ''), String(body.code ?? ''));
  if (rest === 'cancel') return keyCancel(person, String(body.id ?? ''));
  return null;
}

/** The task id the computer's question and log name for "Sign in on <computer>" (its own 8 h OK). */
const SIGNIN_TASK = 'signin-on-computer';
const SIGNIN_BY = 'you (Sign in on your computer)';

/** The login terminal's output, when the person may read it (their own terminal). Tests swap it (`_test`). */
let terminalOf = (ctx: Ctx, id: string): string | null => (id && canAttachTerminal(ctx, id) ? terminalBuffer(id) : null);

/** The paired computer while it is online: "Sign in on <computer>" offers itself only then. */
function signinComputer(person: string | null, mac?: unknown) {
  const c = computerOf(person, mac);
  return c?.online ? { id: c.id, name: c.name, platform: c.platform } : null;
}

/** Opens the page of the person's sign-in on the computer. The page comes from this server's own flow, never the app. */
async function signinRoute(ctx: Ctx, person: string | null, method: string, req: http.IncomingMessage) {
  if (method === 'GET') return { computer: signinComputer(person) };
  if (method !== 'POST') return null;
  const body = await readBody(req);
  const provider = body.provider;
  if (!isSignInProvider(provider)) throw new Error('Pick ChatGPT, Google Gemini or OpenRouter.');
  const computer = signinComputer(person, body.mac);
  if (!computer) throw new Error('Your computer is not connected. Open the sign-in page here instead.');
  let url: string | null;
  let code: string | null = null;
  if (provider === 'openrouter') {
    const id = String(body.providerId ?? '');
    if (!listProviders().some((p) => p.id === id && p.kind === 'openrouter')) throw new Error('OpenRouter is not set up here yet.');
    const r = openRouterAuthorize(ctx, req, id);
    if (!('url' in r)) throw new Error(r.error);
    url = r.own ? signInLink('openrouter', r.url, r.own) : originLink(r.url, String(req.headers.origin ?? ''));
  } else {
    const id = String(body.terminalId ?? '');
    const out = terminalOf(ctx, id);
    if (out === null) throw new Error('This sign-in has ended. Start it again.');
    const found = linkFromTerminal(provider, out);
    if (!found) throw new Error('The sign-in page is not there yet. Try again in a moment.');
    url = found.url;
    code = found.code;
  }
  if (!url) throw new Error('That is not a sign-in page Dreamshift opens on your computer.');
  const r = await runOnMac(person, SIGNIN_TASK, { command: openCommand(computer.platform, url), timeoutMs: 2 * 60_000, mac: computer.id, purpose: SIGNIN_PURPOSE[provider] }, SIGNIN_BY);
  const why = openFailure(r, computer.name);
  if (why) throw new Error(why);
  return { computer: computer.name, code };
}

export function register(router: Router) {
  router.add(async (ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'import-computer' || parts.length > 4 || (parts.length === 4 && parts[2] !== 'claude')) return false;
    if (!isServer()) return json(res, 404, { error: 'Import from your computer is for a Dreamshift server.' });
    if (parts.length === 3 && parts[2] === 'open' && method === 'POST') {
      broadcast({ type: 'import-computer-open', ...(ctx.person ? { person: ctx.person } : {}) });
      return json(res, 200, { ok: true, note: 'The open Dreamshift windows now show Settings › Import from your computer. The person scans, ticks and presses Import there; the import marks the setup item.' });
    }
    const w = whoOf(ctx);
    if ('error' in w) return json(res, w.status, { error: w.error });
    const person = w.person;
    try {
      if (parts[2] === 'signin' && parts.length === 3) {
        const r = await signinRoute(ctx, person, method, req);
        return r === null ? false : json(res, 200, r);
      }
      if (parts[2] === 'claude') {
        const r = await claudeRoute(person, parts[3] ?? '', method, req);
        return r === null ? false : json(res, 200, r);
      }
      if (parts.length === 2 && method === 'GET') {
        const s = scans.get(keyOf(person));
        const computer = computerOf(person, s?.computer.id) ?? computerOf(person);
        return json(res, 200, { available: true, computer, scan: s && computer && s.computer.id === computer.id ? view(s) : null, result: results.get(keyOf(person)) ?? null });
      }
      if (parts.length === 3 && parts[2] === 'scan' && method === 'POST') {
        const body = await readBody(req);
        return json(res, 200, view(await scan(ctx, person, body.mac, body.passwords === true)));
      }
      if (parts.length === 3 && parts[2] === 'run' && method === 'POST') {
        const body = await readBody(req);
        return json(res, 200, await run(ctx, person, body));
      }
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    return false;
  });
}

export const _test = { scans, results, whoOf, setTerminalReader: (f: typeof terminalOf) => void (terminalOf = f) };
