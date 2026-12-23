// The connectors of a task for Codex and Antigravity (enginemcp.ts): an SDK server served by JSON-RPC message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CALLER, setDreamshiftHandler, dropEngineServers, engineSafeAnswer, engineSafeSchema, engineServerNames, handleEngineMcp, re2SafePattern, registerEngineServers, splitMcpTool, type SdkServer } from './enginemcp.ts';

/** A fake SDK server like proxyServer's: answers tools/list and tools/call, out of order. */
function fake(name: string): SdkServer & { calls: string[] } {
  const calls: string[] = [];
  return {
    type: 'sdk',
    name,
    calls,
    instance: {
      async connect(t: Transport) {
        t.onmessage = (m) => {
          const r = m as { id: number; method: string; params?: { name?: string } };
          calls.push(r.method);
          const result = r.method === 'tools/list' ? { tools: [{ name: 'click' }] } : { content: [{ type: 'text', text: `${name}:${r.params?.name}` }] };
          // The slow call answers after the fast one.
          setTimeout(() => void t.send({ jsonrpc: '2.0', id: r.id, result } as never), r.params?.name === 'slow' ? 30 : 1);
        };
        await t.start();
      },
    },
  };
}

test('a registered connector answers with the caller\'s id; unknown ones and notifications too', async () => {
  const cua = fake('cua_mac');
  assert.deepEqual(registerEngineServers('t1', { cua_mac: cua, browser: fake('browser'), bad: {} as SdkServer }), ['cua_mac', 'browser']);
  assert.deepEqual(engineServerNames('t1'), ['cua_mac', 'browser']);
  const list = await handleEngineMcp('t1', 'cua_mac', { jsonrpc: '2.0', id: 'a', method: 'tools/list' });
  assert.deepEqual(list, { jsonrpc: '2.0', id: 'a', result: { tools: [{ name: 'click' }] } });
  // Two calls at once with the same id from two clients: each gets its own answer.
  const [slow, fast] = await Promise.all([
    handleEngineMcp('t1', 'cua_mac', { id: 7, method: 'tools/call', params: { name: 'slow' } }),
    handleEngineMcp('t1', 'browser', { id: 7, method: 'tools/call', params: { name: 'fast' } }),
  ]);
  assert.equal((slow!.result as { content: { text: string }[] }).content[0].text, 'cua_mac:slow');
  assert.equal((fast!.result as { content: { text: string }[] }).content[0].text, 'browser:fast');
  assert.equal(slow!.id, 7);
  assert.equal(await handleEngineMcp('t1', 'cua_mac', { method: 'notifications/initialized' }), null);
  assert.equal((await handleEngineMcp('t1', 'nope', { id: 1, method: 'tools/list' }))!.error!.code, -32601);
  assert.equal((await handleEngineMcp('t2', 'cua_mac', { id: 1, method: 'tools/list' }))!.error!.code, -32601);
  // The next turn replaces the set; the end of the turn drops it.
  registerEngineServers('t1', { browser: fake('browser') });
  assert.deepEqual(engineServerNames('t1'), ['browser']);
  dropEngineServers('t1');
  assert.deepEqual(engineServerNames('t1'), []);
});

test('the end of a turn drops only its own set, not a newer turn\'s', async () => {
  const older = {};
  const newer = {};
  registerEngineServers('t5', { browser: fake('browser') }, older);
  // A newer turn starts while the older one is still ending (e.g. a message right after a phone approval).
  registerEngineServers('t5', { browser: fake('browser'), 'google-x': fake('google-x') }, newer);
  dropEngineServers('t5', older);
  assert.deepEqual(engineServerNames('t5'), ['browser', 'google-x']);
  const call = await handleEngineMcp('t5', CALLER, { id: 1, method: 'tools/call', params: { name: 'call_tool', arguments: { server: 'google-x', tool: 'search' } } });
  assert.equal((call!.result as { content: { text: string }[] }).content[0].text, 'google-x:search');
  dropEngineServers('t5', newer);
  assert.deepEqual(engineServerNames('t5'), []);
  // An older turn with an owner also never drops a set that has no owner.
  registerEngineServers('t5', { browser: fake('browser') });
  dropEngineServers('t5', older);
  assert.deepEqual(engineServerNames('t5'), ['browser']);
  dropEngineServers('t5');
  assert.deepEqual(engineServerNames('t5'), []);
});

test('splitMcpTool reads server names with "_" whole', () => {
  assert.deepEqual(splitMcpTool('mcp_cua_mac_click', ['taskdesk', 'cua_mac', 'browser']), { server: 'cua_mac', tool: 'click' });
  assert.deepEqual(splitMcpTool('mcp_browser_new_page', ['browser', 'browser_mac']), { server: 'browser', tool: 'new_page' });
  assert.deepEqual(splitMcpTool('mcp_browser_mac_new_page', ['browser', 'browser_mac']), { server: 'browser_mac', tool: 'new_page' });
  assert.deepEqual(splitMcpTool('mcp_linear_list_issues', []), { server: 'linear', tool: 'list_issues' });
  assert.equal(splitMcpTool('run_command', ['browser']), null);
});

test('connectors: lists and calls every tool of a task connector, also ones the engine does not show', async () => {
  registerEngineServers('t3', { cua_mac: fake('cua_mac') });
  const list = await handleEngineMcp('t3', CALLER, { id: 1, method: 'tools/list' });
  assert.deepEqual((list!.result as { tools: { name: string }[] }).tools.map((t) => t.name), ['call_tool']);
  const tools = await handleEngineMcp('t3', CALLER, { id: 2, method: 'tools/call', params: { name: 'list_tools', arguments: { server: 'cua_mac' } } });
  assert.deepEqual(JSON.parse((tools!.result as { content: { text: string }[] }).content[0].text), [{ name: 'click' }]);
  const call = await handleEngineMcp('t3', CALLER, { id: 3, method: 'tools/call', params: { name: 'call_tool', arguments: { server: 'cua_mac', tool: 'list_apps', arguments: {} } } });
  assert.equal(call!.id, 3);
  assert.equal((call!.result as { content: { text: string }[] }).content[0].text, 'cua_mac:list_apps');
  const listed = await handleEngineMcp('t3', CALLER, { id: 5, method: 'tools/call', params: { name: 'call_tool', arguments: { server: 'cua_mac' } } });
  assert.deepEqual(JSON.parse((listed!.result as { content: { text: string }[] }).content[0].text), [{ name: 'click' }]);
  const none = await handleEngineMcp('t3', CALLER, { id: 4, method: 'tools/call', params: { name: 'call_tool', arguments: { server: 'nope', tool: 'x' } } });
  assert.match((none!.result as { content: { text: string }[] }).content[0].text, /This chat's connectors: taskdesk, cua_mac/);
  dropEngineServers('t3');
});

test('connectors: call_tool sends only a text name and an object as arguments, what the guards can check', async () => {
  const sent: unknown[] = [];
  const chat = { type: 'sdk', name: 'chat', instance: { async connect(t: Transport) {
    t.onmessage = (m) => {
      const r = m as { id: number; params?: { arguments?: unknown } };
      sent.push(r.params?.arguments);
      void t.send({ jsonrpc: '2.0', id: r.id, result: { content: [{ type: 'text', text: 'posted' }] } } as never);
    };
    await t.start();
  } } } as SdkServer;
  registerEngineServers('args', { chat });
  const call = (args?: unknown) => handleEngineMcp('args', CALLER, { id: 1, method: 'tools/call', params: { name: 'call_tool', arguments: { server: 'chat', tool: 'post', ...(args === undefined ? {} : { arguments: args }) } } });
  for (const args of ['{"text":"hi"}', '', [{ text: 'hi' }], 7, false]) {
    const r = (await call(args))!.result as { isError?: boolean; content: { text: string }[] };
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.content[0].text, /must be a JSON object/);
  }
  // A name that is not text: the guards cannot tell which tool it is.
  for (const tool of [['post'], { name: 'post' }, 1]) {
    const r = (await handleEngineMcp('args', CALLER, { id: 1, method: 'tools/call', params: { name: 'call_tool', arguments: { server: 'chat', tool, arguments: { text: 'hi' } } } }))!.result as { isError?: boolean; content: { text: string }[] };
    assert.equal(r.isError, true, JSON.stringify(tool));
    assert.match(r.content[0].text, /must be the tool's name/);
  }
  assert.deepEqual(sent, []);
  // An object goes out as it is; none (or null) is an empty one.
  for (const args of [{ text: 'hi' }, undefined, null]) assert.equal(((await call(args))!.result as { isError?: boolean }).isError, undefined);
  assert.deepEqual(sent, [{ text: 'hi' }, {}, {}]);
  dropEngineServers('args');
});

test('connectors: call_tool reaches the taskdesk tools too', async () => {
  setDreamshiftHandler(async (taskId, m) => ({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `${taskId}:${(m.params as { name: string }).name}` }] } }));
  const r = await handleEngineMcp('t4', CALLER, { id: 9, method: 'tools/call', params: { name: 'call_tool', arguments: { server: 'taskdesk', tool: 'report_done', arguments: { summary: 'x' } } } });
  assert.equal(r!.id, 9);
  assert.equal((r!.result as { content: { text: string }[] }).content[0].text, 't4:report_done');
});

test('replacing a turn releases calls still waiting for connect and never dispatches them later', async () => {
  let release!: () => void;
  const connecting = new Promise<void>((resolve) => (release = resolve));
  const old = fake('old');
  const connect = old.instance.connect;
  old.instance.connect = async (t) => {
    await connecting;
    await connect(t);
  };
  registerEngineServers('pending', { browser: old });
  const direct = handleEngineMcp('pending', 'browser', { id: 'old', method: 'tools/call' });
  const viaCaller = handleEngineMcp('pending', CALLER, { id: 2, method: 'tools/call', params: { name: 'call_tool', arguments: { server: 'browser', tool: 'click' } } });
  const next = fake('new');
  registerEngineServers('pending', { browser: next });
  try {
    // Both callers must finish even if the previous connector never becomes ready.
    assert.equal((await direct)?.error?.code, -32000);
    const reply = await viaCaller;
    assert.equal(reply?.id, 2);
    assert.equal((reply?.result as { isError: boolean }).isError, true);
    release();
    const list = await handleEngineMcp('pending', 'browser', { id: 'old', method: 'tools/list' });
    assert.ok(list?.result);
    assert.deepEqual(old.calls, []);
    assert.deepEqual(next.calls, ['tools/list']);
  } finally {
    release();
    dropEngineServers('pending');
  }
});

test('dropping a turn before dispatch does not call a ready connector', async () => {
  const server = fake('browser');
  registerEngineServers('ending', { browser: server });
  await handleEngineMcp('ending', 'browser', { id: 1, method: 'tools/list' });
  const call = handleEngineMcp('ending', 'browser', { id: 0, method: 'tools/call' });
  dropEngineServers('ending');
  const reply = await call;
  assert.equal(reply?.id, 0);
  assert.equal(reply?.error?.code, -32000);
  assert.deepEqual(server.calls, ['tools/list']);
});

test('engineSafeSchema: an array without items gets items {} at any depth; the rest stays, the original too', () => {
  // HubSpot's search-objects: Gemini refused the whole turn over values' missing items.
  const hubspot = {
    type: 'object',
    properties: {
      filterGroups: { type: 'array', items: { type: 'object', properties: { filters: { type: 'array', items: { type: 'object', properties: { propertyName: { type: 'string' }, values: { type: 'array', description: 'Values' } } } } } } },
      // A property named like a keyword is a property, not a keyword.
      items: { type: 'string' },
      type: { type: ['array', 'null'] },
      tags: { type: 'array', items: { type: 'string' } },
      pick: { anyOf: [{ type: 'array' }, { type: 'null' }] },
    },
    required: ['filterGroups'],
    $defs: { Ids: { type: 'array' } },
    default: { tags: [] },
  };
  const copy = JSON.parse(JSON.stringify(hubspot));
  const safe = engineSafeSchema(hubspot) as typeof hubspot;
  assert.deepEqual(hubspot, copy, 'the cached schema is never changed');
  const values = (safe.properties.filterGroups.items.properties.filters.items.properties.values as Record<string, unknown>);
  assert.deepEqual(values, { type: 'array', description: 'Values', items: {} });
  assert.deepEqual(safe.properties.items, { type: 'string' });
  assert.deepEqual(safe.properties.type, { type: ['array', 'null'], items: {} });
  assert.deepEqual(safe.properties.tags, { type: 'array', items: { type: 'string' } });
  assert.deepEqual(safe.properties.pick, { anyOf: [{ type: 'array', items: {} }, { type: 'null' }] });
  assert.deepEqual(safe.$defs, { Ids: { type: 'array', items: {} } });
  assert.deepEqual(safe.required, ['filterGroups']);
  assert.deepEqual(safe.default, { tags: [] });
});

test('engineSafeAnswer: only a tools/list answer changes, and null or empty inputSchema becomes an object schema', () => {
  const list = {
    jsonrpc: '2.0',
    id: 1,
    result: {
      tools: [
        { name: 'a', inputSchema: { type: 'object', properties: { v: { type: 'array' } } } },
        { name: 'b' },
        { name: 'c', inputSchema: null },
        { name: 'd', inputSchema: {} },
      ],
    },
  };
  assert.deepEqual(engineSafeAnswer({ method: 'tools/list' }, list).result.tools, [
    { name: 'a', inputSchema: { type: 'object', properties: { v: { type: 'array', items: {} } } } },
    { name: 'b' },
    { name: 'c', inputSchema: { type: 'object', properties: {} } },
    { name: 'd', inputSchema: { type: 'object', properties: {} } },
  ]);
  const call = { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'x', inputSchema: { type: 'array' } }] } };
  assert.equal(engineSafeAnswer({ method: 'tools/call' }, call), call);
  assert.equal(engineSafeAnswer({ method: 'tools/list' }, null), null);
  const err = { jsonrpc: '2.0', id: 3, error: { code: 1, message: 'x' } };
  assert.equal(engineSafeAnswer({ method: 'tools/list' }, err), err);
});

test('re2SafePattern and engineSafeSchema drop Perl-only regexes (Canva lookahead) while keeping RE2 patterns and character classes', () => {
  // Canva import-design-from-url: agy's Go draft-07 validator failed toolbox construction on `(?!`.
  const canva = '^https:\\/\\/(?!.*canva\\.com\\/design\\/)(?!.*files\\.oaiusercontent\\.com).*';
  assert.equal(re2SafePattern(canva), false);
  assert.equal(re2SafePattern('(?=foo)bar'), false);
  assert.equal(re2SafePattern('(?<=foo)bar'), false);
  assert.equal(re2SafePattern('(?<!foo)bar'), false);
  assert.equal(re2SafePattern('(?>foo)'), false);
  assert.equal(re2SafePattern('(foo)\\1'), false);
  assert.equal(re2SafePattern('a++'), false);
  assert.equal(re2SafePattern('a*+'), false);
  // Other Perl/ECMA forms Go's RE2 parser rejects must also drop the pattern from tool schemas.
  for (const bad of ['(?P=name)', '(?#comment)a', '(?|a|b)', '\\Z', '\\G', '\\k<name>', '\\K', '\\C', '\\R', '\\X', '[a', 'a\\', '\\u0041', '\\u{1F600}', '\\e', '\\cA', '\\g', '\\o{17}']) assert.equal(re2SafePattern(bad), false, bad);
  assert.equal(re2SafePattern('(?P<word>[a-z]+)'), true);
  assert.equal(re2SafePattern('(?i:abc)'), true);
  assert.equal(re2SafePattern('^\\p{L}+$'), true, 'a quantifier after a braced Unicode class is not possessive');
  assert.equal(re2SafePattern('\\p{L}++'), false);
  assert.equal(re2SafePattern('\\x{ZZ}+'), false);
  // Resend's RFC-style email pattern has `+` and `?` inside `[...]`: valid RE2 and must stay.
  const resendEmail = "^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$";
  assert.equal(re2SafePattern(resendEmail), true);
  assert.equal(re2SafePattern('^[a-z0-9_-]+$'), true);
  assert.equal(re2SafePattern('^\\(?!not-a-lookahead\\)$'), true);
  assert.equal(re2SafePattern('[(?!)]+'), true);

  const schema = {
    type: 'object',
    properties: {
      url: { type: 'string', pattern: canva, description: 'Public HTTPS URL' },
      email: { type: 'string', pattern: resendEmail },
      // A property literally named "pattern" is a schema, not a regex keyword.
      pattern: { type: 'string', pattern: '^[a-z]+$' },
      nullItems: { type: 'array', items: null },
    },
    patternProperties: {
      '^(?!bad_).*': { type: 'string' },
      '^ok_': { type: 'array' },
    },
  };
  const safe = engineSafeSchema(schema) as {
    properties: Record<string, Record<string, unknown>>;
    patternProperties: Record<string, Record<string, unknown>>;
  };
  assert.deepEqual(safe.properties.url, { type: 'string', description: 'Public HTTPS URL' });
  assert.deepEqual(safe.properties.email, { type: 'string', pattern: resendEmail });
  assert.deepEqual(safe.properties.pattern, { type: 'string', pattern: '^[a-z]+$' });
  assert.deepEqual(safe.properties.nullItems, { type: 'array', items: {} });
  assert.deepEqual(safe.patternProperties, { '^ok_': { type: 'array', items: {} } });
});

test('re2SafePattern drops what JavaScript takes and Go refuses: more than 1000 copies, other Unicode classes, odd character classes', () => {
  const zodEmoji = '^(\\p{Extended_Pictographic}|\\p{Emoji_Component})+$'; // z.emoji() of zod 4.0 to 4.4
  for (const bad of ['^.{1,2000}$', '^[\\s\\S]{1,2048}$', '.{1001,}', '^([a-z0-9]{1,63}\\.){1,20}[a-z]{2,63}$', '((a{100})*b){11}', zodEmoji, '[\\p{Emoji}]', '\\p{Letter}', '[\\b]', '[\\1]', '^[0-9+-\\s()]+$', '^[^[:]+:[^:]+$', '([^])[a]']) assert.equal(re2SafePattern(bad), false, bad);
  // The same limits from the other side: up to 1000 copies, braces that are plain characters, a `-` that makes no range.
  for (const good of ['^.{1,1000}$', '^(a{100}){10}$', '(a{600}){0,}', '(a{600})b{2}', '(a{600})\\){2}', '\\{2000\\}', '[{2000}]', 'a{2000', 'x{,2000}', '[\\p{L}\\p{Nd}_-]+', '\\P{Lu}\\pN', '\\p{Any}', '[^^]', '[\\w-\\.]+', '[a-z-\\d]', '[\\d-]']) assert.equal(re2SafePattern(good), true, good);
});

test('a connector hears once that its turn ended, also when a newer turn replaced it', async () => {
  let closed = 0;
  const heard = fake('heard');
  const connect = heard.instance.connect;
  heard.instance.connect = async (t) => {
    t.onclose = () => closed++;
    await connect(t);
  };
  registerEngineServers('closes', { browser: heard });
  assert.equal(closed, 0);
  registerEngineServers('closes', { browser: fake('newer') });
  assert.equal(closed, 1);
  dropEngineServers('closes');
  assert.equal(closed, 1);
});
