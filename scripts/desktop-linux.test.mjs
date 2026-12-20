// The .deb and .rpm of the desktop app take the name dreamshift from the old taskdesk without a step by the person
// (scripts/desktop-linux.mjs, PACKAGE): built here from a tiny stand-in app, then read back with dpkg-deb and rpm.
// The real upgrade in Ubuntu and Fedora containers is scripts/linux-repo-check.sh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as L from './desktop-linux.mjs';

const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const out = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).stdout;

function standIn() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-linuxpkg-'));
  const app = path.join(dir, 'app');
  fs.mkdirSync(path.join(app, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(app, 'taskdesk'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(app, 'chrome-sandbox'), '', { mode: 0o755 });
  const icon = path.join(dir, 'icon.png');
  fs.writeFileSync(icon, 'png');
  return { dir, app, icon };
}

test('the transitional control file only depends on dreamshift', () => {
  const c = L.transitionalControl({ version: '0.6.3', arch: 'amd64' });
  assert.match(c, /^Package: taskdesk$/m);
  assert.match(c, /^Version: 0\.6\.3$/m);
  assert.match(c, /^Depends: dreamshift \(>= 0\.6\.3\)$/m);
  assert.equal(L.PACKAGE, 'dreamshift');
  assert.equal(L.OLD_PACKAGE, 'taskdesk');
});

test('.deb: dreamshift replaces taskdesk, /opt/Dreamshift, both launchers until the date', { skip: !has('dpkg-deb') && 'no dpkg-deb' }, () => {
  const { dir, app, icon } = standIn();
  try {
    const deb = L.deb({ app, outRoot: dir, icon, version: '0.6.3', arch: 'x64', oldNames: true });
    assert.equal(path.basename(deb), 'taskdesk_amd64.deb', 'the release file keeps its name');
    const info = out('dpkg-deb', ['-f', deb]);
    assert.match(info, /^Package: dreamshift$/m);
    assert.match(info, /^Conflicts: taskdesk \(<< 0\.6\.3\)$/m);
    assert.match(info, /^Replaces: taskdesk \(<< 0\.6\.3\)$/m);
    const files = out('dpkg-deb', ['-c', deb]);
    assert.match(files, /\.\/opt\/Dreamshift\/taskdesk/);
    assert.doesNotMatch(files, /\/opt\/Taskdesk/);
    assert.match(files, /\.\/usr\/bin\/dreamshift-desktop -> \/opt\/Dreamshift\/taskdesk/);
    assert.match(files, /\.\/usr\/bin\/taskdesk-desktop -> dreamshift-desktop/);
    const ctl = path.join(dir, 'ctl');
    spawnSync('dpkg-deb', ['-e', deb, ctl]);
    assert.match(fs.readFileSync(path.join(ctl, 'postinst'), 'utf8'), /chmod 4755 \/opt\/Dreamshift\/chrome-sandbox/);

    const t = L.debTransitional({ outRoot: dir, version: '0.6.3', arch: 'x64', oldNames: true });
    assert.equal(path.basename(t), 'taskdesk-transitional_amd64.deb');
    assert.match(out('dpkg-deb', ['-f', t]), /^Depends: dreamshift \(>= 0\.6\.3\)$/m);
    assert.equal(out('dpkg-deb', ['-c', t]).trim().split('\n').length, 1, 'no files but its root');

    const late = L.deb({ app, outRoot: dir, icon, version: '0.7.0', arch: 'x64', oldNames: false });
    assert.doesNotMatch(out('dpkg-deb', ['-c', late]), /taskdesk-desktop/, 'the old launcher is gone after the date');
    assert.equal(L.debTransitional({ outRoot: dir, version: '0.7.0', arch: 'x64', oldNames: false }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('.rpm: dreamshift obsoletes and provides taskdesk', { skip: !has('rpmbuild') && 'no rpmbuild' }, () => {
  const { dir, app, icon } = standIn();
  try {
    const rpm = L.rpm({ app, outRoot: dir, icon, version: '0.6.3', arch: 'x64', oldNames: true });
    assert.equal(path.basename(rpm), 'taskdesk-x86_64.rpm');
    assert.equal(out('rpm', ['-qp', '--qf', '%{NAME}', rpm]), 'dreamshift');
    assert.match(out('rpm', ['-qp', '--obsoletes', rpm]), /^taskdesk < 0\.6\.3-1$/m);
    assert.match(out('rpm', ['-qp', '--provides', rpm]), /^taskdesk = 0\.6\.3-1$/m);
    const files = out('rpm', ['-qlp', rpm]);
    assert.match(files, /^\/opt\/Dreamshift$/m);
    assert.match(files, /^\/usr\/bin\/dreamshift-desktop$/m);
    assert.match(files, /^\/usr\/bin\/taskdesk-desktop$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
