import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkboxPoint, cloudflareCookies, findTurnstileFrame, isChallengeTitle, isCloudflareCookie, solveInHeaded } from './cfsolve.ts';

test('the check page is known by its title', () => {
  assert.equal(isChallengeTitle('Just a moment...'), true);
  assert.equal(isChallengeTitle(' just a moment... '), true);
  assert.equal(isChallengeTitle('Sign in or create an account | Claude.ai'), false);
  assert.equal(isChallengeTitle('Attention Required! | Cloudflare'), false);
});

test('only Cloudflare bot cookies of the site are copied', () => {
  for (const n of ['cf_clearance', '__cf_bm', '_cfuvid', 'cf_chl_rc_ni']) assert.equal(isCloudflareCookie(n), true, n);
  for (const n of ['sessionKey', 'anthropic-device-id', 'cfx']) assert.equal(isCloudflareCookie(n), false, n);
  const all = [
    { name: 'cf_clearance', value: 'a', domain: '.claude.ai', path: '/', expires: 2e9, httpOnly: true, secure: true, sameSite: 'None', partitionKey: { topLevelSite: 'https://claude.ai', hasCrossSiteAncestor: false } },
    { name: 'sessionKey', value: 'secret', domain: '.claude.ai', path: '/' },
    { name: 'cf_clearance', value: 'b', domain: '.example.com', path: '/' },
    { name: '__cf_bm', value: 'c', domain: 'claude.ai', session: true, expires: -1 },
  ];
  const out = cloudflareCookies(all, 'claude.ai');
  assert.deepEqual(out.map((c) => c.name), ['cf_clearance', '__cf_bm']);
  assert.deepEqual(out[0].partitionKey, { topLevelSite: 'https://claude.ai', hasCrossSiteAncestor: false });
  assert.equal('expires' in out[1], false);
});

test('the Turnstile frame is found through shadow roots and contentDocument', () => {
  const tree = { nodeName: '#document', children: [{ nodeName: 'DIV', attributes: [], shadowRoots: [{ nodeName: '#document-fragment', children: [{ nodeName: 'IFRAME', backendNodeId: 42, attributes: ['src', 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x'] }] }] }] };
  assert.equal(findTurnstileFrame(tree), 42);
  const nested = { nodeName: '#document', children: [{ nodeName: 'IFRAME', attributes: ['src', 'https://example.com/frame'], contentDocument: { nodeName: '#document', children: [{ nodeName: 'IFRAME', backendNodeId: 77, attributes: ['src', 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/y'] }] } }] };
  assert.equal(findTurnstileFrame(nested), 77);
  assert.equal(findTurnstileFrame({ nodeName: 'IFRAME', backendNodeId: 1, attributes: ['src', 'https://example.com/'] }), null);
});

test('the click lands on the checkbox at the left of the widget', () => {
  assert.deepEqual(checkboxPoint([192, 304, 492, 304, 492, 369, 192, 369]), { x: 220, y: 336.5 });
});

test('solveInHeaded handles helper Chrome spawn errors without an uncaught exception', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-xvfb-'));
  const xvfb = path.join(binDir, 'Xvfb');
  fs.writeFileSync(xvfb, '#!/bin/sh\nprintf "99\\n" >&3\nsleep 5\n', { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}:${prevPath ?? ''}`;
  try {
    await assert.rejects(
      () => solveInHeaded('https://example.com/', { bin: path.join(binDir, 'no-such-chrome'), profile: binDir, userAgent: '', sandbox: false, env: {} }),
      /the helper browser did not start/,
    );
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
