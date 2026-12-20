import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signConfig, parseIdentities, isMachO, signOrder, codesignArgs, isLibrary, signatureProblems, parseNotary, notaryArgs, macFeed, spctlAccepted, codeIn, macNames, LEGACY_UNIVERSAL_UNTIL, DMG_LAYOUT, dmgSpec, loginsEntitlements, loginsStamp, loginsZipName, volumeIcon } from './mac-sign.mjs';
import { DMG_DRIVE_ICON, DMG_VOLUME, DMG_VOLUME_ICON } from './desktop-mac.mjs';
import { fileURLToPath } from 'node:url';

const full = { MAC_CSC_P12_B64: 'cDEy', MAC_CSC_PASSWORD: 'pw', ASC_KEY_P8_B64: 'cDg=', ASC_KEY_ID: 'KEYID', ASC_ISSUER_ID: 'issuer' };

test('signConfig: everything is required, nothing goes out unsigned', () => {
  assert.deepEqual(signConfig(full), { p12: { b64: 'cDEy' }, password: 'pw', asc: { p8b64: 'cDg=', keyId: 'KEYID', issuer: 'issuer' } });
  assert.deepEqual(signConfig({ ...full, MAC_CSC_P12_B64: '', MAC_CSC_P12: '/k/c.p12' }).p12, { file: '/k/c.p12' });
  assert.throws(() => signConfig({}), /MAC_CSC_P12_B64 \(or MAC_CSC_P12\), MAC_CSC_PASSWORD, ASC_KEY_P8_B64, ASC_KEY_ID, ASC_ISSUER_ID/);
  assert.throws(() => signConfig({ ...full, ASC_ISSUER_ID: '' }), /needs ASC_ISSUER_ID \(/);
  assert.throws(() => signConfig({ ...full, MAC_CSC_PASSWORD: '' }), /MAC_CSC_PASSWORD/);
});

test('parseIdentities: only Developer ID Application', () => {
  const text = [
    '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example GmbH (ABCDE12345)"',
    '  2) 1111111111111111111111111111111111111111 "Apple Development: someone@example.com (XYZ)"',
    '     2 valid identities found',
  ].join('\n');
  assert.deepEqual(parseIdentities(text), [{ hash: '0123456789ABCDEF0123456789ABCDEF01234567', name: 'Developer ID Application: Example GmbH (ABCDE12345)' }]);
  assert.deepEqual(parseIdentities('     0 valid identities found'), []);
});

test('isMachO: thin, fat, both byte orders; not scripts or short files', () => {
  for (const hex of ['cffaedfe', 'feedfacf', 'cafebabe', 'cefaedfe']) assert.equal(isMachO(Buffer.from(hex, 'hex')), true, hex);
  assert.equal(isMachO(Buffer.from('#!/b')), false);
  assert.equal(isMachO(Buffer.from('cffa', 'hex')), false);
});

test('signOrder: deepest first, files before bundles at one depth, the app last', () => {
  const app = '/o/Taskdesk.app';
  const order = signOrder(
    [
      { path: '/o/Taskdesk.app/Contents/Frameworks/Electron Framework.framework', kind: 'bundle' },
      { path: '/o/Taskdesk.app/Contents/MacOS/Taskdesk', kind: 'file' },
      { path: '/o/Taskdesk.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libEGL.dylib', kind: 'file' },
      { path: '/o/Taskdesk.app/Contents/Frameworks/Taskdesk Helper.app/Contents/MacOS/Taskdesk Helper', kind: 'file' },
      { path: '/o/Taskdesk.app/Contents/Frameworks/Taskdesk Helper.app', kind: 'bundle' },
      { path: '/o/Taskdesk.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework', kind: 'file' },
    ],
    app,
  ).map((e) => e.path.slice(app.length + 1) || '(app)');
  assert.deepEqual(order, [
    'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libEGL.dylib',
    'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
    'Contents/Frameworks/Taskdesk Helper.app/Contents/MacOS/Taskdesk Helper',
    'Contents/MacOS/Taskdesk',
    'Contents/Frameworks/Electron Framework.framework',
    'Contents/Frameworks/Taskdesk Helper.app',
    '(app)',
  ]);
  // Every container comes after everything inside it.
  const idx = (p) => order.indexOf(p);
  assert.ok(idx('Contents/Frameworks/Taskdesk Helper.app') > idx('Contents/Frameworks/Taskdesk Helper.app/Contents/MacOS/Taskdesk Helper'));
});

test('codesignArgs: hardened runtime and timestamp always, entitlements not on libraries', () => {
  const base = { identity: 'ABC', keychain: '/t/k.keychain-db', entitlements: 'e.plist' };
  assert.deepEqual(codesignArgs({ ...base, target: 'X.app', kind: 'bundle' }), ['--force', '--sign', 'ABC', '--timestamp', '--options', 'runtime', '--keychain', '/t/k.keychain-db', '--entitlements', 'e.plist', 'X.app']);
  assert.deepEqual(codesignArgs({ ...base, target: 'l.dylib', kind: 'file', library: true }), ['--force', '--sign', 'ABC', '--timestamp', '--options', 'runtime', '--keychain', '/t/k.keychain-db', 'l.dylib']);
  assert.ok(codesignArgs({ ...base, target: 'taskdesk-net', kind: 'file' }).includes('--entitlements'));
  assert.equal(isLibrary('a/libffmpeg.dylib'), true);
  assert.equal(isLibrary('a/pty.node'), true);
  assert.equal(isLibrary('a/Contents/MacOS/Taskdesk'), false);
});

test('signatureProblems: a right signature and each way it can be wrong', () => {
  const good = [
    'Executable=/o/Taskdesk.app/Contents/MacOS/Taskdesk',
    'CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=28+7 location=embedded',
    'Authority=Developer ID Application: Example GmbH (ABCDE12345)',
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    'Timestamp=8 Dec 2026 at 18:00:00',
  ].join('\n');
  assert.deepEqual(signatureProblems(good), []);
  assert.deepEqual(signatureProblems(good.replace('flags=0x10000(runtime)', 'flags=0x0(none)')), ['no hardened runtime']);
  assert.deepEqual(signatureProblems(good.replace(/^Timestamp=.*$/m, 'Signed Time=8 Dec 2026')), ['no secure timestamp']);
  assert.deepEqual(signatureProblems('CodeDirectory v=20400 flags=0x20002(adhoc,linker-signed)\nSignature=adhoc'), ['ad-hoc signature', 'not signed by a Developer ID Application certificate', 'no Developer ID intermediate in the chain', 'no secure timestamp', 'no hardened runtime']);
  assert.deepEqual(signatureProblems(good.replace('Developer ID Application', 'Apple Development')), ['not signed by a Developer ID Application certificate']);
  assert.deepEqual(signatureProblems(good.replace('flags=0x10000(runtime)', 'flags=0x12000(library-validation,runtime)')), []);
});

test('parseNotary: Accepted only', () => {
  assert.deepEqual(parseNotary('{"id":"abc-1","status":"Accepted","message":"Processing complete"}'), { id: 'abc-1', status: 'Accepted', ok: true });
  assert.deepEqual(parseNotary('Conducting pre-submission checks…\n{"id":"abc-2","status":"Invalid"}\n'), { id: 'abc-2', status: 'Invalid', ok: false });
  assert.equal(parseNotary('Error: HTTP status code: 401').ok, false);
  assert.deepEqual(notaryArgs({ file: 'a.zip', key: '/t/k.p8', keyId: 'K', issuer: 'I' }), ['notarytool', 'submit', 'a.zip', '--key', '/t/k.p8', '--key-id', 'K', '--issuer', 'I', '--wait', '--timeout', '1h', '--output-format', 'json']);
});

test('macFeed: Squirrel.Mac JSON feed with this release and its zip', () => {
  const url = `https://github.com/example/taskdesk/releases/download/desktop-v1.4.57/${macNames('arm64').zip}`;
  const feed = macFeed({ version: '1.4.57', url, date: new Date('2026-12-08T18:00:00Z') });
  assert.deepEqual(feed, { currentRelease: '1.4.57', releases: [{ version: '1.4.57', updateTo: { version: '1.4.57', pub_date: '2026-12-08T18:00:00.000Z', notes: '', name: '1.4.57', url } }] });
});

test('spctlAccepted: notarized Developer ID only', () => {
  assert.equal(spctlAccepted('/o/Taskdesk.app: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Example'), true);
  assert.equal(spctlAccepted('/o/Taskdesk.app: accepted\nsource=Developer ID'), false);
  assert.equal(spctlAccepted('/o/Taskdesk.app: rejected\nsource=Unnotarized Developer ID'), false);
});

test('codeIn: finds Mach-O files and bundles, skips symlinks and other files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macsign-'));
  try {
    const app = path.join(dir, 'Taskdesk.app');
    const fw = path.join(app, 'Contents/Frameworks/E.framework/Versions/A');
    fs.mkdirSync(path.join(app, 'Contents/MacOS'), { recursive: true });
    fs.mkdirSync(fw, { recursive: true });
    fs.writeFileSync(path.join(app, 'Contents/MacOS/Taskdesk'), Buffer.from('cffaedfe00000000', 'hex'));
    fs.writeFileSync(path.join(fw, 'E'), Buffer.from('cafebabe00000002', 'hex'));
    fs.writeFileSync(path.join(app, 'Contents/Info.plist'), '<plist/>');
    fs.writeFileSync(path.join(app, 'Contents/MacOS/run.sh'), '#!/bin/sh\n');
    fs.symlinkSync('A', path.join(app, 'Contents/Frameworks/E.framework/Versions/Current'));
    fs.symlinkSync('Versions/Current/E', path.join(app, 'Contents/Frameworks/E.framework/E'));
    const found = codeIn(app).map((e) => `${e.kind}:${path.relative(app, e.path)}`).sort();
    assert.deepEqual(found, ['bundle:Contents/Frameworks/E.framework', 'file:Contents/Frameworks/E.framework/Versions/A/E', 'file:Contents/MacOS/Taskdesk']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('macNames: one zip, feed and dmg per architecture; the universal bridge keeps the names of the earlier releases', () => {
  assert.deepEqual(macNames('arm64'), { zip: 'Taskdesk-darwin-arm64.zip', feed: 'RELEASES-darwin-arm64.json', dmg: 'Taskdesk-arm64.dmg' });
  assert.deepEqual(macNames('x64'), { zip: 'Taskdesk-darwin-x64.zip', feed: 'RELEASES-darwin-x64.json', dmg: 'Taskdesk-x64.dmg' });
  // Installed apps of the earlier universal releases look for exactly these two names (electron/updater.cjs); no dmg.
  assert.deepEqual(macNames('universal'), { zip: 'Taskdesk-darwin-universal.zip', feed: 'RELEASES.json', dmg: null });
  assert.throws(() => macNames('ppc'), /Unknown Mac architecture/);
  assert.throws(() => macNames(undefined), /Unknown Mac architecture/);
});

test('the universal bridge ended on its date: no workflow builds the universal app any more', () => {
  assert.equal(LEGACY_UNIVERSAL_UNTIL, '2026-12-20');
  for (const name of ['desktop-release.yml', 'desktop-mac.yml', 'desktop-channel.yml']) {
    const wf = fs.readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
    assert.ok(!/--mac-arch universal|--arch universal/.test(wf), `${name} still builds the universal bridge`);
  }
  const docs = fs.readFileSync(new URL('../docs/RELEASING.md', import.meta.url), 'utf8');
  assert.ok(docs.includes(LEGACY_UNIVERSAL_UNTIL), 'docs/RELEASING.md must say when the universal bridge goes');
});

test('dmg layout: the app left, the Applications link right, the window as big as the background art', () => {
  const spec = dmgSpec({ app: '/tmp/x/Taskdesk.app', background: '/r/assets/dmg/background.png', icon: '/r/assets/Dreamshift.icns' });
  assert.equal(spec.title, 'Dreamshift', 'the volume a person sees says Dreamshift (#5181)');
  assert.equal(DMG_VOLUME, 'Dreamshift');
  assert.ok(fs.existsSync(new URL(`../${DMG_VOLUME_ICON}`, import.meta.url)), 'the volume icon is in the repo');
  assert.match(DMG_VOLUME_ICON, /Dreamshift\.icns$/);
  assert.equal(spec.format, 'ULMO');
  assert.deepEqual(spec.contents, [
    { x: 165, y: 220, type: 'file', path: '/tmp/x/Taskdesk.app', name: 'Taskdesk.app' },
    { x: 495, y: 220, type: 'link', path: '/Applications', name: 'Applications' },
  ]);
  assert.deepEqual(spec.window.size, { width: 660, height: 400 });
  // The art is made for exactly this window: 1x and @2x of the same size.
  const png = (f) => {
    const b = fs.readFileSync(new URL(`../assets/dmg/${f}`, import.meta.url));
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  };
  assert.deepEqual(png('background.png'), { w: DMG_LAYOUT.window.width, h: DMG_LAYOUT.window.height });
  assert.deepEqual(png('background@2x.png'), { w: DMG_LAYOUT.window.width * 2, h: DMG_LAYOUT.window.height * 2 });
  const svg = fs.readFileSync(new URL('../assets/dmg/background.svg', import.meta.url), 'utf8');
  assert.match(svg, /Drag Dreamshift into Applications/);
  assert.match(svg, /width="660" height="400"/);
  // The PNGs are what the image shows: made from this very SVG (node scripts/dmg-background.mjs writes the hash), so a
  // change to the SVG alone can never ship the old text again (#5181: "Drag Taskdesk into Applications").
  const made = fs.readFileSync(new URL('../assets/dmg/background.svg.sha256', import.meta.url), 'utf8').trim();
  assert.equal(made, crypto.createHash('sha256').update(svg).digest('hex'), 'background.svg changed: run node scripts/dmg-background.mjs and commit the PNGs');
});

test('dmgbuild is pinned with hashes', () => {
  const req = fs.readFileSync(new URL('./dmg-requirements.txt', import.meta.url), 'utf8');
  for (const pkg of ['dmgbuild', 'ds-store', 'mac-alias']) assert.match(req, new RegExp(`^${pkg}==\\d+\\.\\d+\\.\\d+ \\\\\\n\\s+--hash=sha256:[0-9a-f]{64}$`, 'm'), pkg);
});

test('the logins helper: its App ID and one keychain group from the profile team, the zip names the source stamp', () => {
  const e = loginsEntitlements('ABCDE12345');
  assert.match(e, /<key>com\.apple\.application-identifier<\/key><string>ABCDE12345\.dev\.taskdesk\.app\.logins<\/string>/);
  assert.match(e, /<key>keychain-access-groups<\/key><array><string>ABCDE12345\.dev\.taskdesk\.logins<\/string><\/array>/);
  assert.throws(() => loginsEntitlements(''), /no team/);
  assert.throws(() => loginsEntitlements('ABC</string>'), /no team/);
  // The same 12 hex install.sh cuts from `shasum native/loginskey.swift`.
  const src = fs.readFileSync(new URL('../native/loginskey.swift', import.meta.url));
  const stamp = loginsStamp(src);
  assert.match(stamp, /^[0-9a-f]{12}$/);
  assert.equal(loginsZipName(stamp, 'arm64'), `TaskdeskLogins-${stamp}-darwin-arm64.zip`);
});

test('dmg volume icon: the drive icon with the Dreamshift sticker, the Dreamshift icon alone when it cannot be drawn', () => {
  assert.match(DMG_DRIVE_ICON, /^\/System\/Library\/Extensions\/IOStorageFamily\.kext\/Contents\/Resources\/Removable\.icns$/);
  assert.ok(fs.existsSync(new URL('./dmg-volume-icon.swift', import.meta.url)), 'the drawing script is in the repo');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-volicon-'));
  try {
    const root = fileURLToPath(new URL('..', import.meta.url));
    assert.equal(volumeIcon(tmp, root, path.join(tmp, 'no-such-drive.icns')), path.join(root, DMG_VOLUME_ICON));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dmg background: only the title, the subtitle and the arrow; no logo that Finder shows like a broken file', () => {
  const svg = fs.readFileSync(new URL('../assets/dmg/background.svg', import.meta.url), 'utf8');
  assert.doesNotMatch(svg, /<circle|<clipPath|<image/);
  assert.match(svg, /Drag Dreamshift into Applications/);
});
