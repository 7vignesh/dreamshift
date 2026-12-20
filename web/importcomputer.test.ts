import { test } from "node:test";
import assert from "node:assert/strict";
import { firstTicks, partBadge, partKeys, retryTicks, tourButton } from "./importcomputer.ts";
import type { ImportPart } from "./api.ts";

const part = (id: ImportPart["id"], importable: boolean, tick: boolean): ImportPart => ({ id, title: id, detail: "", importable, tick });

test("the password export starts unticked, also when the scan ticks it", () => {
  const parts = [part("connectors", true, true), part("memory", true, false), part("github", false, false), part("passwords", true, true)];
  assert.deepEqual([...firstTicks(parts)], ["connectors"]);
});

test("keys 1–9 go to the parts with a tick box, in list order", () => {
  const parts = [part("claude", false, false), part("connectors", true, true), part("memory", true, true), part("passwords", true, false)];
  assert.deepEqual(partKeys(parts), { connectors: "1", memory: "2", passwords: "3" });
});

test("the tour has one primary button", () => {
  assert.deepEqual(tourButton({ ticked: 3, busy: false, results: null }), { label: "Import and continue", keys: "⌘↵", action: "import" });
  assert.deepEqual(tourButton({ ticked: 0, busy: false, results: null }), { label: "Continue", keys: "↵", action: "next" });
  assert.equal(tourButton({ ticked: 3, busy: true, results: null }).action, "wait");
  assert.deepEqual(tourButton({ ticked: 3, busy: false, results: [{ id: "memory", state: "done", detail: "" }] }), { label: "Continue", keys: "↵", action: "next" });
  assert.deepEqual(tourButton({ ticked: 0, busy: false, unread: true, results: null }), { label: "Read my computer", keys: "↵", action: "scan" });
  assert.deepEqual(tourButton({ ticked: 0, busy: true, reading: true, results: null }), { label: "Reading…", keys: "", action: "wait" });
});

test("a failed read offers Try again, never Continue as if nothing was there", () => {
  assert.deepEqual(tourButton({ ticked: 0, busy: false, failed: true, results: null }), { label: "Try again", keys: "↵", action: "scan" });
  assert.deepEqual(tourButton({ ticked: 0, busy: false, unread: true, failed: false, results: null }).action, "scan");
});

test("nothing found and not available are told apart", () => {
  assert.equal(partBadge({ ...part("claudeMd", false, false), none: true }), "none");
  assert.equal(partBadge({ ...part("connectors", false, false), why: "Could not read Claude’s settings on your computer: scan again" }), "unavailable");
  assert.equal(partBadge({ ...part("connectors", false, false), none: true, why: "x" }), "unavailable");
});

test("after an import only the failed parts can go again; what is in stays unticked", () => {
  assert.deepEqual([...retryTicks([{ id: "connectors", state: "done", detail: "" }, { id: "memory", state: "failed", detail: "" }, { id: "git", state: "skipped", detail: "" }])], ["memory"]);
  assert.equal(retryTicks([{ id: "connectors", state: "done", detail: "" }, { id: "memory", state: "done", detail: "" }]).size, 0);
});
