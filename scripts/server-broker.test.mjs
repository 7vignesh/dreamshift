// Server Security's broker (scripts/server/broker.mjs): the checks root makes before it changes anything. Pure parts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, emergencyFor, parseRequest } from './server/broker.mjs';
import { normalize } from './server/securitysettings.mjs';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const KEV_HOST = { id: 'aaaaaaaaaaaaaaaa', kind: 'host', pkg: 'openssh-server', kev: ['CVE-2026-1'], exposed: true, why: 'listens on 2200/tcp (sshd), open to the internet', fixed: ['2'] };
const KEV_IMAGE = { id: 'bbbbbbbbbbbbbbbb', kind: 'image', image: 'web:1', images: ['web:1'], pkg: 'libssl3', kev: ['CVE-2026-2'], exposed: true, why: 'container web publishes a port on a public address', fixed: ['3'] };
const PLAIN = { id: 'cccccccccccccccc', kind: 'image', image: 'db:1', images: ['db:1'], pkg: 'perl', kev: [], exposed: false, why: '', fixed: [] };
const UNREACHABLE_KEV = { ...KEV_IMAGE, id: 'dddddddddddddddd', image: 'db:1', exposed: false };

function ctx(over = {}) {
  return {
    now: NOW,
    trustPerson: true,
    settings: normalize({ mode: 'full' }, NOW),
    scan: {
      at: NOW - HOUR,
      ok: true,
      findings: [KEV_HOST, KEV_IMAGE, PLAIN, UNREACHABLE_KEV],
      ports: [
        { proto: 'tcp', port: 2200, exposure: 'open' },
        { proto: 'tcp', port: 22, exposure: 'open' },
        { proto: 'tcp', port: 6379, exposure: 'private' },
      ],
    },
    updates: { at: NOW - HOUR, on: true, now: [{ pkg: 'vim', to: '2' }], waiting: [{ pkg: 'openssh-server', to: '2', until: NOW + 2 * 24 * HOUR }, { pkg: 'gh', to: '9', until: NOW + HOUR }] },
    installed: { vim: '1', 'openssh-server': '1', gh: '8' },
    containers: [{ owner: 'root', name: 'web', image: 'web:1' }, { owner: 'td-alice', name: 'db', image: 'db:1' }],
    uids: { 'td-alice': '1001' },
    rebootRequired: false,
    ignores: [],
    ...over,
  };
}
const req = (action, args = {}, by = 'bot') => ({ id: 'abcdefgh', action, args, by, reason: 'because' });

test('parseRequest: id from the file name, known actions only, a reason, by bot or person', () => {
  assert.equal(typeof parseRequest('{"id":"abcdefgh","action":"rescan","by":"bot","reason":"look"}', '/x/abcdefgh.json'), 'object');
  assert.match(parseRequest('{"id":"other123","action":"rescan","by":"bot","reason":"look"}', '/x/abcdefgh.json'), /id/);
  assert.match(parseRequest('{"id":"abcdefgh","action":"rm -rf","by":"bot","reason":"x y z"}', '/x/abcdefgh.json'), /unknown action/);
  assert.match(parseRequest('{"id":"abcdefgh","action":"rescan","by":"root","reason":"x y z"}', '/x/abcdefgh.json'), /by must/);
  assert.match(parseRequest('{"id":"abcdefgh","action":"rescan","by":"bot"}', '/x/abcdefgh.json'), /reason/);
  assert.match(parseRequest('nope', '/x/abcdefgh.json'), /JSON/);
});

test('off, basic and paused: what each allows', () => {
  assert.match(decide(req('rescan'), ctx({ settings: normalize({ mode: 'off' }, NOW) })).message, /off/);
  assert.match(decide(req('restart-service'), ctx({ settings: normalize({ mode: 'basic' }, NOW) })).message, /bot is off/);
  assert.equal(decide(req('rescan', {}, 'person'), ctx({ settings: normalize({ mode: 'basic' }, NOW) })).ok, true);
  const paused = ctx({ settings: normalize({ mode: 'full', pausedUntil: NOW + HOUR }, NOW) });
  assert.equal(decide(req('rescan'), paused).ok, true);
  assert.match(decide(req('upgrade', { pkg: 'vim' }), paused).message, /paused/);
});

test('upgrade: ready updates go; waiting ones only for a KEV finding root itself sees as reachable', () => {
  const ok = decide(req('upgrade', { pkg: 'vim' }), ctx());
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.run[0].slice(-1), ['vim=2']);
  assert.ok(!ok.run[0].some((x) => /PreferencesParts/.test(x)), 'pins stay');
  const wait = decide(req('upgrade', { pkg: 'gh' }), ctx());
  assert.equal(wait.ok, false);
  assert.match(wait.message, /safety delay/);
  const em = decide(req('upgrade', { pkg: 'openssh-server' }), ctx());
  assert.equal(em.ok, true);
  assert.deepEqual(em.emergency.cves, ['CVE-2026-1']);
  assert.deepEqual(em.run[0].slice(-1), ['openssh-server=2']);
  assert.ok(!em.run[0].some((arg) => arg.includes('PreferencesParts')));
  // Emergency off, an old scan, or not installed / not offered / a bad name: refused.
  assert.equal(decide(req('upgrade', { pkg: 'openssh-server' }), ctx({ settings: normalize({ mode: 'full', emergency: false }, NOW) })).ok, false);
  assert.equal(decide(req('upgrade', { pkg: 'openssh-server' }), ctx({ scan: { ...ctx().scan, at: NOW - 5 * HOUR } })).ok, false);
  assert.match(decide(req('upgrade', { pkg: 'curl' }), ctx({ installed: { curl: '1' } })).message, /no update/);
  assert.match(decide(req('upgrade', { pkg: 'nope' }), ctx()).message, /not installed/);
  assert.match(decide(req('upgrade', { pkg: 'vim; reboot' }), ctx()).message, /package name/);
  assert.match(decide(req('upgrade', { pkg: 'vim' }), ctx({ updates: { ...ctx().updates, at: NOW - 5 * HOUR } })).message, /fresh/);
});

test('restart-service: only Dreamshift’s own units', () => {
  assert.equal(decide(req('restart-service', { unit: 'taskdesk-gateway@td-alice.service' }), ctx()).ok, true);  // private-scan: allow systemd unit name, not an address
  assert.equal(decide(req('restart-service', { unit: 'taskdesk.service' }), ctx()).ok, true);
  for (const unit of ['ssh.service', 'taskdesk-gateway@root.service', 'taskdesk.service; reboot', 'ufw.service']) assert.equal(decide(req('restart-service', { unit }), ctx()).ok, false, unit);  // private-scan: allow systemd unit names, not addresses
});

test('ignore: only findings of the last scan, never KEV, with a reason; 30 days', () => {
  const ok = decide(req('ignore', { id: PLAIN.id, reason: 'perl in a dev database image, nothing reaches it' }), ctx());
  assert.equal(ok.ok, true);
  assert.equal(ok.ignore.until, NOW + 30 * 24 * HOUR);
  assert.match(decide(req('ignore', { id: UNREACHABLE_KEV.id, reason: 'nothing reaches it at all' }), ctx()).message, /never ignored/);
  assert.match(decide(req('ignore', { id: PLAIN.id, reason: 'meh' }), ctx()).message, /why/);
  assert.match(decide(req('ignore', { id: 'zzzz', reason: 'long enough reason' }), ctx()).message, /no such finding/);
});

test('ports: never SSH or the Dreamshift network; the bot only behind a reachable KEV finding; opening again is the person’s', () => {
  assert.match(decide(req('close-port', { proto: 'tcp', port: 22 }, 'person'), ctx()).message, /never closed/);
  const em = decide(req('close-port', { proto: 'tcp', port: 2200 }), ctx());
  assert.equal(em.ok, true);
  assert.deepEqual(em.run[0], ['ufw', 'insert', '1', 'deny', '2200/tcp']);
  assert.deepEqual(em.undo, { action: 'open-port', args: { proto: 'tcp', port: 2200 } });
  assert.match(decide(req('close-port', { proto: 'tcp', port: 6379 }, 'person'), ctx()).message, /not open/);
  const noKev = ctx({ scan: { ...ctx().scan, findings: [PLAIN] } });
  assert.equal(decide(req('close-port', { proto: 'tcp', port: 2200 }), noKev).ok, false);
  assert.equal(decide(req('close-port', { proto: 'tcp', port: 2200 }, 'person'), noKev).ok, true);
  assert.match(decide(req('open-port', { proto: 'tcp', port: 2200 }), ctx()).message, /person/);
  assert.equal(decide(req('open-port', { proto: 'tcp', port: 2200 }, 'person'), ctx()).ok, true);
});

test('containers: the bot stops one only for a reachable KEV image; never starts one', () => {
  const em = decide(req('stop-container', { name: 'web', owner: 'root' }), ctx());
  assert.equal(em.ok, true);
  assert.deepEqual(em.run[0], ['docker', 'stop', 'web']);
  assert.match(decide(req('stop-container', { name: 'db', owner: 'td-alice' }), ctx()).message, /known exploited/, 'KEV but not reachable');
  const p = decide(req('stop-container', { name: 'db', owner: 'td-alice' }, 'person'), ctx());
  assert.deepEqual(p.run[0], ['runuser', '-u', 'td-alice', '--', 'env', 'DOCKER_HOST=unix:///run/user/1001/docker.sock', 'docker', 'stop', 'db']);
  assert.equal(decide(req('start-container', { name: 'web', owner: 'root' }), ctx()).ok, false);
  assert.equal(decide(req('stop-container', { name: 'web;x', owner: 'root' }), ctx()).ok, false);
});

test('reboot: the person any time it is pending; the bot only for a known exploited kernel', () => {
  assert.match(decide(req('reboot', {}, 'person'), ctx()).message, /no reboot/);
  assert.equal(decide(req('reboot', {}, 'person'), ctx({ rebootRequired: true })).ok, true);
  assert.equal(decide(req('reboot'), ctx({ rebootRequired: true })).ok, false);
  const kernel = { id: 'k', kind: 'kernel', pkg: 'linux-image-x', kev: ['CVE-2026-9'], exposed: true, why: '', fixed: ['6.8.0-157-generic'] };
  const r = decide(req('reboot'), ctx({ rebootRequired: true, scan: { ...ctx().scan, findings: [kernel] } }));
  assert.equal(r.ok, true);
  assert.match(r.run[0].join(' '), /on-active=600/);
});

test('emergencyFor needs KEV and reachable, a fresh scan and emergency on', () => {
  assert.equal(emergencyFor(ctx(), (f) => f.id === UNREACHABLE_KEV.id), null);
  assert.equal(emergencyFor(ctx(), (f) => f.id === KEV_IMAGE.id)?.id, KEV_IMAGE.id);
  assert.equal(emergencyFor(ctx({ scan: null }), () => true), null);
  assert.equal(emergencyFor(ctx({ scan: { ...ctx().scan, ok: false } }), () => true), null);
  assert.equal(emergencyFor(ctx({ scan: { ...ctx().scan, at: NOW + 1 } }), () => true), null);
});

test('a shared service user cannot use the person policy', () => {
  const shared = ctx({ trustPerson: false, rebootRequired: true });
  assert.equal(decide(req('reboot', {}, 'person'), shared).ok, false);
  assert.equal(decide(req('open-port', { proto: 'tcp', port: 2200 }, 'person'), shared).ok, false);
  assert.equal(decide(req('stop-container', { name: 'db', owner: 'td-alice' }, 'person'), shared).ok, false);
  assert.equal(decide(req('rescan', {}, 'person'), shared).ok, true);
});
