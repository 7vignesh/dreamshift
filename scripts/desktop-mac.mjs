// The macOS desktop app, made by scripts/build-desktop.mjs --mac on a Mac: a Taskdesk.app for one architecture (arm64
// or x64: about half the size of a universal one) that carries the Dreamshift service (scripts/desktop-service.mjs),
// unsigned (ad hoc, so it starts on the Mac that built it). `universal` (both in one app) is only the bridge for
// installed apps of the earlier universal releases (docs/RELEASING.md, "One build per architecture").
// scripts/mac-sign.mjs signs it with Developer ID (hardened runtime, electron/entitlements.mac.plist), notarizes it and
// makes the release's Taskdesk.dmg, zip and RELEASES.json from the signed app; --installer here only makes an unsigned
// Taskdesk.dmg to try the build.
//
//   <out>/Taskdesk-darwin-<arch>/Taskdesk.app     (arch: arm64, x64 or universal)
//     Contents/MacOS/Taskdesk                      Electron, renamed (and its helpers: Taskdesk Helper*.app)
//     Contents/Resources/app/                      our electron/ files, the icons, taskdesk-net, taskdesk-fn and
//                                                    taskdesk-allow (the drag helper next to System Settings)
//     Contents/Resources/service/                  the service: server, web UI, kit, node_modules, Node
//                                                    (bin/taskdesk-guard and bin/TaskdeskLogins.app: the Touch ID
//                                                    helpers; the logins one is a bundle so mac-sign.mjs can give it
//                                                    its provisioning profile and keychain group)
//
// Electron's build for the arch comes from GitHub releases, checked against Electron's own checksums.json. Universal:
// both are merged file by file: the same file stays, two Mach-O files become one with lipo, a file only one of them has
// goes in as it is (`mergePlan`); our own binaries (Node, taskdesk-net, the Swift helpers) are built or fetched for both
// arches and joined with lipo. One arch: only that arch's files, nothing joined. Nothing is written into the app at
// runtime. No packaging framework, like the Linux packages.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchNode, fetchVerified, stageService } from './desktop-service.mjs';

export const APP_ID = 'dev.taskdesk.app';
export const ARCHS = ['arm64', 'x64', 'universal'];
/** The folder (and zip) name of the app for `arch`: Taskdesk-darwin-arm64, -x64 or -universal. Pure. */
export function outName(arch) {
  if (!ARCHS.includes(arch)) throw new Error(`Unknown Mac architecture "${arch}" (arm64, x64 or universal).`);
  return `Taskdesk-darwin-${arch}`;
}
/** The Mach-O architectures an app of `arch` holds. Pure. */
export function cpusOf(arch) {
  return arch === 'universal' ? ['arm64', 'x64'] : [arch];
}
/** The architecture of this Mac's own CPU, as ARCHS names it. */
export function hostArch(procArch = process.arch) {
  return procArch === 'arm64' ? 'arm64' : 'x64';
}
/** The oldest macOS the app runs on (Electron's own minimum). */
export const MIN_MACOS = '12.0';
/**
 * The disk image's format: ULMO (LZMA, macOS 10.15+). About 37 % smaller than UDZO (zlib, hdiutil's level 1): the
 * arm64 image went from about 224 MB to about 140 MB. Mounting takes a few seconds longer.
 */
export const DMG_FORMAT = 'ULMO';
/**
 * The disk image's volume: its name (the desktop icon, Finder's sidebar and its window title) and icon are what a
 * person reads while installing, so they say Dreamshift (#5181). The app inside stays Taskdesk.app; nothing finds the
 * image by its volume name (electron/install.cjs knows it by the .dmg file's name).
 */
export const DMG_VOLUME = 'Dreamshift';
export const DMG_VOLUME_ICON = 'assets/Dreamshift.icns';
/**
 * The mounted image must not look like the app: its volume icon is macOS's own drive icon with the Dreamshift icon on
 * it as a sticker (scripts/dmg-volume-icon.swift, drawn on the Mac that builds the image, mac-sign.mjs volumeIcon), so
 * people see a disk to eject. DMG_VOLUME_ICON alone is the fallback when that cannot be drawn.
 */
export const DMG_DRIVE_ICON = '/System/Library/Extensions/IOStorageFamily.kext/Contents/Resources/Removable.icns';

/** Mach-O (thin or fat, either byte order) by its first four bytes. Pure. */
export function isMachO(head) {
  if (!head || head.length < 4) return false;
  return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf, 0xbebafeca].includes(head.readUInt32BE(0));
}

/**
 * How two app trees become one universal tree. `arm` and `x64`: {rel: {kind: 'file'|'link'|'dir', hash?, macho?,
 * target?}}. Answers {lipo: [rel], add: [rel] (only in x64: copied in), conflicts: [rel]} — the arm64 tree is the base,
 * so equal files and files only it has need nothing. A conflict is a file both have that differs and is not Mach-O, or a
 * link that points elsewhere. Pure.
 */
export function mergePlan(arm, x64) {
  const lipo = [];
  const add = [];
  const conflicts = [];
  for (const rel of Object.keys(x64).sort()) {
    const b = x64[rel];
    const a = arm[rel];
    if (!a) {
      // A whole folder only x64 has goes in once, with what it holds.
      if (!Object.keys(x64).some((o) => o !== rel && rel.startsWith(`${o}/`) && !arm[o])) add.push(rel);
      continue;
    }
    if (a.kind !== b.kind) conflicts.push(rel);
    else if (a.kind === 'link') {
      if (a.target !== b.target) conflicts.push(rel);
    } else if (a.kind === 'file' && a.hash !== b.hash) {
      if (a.macho && b.macho) lipo.push(rel);
      else conflicts.push(rel);
    }
  }
  return { lipo, add, conflicts };
}

/** What Electron's helper apps are called after the rename: "Electron Helper (GPU).app" → "Taskdesk Helper (GPU).app". Pure. */
export function helperName(name, product = 'Taskdesk') {
  const m = /^Electron Helper( \([^)]+\))?(\.app)?$/.exec(name);
  return m ? `${product} Helper${m[1] || ''}${m[2] || ''}` : null;
}

/** A helper's bundle id: dev.taskdesk.app.helper, …helper.GPU, …helper.Renderer (as electron-packager names them). Pure. */
export function helperId(helperApp, appId = APP_ID) {
  const m = /Helper(?: \(([^)]+)\))?\.app$/.exec(helperApp);
  return m && m[1] ? `${appId}.helper.${m[1]}` : `${appId}.helper`;
}

/**
 * plutil edits of the app's Info.plist: [[key, type, value]] for `plutil -replace key -<type> value`. The bundle
 * names, id and version (Squirrel.Mac compares CFBundleShortVersionString), taskdesk:// links (invite links, main.cjs
 * open-url), the texts macOS shows for the microphone (dictation), Apple Events (Chrome and window tiling) and the
 * local network (#1283), and the minimum macOS. Pure.
 */
/** The local network alert's reason (Info.plist NSLocalNetworkUsageDescription). */
export const LOCAL_NETWORK_TEXT = 'Dreamshift connects this computer to your Dreamshift server. Allow it when that server is on your local network (at home or in the office); a server on the internet works without it.';

/**
 * The name a person reads (Dock, Finder, the menu bar, the permission lists): "Dreamshift" (formerly Taskdesk). The
 * bundle keeps the name Taskdesk inside: the file Taskdesk.app (Squirrel.Mac replaces it in place), CFBundleExecutable
 * and CFBundleName, which Electron reads unlocalized to find its helpers ("Taskdesk Helper (Renderer).app"; another
 * name stops the app at start). The shown name comes only from each .lproj's InfoPlist.strings (localizedNames:
 * CFBundleName and CFBundleDisplayName), which LSHasLocalizedDisplayName makes Finder and the Dock use. The unlocalized
 * CFBundleDisplayName must stay BUNDLE_NAME, the file's name: Finder uses the localized name only when the file name
 * matches it, else it takes the app for one the person renamed and shows the file name, "Taskdesk" (#5341).
 * CFBundleAlternateNames puts SHOWN_NAME into Spotlight's kMDItemAlternateNames unlocalized, so Spotlight always matches
 * "Dreamshift" even when kMDItemDisplayName falls back to or caches "Taskdesk".
 */
export const SHOWN_NAME = 'Dreamshift';
/** The bundle's own name: the file Taskdesk.app, CFBundleExecutable, the unlocalized CFBundleName and CFBundleDisplayName. */
export const BUNDLE_NAME = 'Taskdesk';

export function infoPlistEdits(version) {
  return [
    ['CFBundleExecutable', 'string', BUNDLE_NAME],
    ['CFBundleName', 'string', BUNDLE_NAME],
    ['CFBundleDisplayName', 'string', BUNDLE_NAME], // the file's name, never SHOWN_NAME (#5341, above)
    ['CFBundleAlternateNames', 'json', JSON.stringify([SHOWN_NAME])],
    ['LSHasLocalizedDisplayName', 'bool', 'YES'],
    ['CFBundleIdentifier', 'string', APP_ID],
    ['CFBundleShortVersionString', 'string', version],
    ['CFBundleVersion', 'string', version],
    // The bundle's icon (Finder, Launchpad, the DMG window, the Dock while the app is not running) is Dreamshift's, as
    // on Windows and Linux; only the running app's Dock icon follows the in-app reveal (electron/brand.cjs, dock.setIcon).
    ['CFBundleIconFile', 'string', 'Dreamshift.icns'],
    ['LSMinimumSystemVersion', 'string', MIN_MACOS],
    ['LSApplicationCategoryType', 'string', 'public.app-category.productivity'],
    ['CFBundleURLTypes', 'json', JSON.stringify([{ CFBundleURLName: 'Taskdesk', CFBundleURLSchemes: ['taskdesk', 'dreamshift'] }])], // both names (electron/deeplink.cjs)
    ['NSMicrophoneUsageDescription', 'string', 'Dreamshift turns what you say into text when you hold fn (dictation).'],
    ['NSAppleEventsUsageDescription', 'string', 'Dreamshift opens links in Google Chrome and puts its window next to Chrome.'],
    // macOS 15+ asks "Allow Dreamshift to find devices on local networks?" (#1283); without this text the alert gives no
    // reason. Dreamshift itself only needs the local network for a server on it (the rest goes to loopback or out).
    ['NSLocalNetworkUsageDescription', 'string', LOCAL_NETWORK_TEXT],
    ['NSHumanReadableCopyright', 'string', 'MIT License, Dreamshift contributors (formerly Taskdesk)'],
  ];
}

/** InfoPlist.strings for every .lproj of the app (SHOWN_NAME): the names macOS shows in each language. Pure. */
export function localizedNames(name = SHOWN_NAME) {
  return `"CFBundleName" = "${name}";\n"CFBundleDisplayName" = "${name}";\n`;
}

/** Writes localizedNames into each `<Resources>/*.lproj` (Electron ships one per language) before signing. */
function writeLocalizedNames(resources) {
  for (const d of fs.readdirSync(resources)) if (d.endsWith('.lproj')) fs.writeFileSync(path.join(resources, d, 'InfoPlist.strings'), localizedNames());
}

/** The same edits for a helper app's Info.plist. Pure. */
export function helperPlistEdits(helperApp, version) {
  const name = helperApp.replace(/\.app$/, '');
  return [
    ['CFBundleExecutable', 'string', name],
    ['CFBundleName', 'string', name],
    ['CFBundleDisplayName', 'string', name],
    ['CFBundleIdentifier', 'string', helperId(helperApp)],
    ['CFBundleShortVersionString', 'string', version],
    ['CFBundleVersion', 'string', version],
  ];
}

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.error?.message || `exit ${r.status}`})`);
  return r;
};

function plist(file, edits) {
  for (const [key, type, value] of edits) run('plutil', ['-replace', key, `-${type}`, value, file]);
}

/** Every entry below `dir` as mergePlan wants it. */
function scan(dir) {
  const out = {};
  const visit = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(dir, r);
      if (e.isSymbolicLink()) out[r] = { kind: 'link', target: fs.readlinkSync(p) };
      else if (e.isDirectory()) {
        out[r] = { kind: 'dir' };
        visit(r);
      } else {
        const buf = fs.readFileSync(p);
        out[r] = { kind: 'file', hash: createHash('sha256').update(buf).digest('hex'), macho: isMachO(buf.subarray(0, 4)) };
      }
    }
  };
  visit('');
  return out;
}

/** Merge the x64 tree into the arm64 tree `armDir` (in place). */
export function mergeUniversal(armDir, x64Dir, log = console.log) {
  const plan = mergePlan(scan(armDir), scan(x64Dir));
  if (plan.conflicts.length) throw new Error(`The arm64 and x64 Electron differ in files lipo cannot join: ${plan.conflicts.slice(0, 10).join(', ')}`);
  for (const rel of plan.lipo) {
    const a = path.join(armDir, rel);
    const tmp = `${a}.universal`;
    run('lipo', ['-create', a, path.join(x64Dir, rel), '-output', tmp]);
    fs.chmodSync(tmp, fs.statSync(a).mode & 0o777);
    fs.renameSync(tmp, a);
  }
  for (const rel of plan.add) fs.cpSync(path.join(x64Dir, rel), path.join(armDir, rel), { recursive: true, verbatimSymlinks: true });
  log(`Universal: ${plan.lipo.length} binaries joined with lipo, ${plan.add.length} x64-only entries added.`);
}

/** Electron's own build for darwin-<arch>, checked against the checksums.json of the electron package. */
async function electronFor(electronDir, arch, dest) {
  const { version } = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8'));
  const name = `electron-v${version}-darwin-${arch}.zip`;
  const sums = JSON.parse(fs.readFileSync(path.join(electronDir, 'checksums.json'), 'utf8'));
  if (!/^[0-9a-f]{64}$/.test(sums[name] || '')) throw new Error(`No checksum for ${name} in electron/checksums.json`);
  const zip = await fetchVerified(`https://github.com/electron/electron/releases/download/v${version}/${name}`, sums[name], name);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  run('ditto', ['-x', '-k', zip, dest]); // ditto keeps the frameworks' links and modes
  return path.join(dest, 'Electron.app');
}

/** Thin binaries into one at `out`: one stays as it is, two (arm64 first) become a universal one. */
function lipoJoin(parts, out) {
  if (parts.length === 1) {
    if (path.resolve(parts[0]) !== path.resolve(out)) fs.copyFileSync(parts[0], out);
    fs.chmodSync(out, 0o755);
    return;
  }
  const tmp = `${out}.universal`;
  run('lipo', ['-create', ...parts, '-output', tmp]);
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, out);
}

/** A Swift helper of native/ for the arches of `cpus`; false when swiftc is missing (Xcode's command line tools). */
/** The website logins helper as a small app bundle (docs/logins.md, "Bound to the signed helper"): only a bundle carries
 *  the provisioning profile that grants its keychain group (scripts/mac-sign.mjs puts it in and signs it). */
export const LOGINS_BUNDLE = 'TaskdeskLogins.app';
export const LOGINS_ID = 'dev.taskdesk.app.logins';
export function loginsInfoPlist(version) {
  const v = String(version).replace(/[^0-9A-Za-z.+-]/g, '');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${LOGINS_ID}</string>
  <key>CFBundleName</key><string>Taskdesk Logins</string>
  <key>CFBundleExecutable</key><string>taskdesk-logins</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${v}</string>
  <key>CFBundleVersion</key><string>${v}</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`;
}

/** `optional`: a helper that needs a newer SDK than the build machine may have (the Apple speech helper needs the
 *  macOS 26 SDK); a failed build only leaves it out. */
function swiftBuild(src, out, cpus, log, { optional = false } = {}) {
  if (spawnSync('swiftc', ['--version'], { stdio: 'ignore' }).status !== 0) {
    log(`No swiftc: ${path.basename(out)} is not in this build.`);
    return false;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-swift-'));
  try {
    const target = { arm64: 'arm64-apple-macos12', x64: 'x86_64-apple-macos12' };
    for (const c of cpus) run('swiftc', ['-O', '-target', target[c], src, '-o', path.join(tmp, c)]);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    lipoJoin(cpus.map((c) => path.join(tmp, c)), out);
  } catch (e) {
    if (!optional) throw e;
    log(`${path.basename(out)} is not in this build: ${e.message}`);
    return false;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return true;
}

/**
 * Builds <outRoot>/Taskdesk-darwin-<arch>/Taskdesk.app (`arch`: arm64, x64 or universal). `copyApp(dir)`: our electron/ files and icons into the
 * app's Resources/app (build-desktop.mjs, the same files as on Windows and Linux); `buildNet(dir, arch)`: taskdesk-net
 * for one arch, false without Go.
 */
export async function buildMac({ root, electronDir, outRoot, version, arch = hostArch(), copyApp, buildNet, requireNet = false, log = console.log }) {
  if (process.platform !== 'darwin') throw new Error('The Mac app is built on a Mac (lipo, ditto, plutil, swiftc).');
  const cpus = cpusOf(arch);
  const out = path.join(outRoot, outName(arch));
  const app = path.join(out, `${BUNDLE_NAME}.app`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'td-mac-'));
  try {
    // 1. Electron for the arch (universal: both, merged).
    const first = await electronFor(electronDir, cpus[0], path.join(work, cpus[0]));
    if (cpus.length > 1) mergeUniversal(first, await electronFor(electronDir, cpus[1], path.join(work, cpus[1])), log);
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    fs.renameSync(first, app);

    // 2. Named Taskdesk: the executable, the helper apps and their executables, the Info.plists.
    const C = path.join(app, 'Contents');
    fs.renameSync(path.join(C, 'MacOS', 'Electron'), path.join(C, 'MacOS', 'Taskdesk'));
    const fw = path.join(C, 'Frameworks');
    for (const h of fs.readdirSync(fw)) {
      const to = helperName(h);
      if (!to) continue;
      fs.renameSync(path.join(fw, h), path.join(fw, to));
      const macos = path.join(fw, to, 'Contents', 'MacOS');
      fs.renameSync(path.join(macos, h.replace(/\.app$/, '')), path.join(macos, to.replace(/\.app$/, '')));
      plist(path.join(fw, to, 'Contents', 'Info.plist'), helperPlistEdits(to, version));
    }
    plist(path.join(C, 'Info.plist'), infoPlistEdits(version));
    writeLocalizedNames(path.join(C, 'Resources'));
    fs.rmSync(path.join(C, 'Resources', 'electron.icns'), { force: true });
    fs.copyFileSync(path.join(root, 'assets', 'Dreamshift.icns'), path.join(C, 'Resources', 'Dreamshift.icns'));
    fs.rmSync(path.join(C, 'Resources', 'default_app.asar'), { force: true });

    // 3. Our app files, the Dreamshift network's helper, the fn key helper (dictation) and the permissions' drag helper.
    const appDir = path.join(C, 'Resources', 'app');
    copyApp(appDir);
    const net = path.join(appDir, 'electron', 'taskdesk-net');
    const netTmp = path.join(work, 'net');
    for (const c of cpus) fs.mkdirSync(path.join(netTmp, c), { recursive: true });
    if (cpus.map((c) => buildNet(path.join(netTmp, c), c)).every(Boolean)) {
      lipoJoin(cpus.map((c) => path.join(netTmp, c, 'taskdesk-net')), net);
      log(`Built the Dreamshift network helper (taskdesk-net, ${arch}).`);
    } else if (requireNet) throw new Error('No Go here: the Dreamshift network helper needs it (--require-net).');
    else log('No Go here: this build has no Dreamshift network helper (invite links do not work).');
    swiftBuild(path.join(root, 'native', 'fnkey.swift'), path.join(appDir, 'electron', 'taskdesk-fn'), cpus, log);
    // The drag helper next to System Settings (permissions; electron/allowpanel.cjs).
    swiftBuild(path.join(root, 'native', 'allowpanel.swift'), path.join(appDir, 'electron', 'taskdesk-allow'), cpus, log);

    // 4. The service, with Node for the arch (universal: joined) and the Touch ID helpers.
    const service = path.join(C, 'Resources', 'service');
    await stageService({
      dest: service,
      platform: 'darwin',
      cpus,
      version,
      root,
      log,
      node: async (dir) => {
        await fetchNode(dir, 'darwin', cpus[0]);
        if (cpus.length > 1) {
          const other = await fetchNode(path.join(work, 'node-x64'), 'darwin', 'x64');
          lipoJoin([path.join(dir, 'bin', 'node'), path.join(other, 'bin', 'node')], path.join(dir, 'bin', 'node'));
        }
      },
    });
    swiftBuild(path.join(root, 'native', 'macguard.swift'), path.join(service, 'bin', 'taskdesk-guard'), cpus, log);
    if (swiftBuild(path.join(root, 'native', 'loginskey.swift'), path.join(service, 'bin', LOGINS_BUNDLE, 'Contents', 'MacOS', 'taskdesk-logins'), cpus, log)) {
      fs.writeFileSync(path.join(service, 'bin', LOGINS_BUNDLE, 'Contents', 'Info.plist'), loginsInfoPlist(version));
    }
    // Apple's on-device speech to text (server/speech/apple.ts; electron/localservice.cjs passes its path). Needs the
    // macOS 26 SDK: a build machine with an older Xcode leaves it out, and the app then has dictation's other engines.
    swiftBuild(path.join(root, 'native', 'applespeech.swift'), path.join(service, 'bin', 'taskdesk-applespeech'), cpus, log, { optional: true });

    // 5. Ad hoc signature: an Apple silicon Mac starts no unsigned code. scripts/mac-sign.mjs signs it for real.
    run('codesign', ['--force', '--deep', '--sign', '-', app]);
    log(`Built ${path.relative(root, app)} ${version} (${arch}, ad hoc signed)`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return { out, app };
}

/** An unsigned disk image of the app (drag to Applications), to try a build; the release makes its own (mac-sign.mjs). */
export function dmg(app, file) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'td-dmg-'));
  try {
    run('ditto', [app, path.join(stage, 'Taskdesk.app')]);
    fs.symlinkSync('/Applications', path.join(stage, 'Applications'));
    fs.rmSync(file, { force: true });
    run('hdiutil', ['create', '-volname', DMG_VOLUME, '-srcfolder', stage, '-ov', '-format', DMG_FORMAT, file]);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return file;
}
