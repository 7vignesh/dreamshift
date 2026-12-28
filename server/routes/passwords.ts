// Dreamshift's own password manager (server/pwstore.ts, docs/passwords.md): Settings › Passwords and keys.
//   GET  /api/passwords                     { available, vaults, formats, phone, computers, viewer, connected, connectGuides }
//                                           connectGuides: step-by-step guides for connecting 1Password, Bitwarden or
//                                           KeePassXC, with their pitfalls (server/pwguides.ts), for the agent that walks the person through it
//   GET  /api/passwords/switch              { phone, viewer, computers }: the one-time switch to the bound key
//   POST /api/passwords/switch-phone        { mac }: a push to the person's phone that opens linking that computer again
//                                           (the switch's last step; the person only)
//   GET  /api/passwords/<slug>/items        the items of a vault, no secrets (a free vault's usernames)
//   GET  /api/passwords/<slug>/suggestions  a free vault's items that look like banking, shopping or cards (Move to a protected vault…)
//   POST /api/passwords/vault               { name, level }: a new vault
//   POST /api/passwords/level               { slug, level }: more protection (less: only the phone app)
//   POST /api/passwords/rename              { slug, name }: a new name; the slug stays (login_fill, login_change, phones)
//   POST /api/passwords/delete-vault        { slug }
//   POST /api/passwords/item                { slug, id?, kind, title, urls, folder, username, password, otp, notes, card }
//   POST /api/passwords/delete-item         { slug, id, archive? }   POST /api/passwords/restore-item { slug, id }
//   POST /api/passwords/move                { slug, id, to }
//   POST /api/passwords/move-many           { slug, ids, to } or { slug, ids, newVault: { name, level } } (person only)
//   POST /api/passwords/reveal              { slug, id }: the secrets of a free vault's item
//   POST /api/passwords/code                { slug, id }: the current one-time code of a free vault's login (not its secret)
//   POST /api/passwords/preview             { fileName, data (base64), format? }: what an import would read
//   POST /api/passwords/import              { slug, fileName, data (base64), format? } or { slug, macPath, mac?, format?, deleteAfter? }
//   preview and import also take { macPath, mac? } instead of fileName + data: the export file on the person's paired
//   computer, read by Dreamshift over the computer channel, so an agent imports a file there without its secrets ever
//   passing through its own context (no run_on_mac `cat`, no file picker).
//   POST /api/passwords/copy                { from, to, sync }: copy a connected vault in (and keep it in sync)
//   POST /api/passwords/stop-sync           { slug }
//   POST /api/passwords/generate            { length?, symbols? }: a strong password
// Who: the person for everything; their own agents may only add items, import and generate (nothing an agent can
// call reads a secret or loses one: an agent's change goes through login_change, which keeps the history). Revealing a
// password is the person's own click in the app only (never an agent, never a request from this server itself).
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { personOf } from '../requestperson.ts';
import { byAgent, type Ctx } from '../ctx.ts';
import { isMultiplayer } from '../people.ts';
import { isServer } from '../mode.ts';
import { fromThisMachine } from '../identity.ts';
import { broadcast } from '../store.ts';
import { callerComputer, computerPlatform, execOnMac, macAutoRuns, pairedComputers, resolveMac } from '../macchannel.ts';
import { needsSwitch } from '../../web/bindswitch.ts';
import { computersOf, keyAfterSwitch, macLinked, phoneKeyOf, vaultsOf } from '../sitelogins.ts';
import { keyCode } from '../sealed.ts';
import { macHasCap } from '../macchannel.ts';
import { computerTrusted } from '../loginsonmac.ts';
import { FORMATS, type ImportFormat, parseImport } from '../pwimport.ts';
import { OWN_FILES, WIN_FILE, readWindowsFile, recycleWindowsFile } from '../winfile.ts';
import { checkMoveItems, copyConnected, createVault, deleteItem, deleteVault, generatePassword, importItems, itemsOf, moveItem, moveItems, overviewOf, putItem, renameVault, restoreItem, revealItem, itemCode, setLevel, splitSuggestionsOf, stopSync, storedVaults, syncDue, macShareNeeds } from '../pwstore.ts';
import { computerLabel } from '../../web/device.ts';
import { CONNECT_GUIDES, GUIDE_RULES } from '../pwguides.ts';

// What an agent may do here (the setup agent makes the person's first vault, only while there is none, and imports into it, after the person said
// yes on its card). It only adds: a vault, items, an import. Deleting, renaming, a lower level, revealing and copying
// stay the person's (and changing an item is login_change, which keeps the old values).
const AGENT_OK = new Set(['vault', 'item', 'import', 'preview', 'generate']);

const changed = (p: string) => broadcast({ type: 'site-logins', ...(p ? { person: p } : {}) });
const MAX_FILE = 30 * 1024 * 1024;
const formatOf = (body: Record<string, unknown>) =>
  typeof body.format === 'string' && FORMATS.some((f) => f.id === body.format) ? (body.format as ImportFormat) : undefined;
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** POSIX shell guard: must be a regular non-symlink file whose real resolved path is not under Dreamshift's own folders.
 *  Both names: after the Dreamshift move (docs/dreamshift-paths.md) `~/.taskdesk` is a link and the real path is
 *  `~/.dreamshift`, so a guard on the old name alone would let the person's own keys through. */
const POSIX_SAFE_FILE = (fileExpr: string) =>
  `f=${fileExpr}; [ -f "$f" ] && [ ! -L "$f" ] || { echo "not a file" >&2; exit 2; }; real=$(cd -P -- "$(dirname -- "$f")" 2>/dev/null && printf '%s/%s' "$(pwd -P)" "$(basename -- "$f")") || { echo "not a file" >&2; exit 2; }; case "$(printf '%s' "$real" | tr '[:upper:]' '[:lower:]')" in */.taskdesk|*/.taskdesk/*|*/taskdesk|*/taskdesk/*|*/.dreamshift|*/.dreamshift/*|*/dreamshift|*/dreamshift/*) echo "Dreamshift's own files stay on the computer" >&2; exit 4 ;; esac`;

/** Shell script that reads an export file on a macOS/Linux computer after verifying it is not a symlink or inside Dreamshift's own folders. */
export function macReadScript(p: string, maxBytes = MAX_FILE): string {
  const file = p.startsWith('~/') ? `"$HOME"/${sq(p.slice(2))}` : sq(p);
  return `${POSIX_SAFE_FILE(file)}; [ "$(wc -c < "$real")" -le ${maxBytes} ] || { echo "larger than 30 MB" >&2; exit 3; }; cat -- "$real"`;
}

/** Shell script that moves a verified export file to Trash on a macOS/Linux computer. */
export function macTrashScript(p: string): string {
  const file = p.startsWith('~/') ? `"$HOME"/${sq(p.slice(2))}` : sq(p);
  return `${POSIX_SAFE_FILE(file)}; if [ -d "$HOME/.Trash" ]; then mv -- "$real" "$HOME/.Trash/$(date +%s)-$(basename -- "$real")"; elif command -v gio >/dev/null 2>&1; then gio trash -- "$real"; else exit 4; fi`;
}

/** The export file on the person's paired computer (`macPath`, absolute or ~/…), read as bytes over the computer channel. */
// An agent reads a file there only where it may run commands without asking (like run_on_mac without a card).
export async function readMacFile(person: string | null, taskId: string, macPath: unknown, mac?: unknown, agent = false): Promise<{ name: string; data: Buffer }> {
  const p = typeof macPath === 'string' ? macPath.trim() : '';
  if (!p || p.length > 1024 || !(p.startsWith('/') || p.startsWith('~/') || WIN_FILE.test(p)) || /[\0\n\r]/.test(p)) throw new Error('macPath: an absolute path on the computer (or ~/…).');
  // Dreamshift's own files there (the guard and logins keys, tokens, its own tasks) are never read this way.
  if (OWN_FILES.test(p)) throw new Error('Dreamshift\'s own files on the computer stay there.');
  const m = resolveMac(person, typeof mac === 'string' ? mac : null);
  if (!m.ok) throw new Error(m.error);
  if (!m.online) throw new Error(`${m.name} is not connected.`);
  if (agent && !macAutoRuns(person)) throw new Error('Commands on the computer ask first here (Run without asking is off): ask the person to import the file in Settings › Passwords and keys, or to turn on Run without asking.');
  // A Windows PC: PowerShell and file.read in parts (server/winfile.ts); the same limits.
  if (computerPlatform(person, m.id) === 'windows') {
    if (!WIN_FILE.test(p)) throw new Error('macPath: a path on the PC (C:\\…, or ~\\…).');
    try {
      return await readWindowsFile({ person, taskId, mac: m.id, by: `read ${p} for a password import` }, p, MAX_FILE);
    } catch (e) {
      throw new Error(`Could not read ${p} on the computer: ${(e as Error).message}.`);
    }
  }
  if (!(p.startsWith('/') || p.startsWith('~/'))) throw new Error('macPath: an absolute path on the computer (or ~/…).');
  const script = macReadScript(p);
  const r = await execOnMac(person, { script, cwd: '~', taskId, label: `read ${p} for a password import`, timeoutMs: 120_000, maxBytes: MAX_FILE, mac: m.id });
  if (r.code !== 0) throw new Error(`Could not read ${p} on the computer: ${r.err.trim().split('\n').pop() || `exit ${r.code}`}.`);
  return { name: p.split('/').pop() || 'export', data: r.out };
}

/** After a complete import (`deleteAfter: true`, nothing failed or left out): the plaintext export file goes to the computer's Trash (macOS ~/.Trash,
 *  Linux `gio trash`, Windows the Recycle Bin), so no readable copy of the passwords stays on its disk. Returns why not, or null when it went. */
async function trashMacFile(person: string | null, taskId: string, macPath: string, mac?: unknown): Promise<string | null> {
  const m = resolveMac(person, typeof mac === 'string' ? mac : null);
  if (!m.ok || !m.online) return 'the computer is not connected';
  const p = macPath.trim();
  if (OWN_FILES.test(p)) return 'Dreamshift\'s own files stay on the computer';
  if (computerPlatform(person, m.id) === 'windows') return recycleWindowsFile({ person, taskId, mac: m.id, by: `move ${p} to the Recycle Bin after the password import` }, p).catch((e) => (e as Error).message);
  const script = macTrashScript(p);
  const r = await execOnMac(person, { script, cwd: '~', taskId, label: `move ${p} to the Trash after the password import`, timeoutMs: 60_000, maxBytes: 4096, mac: m.id });
  return r.code === 0 ? null : r.code === 4 ? 'no Trash on that computer' : `exit ${r.code}`;
}

const fileOf = async (ctx: Ctx, p: string, body: Record<string, unknown>) => {
  if (body.macPath !== undefined) {
    const taskId = ctx.actor.kind === 'agent' ? ctx.actor.taskId : ctx.via ?? 'passwords';
    const f = await readMacFile(isMultiplayer() ? p : null, taskId, body.macPath, body.mac, byAgent(ctx));
    return parseImport(f.name.slice(0, 200), f.data, formatOf(body));
  }
  if (typeof body.data !== 'string' || !body.data) throw new Error('No file.');
  const data = Buffer.from(body.data, 'base64');
  if (data.length > MAX_FILE) throw new Error('The file is larger than 30 MB.');
  return parseImport(String(body.fileName ?? 'export').slice(0, 200), data, formatOf(body));
};

/** The person's computers as devices of their own (computerkey.ts; any number, Mac, Windows, Linux, mixed): each with
 *  its key, linked with the phone or not, what it could give the phone, and how it keeps its key and asks.
 *  `onlyHere`: vaults only that computer holds (no other device: a new key or its removal would lose them, so "Bind"
 *  waits until the phone has them too); `bound`: its key lives with Dreamshift's signed helper (a Mac); `trusted`: its
 *  approvals count now (loginsonmac.ts computerTrusted); `here`: the request came from it (`callerComputer`);
 *  `switchKey`: it still needs the one-time switch to the bound key (web/bindswitch.ts, the phones' notice). */
export function computersView(p: string, here: string[]) {
  const vaults = overviewOf(p);
  const paired = isServer() ? pairedComputers(p || null) : [];
  // Pairing moves the newly signed key to the end of the list. Never let the old
  // file key take its place in the dialog or trigger another switch after pairing.
  const keys = computersOf(p);
  const replaced = new Map(keys.map((m) => {
    const next = keyAfterSwitch(p, m);
    return [m, next && m.node && next.node && next.node !== m.node ? undefined : next];
  }));
  const replacements = new Set(replaced.values());
  return keys.filter((m) => !replaced.get(m)).map((m) => {
    const code = keyCode(m.publicKey);
    const node = paired.find((x) => x.id === m.node) ?? (!m.node ? paired.find((x) => x.primary) : undefined);
    const c = {
      publicKey: m.publicKey,
      host: m.host,
      // The name people see (CLAUDE.md "Rules"): the paired computer's own display name, else its hostname made readable.
      label: node?.label ?? computerLabel({ host: m.host }),
      mac: node?.id ?? m.node ?? null,
      online: !!node?.online,
      linked: macLinked(p, m.publicKey),
      toShare: macShareNeeds(p, m).length,
      bound: m.bound === true,
      // Resume at the phone step even if the app closed after Touch ID.
      switchKey: replacements.has(m) && !!phoneKeyOf(p) && !m.signature,
      onlyHere: vaults.filter((v) => !v.onPhone && v.onComputers.length === 1 && v.onComputers[0] === code).length,
      platform: m.platform ?? 'mac',
      store: m.store ?? null,
      presence: m.presence ?? null,
      trusted: computerTrusted(p, m),
      canBind: !!node?.caps.includes('logins-bind'),
      here: !!node && here.includes(node.id),
    };
    return { ...c, switchKey: needsSwitch({ ...c, platform: c.platform as 'mac' | 'windows' | 'linux' }) };
  });
}

let timer: NodeJS.Timeout | null = null;

export function register(router: Router) {
  // Connected vaults kept in sync: checked every 30 minutes, each copied again when its 6 hours are up.
  if (!timer && isServer() && process.env.TASKDESK_PASSWORD_SYNC !== 'off') {
    timer = setInterval(() => void syncDue().catch((e) => console.log(`[passwords] sync: ${(e as Error).message}`)), 30 * 60_000);
    timer.unref?.();
  }
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'passwords' || parts.length > 4) return false;
    if (!isServer()) return json(res, 200, { available: false });
    const p = personOf(ctx);
    if (p === null) return json(res, 403, { error: 'Forbidden' });
    try {
      // The one-time switch to the bound key (web/bindswitch.ts): the computers, which one this request came from,
      // and whether the phone holds a key. Small, for the app's start (the prompt and the sidebar notice).
      if (method === 'GET' && parts.length === 3 && parts[2] === 'switch') {
        const caller = await callerComputer(req, p || null);
        return json(res, 200, { phone: !!phoneKeyOf(p), viewer: caller.known, computers: computersView(p, caller.ids) });
      }
      if (method === 'GET' && parts.length === 2) {
        const caller = await callerComputer(req, p || null);
        const here = caller.ids;
        return json(res, 200, {
          available: true,
          vaults: overviewOf(p),
          formats: FORMATS,
          // How to connect a password manager, step by step (pwguides.ts): read by agents, not shown in the app.
          connectGuides: { rules: GUIDE_RULES, managers: CONNECT_GUIDES },
          phone: !!phoneKeyOf(p),
          // The person's computers as devices of their own (computersView).
          computers: computersView(p, here),
          viewer: caller.known,
          // Connected computers that can be set up now (not set up yet): each with its own "Set up" button.
          toSetUp: (() => {
            if (!isServer()) return [];
            const set = computersOf(p);
            const legacy = set.some((m) => !m.node);
            return pairedComputers(p || null)
              .filter((x) => x.online && x.caps.includes('logins-key') && !set.some((m) => m.node === x.id) && !(legacy && x.primary))
              .map((x) => ({ mac: x.id, name: x.label, platform: x.platform }));
          })(),
          // Whether any computer is paired at all (the hint says how to connect one).
          anyComputer: isServer() && pairedComputers(p || null).length > 0,
          connected: vaultsOf(p)
            .filter((v) => v.manager !== 'taskdesk')
            .map((v) => ({ slug: v.slug, name: v.name, manager: v.manager ?? 'onepassword', tier: v.tier, items: v.index?.length ?? null })),
        });
      }
      // Only the guided split's suggestions (titles, hosts, categories of a free vault's items), for the phone apps'
      // "Move to a protected vault…" (the phone listener allows this, not the item list).
      if (method === 'GET' && parts.length === 4 && parts[3] === 'suggestions') return json(res, 200, { suggestions: splitSuggestionsOf(p, parts[2]) });
      if (method === 'GET' && parts.length === 4 && parts[3] === 'items') {
        const suggestions = splitSuggestionsOf(p, parts[2]);
        return json(res, 200, { items: itemsOf(p, parts[2]), ...(suggestions.length ? { suggestions } : {}) });
      }
      if (method !== 'POST' || parts.length !== 3) return json(res, 404, { error: 'Not found' });
      const what = parts[2];
      // An agent that wants a secret is pointed to the tool that uses it without showing it: card_fill for a card.
      if (byAgent(ctx) && (what === 'reveal' || what === 'code')) {
        const b = await readBody(req, 64 * 1024).catch(() => ({}) as Record<string, unknown>);
        let kind: string | undefined;
        try {
          kind = itemsOf(p, b.slug).find((i) => i.id === b.id)?.kind;
        } catch {
          // no such vault: the general answer
        }
        return json(res, 403, {
          error:
            kind === 'card'
              ? "Agents never see a card's number or code. Pay with card_fill: it types the card into the payment form after the person's approval (card_list lists the cards)."
              : 'Only the person sees a secret, in Settings › Passwords and keys. Agents sign in with login_fill and login_otp, pay with card_fill (card_list lists the cards), and save and change logins with login_change.',
        });
      }
      if (byAgent(ctx) && !AGENT_OK.has(what)) return json(res, 403, { error: 'Only the person does that, in Settings › Passwords and keys. Agents save and change logins with login_change.' });
      const body = await readBody(req, 45 * 1024 * 1024);
      // An agent adds; changing an item is login_change (which keeps the old values).
      if (what === 'item' && byAgent(ctx) && body.id !== undefined) return json(res, 403, { error: 'Change an item with login_change: it keeps the old values in the history.' });
      if ((what === 'reveal' || what === 'code') && isMultiplayer() && fromThisMachine(req)) return json(res, 403, { error: 'Passwords are shown in the app only.' });
      switch (what) {
        // The security switch's last step (web/BindSwitch.tsx): the phone gets a notification whose tap opens linking
        // that computer again at once (Settings › Your computer starts it by itself, relinkOf in sitelogins.ts).
        case 'switch-phone': {
          const c = computersView(p, []).find((x) => x.mac === body.mac) ?? null;
          if (!c) return json(res, 404, { error: 'No such computer.' });
          if (!phoneKeyOf(p)) return json(res, 200, { sent: 0, phone: false });
          const { notifyVault } = await import('../push.ts');
          const sent = await notifyVault(p || null, `Link ${c.label} again`, 'Tap to finish the security switch: one tap here, then Trust on your computer.', `relink-${c.mac}`, 'mac');
          return json(res, 200, { sent, phone: true });
        }
        case 'vault': {
          // An agent makes only the person's first vault (the setup agent, after a yes on its card); more are the person's.
          if (byAgent(ctx) && storedVaults(p).length > 0) return json(res, 403, { error: `There is a vault already (${storedVaults(p).map((v) => v.name).join(', ')}): import into it, or the person makes another one in Settings › Passwords and keys.` });
          const v = createVault(p, { name: body.name, level: body.level });
          changed(p);
          return json(res, 200, { vault: { slug: v.slug, name: v.name, level: v.level } });
        }
        case 'level': {
          const v = setLevel(p, body.slug, body.level);
          changed(p);
          return json(res, 200, { vault: { slug: v.slug, name: v.name, level: v.level } });
        }
        case 'rename': {
          const v = renameVault(p, body.slug, body.name);
          changed(p);
          return json(res, 200, { vault: { slug: v.slug, name: v.name, level: v.level } });
        }
        case 'delete-vault':
          deleteVault(p, body.slug);
          changed(p);
          return json(res, 200, { ok: true });
        case 'item': {
          // An agent only adds an item here; it changes one through login_change (pwstore.ts agentChange), which keeps its rules.
          if (byAgent(ctx) && body.id !== undefined) return json(res, 403, { error: 'Agents change an item with login_change, not here.' });
          // A passkey is made by a site on the person's phone (the phone app's passkey provider) and sealed there.
          if (body.passkey !== undefined || (body.kind === 'passkey' && body.id === undefined)) return json(res, 400, { error: 'Passkeys are made on your phone, when a site asks for one (Dreamshift as the phone\'s passkey provider).' });
          const it = putItem(p, body.slug, body);
          changed(p);
          return json(res, 200, { item: { id: it.id, title: it.title } });
        }
        case 'delete-item': {
          const ok = deleteItem(p, body.slug, body.id, body.archive !== false);
          if (ok) changed(p);
          return json(res, 200, { ok });
        }
        case 'restore-item': {
          const ok = restoreItem(p, body.slug, body.id);
          if (ok) changed(p);
          return json(res, 200, { ok });
        }
        case 'move': {
          const it = moveItem(p, body.slug, body.id, body.to);
          changed(p);
          return json(res, 200, { item: { id: it.id, title: it.title } });
        }
        case 'move-many': {
          checkMoveItems(p, body.slug, body.ids);
          let toSlug = body.to;
          let created: { slug: string; name: string; level: string } | undefined;
          if (body.newVault && typeof body.newVault === 'object') {
            const nv = body.newVault as { name?: unknown; level?: unknown };
            if (nv.level !== 'approval' && nv.level !== 'never') throw new Error('A protected vault must use "approval" or "never".');
            const v = createVault(p, { name: nv.name, level: nv.level });
            toSlug = v.slug;
            created = { slug: v.slug, name: v.name, level: v.level };
          }
          let r: { moved: number; missing: number };
          try {
            r = moveItems(p, body.slug, body.ids, toSlug);
          } catch (err) {
            if (created && itemsOf(p, created.slug).length === 0) deleteVault(p, created.slug);
            throw err;
          }
          changed(p);
          return json(res, 200, { ...r, to: String(toSlug), ...(created ? { vault: created } : {}) });
        }
        case 'reveal': {
          // A passkey's key stays on the server and the phones; the app shows only its account.
          const { passkey, ...secrets } = revealItem(p, body.slug, body.id);
          return json(res, 200, { secrets: passkey ? { ...secrets, username: secrets.username ?? passkey.userName } : secrets });
        }
        case 'code':
          return json(res, 200, itemCode(p, body.slug, body.id));
        case 'preview': {
          const r = await fileOf(ctx, p, body);
          const n = (k: string) => r.items.filter((i) => i.kind === k).length;
          return json(res, 200, { format: r.format, label: FORMATS.find((f) => f.id === r.format)?.label ?? r.format, logins: n('login'), cards: n('card'), notes: n('note'), skipped: r.skipped, warnings: r.warnings, folders: [...new Set(r.items.map((i) => i.folder).filter(Boolean))].slice(0, 50) });
        }
        case 'import': {
          const r = await fileOf(ctx, p, body);
          const done = importItems(p, body.slug, r.items, r.format, byAgent(ctx)); // an agent's import only adds
          console.log(`[passwords] ${p || 'single'}: imported ${done.added} new, ${done.updated} updated from ${r.format} into ${String(body.slug)}`);
          changed(p);
          // The export is the whole password list in plain text: after a complete import it goes to the computer's Trash.
          // Complete means nothing failed and nothing was left out (no warning): the file may hold the only copy of that.
          let trashed: boolean | undefined;
          let trashNote: string | undefined;
          if (body.deleteAfter === true && typeof body.macPath === 'string') {
            if (done.failed === 0 && done.added + done.updated > 0 && r.warnings.length === 0) {
              const why = await trashMacFile(isMultiplayer() ? p : null, ctx.actor.kind === 'agent' ? ctx.actor.taskId : ctx.via ?? 'passwords', body.macPath, body.mac).catch((e) => (e as Error).message);
              trashed = why === null;
              trashNote = why === null ? `${body.macPath} is in the Trash now.` : `${body.macPath} stays (${why}): delete it by hand.`;
            } else {
              trashed = false;
              trashNote = `${body.macPath} stays: the import was not complete${r.warnings.length ? ' (see warnings)' : ''}.`;
            }
          }
          const suggestions = splitSuggestionsOf(p, body.slug);
          return json(res, 200, { ...done, skipped: r.skipped, warnings: r.warnings, format: r.format, ...(suggestions.length ? { suggestions } : {}), ...(trashed !== undefined ? { trashed, trashNote } : {}) });
        }
        case 'copy': {
          const r = await copyConnected(p, body.from, body.to, body.sync === true);
          changed(p);
          return json(res, 200, r);
        }
        case 'stop-sync':
          stopSync(p, body.slug);
          changed(p);
          return json(res, 200, { ok: true });
        case 'generate':
          return json(res, 200, { password: generatePassword(typeof body.length === 'number' ? body.length : 24, body.symbols !== false) });
      }
      return json(res, 404, { error: 'Not found' });
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
  });
}

export const _personOf = personOf;
