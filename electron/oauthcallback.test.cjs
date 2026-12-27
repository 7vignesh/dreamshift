const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { listen, resultPage, stateOf } = require('./oauthcallback.cjs');

function get(port, path, host = `127.0.0.1:${port}`) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('the result page escapes the name and the error', () => {
  assert.match(resultPage('notion', true), /<title>Signed in to notion<\/title>/);
  const bad = resultPage('<x>', false, 'bad "err" & <b>');
  assert.match(bad, /<title>Sign-in to &#60;x&#62; failed<\/title>/);
  assert.doesNotMatch(bad, /<b>|<x>/);
});

test('the listener takes one answer of the sign-in, on its own host and path only, then closes', async () => {
  const handed = [];
  const done = [];
  const w = await listen({ connector: 'notion', finish: async (url) => (handed.push(url), { ok: true }), done: (r) => done.push(r) });
  try {
    // Before the server named the sign-in's state, nothing counts.
    assert.equal((await get(w.port, '/oauth/cb?code=abc&state=s1')).status, 400);
    w.expect('s1');
    // A stray answer with another state does not use the listener up.
    assert.equal((await get(w.port, '/oauth/cb?code=x&state=other')).status, 400);
    assert.equal(w.redirect, `http://127.0.0.1:${w.port}/oauth/cb`);
    assert.equal((await get(w.port, '/oauth/cb?code=c&state=s', 'evil.example.com')).status, 421);
    assert.equal((await get(w.port, '/other?code=c&state=s')).status, 404);
    assert.equal((await get(w.port, '/oauth/cb?code=c')).status, 400);
    assert.equal(handed.length, 0);
    const ok = await get(w.port, '/oauth/cb?code=abc&state=s1');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.equal(ok.headers['referrer-policy'], 'no-referrer');
    assert.match(ok.body, /Signed in to notion/);
    assert.deepEqual(handed, [`http://127.0.0.1:${w.port}/oauth/cb?code=abc&state=s1`]);
    assert.deepEqual(done, [{ name: 'notion', ok: true, error: '' }]);
    await assert.rejects(get(w.port, '/oauth/cb?code=abc&state=s1'), 'closed after one answer');
  } finally {
    w.close();
  }
});

test('a refused finish shows on the page and in the result', async () => {
  const done = [];
  const w = await listen({ connector: 'notion', finish: async () => ({ ok: false, error: 'State <expired>' }), done: (r) => done.push(r) });
  w.expect('s1');
  try {
    const r = await get(w.port, '/oauth/cb?code=abc&state=s1');
    assert.equal(r.status, 400);
    assert.match(r.body, /State &#60;expired&#62;/);
    assert.deepEqual(done, [{ name: 'notion', ok: false, error: 'State <expired>' }]);
  } finally {
    w.close();
  }
});

test('no listener for a name that is no connector', async () => {
  await assert.rejects(listen({ connector: '../x', finish: async () => ({ ok: true }) }));
});

test('the state comes from the authorize address; the last port is tried first', async () => {
  assert.equal(stateOf('https://auth.example.com/authorize?client_id=x&state=abc'), 'abc');
  assert.equal(stateOf('https://auth.example.com/authorize'), null);
  assert.equal(stateOf('nope'), null);
  const a = await listen({ connector: 'notion', finish: async () => ({ ok: true }) });
  const port = a.port;
  a.close();
  const b = await listen({ connector: 'notion', finish: async () => ({ ok: true }), port });
  try {
    assert.equal(b.port, port);
    // Taken: any free port instead.
    const c = await listen({ connector: 'notion', finish: async () => ({ ok: true }), port });
    assert.notEqual(c.port, port);
    c.close();
  } finally {
    b.close();
  }
});

test('custom loopback host=localhost and path=/callback accepts localhost and 127.0.0.1 hosts and renders custom label/text', async () => {
  const handed = [];
  const w = await listen({
    connector: 'claude',
    label: 'Claude',
    okText: 'Your Claude account is connected.',
    path: '/callback',
    host: 'localhost',
    finish: async (url) => (handed.push(url), { ok: true }),
  });
  try {
    assert.equal(w.redirect, `http://localhost:${w.port}/callback`);
    w.expect('st-1');
    assert.equal((await get(w.port, '/callback?code=c&state=st-1', 'evil.example.com')).status, 421);
    assert.equal((await get(w.port, '/oauth/cb?code=c&state=st-1', `localhost:${w.port}`)).status, 404);
    assert.equal((await get(w.port, '//[::1/', `localhost:${w.port}`)).status, 400, 'malformed URL returns 400 without crashing');
    const ok = await get(w.port, '/callback?code=abc12345&state=st-1', `localhost:${w.port}`);
    assert.equal(ok.status, 200);
    assert.match(ok.body, /Signed in to Claude/);
    assert.match(ok.body, /Your Claude account is connected/);
    assert.deepEqual(handed, [`http://localhost:${w.port}/callback?code=abc12345&state=st-1`]);
  } finally {
    w.close();
  }
  // exactPort rejects instead of silently binding another port when busy or invalid.
  await assert.rejects(listen({ connector: 'codex', path: '/auth/callback', host: 'localhost', port: 80, exactPort: true, finish: async () => ({ ok: true }) }), /Invalid loopback port/);
  const hold = await listen({ connector: 'codex', path: '/auth/callback', host: 'localhost', finish: async () => ({ ok: true }) });
  try {
    await assert.rejects(listen({ connector: 'codex', path: '/auth/callback', host: 'localhost', port: hold.port, exactPort: true, finish: async () => ({ ok: true }) }));
  } finally {
    hold.close();
  }
});

test('main.cjs: every sender check of a handler calls a function that is defined there', () => {
  const main = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  const guards = new Set([...main.matchAll(/if \(!(\w+)\(e\)\)/g)].map((m) => m[1]));
  assert.ok(guards.has('fromOurPage'));
  assert.deepEqual([...guards].filter((name) => !main.includes(`function ${name}(`)), []);
});
