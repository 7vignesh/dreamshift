const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, paneUrl, KINDS, statusFor, wantsFnHelper, denyPermissions } = require('./permissions.cjs');

test('each permission has its own System Settings pane', () => {
  for (const k of KINDS) assert.match(paneUrl(k), /^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_/);
  assert.equal(paneUrl('camera'), null);
});

test('the state: a plain yes or no, Input Monitoring unknown until the fn helper says', () => {
  assert.deepEqual(describe({ accessibility: true, microphone: 'granted', helper: 'ready' }), { accessibility: true, microphone: true, inputMonitoring: true });
  assert.deepEqual(describe({ accessibility: false, microphone: 'not-determined', helper: 'noperm' }), { accessibility: false, microphone: false, inputMonitoring: false });
  assert.equal(describe({ accessibility: true, microphone: 'denied', helper: 'starting' }).inputMonitoring, null);
  assert.equal(describe({ accessibility: true, microphone: 'denied', helper: 'missing' }).inputMonitoring, null);
});

test('Windows answers its microphone switch, so a "blocked" line can clear once it is on again (#1348)', () => {
  assert.deepEqual(statusFor('win32', () => ({ microphone: 'granted' })), { microphone: true });
  assert.deepEqual(statusFor('win32', () => ({ microphone: 'denied' })), { microphone: false });
  assert.deepEqual(statusFor('darwin', () => ({ accessibility: true, microphone: 'granted', helper: 'ready' })), { accessibility: true, microphone: true, inputMonitoring: true });
  let read = false;
  assert.equal(statusFor('linux', () => { read = true; return { microphone: 'granted' }; }), null);
  assert.equal(read, false, 'Linux reads nothing: it has no such switch');
});

test('the fn helper runs only on a Mac while voice input is on (#1426)', () => {
  assert.equal(wantsFnHelper({ platform: 'darwin' }), true);
  assert.equal(wantsFnHelper({ platform: 'darwin', voiceOff: true }), false, 'voice input off: no helper, no permission checks');
  assert.equal(wantsFnHelper({ platform: 'darwin', quitting: true }), false);
  assert.equal(wantsFnHelper({ platform: 'win32' }), false);
  assert.equal(wantsFnHelper({ platform: 'linux' }), false);
});

// AXIsProcessTrusted() alone puts the app into System Settings › Accessibility (off, no prompt), so the fn helper may
// call it only inside the functions that run while the person dictates (paste, focus), never when it starts (#1426).
test('the fn helper checks Accessibility only while the person dictates, never at its start', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'native', 'fnkey.swift'), 'utf8');
  const lines = src.split('\n');
  let depth = 0;
  let fn = null;
  const outside = [];
  const inside = new Set();
  for (const line of lines) {
    const code = line.replace(/\/\/.*$/, '').replace(/"(?:[^"\\]|\\.)*"/g, (m) => m.replace(/[{}]/g, ''));
    const head = depth === 0 ? /^\s*func\s+(\w+)/.exec(code) : null;
    if (head) fn = head[1];
    if (/AXIsProcessTrusted/.test(code)) {
      if (depth === 0 || !fn) outside.push(line.trim());
      else inside.add(fn);
    }
    for (const ch of code) depth += ch === '{' ? 1 : ch === '}' ? -1 : 0;
    if (depth === 0) fn = null;
  }
  assert.deepEqual(outside, [], 'no Accessibility check in the code that runs at start');
  assert.deepEqual([...inside].sort(), ['focusKind', 'paste']);
});

test('outside pages get only full screen and clipboard writing; the share window uses the same rule', () => {
  let req;
  let chk;
  let dev;
  denyPermissions({
    setPermissionRequestHandler: (f) => (req = f),
    setPermissionCheckHandler: (f) => (chk = f),
    setDevicePermissionHandler: (f) => (dev = f),
  });
  for (const p of ['media', 'geolocation', 'notifications', 'clipboard-read', 'mediaKeySystem']) {
    let got;
    req(null, p, (v) => (got = v));
    assert.equal(got, false, p);
    assert.equal(chk(null, p), false, p);
  }
  let ok;
  req(null, 'fullscreen', (v) => (ok = v));
  assert.equal(ok, true);
  assert.equal(chk(null, 'clipboard-sanitized-write'), true);
  assert.equal(dev(), false);
  const main = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  const share = main.slice(main.indexOf('function openShareWindow'));
  assert.match(share.slice(0, share.indexOf('new BrowserWindow')), /perms\.denyPermissions\(session\.fromPartition\(partition\)\)/);
});
