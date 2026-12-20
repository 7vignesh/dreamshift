import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO_HIDE_MS, autoHideMs, ended, mb, parseMacProgress, phasePercent, serverBefore, serverFeed, updateView } from "./updateprogress.ts";

test("updateView: a Windows download shows its bytes and fills the download step", () => {
  const v = updateView({ where: "windows", phase: "downloading", received: 50 * 1024 * 1024, total: 100 * 1024 * 1024, version: "1.4.0" });
  assert.equal(v.title, "Updating this computer 1.4.0");
  assert.equal(v.detail, "50 MB of 100 MB");
  assert.equal(v.moving, false);
  assert.equal(v.tone, "busy");
  assert.deepEqual(v.steps.map((s) => s.state), ["done", "now", "todo"]);
  assert.equal(Math.round(v.percent), 50); // step 2 of 3, half done
});

test("updateView: a step without a percent moves, at a third of its share", () => {
  const v = updateView({ where: "mac", phase: "building" });
  assert.equal(v.moving, true);
  assert.equal(v.line, "Building the new version…");
  assert.deepEqual(v.steps.map((s) => s.state), ["done", "done", "now", "todo", "todo"]);
  assert.ok(v.percent > 40 && v.percent < 60);
});

test("updateView: after the Mac's restart, the kit and tools show as their own step, not as Restart", () => {
  const v = updateView({ where: "mac", phase: "finishing" });
  assert.equal(v.line, "Setting up connectors and tools…");
  assert.deepEqual(v.steps.map((s) => [s.label, s.state]), [["Download", "done"], ["Install", "done"], ["Build", "done"], ["Restart", "done"], ["Finish", "now"]]);
  assert.equal(parseMacProgress('{"phase":"finishing","at":1000}', 0)?.phase, "finishing");
  assert.equal(parseMacProgress(JSON.stringify({ phase: 'failed', message: `${'a'.repeat(299)}📅tail`, at: 3000 }), 0)?.message, 'a'.repeat(299));
});

test("updateView: the Mac's git download shows its percent", () => {
  const v = updateView({ where: "mac", phase: "downloading", percent: 40 });
  assert.equal(v.detail, "40 %");
  assert.equal(v.percent, 8); // 40 % of the first of five steps
});

test("updateView: the ends", () => {
  assert.equal(updateView({ where: "server", phase: "latest" }).line, "Dreamshift is up to date on this server");
  const failed = updateView({ where: "mac", phase: "failed", message: "Could not fetch" });
  assert.equal(failed.tone, "failed");
  assert.equal(failed.detail, "Could not fetch");
  const ready = updateView({ where: "windows", phase: "ready", version: "1.4.0" });
  assert.equal(ready.title, "Updated 1.4.0");
  assert.equal(ready.percent, 100);
  assert.ok(ended({ where: "mac", phase: "ready" }));
  assert.ok(!ended({ where: "mac", phase: "app" }));
  assert.ok(!ended(null));
});

test("phasePercent and mb", () => {
  assert.equal(phasePercent({ where: "mac", phase: "downloading", percent: 140 }), 100);
  assert.equal(phasePercent({ where: "windows", phase: "downloading", received: 1, total: 4 }), 25);
  assert.equal(phasePercent({ where: "windows", phase: "downloading" }), null);
  assert.equal(mb(1.5 * 1024 * 1024), "1.5 MB");
  assert.equal(mb(98.4 * 1024 * 1024), "98 MB");
});

test("parseMacProgress: the script's file, never trusted as is", () => {
  assert.deepEqual(parseMacProgress('{"phase":"downloading","percent":12,"at":1000}', 0), { where: "mac", phase: "downloading", percent: 12, at: 1_000_000 });
  assert.equal(parseMacProgress('{"phase":"rm -rf"}'), null);
  for (const text of ['not json', 'null', '[]', '{"phase":"constructor"}', '{"phase":["ready"]}']) {
    assert.equal(parseMacProgress(text), null, text);
  }
  assert.equal(parseMacProgress(null), null);
  // From an earlier update: left out.
  assert.equal(parseMacProgress('{"phase":"ready","at":1000}', 2_000_000), null);
  assert.equal(parseMacProgress(`{"phase":"failed","message":"${"x".repeat(500)}","at":3000}`, 0)?.message?.length, 300);
});

test("serverFeed: the server's update after an admin asked", () => {
  const asked = 1_000_000;
  assert.equal(serverFeed({ pending: true, state: "current", checkedAt: asked - 60_000 }, asked).phase, "starting");
  assert.equal(serverFeed({ state: "current", checkedAt: asked - 60_000 }, asked).phase, "starting"); // not looked yet
  assert.equal(serverFeed({ state: "waiting", message: "2 working" }, asked).phase, "waiting");
  assert.match(serverFeed({ state: "waiting", message: "long text", working: 2, waitUntil: asked + 600_000 }, asked).message!, /^2 chats working · by \d{1,2}:\d\d.* at the latest$/);
  assert.equal(serverFeed({ state: "waiting", message: "long text", working: 1 }, asked).message, "1 chat working");
  assert.equal(serverFeed({ state: "updating" }, asked).phase, "installing");
  assert.equal(serverFeed({ state: "updating" }, asked, true).phase, "restarting");
  assert.equal(serverFeed({ state: "updated", updatedAt: asked + 5000, checkedAt: asked + 5000 }, asked).phase, "ready");
  assert.equal(serverFeed({ state: "current", checkedAt: asked + 3000 }, asked).phase, "latest");
  assert.equal(serverFeed({ state: "failed", checkedAt: asked + 3000, message: "exit 1" }, asked).phase, "failed");
  assert.equal(serverFeed({ state: "failed", checkedAt: asked - 90_000 }, asked).phase, "starting"); // an old failure
});

test("serverFeed: done by the server's own clock and commit, also when this device's clock runs ahead", () => {
  // This device's clock is 60 s ahead of the server's: the server wrote "updated" after the click, by its own clock.
  const asked = 1_000_000;
  const server = asked - 60_000;
  const before = serverBefore({ running: "aaaaaaaaaaaa", state: "current", checkedAt: server - 60_000, updatedAt: server - 3_600_000, pending: true });
  const done = { running: "bbbbbbbbbbbb", state: "updated", message: "Updated aaaaaaa → bbbbbbb.", checkedAt: server + 40_000, updatedAt: server + 40_000 };
  assert.equal(serverFeed(done, asked).phase, "starting"); // the old rule: stuck, the times look older than the click
  assert.equal(serverFeed(done, asked, false, before).phase, "ready");
  // The same commit, the status written again: the updated time moved past the one before.
  assert.equal(serverFeed({ ...done, running: "aaaaaaaaaaaa" }, asked, false, before).phase, "ready");
  // Another commit runs, the next timer check already wrote "current": still done.
  assert.equal(serverFeed({ running: "bbbbbbbbbbbb", state: "current", checkedAt: server + 400_000, updatedAt: server + 40_000 }, asked, false, before).phase, "ready");
  // Nothing new: up to date once the server checked after the click, by its own clock.
  assert.equal(serverFeed({ running: "aaaaaaaaaaaa", state: "current", checkedAt: server + 5_000, updatedAt: before!.updatedAt }, asked, false, before).phase, "latest");
  // Nothing written since the click: still starting, also when this device's clock runs behind the server's.
  assert.equal(serverFeed({ running: "aaaaaaaaaaaa", state: "current", checkedAt: before!.checkedAt, updatedAt: before!.updatedAt }, asked - 120_000, false, before).phase, "starting");
  assert.equal(serverFeed({ running: "aaaaaaaaaaaa", state: "failed", checkedAt: server + 5_000 }, asked, false, before).phase, "failed");
  assert.equal(serverFeed({ running: "bbbbbbbbbbbb", state: "updating" }, asked, false, before).phase, "installing");
  // An answer without times or commit (an older server) keeps nothing: the ask's own time applies, an old state is not new.
  assert.equal(serverBefore({ state: "current", pending: true }), undefined);
  assert.equal(serverBefore(null), undefined);
  assert.equal(serverFeed({ state: "current", checkedAt: asked - 90_000 }, asked, false, serverBefore({ pending: true })).phase, "starting");
});

test("autoHideMs: the panel hides 2 s after Updated / Up to date, never while it runs, never on a failure", () => {
  assert.equal(AUTO_HIDE_MS, 2000);
  for (const where of ["mac", "windows", "server"] as const) {
    assert.equal(autoHideMs({ where, phase: "ready" }), 2000);
    assert.equal(autoHideMs({ where, phase: "latest" }), 2000);
    assert.equal(autoHideMs({ where, phase: "failed", message: "boom" }), null);
    for (const phase of ["starting", "waiting", "downloading", "installing", "building", "restarting", "app", "finishing"] as const) assert.equal(autoHideMs({ where, phase }), null);
  }
  assert.equal(autoHideMs(null), null);
});

test("autoHideMs: driven like App's effect, the timer fires at 2 s, is cleared by a new feed and by unmount", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let feed: ReturnType<typeof Object> | null = null;
  let shown: unknown = null;
  let cleanup: (() => void) | undefined;
  const set = (f: Parameters<typeof autoHideMs>[0]) => {
    cleanup?.();
    cleanup = undefined;
    shown = f;
    feed = f;
    const ms = autoHideMs(f);
    if (ms === null) return;
    const id = setTimeout(() => (shown = null), ms);
    cleanup = () => clearTimeout(id);
  };
  set({ where: "mac", phase: "ready", version: "1" });
  t.mock.timers.tick(1999);
  assert.notEqual(shown, null);
  t.mock.timers.tick(1);
  assert.equal(shown, null);
  // failure stays
  set({ where: "mac", phase: "failed" });
  t.mock.timers.tick(60_000);
  assert.notEqual(shown, null);
  // finished, then a new update starts before 2 s: the old timer must not hide the new one
  set({ where: "mac", phase: "latest" });
  t.mock.timers.tick(1500);
  set({ where: "mac", phase: "downloading" });
  t.mock.timers.tick(10_000);
  assert.notEqual(shown, null);
  // unmount clears
  set({ where: "mac", phase: "ready" });
  cleanup?.();
  t.mock.timers.tick(5000);
  assert.notEqual(shown, null);
  void feed;
});
