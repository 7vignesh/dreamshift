import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUpstream } from '../deploy/proxy-forward.mjs';

test('parseUpstream keeps the default port that URL drops', () => {
  assert.deepEqual(parseUpstream('http://user:pass@proxy.example:80'), { host: 'proxy.example', port: 80, auth: 'user:pass' });
  assert.deepEqual(parseUpstream('https://proxy.example:443'), { host: 'proxy.example', port: 443, auth: '' });
});
