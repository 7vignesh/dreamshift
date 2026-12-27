import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLocalHost, localPacFunction } from './localhosts.ts';

const LOCAL = ['localhost', 'app.localhost', 'LOCALHOST', '127.0.0.1', '127.255.255.255', '10.1.2.3', '192.168.1.1', '100.64.0.11', '100.127.255.255', '172.16.0.0', '172.17.0.2', '172.31.255.255', 'printer.local', '[::1]', '::1']; // private-scan: allow range boundaries
const NOT = ['example.com', 'mylocalhost.com', '8.8.8.8', '100.63.1.1', '100.128.0.1', '172.15.255.255', '172.32.0.0', '10.example.com', '192.169.0.1', '10.1.2', '10.1.2.3.4', '010.1.2.3', '10.1.2.256', '[2001:db8::1]', '']; // private-scan: allow range boundaries

test('isLocalHost: loopback, private ranges, 100.64.0.0/10, localhost and .local, nothing else', () => {
  for (const h of LOCAL) assert.equal(isLocalHost(h), true, h);
  for (const h of NOT) assert.equal(isLocalHost(h), false, h);
});

test('the PAC function says the same as isLocalHost for every host', () => {
  const isLocal = new Function('dnsDomainIs', `${localPacFunction()}; return isLocal;`)((h: string, d: string) => h.endsWith(d)) as (h: string) => boolean;
  for (const h of [...LOCAL, ...NOT]) assert.equal(isLocal(h), isLocalHost(h), h);
});
