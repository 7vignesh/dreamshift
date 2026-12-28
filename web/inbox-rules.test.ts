import { test } from "node:test";
import assert from "node:assert/strict";
import { answeredMessage, avatarHue, channelLogo, firstMessages, focusDm, foldThread, initials, isSlackDm, mailReplyFields, previewText, readable, type ShownMessage } from "./inbox-rules.ts";

test("channelLogo: brand logos, mail by connector or address", () => {
  assert.equal(channelLogo("slack"), "slack");
  assert.equal(channelLogo("whatsapp"), "whatsapp");
  assert.equal(channelLogo("email", "google-work"), "gmail");
  assert.equal(channelLogo("email", undefined, "me@gmail.com"), "gmail"); // private-scan: allow placeholder address on the public gmail domain
  assert.equal(channelLogo("email", "ms365"), "outlook");
  assert.equal(channelLogo("email", undefined, "me@example.com"), null);
  assert.equal(channelLogo("sms"), null);
});

test("initials and a steady colour", () => {
  assert.equal(initials("Jane Weber"), "JW");
  assert.equal(initials("support@example.com"), "SU");
  assert.equal(initials("Search Console Team <no-reply@example.com>"), "ST");
  // An astral letter (here Deseret) stays whole, in one word and as a first letter.
  assert.equal(initials("A\u{10400}lex"), "A\u{10400}");
  assert.equal(initials("\u{10400}va Weber"), "\u{10400}W");
  // A vowel sign, an invisible joiner or a separate accent never splits a word.
  assert.equal(initials("प्रिया शर्मा"), "पश");
  assert.equal(initials("అనిల్ రాజ్\u200cకుమార్"), "అర");
  assert.equal(initials("Jane Mu\u0308ller"), "JM");
  assert.equal(initials(""), "?");
  assert.equal(avatarHue("Mara"), avatarHue("mara"));
});

import { replyAfterSave } from "./inbox-rules.ts";
test("a blur save only marks the submitted reply clean", () => {
  const sent = { text: "First", dirty: true };
  const next = { text: "First and second", dirty: true };
  assert.equal(replyAfterSave(next, sent, "First"), next);
  const retyped = { ...sent };
  assert.equal(replyAfterSave(retyped, sent, "First"), retyped);
  const saved = replyAfterSave(next, next, next.text);
  assert.deepEqual(saved, { text: next.text, dirty: false });
  assert.equal(replyAfterSave(saved, sent, "First"), saved);
});

import { cheapModelOf } from "./inbox-rules.ts";
test("cheapModelOf: Sonnet on Claude, a small model elsewhere", () => {
  assert.equal(cheapModelOf("claude", []), "sonnet");
  assert.equal(cheapModelOf("openrouter", ["a/b"], "qwen/cheap"), "qwen/cheap");
  assert.equal(cheapModelOf("codex", ["gpt-6", "gpt-6-mini"]), "gpt-6-mini");
  assert.equal(cheapModelOf("antigravity", ["gemini-3-pro", "gemini-3-flash"]), "gemini-3-flash");
  assert.equal(cheapModelOf("ollama", ["llama"]), "llama");
  assert.equal(cheapModelOf("ollama", []), null);
});

test("slackReplyTarget: always a thread reply, under the newest message from someone else", async () => {
  const { slackReplyTarget } = await import("./inbox-rules.ts");
  const m = (id: string, at: number, extra: Record<string, unknown> = {}) => ({ id, from: "Jane", at, text: "x", ...extra });
  // A DM message without a thread: the reply opens a thread under it.
  assert.deepEqual(slackReplyTarget({ ext: "D1", messages: [m("1.1", 1), m("2.2", 2)] }), { channel: "D1", threadTs: "2.2" });
  // The newest one is a reply in a thread: answer in that thread (its root).
  assert.deepEqual(slackReplyTarget({ ext: "C1:1.1", messages: [m("1.1", 1), m("3.3", 3, { reply: "1.1" })] }), { channel: "C1", threadTs: "1.1" });
  // Own messages do not count; nothing from others: the newest message.
  assert.deepEqual(slackReplyTarget({ ext: "D1", messages: [m("1.1", 1), m("4.4", 4, { fromMe: true })] }), { channel: "D1", threadTs: "1.1" });
  assert.deepEqual(slackReplyTarget({ ext: "C1:9.9", messages: [] }), { channel: "C1", threadTs: "9.9" });
  // A whole DM whose newest message from the other side is a reply in an older sub-thread: the reply goes under the
  // newest top-level message (the one the page names), not into that older thread.
  const dm = [m("1.1", 1), m("2.2", 2, { fromMe: true, reply: "1.1" }), m("5.5", 5), m("6.6", 6, { reply: "1.1" })];
  assert.deepEqual(slackReplyTarget({ ext: "D1", messages: dm }), { channel: "D1", threadTs: "5.5" });
  // A sub-thread reply whose root the DM did not load counts as top-level: it answers in its root.
  assert.deepEqual(slackReplyTarget({ ext: "D1", messages: [m("5.5", 5), m("7.7", 7, { reply: "0.5" })] }), { channel: "D1", threadTs: "0.5" });
});

test("a mail reply sends the id of the message To came from, and stays with it when a newer one comes in", () => {
  const ann = { id: "a", from: "Ann", at: 1, text: "Just between us?" };
  const bob = { id: "b", from: "Bob", at: 2, text: "Hi all" };
  const sent = mailReplyFields({ mode: "reply" }, answeredMessage([ann]));
  assert.deepEqual(sent, { mode: "reply", msg: "a" });
  assert.equal(answeredMessage([ann, bob], sent.msg)?.id, "a");
  assert.equal(answeredMessage([ann, bob])?.id, "b", "no message named: the newest from someone else");
});

test("previewText: one line, Slack's emoji names as emoji, never half a name at the end", () => {
  const emoji = { tada: "🎉" };
  assert.equal(previewText("Shipped :tada:\n thanks &amp; bye", emoji), "Shipped 🎉 thanks & bye");
  assert.equal(previewText("Mail with :tada:"), "Mail with :tada:", "only Slack writes emoji by name");
  assert.equal(previewText("Meet at 10:30:45 :nope:", emoji), "Meet at 10:30:45 :nope:");
  assert.equal(previewText("ab :tada: cd", emoji, 6), "ab 🎉 ");
});

test("readable: mail text without entities, invisible filler or blank runs", () => {
  assert.equal(readable("Hallo &#x1F44B;, &zwnj;&zwnj; es gibt &amp; mehr"), "Hallo 👋, es gibt & mehr");
  assert.equal(readable("  Hi \n \u00a0\u200c\u00a0\u200c\n\n\n\n   Ende  "), "Hi\n\nEnde");
  assert.equal(readable("&bogus; stays"), "&bogus; stays");
  // Emoji sequences and Persian words keep their joiners; a lone surrogate reference stays as written.
  assert.equal(readable("👨&zwj;👩 family"), "👨\u200d👩 family");
  assert.equal(readable("می‌خواهم"), "می‌خواهم");
  assert.equal(readable("a &#xD800; b"), "a &#xD800; b");
  assert.equal(
    readable("&constructor; &toString; &valueOf; &hasOwnProperty; &isPrototypeOf; &__proto__;"),
    "&constructor; &toString; &valueOf; &hasOwnProperty; &isPrototypeOf; &__proto__;",
  );
  assert.equal(
    readable("A&NBSP;&AMP;&NBSP;&LT;B&GT;&NBSP;&QUOT;C&QUOT;&NBSP;&APOS;D&APOS;&ZWNJ;&ZWJ;&SHY;&Amp;"),
    "A & <B> \"C\" 'D'&Amp;",
    "all caps reads as the name; a name in mixed case is no HTML name and stays (kit/lib/mailtext.mjs)",
  );
  // Every HTML name, as the sync decodes new mail: mail stored before shows arrows and Greek letters too.
  assert.equal(readable("View your order &rarr; &Delta;&delta;"), "View your order → Δδ");
});

test("foldThread: the newest and the unanswered messages open, older ones one line, a long run folded", () => {
  const m = (id: string, fromMe = false): ShownMessage => ({ id, from: fromMe ? "Me" : "Ann", fromMe, at: Number(id.slice(1)), text: id, depth: 0 });
  const kinds = (xs: ReturnType<typeof foldThread>) => xs.map((x) => (x.kind === "more" ? `more:${x.ids.join(",")}` : `${x.kind}:${x.m.id}`));
  assert.deepEqual(kinds(foldThread([m("m1"), m("m2")], false)), ["open:m1", "open:m2"], "two messages: both open");
  const long = [m("m1"), m("m2", true), m("m3"), m("m4", true), m("m5", true), m("m6"), m("m7")];
  assert.deepEqual(kinds(foldThread(long, false)), ["line:m1", "more:m2,m3,m4,m5", "open:m6", "open:m7"], "unanswered after my last reply stay open");
  assert.deepEqual(kinds(foldThread(long, false, new Set(["m3"]))), ["line:m1", "line:m2", "open:m3", "line:m4", "line:m5", "open:m6", "open:m7"], "a clicked one opens");
  assert.deepEqual(kinds(foldThread(long, false, new Set(), true)), ["line:m1", "line:m2", "line:m3", "line:m4", "line:m5", "open:m6", "open:m7"], "N more: lines");
  assert.deepEqual(kinds(foldThread([m("m1"), m("m2", true), m("m3", true)], false)), ["line:m1", "line:m2", "open:m3"]);
  assert.equal(foldThread(long, true).every((x) => x.kind === "open"), true, "chats show every message");
});

test("focusDm: a Slack DM opens on the newest message from the other side, the rest folded above it", () => {
  const m = (id: string, fromMe = false): ShownMessage => ({ id, from: fromMe ? "Me" : "Ann", fromMe, at: Number(id.slice(1)), text: id, depth: 0 });
  const kinds = (xs: ReturnType<typeof focusDm>) => xs.map((x) => (x.kind === "more" ? `more:${x.ids.join(",")}` : `${x.kind}:${x.m.id}`));
  const dm = [m("m1"), m("m2", true), m("m3"), m("m4")];
  assert.deepEqual(kinds(focusDm(dm)), ["more:m1,m2,m3", "open:m4"]);
  assert.deepEqual(kinds(focusDm([...dm, m("m5", true)])), ["more:m1,m2,m3", "open:m4", "open:m5"], "my answer after it stays open");
  assert.deepEqual(kinds(focusDm(dm, true)), ["open:m1", "open:m2", "open:m3", "open:m4"], "all");
  assert.deepEqual(kinds(focusDm([m("m1")])), ["open:m1"]);
  assert.equal(isSlackDm("slack", "D123"), true);
  assert.equal(isSlackDm("slack", "D123:1700000000.1"), false, "a sub-thread shows whole");
  assert.equal(isSlackDm("email", "abc"), false);
});

import { sourceCounts, type InboxThread } from "./inbox-rules.ts";
test("sourceCounts: a chip counts every thread its Inbox list shows, FYI too, not Done or snoozed", () => {
  const now = 1_000_000;
  const th = (id: string, source: string, state: InboxThread["state"], snoozeUntil?: number) =>
    ({ id, source, state, snoozeUntil, subject: id, people: [], ext: id, lastAt: now, messages: [] }) as unknown as InboxThread;
  const c = sourceCounts([th("1", "a", "draft"), th("2", "a", "fyi"), th("3", "a", "fyi"), th("4", "a", "done"), th("5", "a", "needs", now + 10), th("6", "b", "fyi"), th("7", "c", "done")], now);
  assert.equal(c.get("a"), 3);
  assert.equal(c.get("b"), 1);
  assert.equal(c.get("c"), undefined);
});

import { keptThreads } from "./inbox-rules.ts";
test("keptThreads: an older mail just opened from the search is kept, open threads first", () => {
  const day = 86_400_000;
  const now = 100 * day;
  const t = (id: string, at: number, state: "done" | "needs" = "done", updatedAt = at) => ({ id, lastAt: at, updatedAt, messages: [], state });
  const full = Array.from({ length: 5 }, (_, i) => t(`d${i}`, now - i * day));
  // Opened now, its newest message a month old: read in as Done.
  const opened = t("old", now - 30 * day, "done", now);
  const kept = keptThreads([...full, opened], 5).map((x) => x.id);
  assert.ok(kept.includes("old"));
  assert.ok(!kept.includes("d4"));
  // Still newest first by message.
  assert.deepEqual(kept, ["d0", "d1", "d2", "d3", "old"]);
  // An open thread is never cut for a Done one.
  const open = t("open", now - 60 * day, "needs");
  assert.ok(keptThreads([...full, open], 5).some((x) => x.id === "open"));
  // Under the limit: everything, newest first.
  assert.deepEqual(keptThreads([t("a", 1), t("b", 2)], 5).map((x) => x.id), ["b", "a"]);
});

import { threadOrder } from "./inbox-rules.ts";
test("threadOrder: keeps nested replies at depth >= 2, self-replies, and reply cycles", () => {
  const m = (id: string, at: number, reply?: string) => ({ id, from: "Ann", at, text: id, reply });
  const fmt = (xs: ShownMessage[]) => xs.map((x) => `${x.id}:${x.depth}`);
  // Depth-2 and depth-3 reply chains stay ordered under their parent.
  assert.deepEqual(
    fmt(threadOrder([m("r3", 4, "r2"), m("root", 1), m("r2", 3, "r1"), m("r1", 2, "root"), m("other", 5)])),
    ["root:0", "r1:1", "r2:1", "r3:1", "other:0"],
  );
  // Branching nested replies keep each subtree together in chronological order.
  assert.deepEqual(
    fmt(threadOrder([m("root", 1), m("a", 2, "root"), m("b", 3, "root"), m("a1", 4, "a"), m("b1", 5, "b")])),
    ["root:0", "a:1", "a1:1", "b:1", "b1:1"],
  );
  // Self-replies act as roots and keep their own children.
  assert.deepEqual(
    fmt(threadOrder([m("self", 1, "self"), m("child", 2, "self")])),
    ["self:0", "child:1"],
  );
  // Two-node reply cycles and replies attached to them are never dropped.
  assert.deepEqual(
    fmt(threadOrder([m("b", 2, "a"), m("a", 1, "b")])),
    ["a:0", "b:1"],
  );
  assert.deepEqual(
    fmt(threadOrder([m("r", 1), m("c2", 3, "c1"), m("c1", 2, "c2"), m("c3", 4, "c2")])),
    ["r:0", "c1:0", "c2:1", "c3:1"],
  );
});

test("a failed first message goes back only to its own conversation", () => {
  const a = firstMessages(new Map(), { id: "a", value: { draft: "", sent: "Ask A" } });
  const b = firstMessages(a, { id: "b", value: { draft: "Editing B", sent: null } });
  const failed = firstMessages(b, { id: "a", value: { draft: "Ask A", sent: null } });
  assert.equal(failed.get("b")?.draft, "Editing B");
  assert.equal(failed.get("a")?.draft, "Ask A");
  assert.equal(b.get("a")?.sent, "Ask A");
  const linked = firstMessages(b, { id: "a", value: null });
  assert.deepEqual([...linked.keys()], ["b"]);
});
