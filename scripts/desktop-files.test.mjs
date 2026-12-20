import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { versionOf, newestTag, tagMessage, parseInfo, withBuildLine, feedsFor, uploadOrder, uploadBatches, pool, missing, holderOf, macFiles, LEGACY_UNTIL, WINDOWS, LINUX, MAC, DOWNLOAD_NAMES, downloadNames, addDownloadNames } from './desktop-files.mjs';
import updater from '../electron/updater.cjs';

test('versionOf and newestTag read build tags as numbers', () => {
  assert.equal(versionOf('desktop-v0.5.200'), '0.5.200');
  assert.equal(versionOf('desktop-edge'), null);
  const tags = ['desktop-v0.5.98', 'desktop-v0.5.200', 'desktop-v0.4.215', 'desktop-edge', 'desktop-v0.10.1'];
  assert.equal(newestTag(tags), 'desktop-v0.10.1');
  assert.equal(newestTag(tags, '0.4'), 'desktop-v0.4.215');
  assert.equal(newestTag(tags, '0.5'), 'desktop-v0.5.200');
  assert.equal(newestTag([], '0.5'), null);
});

test('a build tag says its run, fingerprint and macOS files; a build from before says it through its release', () => {
  const message = tagMessage({ shown: '0.5.0 (build 200)', commit: 'abc', run: 123, fingerprint: 'f00', mac: true, branch: 'release/0.4' });
  assert.deepEqual(parseInfo('desktop-v0.5.200', { message }), { tag: 'desktop-v0.5.200', version: '0.5.200', shown: '0.5.0 (build 200)', commit: 'abc', run: 123, fingerprint: 'f00', mac: true, macArchs: ['arm64', 'x64'], branch: 'release/0.4', release: false });
  assert.equal(parseInfo('desktop-v0.5.200', { message: tagMessage({ shown: 'x', commit: 'a', run: 1, fingerprint: 'f', mac: false }) }).mac, false);
  const release = { name: 'Dreamshift desktop 0.5.0 (build 198)', body: 'Version: 0.5.0\nCommit: def\nFingerprint: `beef`\n', assets: [{ name: 'Taskdesk-arm64.dmg' }] };
  assert.deepEqual(parseInfo('desktop-v0.5.198', { message: '', release }), { tag: 'desktop-v0.5.198', version: '0.5.198', shown: '0.5.0 (build 198)', commit: 'def', run: null, fingerprint: 'beef', mac: true, macArchs: [], branch: null, release: true });
  assert.equal(parseInfo('desktop-v0.5.198', {}), null);
});

test('an edge build names its Mac architectures (arm64 only); a tag without the line has both', () => {
  const edge = tagMessage({ shown: '0.6.2 (build 400)', commit: 'abc', run: 9, fingerprint: 'f', mac: true, macArchs: ['arm64'] });
  assert.match(edge, /^Mac architectures: arm64$/m);
  assert.deepEqual(parseInfo('desktop-v0.6.400', { message: edge }).macArchs, ['arm64']);
  const both = tagMessage({ shown: 'x', commit: 'a', run: 1, fingerprint: 'f', mac: true, macArchs: ['x64', 'arm64'] });
  assert.deepEqual(parseInfo('desktop-v0.6.401', { message: both }).macArchs, ['arm64', 'x64']);
  // The tags from before (no line) had both apps.
  const before = tagMessage({ shown: 'x', commit: 'a', run: 1, fingerprint: 'f', mac: true });
  assert.doesNotMatch(before, /Mac architectures/);
  assert.deepEqual(parseInfo('desktop-v0.6.300', { message: before }).macArchs, ['arm64', 'x64']);
  // No macOS files, no architectures (and no line).
  const none = tagMessage({ shown: 'x', commit: 'a', run: 1, fingerprint: 'f', mac: false, macArchs: ['arm64'] });
  assert.doesNotMatch(none, /Mac architectures/);
  assert.deepEqual(parseInfo('desktop-v0.6.302', { message: none }).macArchs, []);
  // A build from before with a release of its own: the architectures whose dmg and zip are there.
  const release = { name: 'Dreamshift desktop 0.5.0 (build 198)', body: '', assets: [...macFiles('arm64'), ...macFiles('x64')].map((name) => ({ name })) };
  assert.deepEqual(parseInfo('desktop-v0.5.198', { message: '', release }).macArchs, ['arm64', 'x64']);
});

test('holderOf finds a release that already has a build\'s Intel files (the beta of a stable), never desktop-edge', () => {
  const x64 = macFiles('x64').map((name) => ({ name }));
  const releases = [
    { tag_name: 'desktop-edge', body: '<!-- desktop: desktop-v0.6.400 -->', assets: x64 },
    { tag_name: 'v0.6.3-beta.1', body: 'Notes\n\n<!-- desktop: desktop-v0.6.399 -->\n', assets: x64 },
    { tag_name: 'v0.6.3-beta.2', body: 'Notes\n\n<!-- desktop: desktop-v0.6.400 -->\n', assets: [{ name: 'Taskdesk-x64.dmg' }] },
    { tag_name: 'v0.6.3-beta.3', body: 'Notes\n\n<!-- desktop: desktop-v0.6.400 -->\n', assets: x64 },
  ];
  assert.equal(holderOf(releases, 'desktop-v0.6.400', 'x64'), 'v0.6.3-beta.3');
  assert.equal(holderOf(releases, 'desktop-v0.6.399', 'x64'), 'v0.6.3-beta.1');
  assert.equal(holderOf(releases, 'desktop-v0.6.401', 'x64'), null);
  assert.equal(holderOf(releases.slice(0, 3), 'desktop-v0.6.400', 'x64'), null, 'only edge and a release without the zip');
  // The build's own bridge release (desktop-v<version>, until LEGACY_UNTIL) counts too.
  assert.equal(holderOf([{ tag_name: 'desktop-v0.6.402', body: '<!-- bridge -->', assets: x64 }], 'desktop-v0.6.402', 'x64'), 'desktop-v0.6.402');
  assert.equal(holderOf([{ tag_name: 'v0.6.3', draft: true, body: '<!-- desktop: desktop-v0.6.402 -->', assets: x64 }], 'desktop-v0.6.402', 'x64'), null);
  assert.equal(holderOf(null, 'desktop-v0.6.402', 'x64'), null);
});

test('withBuildLine sets the one build line the apps read (electron/updater.cjs pointerTag)', () => {
  const once = withBuildLine('Notes of the beta.\n', 'desktop-v0.5.200');
  assert.equal(once, 'Notes of the beta.\n\n<!-- desktop: desktop-v0.5.200 -->\n');
  const twice = withBuildLine(once, 'desktop-v0.5.201');
  assert.equal(twice.match(/<!-- desktop:/g).length, 1);
  assert.equal(updater.pointerTag({ body: twice }), 'desktop-v0.5.201');
  assert.deepEqual(updater.buildOf({ tag_name: 'v0.5.0-beta.2', prerelease: true, body: twice }), { version: '0.5.201', tag: 'desktop-v0.5.201' });
});

test('feedsFor makes each Mac zip a feed that points into the release it goes to', () => {
  const date = new Date('2026-12-13T12:00:00Z');
  const feeds = feedsFor(['Taskdesk-darwin-arm64.zip', 'Taskdesk-darwin-x64.zip', 'TaskdeskSetup.exe'], { base: 'https://github.com/o/r/releases/download/v0.5.0-beta.2/', version: '0.5.200', date });
  assert.deepEqual(Object.keys(feeds), ['RELEASES-darwin-arm64.json', 'RELEASES-darwin-x64.json']);
  const arm = JSON.parse(feeds['RELEASES-darwin-arm64.json']);
  assert.equal(arm.currentRelease, '0.5.200');
  assert.equal(arm.releases[0].updateTo.url, 'https://github.com/o/r/releases/download/v0.5.0-beta.2/Taskdesk-darwin-arm64.zip');
  assert.deepEqual(Object.keys(feedsFor(['Taskdesk-darwin-universal.zip'], { base: 'b', version: '1.0.0' })), ['RELEASES.json']);
  assert.deepEqual(feedsFor(['TaskdeskSetup.exe'], { base: 'b', version: '1.0.0' }), {});
});

test('uploadOrder: big files first, then the checksums and RELEASES, the macOS feeds last', () => {
  const order = uploadOrder(['RELEASES-darwin-arm64.json', 'RELEASES', 'SHA256SUMS', 'taskdesk-0.5.200-full.nupkg', 'TaskdeskSetup.exe', 'SHA256SUMS.asc', 'Taskdesk-darwin-arm64.zip']);
  assert.deepEqual(order, ['Taskdesk-darwin-arm64.zip', 'TaskdeskSetup.exe', 'taskdesk-0.5.200-full.nupkg', 'SHA256SUMS', 'SHA256SUMS.asc', 'RELEASES', 'RELEASES-darwin-arm64.json']);
  // The big files go up together, everything after them one by one in that order.
  assert.deepEqual(uploadBatches(order), [['Taskdesk-darwin-arm64.zip', 'TaskdeskSetup.exe', 'taskdesk-0.5.200-full.nupkg'], ['SHA256SUMS'], ['SHA256SUMS.asc'], ['RELEASES'], ['RELEASES-darwin-arm64.json']]);
  assert.deepEqual(uploadBatches(['SHA256SUMS']), [['SHA256SUMS']]);
});

test('pool runs at most n at a time, runs everything, and rejects with the first error', async () => {
  let now = 0;
  let most = 0;
  const done = [];
  await pool([1, 2, 3, 4, 5, 6, 7], 3, async (i) => {
    most = Math.max(most, ++now);
    // Finish in a mixed order without a fixed wait: a few turns of the event loop each.
    for (let t = 0; t <= i % 3; t++) await new Promise((r) => setImmediate(r));
    done.push(i);
    now--;
  });
  assert.equal(most, 3);
  assert.deepEqual(done.sort(), [1, 2, 3, 4, 5, 6, 7]);
  await assert.rejects(pool([1, 2, 3], 2, async (i) => { if (i === 2) throw new Error('upload 2 failed'); }), /upload 2 failed/);
  await pool([], 4, async () => assert.fail('nothing to run'));
});

test('missing names what a build lacks', () => {
  const all = [...WINDOWS, ...LINUX, ...MAC, 'SHA256SUMS', 'taskdesk-0.5.200-full.nupkg'];
  assert.deepEqual(missing(all, { mac: true }), []);
  assert.deepEqual(missing(all.filter((f) => !MAC.includes(f)), { mac: false }), []);
  assert.deepEqual(missing(all.filter((f) => f !== 'Taskdesk-x64.dmg'), { mac: true }), ['Taskdesk-x64.dmg']);
  assert.deepEqual(missing(all.filter((f) => !/nupkg/.test(f)), { mac: false }), ['taskdesk-<version>-full.nupkg']);
  // An edge build has the Apple silicon app only: its Intel files are not missing, its arm64 ones are.
  const edge = all.filter((f) => !macFiles('x64').includes(f));
  assert.deepEqual(missing(edge, { mac: true, macArchs: ['arm64'] }), []);
  assert.deepEqual(missing(edge, { mac: true }), macFiles('x64'));
  assert.deepEqual(missing(edge.filter((f) => f !== 'Taskdesk-darwin-arm64.zip'), { mac: true, macArchs: ['arm64'] }), ['Taskdesk-darwin-arm64.zip']);
});

test('the bridge for apps from before stays at least three months, the same date in the app and here', () => {
  assert.equal(LEGACY_UNTIL, updater.LEGACY_UNTIL);
  assert.ok(LEGACY_UNTIL >= '2027-03-13');
});

test('stale: a rolling release keeps only the new build, and the logins helper zips', async () => {
  const { stale } = await import('./desktop-files.mjs');
  const have = ['Taskdesk-darwin-arm64.zip', 'RELEASES-darwin-arm64.json', 'TaskdeskSetup.exe', 'taskdesk-0.5.199-full.nupkg', 'taskdesk-0.5.200-full.nupkg', 'TaskdeskLogins-abc-darwin-arm64.zip', 'RELEASES.json'];
  const now = new Set(['TaskdeskSetup.exe', 'taskdesk-0.5.200-full.nupkg', 'SHA256SUMS']);
  assert.deepEqual(stale(have, now), ['Taskdesk-darwin-arm64.zip', 'RELEASES-darwin-arm64.json', 'taskdesk-0.5.199-full.nupkg', 'RELEASES.json']);
});

test('the downloads also come under the name Dreamshift, next to the old names (#5182)', () => {
  // Every installer a person downloads has a Dreamshift name; update-only files (zips, RELEASES, feeds) keep theirs.
  for (const old of Object.keys(DOWNLOAD_NAMES)) assert.ok([...WINDOWS, ...LINUX, ...MAC].includes(old), `${old} is a file of the build`);
  for (const name of Object.values(DOWNLOAD_NAMES)) assert.match(name, /^(Dreamshift|dreamshift)[-_A-Za-z0-9.]+$/);
  for (const keep of ['Taskdesk-win32-x64.zip', 'RELEASES', 'Taskdesk-darwin-arm64.zip', 'Taskdesk-darwin-x64.zip']) assert.equal(DOWNLOAD_NAMES[keep], undefined, `${keep} is for updates only`);
  assert.deepEqual(downloadNames(['TaskdeskSetup.exe', 'RELEASES', 'Taskdesk-arm64.dmg']), ['DreamshiftSetup.exe', 'Dreamshift-arm64.dmg']);
  assert.deepEqual(downloadNames(LINUX), ['Dreamshift-x86_64.AppImage', 'Dreamshift-aarch64.AppImage', 'dreamshift_amd64.deb', 'dreamshift_arm64.deb', 'dreamshift-x86_64.rpm', 'dreamshift-aarch64.rpm']);
  // A build without its macOS files gets no Dreamshift dmg either.
  assert.ok(!downloadNames([...WINDOWS, ...LINUX]).some((n) => n.endsWith('.dmg')));
});

test('addDownloadNames links each download under its new name and keeps the old one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-dl-names-'));
  try {
    fs.writeFileSync(path.join(dir, 'TaskdeskSetup.exe'), 'exe');
    fs.writeFileSync(path.join(dir, 'Taskdesk-x86_64.AppImage'), 'appimage');
    fs.writeFileSync(path.join(dir, 'RELEASES'), 'r');
    fs.writeFileSync(path.join(dir, 'DreamshiftSetup.exe'), 'stale copy of an older build');
    assert.deepEqual(addDownloadNames(dir), ['DreamshiftSetup.exe', 'Dreamshift-x86_64.AppImage']);
    assert.equal(fs.readFileSync(path.join(dir, 'DreamshiftSetup.exe'), 'utf8'), 'exe', 'an older copy is replaced');
    assert.equal(fs.readFileSync(path.join(dir, 'Dreamshift-x86_64.AppImage'), 'utf8'), 'appimage');
    assert.equal(fs.readFileSync(path.join(dir, 'TaskdeskSetup.exe'), 'utf8'), 'exe', 'the old name stays');
    assert.deepEqual(addDownloadNames(dir), ['DreamshiftSetup.exe', 'Dreamshift-x86_64.AppImage'], 'a second run is the same');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the channel workflow puts the Dreamshift names on the fixed download links', () => {
  const wf = fs.readFileSync(new URL('../.github/workflows/desktop-channel.yml', import.meta.url), 'utf8');
  assert.equal((wf.match(/desktop-files\.mjs names --dir \./g) || []).length, 2, 'desktop-beta and desktop both get them');
});

test('the package repositories run on stable also when the Intel build was skipped', () => {
  const wf = fs.readFileSync(new URL('../.github/workflows/desktop-channel.yml', import.meta.url), 'utf8');
  // Every job after point: a skipped intel-build skips them unless they say !cancelled() (or always()) themselves.
  const jobs = wf.split(/\n  (?=[a-z][a-z-]*:\n)/).slice(1);
  for (const job of jobs) {
    const needsPoint = /\n    needs: (point|\[[^\]]*\bpoint\b[^\]]*\])\n/.test(job);
    if (!needsPoint) continue;
    assert.match(job, /\n    if: \$\{\{ (!cancelled\(\)|always\(\)) && needs\.point\.result == 'success'/, `${job.split(':')[0]} needs a guard against the skipped Intel build`);
  }
});
