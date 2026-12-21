// The web app's error reports (web/errors.ts): the message and stack sent to the service keep whole characters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportError } from './errors.ts';

test('reportError keeps a long message and stack whole at their limits', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  const g = globalThis as unknown as { location?: { pathname: string } };
  const hadLoc = 'location' in g;
  const prevLoc = g.location;
  g.location = { pathname: '/chat' };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const err = new Error(`${'m'.repeat(499)}\u{1F600}tail`);
    err.stack = `${'s'.repeat(3999)}\u{1F600}tail`;
    reportError('error', err);
    assert.equal(calls.length, 1);
    const body = JSON.parse(String(calls[0].init?.body));
    assert.equal(body.message, 'm'.repeat(499));
    assert.equal(body.stack, 's'.repeat(3999));
    assert.equal(body.where, '/chat');
  } finally {
    globalThis.fetch = realFetch;
    if (hadLoc) g.location = prevLoc;
    else delete g.location;
  }
});
