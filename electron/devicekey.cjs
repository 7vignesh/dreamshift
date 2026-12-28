// This computer as a device for the person's vaults on Windows and Linux (docs/passwords.md "Devices"), the desktop
// app's end. The Mac does the same with its Secure Enclave and Touch ID (native/loginskey.swift, server/loginsmac.ts);
// the server's side is one path for every computer (server/computerkey.ts, loginsonmac.ts, sitelogins.ts): the
// messages, the sealed boxes and the checks are the Mac's, only where the key lives and how the person says yes differ.
//
// - The key: a P-256 key made here (node:crypto), its private half kept with the operating system's protected store
//   through Electron's safeStorage. Windows: DPAPI (the Windows sign-in protects it; no other Windows user and no other
//   computer can open it). Linux: the desktop's keyring through the Secret Service (GNOME Keyring, KWallet) when there
//   is one; without one (safeStorage's `basic_text`), a file only this Linux user can read (0600), and the setup says
//   so. The file lies in the app's own folder, which the computer channel's file.read/file.write never touch.
// - Each use asks the person here: a dialog that says what opens (the same words as the Mac's Touch ID dialog), and on
//   Windows with Windows Hello set up, Windows Hello after it (face, fingerprint or PIN; UserConsentVerifier through
//   Windows PowerShell, which projects WinRT). Linux has no Touch ID equivalent: the dialog is the check there.
//   Windows Hello is a check of the person, not a lock on the key: Hello's own keys only sign (RSA), and a sealed box
//   needs ECDH, so the key itself stays with DPAPI. docs/security-model.md says what that means.
// - Linking with the phone: the Mac's pairing (v2, server/macguardmac.ts pair / macguardsig.ts pairCode): the phone's
//   commitment, this computer's key and nonce, then one code shown on both, confirmed here. This computer then trusts
//   that phone's key (to check the phone's logins key before sealing anything to it), and the phone seals its vaults
//   to this computer's key. There is no Computer guard here: the pairing links the vaults only (`on` stays false).
//
// Pure apart from the files and the dialogs it is given; tested in devicekey.test.cjs (also against the server's own
// sealed.ts, macguardsig.ts and loginsmac.ts, so the two ends cannot drift).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createCipheriv, createDecipheriv, createECDH, createHash, createPublicKey, hkdfSync, randomBytes, verify } = require('node:crypto');
const { t: L } = require('./i18n.cjs');
const connmint = require('./connmint.cjs');
const { clip } = require('./clip.cjs');

// ---------- sealed boxes and the pairing code (the same as server/sealed.ts and server/macguardsig.ts) ----------

const SEALED_V = 2;
const SALT = Buffer.from('taskdesk-logins/v1', 'utf8');

function aadFor(purpose, person, vault) {
  if (purpose !== 'release' && purpose !== 'keep') throw new Error(`Unknown seal purpose: ${String(purpose)}`);
  for (const f of [person, vault]) if (typeof f !== 'string' || /[\r\n]/.test(f)) throw new Error("A sealed token's person or vault has a line break.");
  return Buffer.from(`taskdesk-seal/v2\n${purpose}\n${person}\n${vault}`, 'utf8');
}

function keyCode(x963b64) {
  const h = createHash('sha256').update(Buffer.from(x963b64, 'base64')).digest('hex').toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}`;
}

function publicKeyOf(x963b64) {
  const raw = Buffer.from(String(x963b64 ?? ''), 'base64');
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('Not a P-256 public key.');
  return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
}
function checkKey(x963b64) {
  publicKeyOf(x963b64);
  return Buffer.from(String(x963b64), 'base64');
}
const boxKey = (shared, epk, rpk) => Buffer.from(hkdfSync('sha256', shared, SALT, Buffer.concat([epk, rpk]), 32));

/** Encrypts `plain` to a P-256 public key (the phone's, when this computer gives it its vaults). */
function seal(recipientX963b64, plain, aad) {
  const rpk = checkKey(recipientX963b64);
  const eph = createECDH('prime256v1');
  const epk = eph.generateKeys();
  const key = boxKey(eph.computeSecret(rpk), epk, rpk);
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(Buffer.from(plain, 'utf8')), c.final()]);
  return { v: SEALED_V, epk: epk.toString('base64'), box: Buffer.concat([nonce, ct, c.getAuthTag()]).toString('base64'), kid: keyCode(recipientX963b64) };
}

/** Opens a box sealed to this computer's key; throws when it is not for this key, this purpose, person and vault. */
function open(privateKey, recipientX963b64, s, aad) {
  const rpk = checkKey(recipientX963b64);
  const epk = checkKey(s.epk);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privateKey);
  const key = boxKey(ecdh.computeSecret(epk), epk, rpk);
  const raw = Buffer.from(String(s.box), 'base64');
  if (raw.length < 12 + 16 + 1) throw new Error('Sealed box too short.');
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAAD(aad);
  d.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8');
}

const pairCode = (phoneKey, loginsKey, nonce, macNonce) => {
  const h = createHash('sha256').update(`taskdesk-pair/v2\n${phoneKey}\n${loginsKey ?? ''}\n${nonce}\n${macNonce}`, 'utf8').digest('hex').toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}`;
};
const pairCommit = (phoneKey, nonce) => createHash('sha256').update(`taskdesk-pair/v2/commit\n${phoneKey}\n${nonce}`, 'utf8').digest('base64');
const isPairNonce = (n) => typeof n === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(n);
const isPairCommit = (c) => typeof c === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(c);

function checkSigned(keyB64, text, signatureB64) {
  try {
    return verify('sha256', Buffer.from(String(text), 'utf8'), { key: publicKeyOf(keyB64), dsaEncoding: 'der' }, Buffer.from(String(signatureB64), 'base64'));
  } catch {
    return false;
  }
}

/** The phone's signed "unpair" for this computer (macguardsig.ts readUnpairOf). */
function readUnpairOf(keyB64, mac, text, signatureB64) {
  if (typeof text !== 'string' || text.length > 1000 || !checkSigned(keyB64, text, signatureB64)) return null;
  try {
    const p = JSON.parse(text);
    if (p?.v !== 1 || p.kind !== 'unpair' || p.mac !== mac || typeof p.at !== 'number' || !Number.isFinite(p.at)) return null;
    return { keep: p.keep === true, at: p.at };
  } catch {
    return null;
  }
}

const slugOf = (name) => name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'vault';

// ---------- the request, checked (the same as server/loginsmac.ts readAsk / askText / readShare) ----------

const ID = /^login_[a-f0-9]{12}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
// The same cut as server/loginsmac.ts (clip), so both read the same request the same way.
const str = (v, n) => clip(String(v ?? ''), n);
const boxOk = (s) => s && s.v === SEALED_V && typeof s.epk === 'string' && typeof s.box === 'string' && s.box.length <= 8000 && s.epk.length <= 200;
/** A vault's name as the dialog shows it: one that is not its slug's own name says the slug too. */
const shownName = (n, slug) => (n && slugOf(n) === slug ? n : n ? `${n} (${slug})` : slug);

function readAsk(m) {
  if (typeof m.id !== 'string' || !ID.test(m.id) || typeof m.rev !== 'number' || typeof m.person !== 'string' || m.person.length > 80) return null;
  const sealed = {};
  const given = m.sealed && typeof m.sealed === 'object' ? m.sealed : {};
  for (const [slug, s] of Object.entries(given).slice(0, 10)) {
    if (!SLUG.test(slug) || !boxOk(s)) return null;
    sealed[slug] = { v: SEALED_V, epk: s.epk, box: s.box, kid: str(s.kid, 40) };
  }
  // A sealed connector's sign-in (connmint.cjs): this device opens it with its own copy of the vault's key.
  const mint = m.mint === undefined ? null : connmint.readMint(m.mint);
  if (m.mint !== undefined && !mint) return null;
  if (!Object.keys(sealed).length && !mint) return null;
  const names = m.vaultNames && typeof m.vaultNames === 'object' ? m.vaultNames : {};
  const vaultNames = {};
  for (const slug of Object.keys(sealed)) {
    if (typeof names[slug] !== 'string') return null;
    vaultNames[slug] = shownName(str(names[slug], 100).replace(/[\r\n]+/g, ' ').trim(), slug);
  }
  // Which password manager reads each vault (only for the dialog's text; a name we do not know is left out).
  const givenManagers = m.managers && typeof m.managers === 'object' ? m.managers : {};
  const managers = {};
  for (const slug of Object.keys(sealed)) if (typeof givenManagers[slug] === 'string' && /^[a-z]{2,20}$/.test(givenManagers[slug])) managers[slug] = givenManagers[slug];
  const items = (Array.isArray(m.items) ? m.items : []).slice(0, 20).map((i) => ({ title: str(i?.title, 120), host: str(i?.host, 253), vault: str(i?.vault, 100) }));
  return {
    id: m.id,
    rev: m.rev,
    person: m.person,
    taskTitle: str(m.taskTitle, 120),
    reason: str(m.reason, 600),
    sites: (Array.isArray(m.sites) ? m.sites : []).slice(0, 10).map((x) => str(x, 253)),
    items,
    minutes: Math.max(1, Math.min(1440, Number(m.minutes) || 120)),
    sealed,
    vaultNames,
    ...(Object.keys(managers).length ? { managers } : {}),
    ...(m.kind === 'secret' || mint ? { kind: 'secret' } : {}),
    ...(mint ? { mint: { ...mint, kids: [m.mint.keep?.kid, m.mint.moveTo?.keep?.kid].filter((k) => k !== undefined).map((k) => str(k, 40)) } } : {}),
    ...(m.kind === 'card' ? { kind: 'card', submit: m.submit === true, ...(typeof m.amount === 'string' && m.amount ? { amount: str(m.amount, 40) } : {}) } : {}),
  };
}

const MANAGERS = { onepassword: '1Password', bitwarden: 'Bitwarden', keepassxc: 'KeePassXC', taskdesk: 'Dreamshift' };
/** "Work · 1Password": each vault once, with its password manager when known (server/macprompt.ts sourceOf). */
const sourceOf = (vaults) => [...new Set(vaults.map((v) => [v.name, v.manager ? MANAGERS[v.manager] : undefined].filter(Boolean).join(' · ')))].join(', ');
/** Does a login's title only repeat its site ("Salesforce" for salesforce.com)? (server/macprompt.ts repeatsSite) */
function repeatsSite(title, hosts) {
  const t = title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  if (!t) return true;
  return hosts.some((h) => {
    const host = h.toLowerCase().replace(/^www\./, '');
    const parts = host.split('.');
    const name = (parts.length > 1 ? parts[parts.length - 2] : host).replace(/[^\p{L}\p{N}]/gu, '');
    return t === host.replace(/[^\p{L}\p{N}]/gu, '') || t === name;
  });
}
const dot = (parts) => parts.filter((x) => x && String(x).trim()).join(' · ');

/** The dialog's text: what the Mac's Touch ID sheet shows for the same request (server/macprompt.ts): the site first,
 *  then who asks, how long and from which vault in one line. */
function askText(a) {
  const source = sourceOf([...Object.entries(a.vaultNames).map(([slug, name]) => ({ name, manager: a.managers?.[slug] })), ...(a.mint ? [{ name: a.mint.name }] : [])]);
  const sites = a.sites.join(', ');
  if (a.kind === 'card') {
    return {
      title: a.amount ? L('Dreamshift: pay {amount} on {sites}?', { amount: a.amount, sites }) : L('Dreamshift: pay on {sites}?', { sites }),
      info: (a.submit ? L('One payment, Dreamshift presses pay') : L('One payment, the agent presses pay')) + '\n' + dot([a.items.map((i) => i.title).join(', '), a.taskTitle, source]),
    };
  }
  const time = a.minutes % 60 === 0 ? L('{n} h', { n: a.minutes / 60 }) : L('{n} min', { n: a.minutes });
  // A connector's sign-in or a key: no site, nothing typed into a page.
  if (a.mint?.reveal) return { title: L('Dreamshift: hand the {name} back to the server?', { name: a.mint.name }), info: [L('Every chat can then use it without asking.'), dot([a.reason, source])].filter(Boolean).join('\n') };
  if (a.kind === 'secret') return { title: L('Dreamshift: let an agent use {sites}?', { sites }), info: [dot([a.taskTitle, time, source]), a.mint ? L('This computer refreshes the sign-in itself; the server gets only an access token that ends within an hour.') : ''].filter(Boolean).join('\n') };
  const extra = a.items.filter((i) => !repeatsSite(i.title, [...a.sites, i.host])).map((i) => i.title).join(', ');
  return { title: L('Dreamshift: sign you in to {sites}?', { sites }), info: [extra, dot([a.taskTitle, time, source])].filter(Boolean).join('\n') };
}

function readShare(m) {
  if (typeof m.person !== 'string' || m.person.length > 80 || !Array.isArray(m.vaults)) return null;
  const vaults = [];
  for (const v of m.vaults.slice(0, 50)) {
    if (typeof v?.slug !== 'string' || !SLUG.test(v.slug) || !['free', 'approval', 'never'].includes(String(v.level))) return null;
    if (!boxOk(v.keepMac)) return null;
    const n = str(v.name, 100).replace(/[\r\n]+/g, ' ').trim();
    vaults.push({ slug: v.slug, name: shownName(n, v.slug), level: v.level, keepMac: { v: SEALED_V, epk: v.keepMac.epk, box: v.keepMac.box, kid: str(v.keepMac.kid, 40) } });
  }
  return vaults.length ? { person: m.person, vaults } : null;
}

// ---------- where the key lives ----------

/** safeStorage's Linux backends that keep the app's key in the desktop's keyring (the Secret Service, or KWallet). */
const KEYRING = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

/**
 * Which store a new key goes to: `dpapi` (Windows), `keyring` (Linux with a Secret Service or KWallet), `file` (Linux
 * without one: safeStorage would only obfuscate with a fixed password there, so the key is kept plainly in a file that
 * only this user can read, and the setup says so).
 */
function storeKind(platform, safeStorage) {
  let ok = false;
  try {
    ok = !!safeStorage?.isEncryptionAvailable?.();
  } catch {
    ok = false;
  }
  if (!ok) return 'file';
  if (platform === 'windows') return 'dpapi';
  if (platform === 'linux') {
    let backend = '';
    try {
      backend = String(safeStorage.getSelectedStorageBackend?.() ?? '');
    } catch {
      backend = '';
    }
    return KEYRING.has(backend) ? 'keyring' : 'file';
  }
  return 'file';
}

// ---------- which keyring on Linux ----------

/** D-Bus names of the keyrings Electron's safeStorage can use: any Secret Service provider (GNOME Keyring, KeePassXC,
 *  KeePassXC-like providers) and KWallet 6 / 5. */
const SECRET_SERVICE = 'org.freedesktop.secrets';
const KWALLET6 = 'org.kde.kwalletd6';
const KWALLET5 = 'org.kde.kwalletd5';

/**
 * The names on the session bus, running and activatable (a keyring D-Bus starts on first use counts too), through
 * `dbus-send` or `gdbus`, whichever is there. null: no session bus or neither tool (nothing is known).
 */
function busNames({ spawnSyncImpl = require('node:child_process').spawnSync, env = process.env } = {}) {
  if (!env.DBUS_SESSION_BUS_ADDRESS && !env.XDG_RUNTIME_DIR) return null;
  const tries = [
    (m) => ['dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.DBus', '/org/freedesktop/DBus', `org.freedesktop.DBus.${m}`]],
    (m) => ['gdbus', ['call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus', '--method', `org.freedesktop.DBus.${m}`]],
  ];
  for (const t of tries) {
    const names = new Set();
    let ok = false;
    for (const m of ['ListNames', 'ListActivatableNames']) {
      const [bin, args] = t(m);
      let r;
      try {
        r = spawnSyncImpl(bin, args, { encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        r = null;
      }
      if (!r || r.status !== 0 || typeof r.stdout !== 'string') continue;
      ok = true;
      for (const x of r.stdout.matchAll(/['"]([A-Za-z0-9_.-]+)['"]/g)) names.add(x[1]);
    }
    if (ok) return names;
  }
  return null;
}

/**
 * Which `--password-store` the desktop app passes to Electron on Linux, or null (Electron's own choice stays). Electron
 * picks a keyring by XDG_CURRENT_DESKTOP only (GNOME-like: libsecret, KDE: KWallet, anything else such as Hyprland,
 * Sway, i3 or an unset desktop: no keyring, `basic_text`). So the app asks D-Bus which keyring answers:
 * - the person's own `--password-store` (or TASKDESK_PASSWORD_STORE) always wins;
 * - on KDE Electron's choice stays (a key it kept in KWallet must stay readable there);
 * - else a Secret Service provider (GNOME Keyring, KeePassXC, …) → `gnome-libsecret`, then KWallet 6, then KWallet 5;
 * - none answers: null, and the key goes into a file only this user reads (storeKind `file`; Your devices says so).
 */
function pickPasswordStore({ env = process.env, argv = process.argv, names }) {
  if (argv.some((a) => a.startsWith('--password-store'))) return null;
  const own = String(env.TASKDESK_PASSWORD_STORE || '').trim();
  if (/^(gnome-libsecret|kwallet|kwallet5|kwallet6|basic)$/.test(own)) return own;
  const desktop = String(env.XDG_CURRENT_DESKTOP || env.DESKTOP_SESSION || '').toLowerCase();
  if (/\bkde\b|plasma/.test(desktop)) return null;
  if (!names) return null;
  if (names.has(SECRET_SERVICE)) return 'gnome-libsecret';
  if (names.has(KWALLET6)) return 'kwallet6';
  if (names.has(KWALLET5)) return 'kwallet5';
  return null;
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows: the user's own profile folder protects it
  }
}

/**
 * The key file (`device-key.json` in the app's own folder): its public half, which store holds the private half, and
 * that half (encrypted by safeStorage for `dpapi`/`keyring`, plain for `file`).
 */
function createKeyStore({ platform, file, safeStorage }) {
  const read = () => {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      return v && v.v === 1 && typeof v.publicKey === 'string' && typeof v.secret === 'string' ? v : null;
    } catch {
      return null;
    }
  };
  return {
    /** Where a new key would go now. */
    kind: () => storeKind(platform, safeStorage),
    /** Where the key there is lies (or a new one would go). */
    where: () => read()?.store ?? storeKind(platform, safeStorage),
    publicKey: () => read()?.publicKey ?? null,
    /** How the key was set up to ask (`hello`: Windows Hello for every release from then on). */
    presence: () => read()?.presence ?? null,
    setPresence(presence) {
      const v = read();
      if (v && v.presence !== presence) writePrivate(file, JSON.stringify({ ...v, presence }, null, 1));
    },
    /** The public half of the key, made now if there is none. */
    ensure() {
      const had = read();
      if (had) return had.publicKey;
      const store = storeKind(platform, safeStorage);
      const ecdh = createECDH('prime256v1');
      const publicKey = ecdh.generateKeys().toString('base64');
      const priv = ecdh.getPrivateKey().toString('base64');
      const secret = store === 'file' ? priv : safeStorage.encryptString(priv).toString('base64');
      writePrivate(file, JSON.stringify({ v: 1, store, publicKey, secret, at: Date.now() }, null, 1));
      return publicKey;
    },
    /** The private half, for one use (opened after the person's yes, never kept). */
    privateKey() {
      const v = read();
      if (!v) throw new Error('This computer has no key yet: set it up in Settings › Passwords and keys › Your devices.');
      const b64 = v.store === 'file' ? v.secret : safeStorage.decryptString(Buffer.from(v.secret, 'base64'));
      const priv = Buffer.from(b64, 'base64');
      // The private half must belong to the public half on file (a swapped file opens nothing).
      const ecdh = createECDH('prime256v1');
      ecdh.setPrivateKey(priv);
      if (ecdh.getPublicKey().toString('base64') !== v.publicKey) throw new Error("This computer's key file does not fit its key.");
      return { priv, publicKey: v.publicKey };
    },
    /** Whether this computer holds a key (its commands then always ask here, computeragent.cjs). */
    has: () => !!read(),
    /** Removes the key (the person set this computer up anew). */
    remove: () => fs.rmSync(file, { force: true }),
  };
}

// ---------- the person's yes ----------

/** Windows PowerShell 5.1 (WinRT projections; pwsh 7 has none), by its full path. */
const POWERSHELL = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/**
 * Windows Hello through UserConsentVerifier. `check` prints its availability ("Available", "DeviceNotPresent",
 * "NotConfiguredForUser", "DisabledByPolicy", "DeviceBusy"); `ask` asks with the text in TASKDESK_HELLO_TEXT (never on
 * the command line, so no text of the server becomes code) and prints the result ("Verified", "Canceled", …).
 */
/** IUserConsentVerifierInterop (UserConsentVerifierInterop.h): Windows Hello's prompt for a given window. */
const HELLO_INTEROP = [
  'using System;',
  'using System.Runtime.InteropServices;',
  '[ComImport, Guid("39E050C3-4E74-441A-8DC0-B81104DF949C"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]',
  'public interface IUserConsentVerifierInterop {',
  '  [PreserveSig] int RequestVerificationForWindowAsync(IntPtr appWindow, [MarshalAs(UnmanagedType.HString)] string message, ref Guid riid, [MarshalAs(UnmanagedType.IInspectable)] out object op);',
  '}',
  'public static class DreamshiftHello {',
  '  public static object Ask(object factory, IntPtr hwnd, string text, Guid riid) {',
  '    object op;',
  '    Marshal.ThrowExceptionForHR(((IUserConsentVerifierInterop)factory).RequestVerificationForWindowAsync(hwnd, text, ref riid, out op));',
  '    return op;',
  '  }',
  '}',
].join('\n');

function helloScript(mode) {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    "$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1",
    'function Await($op, [Type]$type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }',
    '$v = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]',
    '$R = [Windows.Security.Credentials.UI.UserConsentVerificationResult]',
    ...(mode === 'check'
      ? ['Write-Output (Await ($v::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]))']
      : [
          // The prompt owned by the app's window (IUserConsentVerifierInterop, the window handle from the app), so it
          // opens in front of it; without a handle, or where the interop fails, the plain call as before.
          '$op = $null',
          'if ($env:TASKDESK_HELLO_HWND) { try {',
          `  Add-Type -TypeDefinition @'\n${HELLO_INTEROP}\n'@`,
          "  $iid = [Type]::GetType('Windows.Foundation.IAsyncOperation`1, Windows.Foundation, ContentType=WindowsRuntime').MakeGenericType($R).GUID",
          '  $f = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeMarshal]::GetActivationFactory($v)',
          '  $op = [DreamshiftHello]::Ask($f, [IntPtr][Int64]$env:TASKDESK_HELLO_HWND, [string]$env:TASKDESK_HELLO_TEXT, $iid)',
          '} catch { $op = $null } }',
          'if ($op -eq $null) { $op = $v::RequestVerificationAsync([string]$env:TASKDESK_HELLO_TEXT) }',
          'Write-Output (Await $op ($R))',
        ]),
  ].join('\n');
}
/** PowerShell's -EncodedCommand: UTF-16LE, base64. */
const encodePs = (script) => Buffer.from(script, 'utf16le').toString('base64');

/** Runs Windows PowerShell with a script; the first word of its output, or '' (also when it ends or fails). */
function runHello(mode, text, { signal, spawnImpl = spawn, hwnd = null } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try {
      p = spawnImpl(POWERSHELL(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(helloScript(mode))], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TASKDESK_HELLO_TEXT: String(text ?? '').slice(0, 500), ...(hwnd && /^\d+$/.test(String(hwnd)) ? { TASKDESK_HELLO_HWND: String(hwnd) } : {}) } });
    } catch {
      return resolve('');
    }
    const stop = () => p.kill();
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, mode === 'check' ? 20_000 : 5 * 60_000);
    p.stdout?.on('data', (d) => (out += d.toString('utf8')));
    p.on('error', () => {});
    p.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(out.trim().split(/\s+/)[0] || '');
    });
  });
}

/** Windows Hello's availability words that are settled (the next check would say the same); any other (DeviceBusy, an
 *  error, a check that ran out of time) is asked again next time. */
const HELLO_SETTLED = new Set(['Available', 'NotConfiguredForUser', 'DisabledByPolicy', 'DeviceNotPresent']);
/** Hello's answers that are the person's no (anything else that is not "Verified" is a failure, not an answer). */
const HELLO_NO = new Set(['Canceled', 'RetriesExhausted']);

/**
 * How this computer asks the person: `hello` (Windows with Windows Hello set up: the dialog, then Windows Hello) or
 * `dialog` (Windows without it, and Linux, which has no Touch ID equivalent: the dialog alone). `dialog({title, info,
 * button, signal})` resolves true only on the person's yes (main.cjs, Electron's message box).
 * `confirm` resolves 'yes', 'no' (the person's no) or 'error' (Windows Hello could not ask): an error is never sent as
 * a no, so it does not deny a request the phone may still approve.
 */
function createPresence({ platform, dialog, hello = runHello, front = () => null }) {
  let settled = null;
  const helloState = async () => {
    if (platform !== 'windows') return 'NotConfiguredForUser';
    if (settled) return settled;
    const r = await hello('check', '').catch(() => '');
    if (HELLO_SETTLED.has(r)) settled = r;
    return r;
  };
  return {
    kind: async () => ((await helloState()) === 'Available' ? 'hello' : 'dialog'),
    /** The person's yes to `title`/`info`, then Windows Hello where it is set up. `need`: the key was set up with
     *  Windows Hello, so it is asked for every release; without it now, nothing opens (never the dialog alone). */
    async confirm({ title, info, button, signal, need = null }) {
      if (!(await dialog({ title, info, button, signal }))) return 'no';
      if (signal?.aborted) return 'no';
      const state = await helloState();
      if (state !== 'Available') return need === 'hello' ? 'error' : 'yes';
      // The app's window comes forward first and owns the prompt (its handle), so Hello never opens behind it.
      let hwnd = null;
      try {
        hwnd = front() ?? null;
      } catch {
        hwnd = null;
      }
      const r = await hello('ask', title, { signal, hwnd });
      if (signal?.aborted) return 'no';
      return r === 'Verified' ? 'yes' : HELLO_NO.has(r) ? 'no' : 'error';
    },
    /** A question without Windows Hello (the pairing code: the person compares it, nothing opens). */
    plain: (o) => dialog(o),
  };
}

// ---------- the device ----------

/**
 * This computer's device: its key, the pairing with the phone, and the dialogs. `keyFile` and `pairFile` lie in the
 * app's own folder (refused to file.read/file.write of the channel, main.cjs).
 */
function createDevice({ platform, host, keyStore, presence, pairFile, now = () => Date.now(), log = () => {}, fetch: fetchImpl = globalThis.fetch }) {
  const minter = connmint.createMinter({ open, seal, fetch: fetchImpl, now, log });
  const readPair = () => {
    try {
      const v = JSON.parse(fs.readFileSync(pairFile, 'utf8'));
      if (v && typeof v.mac === 'string' && v.mac.length >= 16) return v;
    } catch {
      // made below
    }
    const v = { mac: randomBytes(12).toString('hex') };
    writePrivate(pairFile, JSON.stringify(v, null, 1));
    return v;
  };
  const savePair = (v) => writePrivate(pairFile, JSON.stringify(v, null, 1));
  let opening = null;
  const OPEN_MS = 6 * 60_000;

  // One dialog at a time; a newer revision of a request replaces the one shown, a dismiss closes it.
  const queue = [];
  let showing = null;
  const next = () => {
    if (showing) return;
    const p = queue.shift();
    if (!p) return;
    showing = p;
    // Each request answers through its own callback (the connection it came on).
    void release(p, p.answer)
      .catch((e) => log(`${p.a.id}: ${e.message}`))
      .finally(() => {
        if (showing === p) showing = null;
        next();
      });
  };
  async function release(p, answer) {
    if (p.ac.signal.aborted) return;
    const t = askText(p.a);
    const said = await presence.confirm({ title: t.title, info: t.info, button: L('Approve'), signal: p.ac.signal, need: keyStore.presence() }).catch(() => 'error');
    if (p.ac.signal.aborted) return;
    if (said === 'no') return answer({ id: p.a.id, rev: p.a.rev, ok: false });
    // Windows Hello could not ask: no answer (a no would deny the request, which the phone may still approve).
    if (said !== 'yes') return log(`${p.a.id}: not asked (Windows Hello is not available now)`);
    const tokens = {};
    let k;
    try {
      k = keyStore.privateKey();
      for (const [slug, box] of Object.entries(p.a.sealed)) {
        try {
          tokens[slug] = open(k.priv, k.publicKey, box, aadFor('release', p.a.person, slug));
        } catch {
          log(`${p.a.id}: ${slug} does not open with this computer's key`);
        }
      }
    } catch (e) {
      // The keyring is locked or gone: no answer, not a no.
      return log(`${p.a.id}: ${e.message}`);
    }
    const m = p.a.mint;
    if (m) {
      // The vault of the sign-in opens only for this device's own use ("keep"): its key never leaves this computer.
      let vaultToken;
      let targetToken;
      try {
        vaultToken = open(k.priv, k.publicKey, m.keep, aadFor('keep', p.a.person, m.vault));
        if (m.moveTo) targetToken = open(k.priv, k.publicKey, m.moveTo.keep, aadFor('keep', p.a.person, m.moveTo.vault));
      } catch {
        return log(`${p.a.id}: the sign-in's vault does not open with this computer's key`);
      }
      if (p.send) minter.use(p.send);
      await minter.approve({ id: p.a.id, rev: p.a.rev, person: p.a.person, mint: m, minutes: p.a.minutes, vaultToken, targetToken, tokens });
      return;
    }
    // Nothing opened after a yes (boxes not for this key, or another purpose): that is no approval.
    answer(Object.keys(tokens).length ? { id: p.a.id, rev: p.a.rev, ok: true, tokens } : { id: p.a.id, rev: p.a.rev, ok: false });
  }
  /** Asks that run out with the server's own wait (the Mac's dialogs give up after 300 s). */
  const timed = (ms) => AbortSignal.timeout(ms);

  const device = {
    platform,
    /** This computer holds a key for the person's vaults. */
    hasKey: () => !!keyStore.publicKey(),
    /** For the hello: no Computer guard here (`on` false); `paired` and `phone` tell the phone it is the linked one. */
    guardInfo() {
      const s = readPair();
      return { on: false, paired: !!s.key, ...(s.key ? { phone: s.key } : {}), mac: s.mac, grants: [] };
    },
    /** Settings › Passwords and keys › Your devices › Set up (the person's click; the server asks over the channel). */
    async register() {
      try {
        const publicKey = keyStore.ensure();
        const how = await presence.kind();
        // Set up with Windows Hello: every release asks it from now on (a Hello that is away later opens nothing).
        keyStore.setPresence(how);
        return { ok: true, publicKey, host: String(host).replace(/\.local$/, ''), store: keyStore.where(), presence: how };
      } catch (e) {
        return { ok: false, error: L('This computer could not keep a key: {why}', { why: e.message }) };
      }
    },
    /** Pairing, step 1 (the phone's commitment): this computer's key (made now if there is none) and a nonce. */
    pairBegin(commit) {
      if (!isPairCommit(commit)) return { ok: false, error: 'No valid pairing commitment: update Dreamshift on the phone.' };
      let loginsKey = null;
      try {
        loginsKey = keyStore.ensure();
      } catch (e) {
        log(`no key for the pairing: ${e.message}`);
      }
      opening = { commit, macNonce: randomBytes(16).toString('base64'), loginsKey, at: now() };
      return { ok: true, loginsKey, macNonce: opening.macNonce };
    },
    /** Pairing, step 2: the phone's key and nonce must fit step 1; the person confirms the one code here. */
    async pair(publicKey, nonce) {
      const o = opening;
      opening = null;
      if (typeof publicKey !== 'string') return { ok: false, error: 'No key.' };
      try {
        publicKeyOf(publicKey);
      } catch (e) {
        return { ok: false, error: e.message };
      }
      if (!o || now() - o.at > OPEN_MS) return { ok: false, error: 'Start the pairing again on the phone (update Dreamshift there if it stays so).' };
      if (!isPairNonce(nonce) || pairCommit(publicKey, nonce) !== o.commit) return { ok: false, error: 'The key does not fit the pairing that was started: start again on the phone.' };
      const code = pairCode(publicKey, o.loginsKey, nonce, o.macNonce);
      const yes = await presence
        .plain({
          title: L('Dreamshift: link your phone?'),
          info: `${L('Your phone shows a code. Click Link only when it is exactly this one:')}\n\n${code}\n\n${L('Then your phone and this computer share the vaults that ask you, and both approve.')}`,
          button: L('Link'),
          signal: timed(300_000),
        })
        .catch(() => false);
      if (!yes) return { ok: false, code, error: 'Not confirmed on the computer.' };
      const s = readPair();
      savePair({ mac: s.mac, key: publicKey, pairedAt: now(), loginsKey: o.loginsKey });
      return { ok: true, code, loginsKey: o.loginsKey };
    },
    /** The phone's signed unpair ("Stop approvals on this phone"): this computer forgets that phone. */
    unpair(text, signature) {
      const s = readPair();
      if (!s.key) return { ok: true };
      const u = readUnpairOf(s.key, s.mac, String(text ?? ''), String(signature ?? ''));
      if (!u) return { ok: false, error: 'Not a valid signature of the paired phone.' };
      if (u.at < (s.pairedAt ?? 0) - 2 * 60_000) return { ok: false, error: 'This unpair is older than the pairing it would end.' };
      savePair({ mac: s.mac });
      return { ok: true };
    },
    /** The phone's logins key when the phone this computer is linked with signed it (macitemlogins.ts trustedLoginsKey). */
    trustedLoginsKey(k) {
      const trusted = readPair().key;
      if (!trusted || !k || typeof k.publicKey !== 'string' || typeof k.text !== 'string' || typeof k.signature !== 'string') return null;
      try {
        const o = JSON.parse(k.text);
        if (o.kind !== 'logins-key' || o.key !== k.publicKey || o.v !== 1) return null;
      } catch {
        return null;
      }
      return checkSigned(trusted, k.text, k.signature) ? k.publicKey : null;
    },
    /** Linking, this computer's half: the vaults only this computer holds go to the linked phone (one yes here). */
    async share(m) {
      const phoneKey = device.trustedLoginsKey(m.key);
      if (!phoneKey) return { ok: false, error: 'This computer trusts no phone key: pair the phone with it first.' };
      const req = readShare(m);
      if (!req) return { ok: false, error: 'Bad share request.' };
      const names = req.vaults.map((v) => `• ${v.name}`).join('\n');
      const yes = await presence
        .confirm({
          title: L('Dreamshift: give your phone these vaults?'),
          info: `${L('Your phone is linked with this computer. These vaults are only on this computer so far:')}\n\n${names}\n\n${L('Your phone then gets its own copy: it shows them, opens them and approves their logins too. Nothing is readable on the server.')}`,
          button: L('Give'),
          signal: timed(290_000),
          need: keyStore.presence(),
        })
        .catch(() => 'error');
      if (yes !== 'yes') return { ok: false, error: yes === 'no' ? 'Not approved on the computer.' : 'Windows Hello could not ask on the computer.' };
      let k;
      try {
        k = keyStore.privateKey();
      } catch (e) {
        return { ok: false, error: e.message };
      }
      const boxes = {};
      for (const v of req.vaults) {
        let t;
        try {
          t = open(k.priv, k.publicKey, v.keepMac, aadFor('keep', req.person, v.slug));
        } catch {
          continue;
        }
        boxes[v.slug] = { keep: seal(phoneKey, t, aadFor('keep', req.person, v.slug)), ...(v.level === 'approval' ? { release: seal(phoneKey, t, aadFor('release', req.person, v.slug)) } : {}) };
      }
      return { ok: true, boxes };
    },
    /** A request of the server: shown here; `answer` gets the opened tokens or no. */
    ask(m, answer, send) {
      const a = readAsk(m);
      if (!a) return false;
      // Only boxes sealed to this computer's key: a request for another computer's key (a Mac set up before) is not
      // shown here, and nothing is answered (a no from here would deny it).
      const own = keyStore.publicKey();
      const kid = own ? keyCode(own) : null;
      for (const slug of Object.keys(a.sealed)) if (!kid || a.sealed[slug].kid !== kid) delete a.sealed[slug];
      if (a.mint && (!kid || a.mint.kids.some((x) => x !== kid))) return false;
      if (!Object.keys(a.sealed).length && !a.mint) return false;
      const same = [...queue, ...(showing ? [showing] : [])].find((q) => q.a.id === a.id);
      if (same && same.a.rev >= a.rev) return true;
      if (same) device.dismiss(a.id);
      queue.push({ a, ac: new AbortController(), answer, send });
      next();
      return true;
    },
    /** The server's messages about a sealed connector's approval (claimed, refresh again, forget). */
    mintMessage(m, send) {
      minter.use(send);
      return minter.onMessage(m);
    },
    /** The request is over (answered on the phone, denied, ran out): its dialog closes. */
    dismiss(id) {
      for (const p of [...queue, ...(showing ? [showing] : [])]) if (p.a.id === id) p.ac.abort();
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].a.id === id) queue.splice(i, 1);
      if (showing?.a.id === id) showing = null;
    },
    _state: () => ({ queue: queue.map((p) => p.a.id), showing: showing?.a.id ?? null }),
  };
  return device;
}

/** The messages a computer with a device key answers (its caps in the hello). */
const DEVICE_CAPS = ['logins-key', 'logins-share', 'logins-ask', 'logins-mint', 'guard-pair2', 'guard-unpair'];

module.exports = { SEALED_V, aadFor, keyCode, seal, open, pairCode, pairCommit, isPairNonce, isPairCommit, checkSigned, readUnpairOf, slugOf, readAsk, askText, readShare, storeKind, createKeyStore, helloScript, encodePs, runHello, createPresence, createDevice, DEVICE_CAPS, KEYRING, busNames, pickPasswordStore };
