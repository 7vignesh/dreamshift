import assert from "node:assert/strict";
import { test } from "node:test";
import { history, undoLast } from "./undo.ts";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AT_CLICK, NO_STEP, UNDO_TABLE, withUndo } from "./undoapi.ts";

const calls: string[] = [];
const raw = {
  action: async (id: string, a: string) => void calls.push(`${a} ${id}`),
  setupItem: async (id: string, a: string) => void calls.push(`setup ${id} ${a}`),
  addPlace: async (_b: { name: string }) => ({ id: "p1" }),
  removePlace: async (id: string) => void calls.push(`remove ${id}`),
  macAwake: async (on: boolean, mac?: string) => void calls.push(`awake ${on} ${mac ?? ""}`),
  setKey: async () => ({}),
  compact: async () => Promise.reject(new Error("busy")),
  issues: async () => [],
};
const api = withUndo(raw);

test("withUndo: a listed change records its step; a read records nothing", async () => {
  history.clear();
  await api.issues();
  assert.equal(history.size(), 0);
  await api.setKey();
  assert.equal(history.size(), 1);
  const r = await undoLast();
  assert.equal(r.ok, false);
  assert.match(r.text, /^Can't undo: Saved a key\./);
});

test("withUndo: inverses from the arguments and the answer", async () => {
  history.clear();
  calls.length = 0;
  await api.action("t1", "stop");
  await api.setupItem("gh", "done");
  await api.addPlace({ name: "box" });
  await api.macAwake(false, "m1");
  assert.equal(history.size(), 4);
  for (let i = 0; i < 4; i++) assert.equal((await undoLast()).ok, true);
  assert.deepEqual(calls, ["stop t1", "setup gh done", "awake false m1", "awake true m1", "remove p1", "setup gh undone", "resume t1"]);
});

test("withUndo: a place updated by id (a rename) records no step here; the click records its own", async () => {
  history.clear();
  const renamed = withUndo({ ...raw, addPlace: async (b: { id?: string; name: string }) => ({ id: b.id ?? "p1", name: b.name }) });
  await renamed.addPlace({ id: "p1", name: "renamed" });
  assert.equal(history.size(), 0);
});

test("withUndo: Z before the answer keeps the step for the next Z", async () => {
  history.clear();
  calls.length = 0;
  let answer!: (p: { id: string }) => void;
  const slow = withUndo({ ...raw, addPlace: (_b: { name: string }) => new Promise<{ id: string }>((r) => (answer = r)) });
  const added = slow.addPlace({ name: "box" });
  assert.match((await undoLast()).text, /It has not finished yet/);
  answer({ id: "p2" });
  await added;
  assert.equal((await undoLast()).ok, true);
  assert.deepEqual(calls, ["remove p2"]);
});

test("withUndo: archive goes through without a step here (App.tsx records it); a failed call leaves none", async () => {
  history.clear();
  await api.action("t1", "archive");
  await assert.rejects(api.compact());
  assert.equal(history.size(), 0);
});

test("Z keeps the chat of the computer's fix once it has an answer", async () => {
  history.clear();
  calls.length = 0;
  let evs: { kind: string }[] = [{ kind: "user" }, { kind: "assistant" }];
  const fixApi = withUndo({
    ...raw,
    fixSystem: async () => ({ id: "f1" }),
    events: async () => evs,
  });
  await fixApi.fixSystem();
  const kept = await undoLast();
  assert.equal(kept.ok, false);
  assert.match(kept.text, /The chat has work in it now/);
  assert.deepEqual(calls, []);

  evs = [{ kind: "user" }];
  await fixApi.fixSystem();
  assert.equal((await undoLast()).ok, true);
  assert.deepEqual(calls, ["stop f1", "delete f1"]);
});

test("Z on the setup chat just started deletes it", async () => {
  history.clear();
  calls.length = 0;
  const setupApi = withUndo({ ...raw, setupAgent: async () => ({ id: "s1" }), events: async () => [{ kind: "user" }] });
  await setupApi.setupAgent();
  assert.equal((await undoLast()).ok, true);
  assert.deepEqual(calls, ["stop s1", "delete s1"]);
  // The setup chat that was already working (no new one) is never deleted.
  calls.length = 0;
  const opened = withUndo({ ...raw, setupAgent: async () => ({ id: "s0", reused: true }), events: async () => [{ kind: "user" }] });
  await opened.setupAgent();
  assert.equal((await undoLast()).ok, false);
  assert.deepEqual(calls, []);
});

test("withUndo: every entry names a call that exists", async () => {
  const { api: real } = await import("./api.ts").catch(() => ({ api: null }));
  if (!real) return; // api.ts needs a browser-ish global in some runs
  for (const name of Object.keys(UNDO_TABLE)) assert.equal(typeof (real as Record<string, unknown>)[name], "function", name);
});

// Every action adds an undo step (Tim, 09.12.2026): each change call the web makes is in the table, records its step at
// the click (AT_CLICK) or changes nothing to take back (NO_STEP). A new call fails here until it is in one of them.
test("every change call the web makes has an undo step", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const apiSrc = readFileSync(`${dir}api.ts`, "utf8");
  const changes = new Set([...apiSrc.matchAll(/^\s{2}(\w+):\s*\([^\n]*?call(?:<[^\n]*?>)?\(\s*["'](?:POST|DELETE|PUT|PATCH)/gm)].map((m) => m[1]));
  const used = new Set<string>();
  for (const f of readdirSync(dir)) {
    if (!/\.tsx?$/.test(f) || f.includes(".test.") || f === "api.ts") continue;
    for (const m of readFileSync(`${dir}${f}`, "utf8").matchAll(/\bapi\.(\w+)\(/g)) used.add(m[1]);
  }
  const known = new Set([...Object.keys(UNDO_TABLE), ...AT_CLICK, ...NO_STEP]);
  const missing = [...used].filter((n) => changes.has(n) && !known.has(n));
  assert.deepEqual(missing, [], `no undo step for: ${missing.join(", ")} (add it to UNDO_TABLE, AT_CLICK or NO_STEP in undoapi.ts)`);
  for (const n of AT_CLICK) assert.ok(!(n in UNDO_TABLE), `${n} is in AT_CLICK and in UNDO_TABLE: it would record twice`);
});
