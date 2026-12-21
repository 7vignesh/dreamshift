import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { patches, pendingAdded, withLocal } from "./optimistic.ts";
import type { PendingMsg } from "./unsent.ts";

test("pendingAdded holds optimistic tasks until the server lists them (#1366)", () => {
  const pending = pendingAdded([{ id: "new1" }, { id: "new2" }], [{ id: "existing" }]);
  assert.equal(pending.has("new1"), true);
  assert.equal(pending.has("new2"), true);
  assert.equal(pending.has("existing"), false);
});

test("pendingAdded drops a task as soon as the server list includes it", () => {
  const pending = pendingAdded([{ id: "new1" }, { id: "new2" }], [{ id: "existing" }, { id: "new1" }]);
  assert.equal(pending.has("new1"), false);
  assert.equal(pending.has("new2"), true);
  assert.equal(pendingAdded([], [{ id: "existing" }]).size, 0);
});

test("optimistic messages carry their send state; Sending… shows late and in the toolbar's place (no flash, no jump)", () => {
  const mk = (id: string, state: PendingMsg["state"]): PendingMsg => ({
    ev: { id, at: 1, kind: "user", text: "hi", by: "person", mode: "continue", local: true },
    seen: new Set(),
    state,
    at: 1,
  });
  const out = withLocal([], { msgs: [mk("m1", "sending"), mk("m2", "sent"), mk("m3", "failed")], patches: {} });
  assert.equal(out[0].kind === "user" && out[0].sendState, "sending");
  assert.equal(out[1].kind === "user" && out[1].sendState, "sent");
  assert.equal(out[2].kind === "user" && out[2].sendState, "failed");

  const chatSrc = readFileSync(new URL("./Chat.tsx", import.meta.url), "utf8");
  assert.equal(chatSrc.includes("msg-queued"), false, "no pill row under optimistic messages");
  assert.equal(chatSrc.includes('className="msg-toolbar msg-sending"'), true, "Sending… takes the toolbar's place, the same height");
  assert.equal(chatSrc.includes('ev.local && ev.sendState === "failed"'), true, "Not sent + Retry kept on failure");
  const css = readFileSync(new URL("./css/reactions.css", import.meta.url), "utf8");
  assert.match(css, /\.msg-toolbar\.msg-sending \{[^}]*min-height: 24px[^}]*animation: msg-sending-in [^;]* 600ms both/, "fades in only after 0.6 s");
});

test("a rename cut at 90 never keeps half an emoji, like the server's", () => {
  assert.equal(patches.rename(`${"a".repeat(89)}😀 more`).title, "a".repeat(89));
  assert.equal(patches.rename(`${"a".repeat(88)}😀 more`).title, `${"a".repeat(88)}😀`);
});

test("the outbox keeps a message whose request went out without an answer, and brings it back as Not sent", async () => {
  const { outboxOf, restoreOutbox } = await import("./optimistic.ts");
  const req = { method: "POST", url: "/api/tasks/t1/reply", body: { text: "hi", mode: "continue" } };
  const msg = (id: string, state: "sending" | "failed" | "sent", withReq = true) => ({
    ev: { id, at: 5, kind: "user" as const, text: "hi", by: "person" as const, mode: "continue" as const, local: true as const },
    seen: new Set(["e1"]),
    after: 40,
    state,
    at: 5,
    call: async () => ({}),
    key: `k-${id}`,
    firstAt: 5,
    ...(withReq ? { req } : {}),
  });
  const kept = outboxOf({ t1: { msgs: [msg("a", "failed"), msg("b", "sending"), msg("c", "sent"), msg("d", "failed", false)], patches: {} } });
  // Sent ones go; one whose request never went out (files still uploading) is not kept (its text goes to the draft).
  assert.deepEqual(kept.map((m) => m.key), ["k-a", "k-b"]);
  assert.equal("local" in kept[0].ev, false);
  assert.deepEqual(kept[0].req, req);
  assert.equal(kept[0].after, 40);
  const back = restoreOutbox(kept).t1.msgs;
  // Both come back "Not sent" (one that was on its way when the page went may not have arrived: the rule settles it).
  assert.deepEqual(back.map((m) => [m.key, m.state, m.after, m.seen.size, m.ev.local]), [["k-a", "failed", 40, 0, true], ["k-b", "failed", 40, 0, true]]);
  // Each gets its own id: a new message of the reloaded page is local-1 again, as an old one was.
  assert.deepEqual(back.map((m) => m.ev.id), ["local-kept-k-a", "local-kept-k-b"]);
});
