// An ACP agent (provider kind `acp`, here Kiro) on the person's own computer (the "my computer" place, macplace.ts):
// the agent starts there through the channel (macagent.ts ↔ macchannel.ts, as in placementflow.test.ts), in the
// folder there, and its Dreamshift tools go through that computer's service and the channel back to the server
// (/servermcp/, macagent.ts serverMcp, macchannel.ts `mcp`), which checks the task's owner and token.
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { until } from "./testuntil.ts";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

mock.method(os, 'hostname', () => 'anns-mac');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-acp-computer-"));
const data = path.join(dir, "data");
const log = path.join(dir, "log");
for (const d of [
  path.join(data, "events"),
  log,
  path.join(dir, ".local", "bin"),
])
  fs.mkdirSync(d, { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = "server";
process.env.TASKDESK_MOBILE = "0";
process.env.TASKDESK_ACCOUNT_USAGE = "off";
process.env.TASKDESK_PEOPLE_HOME = path.join(dir, "homes");
process.env.TASKDESK_MAC_FAILOVER = "0";
process.env.SHELL = "/bin/sh";
process.env.PATH = `${path.join(dir, ".local", "bin")}:${path.dirname(process.execPath)}:${process.env.PATH}`;
fs.writeFileSync(
  path.join(data, "people.json"),
  JSON.stringify({
    people: [
      {
        id: "ann",
        name: "Ann",
        logins: ["ann@example.com"],
        linuxUser: "td-ann",
        admin: true,
        git: { name: "ann", email: "ann@example.com" },
        gateway: { port: 7400 },
        accountOrder: [],
        allowAgentWake: "no",
      },
    ],
  }),
);
fs.writeFileSync(
  path.join(data, "providers.json"),
  JSON.stringify([
    { id: "kiro", kind: "acp", agent: "kiro", name: "Kiro", models: [""] },
    { id: "antigravity", kind: "antigravity", name: "Google Antigravity", models: [""] },
  ]),
);

// The computer's own service (index.ts /servermcp/): passes the agent's MCP message over the channel. Its port goes
// into the hello (TASKDESK_PORT on that computer).
const agent = await import("./macagent.ts");
const local = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const [task, conn] = (req.url ?? "").slice("/servermcp/".length).split("/");
    const r = await agent.serverMcp(
      task,
      decodeURIComponent(conn ?? ""),
      String(req.headers["x-taskdesk-token"]),
      JSON.parse(body),
    );
    if (!r || typeof r.error === "string")
      return res.writeHead(403).end(JSON.stringify(r));
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(r.body));
  });
});
await new Promise<void>((r) => local.listen(0, "127.0.0.1", () => r()));
process.env.TASKDESK_PORT = String((local.address() as { port: number }).port);

// Kiro on the computer: on session/new it starts the taskdesk bridge and lists its tools; the answer says how many.
fs.writeFileSync(
  path.join(dir, ".local", "bin", "kiro-cli"),
  `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const L = ${JSON.stringify(log)};
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let tools = -1;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') {
    fs.appendFileSync(L + '/sessions', JSON.stringify(m.params) + '\\n');
    const s = m.params.mcpServers.find((x) => x.name === 'taskdesk');
    const env = { ...process.env, ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) };
    const b = spawn(s.command, s.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
    b.stdout.once('data', (d) => {
      const r = JSON.parse(String(d));
      tools = r.result ? r.result.tools.length : -2;
      b.stdin.end();
      out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'computer-1' } });
    });
    b.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\\n');
  } else if (m.method === 'session/prompt') {
    const text = (m.params.prompt || []).map((p) => p.text || '').join('');
    const answer = text.includes('Reply with the JSON object only') ? '{"action":"escalate","reason":"done"}' : 'Ran on the computer with ' + tools + ' tools.';
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'computer-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } } });
    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  } else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} });
});
`,
  { mode: 0o755 },
);

const sock = path.join(dir, "serve.sock");
process.env.TASKDESK_MAC_CHANNEL_URL = `ws+unix://${sock}:`;
const mc = await import("./macchannel.ts");
await import("./macplace.ts");
const store = await import("./store.ts");
const runner = await import("./runner.ts");
const { asPerson } = await import("./settings.ts");
const { issuedMcpToken } = await import("./authz.ts");

// The server's answer to the agent's tool calls (index.ts dispatchMcp), noting what reached it.
const calls: { task: string; connector: string; body: unknown }[] = [];
(await import("./mcpdispatch.ts")).setMcpDispatch(
  async (task, connector, body) => {
    calls.push({ task, connector, body });
    return {
      jsonrpc: "2.0",
      id: (body as { id: number }).id,
      result: { tools: [{ name: "ask_user" }, { name: "report_done" }] },
    };
  },
);

mc.setWhois(async () => ({
  node: { id: "nMac", name: "anns-mac" },
  os: "macOS",
  login: "ann@taskdesk.invalid",
}));
const { markSocketConn } = await import("./routes/router.ts");
const server = http.createServer((_q, r) => r.end());
server.on("connection", markSocketConn);
server.on("upgrade", (req, socket, head) => {
  req.headers["x-forwarded-for"] = "100.64.0.201";
  void mc.handleMacUpgrade(req, socket, head, {
    person: "ann",
    actor: { kind: "person", person: "ann" },
  });
});
await new Promise<void>((r) => server.listen(sock, r));
after(() => {
  agent.stopMacAgent();
  server.close();
  local.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const cwd = path.join(dir, "homes", "td-ann", "repo");
fs.mkdirSync(cwd, { recursive: true });

test("pair the computer", async () => {
  agent.startMacAgent();
  await until(
    "pending",
    () => agent.macAgentStatus().state === "waiting-for-ok",
  );
  mc.answerPairing("ann", true);
  await until(
    "connected with spawn",
    () =>
      mc.macCanSpawn("ann") &&
      mc.macStatus("ann").info?.caps.includes("mcp-relay"),
  );
  assert.equal(
    mc.macStatus("ann").info?.port,
    Number(process.env.TASKDESK_PORT),
  );
});

test("an ACP agent on the computer runs there, with its Dreamshift tools through the channel (owner and token checked)", async () => {
  const t = store.createTask({
    prompt: "fix it",
    cwd,
    model: "",
    provider: "kiro",
    place: "my-mac",
    owner: "ann",
    createdBy: { kind: "person", person: "ann" },
  } as Parameters<typeof store.createTask>[0]);
  await asPerson("ann", () =>
    runner.send(t.id, "hello", "continue", "person", undefined, {
      person: "ann",
    }),
  );
  const texts = () =>
    store
      .getEvents(t.id)
      .map((e) => [e.kind, "text" in e ? String(e.text).slice(0, 200) : ""]);
  await until(
    "the turn ended",
    () =>
      !store.getTask(t.id)?.busy &&
      store
        .getEvents(t.id)
        .some(
          (e) =>
            e.kind === "assistant" && e.text.includes("Ran on the computer"),
        ),
    20_000,
    { detail: () => JSON.stringify(texts()) },
  );
  assert.ok(
    store
      .getEvents(t.id)
      .some((e) => e.kind === "assistant" && e.text.includes("with 2 tools")),
    JSON.stringify(texts()),
  );
  const sess = JSON.parse(
    fs.readFileSync(path.join(log, "sessions"), "utf8").trim().split("\n")[0],
  ) as {
    cwd: string;
    mcpServers: { name: string; command: string; args: string[]; env: { name: string; value: string }[] }[];
  };
  // The folder on the computer: the same path below its home (macCwd).
  assert.equal(sess.cwd, path.join(dir, "repo"));
  const tk = sess.mcpServers.find((s) => s.name === "taskdesk")!;
  assert.equal(tk.command, process.execPath);
  assert.equal(
    tk.args[2],
    `http://127.0.0.1:${process.env.TASKDESK_PORT}/servermcp/${t.id}`,
  );
  assert.equal(calls[0]?.task, t.id);
  assert.equal(issuedMcpToken(t.id), undefined, "computer turns use a per-turn token, not the task token");
  const turn1Token = tk.env.find((e) => e.name === "TASKDESK_MCP_TOKEN")?.value ?? "";
  assert.ok(turn1Token.length >= 40);
});

for (const state of ['missing', 'signed out']) {
  test(`Antigravity ${state} on the computer is a setup error, not a usage limit`, async () => {
    const bin = path.join(dir, '.local', 'bin', 'agy');
    fs.writeFileSync(bin, state === 'missing' ? '#!/bin/sh\necho "agy: not found" >&2\nexit 127\n' : `#!${process.execPath}
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } }) + '\\n');
});
`, { mode: 0o755 });
    // The computer's last check (agentready.ts) found agy installed and signed in; it broke after: the runtime error is
    // the last resort.
    const info = mc.macStatus('ann').info!;
    info.agents = { ...info.agents, agy: { cli: true, signedIn: true } };
    try {
      const t = store.createTask({ prompt: 'fix it', cwd, model: '', provider: 'antigravity', place: 'my-mac', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as Parameters<typeof store.createTask>[0]);
      await asPerson('ann', () => runner.send(t.id, 'hello', 'continue', 'person', undefined, { person: 'ann' }));
      await until('the setup failure settled', () => !store.getTask(t.id)?.busy && store.getEvents(t.id).some((e) => e.kind === 'error' || e.kind === 'status'), 10_000);
      const current = store.getTask(t.id)!;
      assert.equal(current.pending, 'error', JSON.stringify(store.getEvents(t.id)));
      assert.equal(current.place, 'my-mac', 'never move unpushed work silently');
      assert.equal(current.providerRetryAt?.antigravity, undefined);
      assert.equal(runner.providerLimitedUntil('ann', 'antigravity'), null);
      const error = store.getEvents(t.id).find((e) => e.kind === 'error');
      assert.ok(error && error.kind === 'error');
      assert.match(error.text, state === 'missing' ? /not installed.*anns-mac/ : /not signed in.*anns-mac/);
      assert.match(error.text, /Run this chat on/);
    } finally {
      fs.unlinkSync(bin);
    }
  });
}

test("the channel refuses a wrong token and another person's task", async () => {
  const t = store.createTask({
    prompt: "x",
    cwd,
    model: "",
    provider: "kiro",
    owner: "ann",
    createdBy: { kind: "person", person: "ann" },
  } as Parameters<typeof store.createTask>[0]);
  const before = calls.length;
  const wrong = await agent.serverMcp(t.id, "", "not-the-token", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  assert.match(String(wrong?.error), /Forbidden/);
  const other = store.createTask({
    prompt: "y",
    cwd,
    model: "",
    provider: "kiro",
    owner: "bob",
    createdBy: { kind: "person", person: "bob" },
  } as Parameters<typeof store.createTask>[0]);
  const { mcpTokenFor } = await import("./authz.ts");
  const notMine = await agent.serverMcp(other.id, "", mcpTokenFor(other.id), {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  assert.match(String(notMine?.error), /Forbidden/);
  assert.equal(calls.length, before);
});

test('after the turn, neither the leaked turn token nor the task token reaches the tools through the computer, even during another turn', async () => {
  const t = store.listTasks().find((x) => x.place === 'my-mac' && x.provider === 'kiro')!;
  assert.equal(store.getTask(t.id)?.busy, false);
  const sess = JSON.parse(fs.readFileSync(path.join(log, 'sessions'), 'utf8').trim().split('\n')[0]) as {
    mcpServers: { name: string; env: { name: string; value: string }[] }[];
  };
  const leaked = sess.mcpServers.find((s) => s.name === 'taskdesk')!.env.find((e) => e.name === 'TASKDESK_MCP_TOKEN')!.value;
  const { mcpTokenFor, openTurnMcpToken } = await import('./authz.ts');
  const before = calls.length;
  const r1 = await agent.serverMcp(t.id, '', leaked, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.match(String(r1?.error), /Forbidden/);
  const r2 = await agent.serverMcp(t.id, '', mcpTokenFor(t.id), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.match(String(r2?.error), /Forbidden/);
  // Even while a new turn is running on the computer, turn 1's leaked token and the task token stay forbidden.
  store.updateTask(t.id, { busy: true });
  const turn2 = openTurnMcpToken(t.id);
  try {
    const r3 = await agent.serverMcp(t.id, '', leaked, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.match(String(r3?.error), /Forbidden/);
    const r4 = await agent.serverMcp(t.id, '', mcpTokenFor(t.id), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.match(String(r4?.error), /Forbidden/);
    assert.equal(calls.length, before);
    const ok = await agent.serverMcp(t.id, '', turn2.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(ok?.error, undefined);
    assert.equal(calls.length, before + 1);
  } finally {
    turn2.close();
    store.updateTask(t.id, { busy: false });
  }
});

test("an agent's own key and settings reach it on the computer, never what decides which programs run", () => {
  for (const k of ['GEMINI_API_KEY', 'KIRO_API_KEY', 'GOOSE_MODE', 'QWEN_CODE_SKIP_UPDATE_CHECK_ONCE', 'MUSE_EXPERIMENTAL_ACP']) assert.equal(agent.agentEnvOk(k), true, k);
  for (const k of ['PATH', 'HOME', 'SHELL', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'CLAUDE_CONFIG_DIR', 'TASKDESK_DATA', 'lower_case']) assert.equal(agent.agentEnvOk(k), false, k);
});
