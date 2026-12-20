// The Linux packages of the desktop app, made from the folder scripts/build-desktop.mjs built (Electron + our app):
//
//   - AppImage (the main download; it updates itself, electron/updater.cjs): an AppDir with AppRun, the desktop entry
//     and the icon, packed with mksquashfs behind AppImage's type2 runtime (one pinned release, checked by SHA-256);
//   - .deb (dpkg-deb) and .rpm (rpmbuild, when it is installed), the package `dreamshift`: the app in /opt/Dreamshift,
//     the launcher /usr/bin/dreamshift-desktop (and until linux.OLD_NAMES_UNTIL the old /usr/bin/taskdesk-desktop as a
//     link), the menu entry with the taskdesk:// handler, the icon; chrome-sandbox setuid root;
//     and our package repository with its key (deploy/linux: apt's taskdesk.sources, dnf's taskdesk.repo), so the
//     package manager updates an installed package (scripts/linux-repo.mjs makes and signs the repositories).
//
// No packaging framework: the files are few and plain, and every tool is either the system's or pinned here.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const linux = require('../electron/linux.cjs');

// AppImage's type2 runtime, release 20251108 (https://github.com/AppImage/type2-runtime/releases/tag/20251108).
// A newer one goes in by changing the tag and both hashes (GitHub shows each asset's sha256).
const RUNTIME_TAG = '20251108';
const RUNTIME = {
  x64: { file: 'runtime-x86_64', sha256: '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d' },
  arm64: { file: 'runtime-aarch64', sha256: '00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444' },
};

// The repository files the packages carry (deploy/linux). REPO_KEY is the fingerprint of the signing key; the test
// and the release workflow check that taskdesk.asc is that key.
const DEPLOY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'linux');
export const REPO_KEY = '1E1C0183C573A490D7CFC87F2BDB2D4CB60A0265'; // gitleaks:allow (a public key's fingerprint)
export const REPO_FILES = {
  deb: [
    { from: 'taskdesk.sources', to: '/etc/apt/sources.list.d/taskdesk.sources', conf: true },
    { from: 'taskdesk.asc', to: '/usr/share/keyrings/taskdesk-archive-keyring.asc' },
  ],
  rpm: [
    { from: 'taskdesk.repo', to: '/etc/yum.repos.d/taskdesk.repo', conf: true },
    { from: 'taskdesk.asc', to: '/etc/pki/rpm-gpg/RPM-GPG-KEY-taskdesk' },
  ],
};

// The package was `taskdesk` until 0.6.2. `dreamshift` takes its place on an upgrade with no step by the person: the .deb
// conflicts with and replaces an older taskdesk (dpkg then removes it), and a transitional taskdesk .deb of the same
// version only depends on dreamshift, so `apt upgrade` installs dreamshift; the .rpm obsoletes taskdesk (dnf swaps it).
// The file names of the release (taskdesk_<arch>.deb, …) stay as they are, with Dreamshift copies (DOWNLOAD_NAMES in
// desktop-files.mjs). The transitional .deb and the old launcher go after linux.OLD_NAMES_UNTIL (oldNamesWanted).
export const PACKAGE = 'dreamshift';
export const OLD_PACKAGE = 'taskdesk';
const OPT = '/opt/Dreamshift';

/** Debian, RPM and AppImage names of a Node arch. */
export const archNames = (arch = process.arch) => (arch === 'arm64' ? { deb: 'arm64', rpm: 'aarch64', appimage: 'aarch64' } : { deb: 'amd64', rpm: 'x86_64', appimage: 'x86_64' });

/** The packages' runtime libraries (Electron's, as its own packagers list them). */
// libasound2 first as libasound2t64: on Ubuntu 24.04 the bare name is virtual and apt may pick liboss4-salsa-asound2, which
// lacks ALSA's symbols (the app then dies at start: undefined symbol snd_device_name_get_hint). Debian 12 has no t64 name.
const DEB_DEPENDS = 'libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0, libgbm1, libasound2t64 | libasound2';
const RPM_REQUIRES = 'gtk3, libnotify, nss, libXScrnSaver, libXtst, xdg-utils, at-spi2-core, libuuid, libsecret, mesa-libgbm, alsa-lib';

const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.error?.message || `exit ${r.status}`})`);
};
const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
/** Modes as a package wants them, whatever the umask: folders 755, programs 755, other files 644. */
function normalize(dir) {
  fs.chmodSync(dir, 0o755);
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) normalize(p);
    else fs.chmodSync(p, fs.statSync(p).mode & 0o100 ? 0o755 : 0o644);
  }
}
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The pinned runtime, downloaded once into ~/.cache and checked every time. */
async function runtime(arch) {
  const r = RUNTIME[arch];
  if (!r) throw new Error(`No AppImage runtime for ${arch}`);
  const dir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'taskdesk-build');
  const file = path.join(dir, `${RUNTIME_TAG}-${r.file}`);
  if (!fs.existsSync(file) || sha256(file) !== r.sha256) {
    fs.mkdirSync(dir, { recursive: true });
    const url = `https://github.com/AppImage/type2-runtime/releases/download/${RUNTIME_TAG}/${r.file}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const got = sha256(file);
  if (got !== r.sha256) {
    fs.rmSync(file, { force: true });
    throw new Error(`AppImage runtime ${r.file}: SHA-256 ${got} is not the pinned ${r.sha256}`);
  }
  return file;
}

// AppRun: starts the app. Chromium's sandbox needs unprivileged user namespaces (an AppImage cannot carry a setuid
// helper); where the system forbids them (Ubuntu 24.04+ AppArmor, Debian's sysctl) the app starts without it. It
// only shows the person's own Dreamshift server; links open in Chrome.
const APPRUN = `#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
NOSANDBOX=""
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] \\
  || [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = 0 ] \\
  || [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)" = 0 ]; then
  NOSANDBOX="--no-sandbox"
fi
exec "$HERE/taskdesk/taskdesk" $NOSANDBOX "$@"
`;

/** Taskdesk-<arch>.AppImage from the built folder `app`. */
export async function appImage({ app, outRoot, icon, arch = process.arch }) {
  if (!has('mksquashfs')) throw new Error('mksquashfs is missing (apt install squashfs-tools).');
  const names = archNames(arch);
  const dir = path.join(outRoot, 'AppDir');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(app, path.join(dir, 'taskdesk'), { recursive: true, verbatimSymlinks: true });
  fs.writeFileSync(path.join(dir, 'AppRun'), APPRUN, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, linux.DESKTOP_ID), linux.desktopEntry({ exec: 'taskdesk' }));
  fs.copyFileSync(icon, path.join(dir, 'taskdesk.png'));
  fs.symlinkSync('taskdesk.png', path.join(dir, '.DirIcon'));
  const hicolor = path.join(dir, 'usr', 'share', 'icons', 'hicolor', '512x512', 'apps');
  fs.mkdirSync(hicolor, { recursive: true });
  fs.copyFileSync(icon, path.join(hicolor, 'taskdesk.png'));
  normalize(dir);
  const fsImg = path.join(outRoot, 'taskdesk.squashfs');
  fs.rmSync(fsImg, { force: true });
  sh('mksquashfs', [dir, fsImg, '-root-owned', '-noappend', '-comp', 'zstd', '-Xcompression-level', '19', '-quiet', '-no-progress']);
  const out = path.join(outRoot, `Taskdesk-${names.appimage}.AppImage`);
  fs.writeFileSync(out, Buffer.concat([fs.readFileSync(await runtime(arch)), fs.readFileSync(fsImg)]));
  fs.chmodSync(out, 0o755);
  fs.rmSync(fsImg, { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

/** The file tree both packages install, under `root`. `kind` goes into resources/package-type (linux.installKind). */
function packageTree({ app, root, icon, kind, oldNames }) {
  fs.rmSync(root, { recursive: true, force: true });
  const opt = path.join(root, OPT);
  fs.mkdirSync(path.dirname(opt), { recursive: true });
  fs.cpSync(app, opt, { recursive: true, verbatimSymlinks: true });
  fs.writeFileSync(path.join(opt, 'resources', 'package-type'), `${kind}\n`);
  const bin = path.join(root, 'usr', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(`${OPT}/taskdesk`, path.join(bin, linux.LAUNCHER));
  if (oldNames) fs.symlinkSync(linux.LAUNCHER, path.join(bin, linux.OLD_LAUNCHER));
  const apps = path.join(root, 'usr', 'share', 'applications');
  fs.mkdirSync(apps, { recursive: true });
  fs.writeFileSync(path.join(apps, linux.DESKTOP_ID), linux.desktopEntry({ exec: `/usr/bin/${linux.LAUNCHER}` }));
  const hicolor = path.join(root, 'usr', 'share', 'icons', 'hicolor', '512x512', 'apps');
  fs.mkdirSync(hicolor, { recursive: true });
  fs.copyFileSync(icon, path.join(hicolor, 'taskdesk.png'));
  for (const f of REPO_FILES[kind]) {
    fs.mkdirSync(path.join(root, path.dirname(f.to)), { recursive: true });
    fs.copyFileSync(path.join(DEPLOY, f.from), path.join(root, f.to));
  }
  normalize(root);
}

// After install: Chromium's setuid sandbox helper (a package can carry it, unlike the AppImage), then the menu and
// the taskdesk:// handler.
const POSTINST = `chmod 4755 ${OPT}/chrome-sandbox || true
update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || true
gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor >/dev/null 2>&1 || true
`;
const POSTRM = `update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || true
`;

/** taskdesk_<arch>.deb (the package dreamshift; the file keeps its name, see PACKAGE). */
export function deb({ app, outRoot, icon, version, arch = process.arch, oldNames = linux.oldNamesWanted() }) {
  if (!has('dpkg-deb')) throw new Error('dpkg-deb is missing.');
  const names = archNames(arch);
  const root = path.join(outRoot, 'deb-root');
  packageTree({ app, root, icon, kind: 'deb', oldNames });
  const control = path.join(root, 'DEBIAN');
  fs.mkdirSync(control, { mode: 0o755 });
  fs.chmodSync(control, 0o755);
  const size = Number(spawnSync('du', ['-sk', root], { encoding: 'utf8' }).stdout.split(/\s/)[0]) || 0;
  fs.writeFileSync(
    path.join(control, 'control'),
    `Package: ${PACKAGE}
Version: ${version}
Architecture: ${names.deb}
Maintainer: Dreamshift contributors <noreply@github.com>
Installed-Size: ${size}
Depends: ${DEB_DEPENDS}
Conflicts: ${OLD_PACKAGE} (<< ${version})
Replaces: ${OLD_PACKAGE} (<< ${version})
Recommends: google-chrome-stable | chromium | chromium-browser
Section: devel
Priority: optional
Homepage: https://github.com/dreamshiftdev/dreamshift
Description: Dreamshift desktop app (formerly Taskdesk)
 The desktop app of Dreamshift: background Claude Code agents that work until
 they are done or need you. It shows your Dreamshift server in a window.
`,
  );
  // The sources file is the person's to change (dpkg asks before it replaces a changed one); the key is not.
  fs.writeFileSync(path.join(control, 'conffiles'), REPO_FILES.deb.filter((f) => f.conf).map((f) => `${f.to}\n`).join(''));
  fs.writeFileSync(path.join(control, 'postinst'), `#!/bin/sh\nset -e\n${POSTINST}`, { mode: 0o755 });
  fs.writeFileSync(path.join(control, 'postrm'), `#!/bin/sh\nset -e\n${POSTRM}`, { mode: 0o755 });
  for (const f of ['postinst', 'postrm']) fs.chmodSync(path.join(control, f), 0o755);
  for (const f of ['control', 'conffiles']) fs.chmodSync(path.join(control, f), 0o644);
  const out = path.join(outRoot, `taskdesk_${names.deb}.deb`);
  sh('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', root, out], { stdio: ['ignore', 'ignore', 'inherit'] });
  fs.rmSync(root, { recursive: true, force: true });
  return out;
}

/**
 * taskdesk-transitional_<arch>.deb: the package taskdesk of this version, empty, that only depends on dreamshift, so
 * `apt upgrade` of an installed taskdesk brings dreamshift. Null after linux.OLD_NAMES_UNTIL.
 */
export function debTransitional({ outRoot, version, arch = process.arch, oldNames = linux.oldNamesWanted() }) {
  if (!oldNames) return null;
  if (!has('dpkg-deb')) throw new Error('dpkg-deb is missing.');
  const names = archNames(arch);
  const root = path.join(outRoot, 'deb-transitional');
  fs.rmSync(root, { recursive: true, force: true });
  const control = path.join(root, 'DEBIAN');
  fs.mkdirSync(control, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(control, 'control'), transitionalControl({ version, arch: names.deb }));
  normalize(root);
  const out = path.join(outRoot, `taskdesk-transitional_${names.deb}.deb`);
  sh('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', root, out], { stdio: ['ignore', 'ignore', 'inherit'] });
  fs.rmSync(root, { recursive: true, force: true });
  return out;
}

/** The control file of the transitional taskdesk .deb. */
export const transitionalControl = ({ version, arch }) => `Package: ${OLD_PACKAGE}
Version: ${version}
Architecture: ${arch}
Maintainer: Dreamshift contributors <noreply@github.com>
Depends: ${PACKAGE} (>= ${version})
Section: oldlibs
Priority: optional
Homepage: https://github.com/dreamshiftdev/dreamshift
Description: transitional package: Taskdesk is now Dreamshift
 This package brings the Dreamshift desktop app (the package dreamshift) and
 can be removed afterwards.
`;

/** taskdesk-<arch>.rpm (the package dreamshift), or null when rpmbuild is not installed. */
export function rpm({ app, outRoot, icon, version, arch = process.arch, oldNames = linux.oldNamesWanted() }) {
  if (!has('rpmbuild')) return null;
  const names = archNames(arch);
  const top = path.join(outRoot, 'rpmbuild');
  fs.rmSync(top, { recursive: true, force: true });
  const tree = path.join(top, 'tree');
  packageTree({ app, root: tree, icon, kind: 'rpm', oldNames });
  const spec = path.join(top, 'taskdesk.spec');
  fs.writeFileSync(
    spec,
    // The payload: xz level 6 on every core (`T`): the same format every rpm reads, about 9x faster to pack than one thread
    // (3 min of the release build before).
    `%global debug_package %{nil}
%global __os_install_post %{nil}
%global _build_id_links none
%define __strip /bin/true
%define _binary_payload w6T.xzdio
%define _buildhost taskdesk-build
Name: ${PACKAGE}
Version: ${version}
Release: 1
Provides: ${OLD_PACKAGE} = ${version}-1
Obsoletes: ${OLD_PACKAGE} < ${version}-1
Summary: Dreamshift desktop app (formerly Taskdesk)
License: MIT
URL: https://github.com/dreamshiftdev/dreamshift
AutoReqProv: no
Requires: ${RPM_REQUIRES}

%description
The desktop app of Dreamshift: background Claude Code agents that work until they are done or need you. It shows your
Dreamshift server in a window.

%install
mkdir -p %{buildroot}
cp -a ${tree}/. %{buildroot}/

%post
${POSTINST}
%postun
${POSTRM}
%files
${OPT}
/usr/bin/${linux.LAUNCHER}
${oldNames ? `/usr/bin/${linux.OLD_LAUNCHER}\n` : ''}
/usr/share/applications/${linux.DESKTOP_ID}
/usr/share/icons/hicolor/512x512/apps/taskdesk.png
${REPO_FILES.rpm.map((f) => (f.conf ? `%config(noreplace) ${f.to}` : f.to)).join('\n')}
`,
  );
  sh('rpmbuild', ['-bb', '--quiet', '--target', names.rpm, '--define', `_topdir ${top}`, '--define', '_rpmfilename taskdesk.rpm', spec], { stdio: ['ignore', 'ignore', 'inherit'] });
  const out = path.join(outRoot, `taskdesk-${names.rpm}.rpm`);
  fs.renameSync(path.join(top, 'RPMS', 'taskdesk.rpm'), out);
  fs.rmSync(top, { recursive: true, force: true });
  return out;
}

/** SHA256SUMS of these files (names only, as in the release). */
export function sums(files) {
  return files.map((f) => `${sha256(f)}  ${path.basename(f)}`).join('\n') + '\n';
}
