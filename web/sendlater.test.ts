// Send timing's pure rules (web/sendlater.ts): the scheduler with a fake clock, presets in the person's own time zone,
// reminders that end on a reply.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cancelInFlight, cleanRemind, cleanSendAt, cleanZone, DAY, dueSends, followUpStep, givenBackText, HOUR, LATE_MAX, noReplyFirst, noReplyIds, partsIn, pruneItems, remindAt, restoreOnScheduleUndo, scheduledList, scheduledOf, secondsLeft, sendLaterPresets, tooLate, undoSecondsOf, zonedTime, type FollowUp, type OutItem } from "./sendlater.ts";

const item = (over: Partial<OutItem>): OutItem => ({ id: "k1234567", kind: "reply", thread: "t1", source: "s1", body: { text: "hi" }, createdAt: 0, sendAt: 10_000, undo: true, state: "waiting", ...over });

test("the undo window: 0, 5, 10 or 20 s, 10 by default", () => {
  assert.equal(undoSecondsOf(undefined), 10);
  assert.equal(undoSecondsOf(0), 0);
  assert.equal(undoSecondsOf(20), 20);
  assert.equal(undoSecondsOf(7), 10);
  assert.equal(undoSecondsOf(null), 10);
});

test("the scheduler: due sends go oldest first, only while waiting; a fake clock moves them", () => {
  const items = [item({ id: "a", sendAt: 5000 }), item({ id: "b", sendAt: 3000 }), item({ id: "c", sendAt: 9000 }), item({ id: "d", sendAt: 1000, state: "cancelled" }), item({ id: "e", sendAt: 1000, state: "sending" })];
  let now = 0;
  assert.deepEqual(dueSends(items, now).map((i) => i.id), []);
  now = 5000;
  assert.deepEqual(dueSends(items, now).map((i) => i.id), ["b", "a"]);
  now = 9000;
  assert.deepEqual(dueSends(items, now).map((i) => i.id), ["b", "a", "c"]);
  assert.equal(secondsLeft(10_000, 1), 10);
  assert.equal(secondsLeft(10_000, 9_001), 1);
  assert.equal(secondsLeft(10_000, 20_000), 0);
});

test("a send due long ago (the service was off) is too late to go unasked", () => {
  assert.equal(tooLate({ sendAt: 0, undo: false }, LATE_MAX), false);
  assert.equal(tooLate({ sendAt: 0, undo: false }, LATE_MAX + 1), true);
});

test("Scheduled: only send laters, soonest first; a conversation's next one", () => {
  const items = [item({ id: "u", undo: true }), item({ id: "l2", undo: false, sendAt: 9 }), item({ id: "l1", undo: false, sendAt: 5 }), item({ id: "x", undo: false, state: "sent" })];
  assert.deepEqual(scheduledList(items).map((i) => i.id), ["l1", "l2"]);
  assert.equal(scheduledOf(items, "t1")?.id, "l1");
  assert.equal(scheduledOf(items, "t2"), null);
});

test("old sends leave the file after 7 days; waiting ones stay", () => {
  const now = 30 * DAY;
  const kept = pruneItems([item({ id: "old", state: "sent", sentAt: 1, sendAt: 1 }), item({ id: "w", sendAt: 1 }), item({ id: "new", state: "sent", sentAt: now - DAY, sendAt: now - DAY })], now);
  assert.deepEqual(kept.map((i) => i.id), ["w", "new"]);
});

test("send later's time: from now to a year ahead", () => {
  assert.equal(cleanSendAt(1000, 1000), 1000);
  assert.equal(cleanSendAt(990, 1000), 1000, "a moment ago counts as now");
  assert.equal(cleanSendAt(-HOUR, 0), null);
  assert.equal(cleanSendAt(400 * DAY, 0), null);
  assert.equal(cleanSendAt("1", 0), null);
});

test("presets are wall-clock times in the person's zone, whatever the service's zone", () => {
  // Wed 2026-12-09 22:30 in Berlin = 21:30 UTC; in New York it is 16:30 the same Wednesday.
  const now = Date.UTC(2026, 11, 9, 21, 30);
  const berlin = sendLaterPresets(now, "Europe/Berlin");
  assert.equal(berlin[0].at, Date.UTC(2026, 11, 10, 7, 0), "tomorrow 8:00 in Berlin is 07:00 UTC");
  assert.equal(berlin[1].at, Date.UTC(2026, 11, 14, 7, 0), "Monday 8:00 in Berlin");
  assert.equal(berlin[2].at, now + HOUR);
  const ny = sendLaterPresets(now, "America/New_York");
  assert.equal(ny[0].at, Date.UTC(2026, 11, 10, 13, 0), "tomorrow 8:00 in New York is 13:00 UTC");
  // Tokyo is already on Thursday 06:30: tomorrow is Friday.
  const tokyo = sendLaterPresets(now, "Asia/Tokyo");
  assert.equal(tokyo[0].at, Date.UTC(2026, 11, 10, 23, 0), "Friday 8:00 in Tokyo");
  const p = partsIn(tokyo[1].at, "Asia/Tokyo");
  assert.deepEqual([p.wd, p.h, p.mi], [1, 8, 0], "Monday 8:00 in Tokyo");
});

test("a Monday asks for next Monday; across a clock change the time stays 8:00", () => {
  // Monday 2026-03-23 09:00 Berlin; next Monday 2026-03-30 is after the change to summer time (29 March).
  const now = zonedTime(2026, 3, 23, 9, 0, "Europe/Berlin");
  const [, monday] = sendLaterPresets(now, "Europe/Berlin");
  assert.equal(monday.at, Date.UTC(2026, 2, 30, 6, 0), "8:00 CEST = 06:00 UTC");
  assert.equal(zonedTime(2026, 1, 32, 8, 0, "Europe/Berlin"), Date.UTC(2026, 1, 1, 7, 0), "day 32 of January rolls over to 1 February");
  assert.equal(cleanZone("Nowhere/Else"), "UTC");
  assert.equal(cleanZone("Europe/Berlin"), "Europe/Berlin");
});

test("remind me: 1 hour to 60 days after the real send, or a time typed", () => {
  assert.deepEqual(cleanRemind({ after: DAY }, 0), { after: DAY });
  assert.equal(cleanRemind({ after: 1 }, 0), null);
  assert.deepEqual(cleanRemind({ at: 5 * DAY }, 0), { at: 5 * DAY });
  assert.equal(cleanRemind({ at: -1 }, 0), null);
  assert.equal(remindAt({ after: 3 * DAY }, 1000), 1000 + 3 * DAY, "counted from the send, not from the click");
  assert.equal(remindAt({ at: 500 }, 1000), 1000 + HOUR, "a typed time before a late send: an hour after it");
  assert.equal(remindAt(undefined, 1000), null);
});

test("a reminder: a reply from someone else ends it; due when nobody wrote; it stays until the person acts", () => {
  const f: FollowUp = { id: "f", thread: "t1", source: "s", since: 100, at: 1000, state: "waiting", createdAt: 100 };
  const mine = [{ fromMe: true, at: 100 }];
  assert.equal(followUpStep(f, { messages: mine, state: "done" }, 500), "keep");
  assert.equal(followUpStep(f, { messages: [...mine, { at: 600 }], state: "needs" }, 900), "drop", "someone answered");
  assert.equal(followUpStep(f, { messages: [{ at: 50 }, ...mine], state: "done" }, 1000), "due", "only messages after the send count");
  assert.equal(followUpStep(f, null, 0), "drop");
  const due: FollowUp = { ...f, state: "due", dueAt: 1000 };
  assert.equal(followUpStep(due, { messages: mine, state: "needs" }, 2000), "keep");
  assert.equal(followUpStep(due, { messages: mine, state: "done" }, 2000), "drop", "archived by the person");
  assert.equal(followUpStep(due, { messages: [...mine, { fromMe: true, at: 1500 }], state: "needs" }, 2000), "drop", "the person wrote again");
  assert.equal(followUpStep(due, { messages: mine, state: "needs", snoozeUntil: 5000 }, 2000), "drop", "snoozed");
});

test('"No reply yet" conversations go to the top, newest reminder first', () => {
  const list = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  const fs: FollowUp[] = [
    { id: "1", thread: "c", source: "s", since: 0, at: 0, state: "due", dueAt: 10, createdAt: 0 },
    { id: "2", thread: "d", source: "s", since: 0, at: 0, state: "due", dueAt: 20, createdAt: 0 },
    { id: "3", thread: "a", source: "s", since: 0, at: 0, state: "waiting", createdAt: 0 },
  ];
  assert.deepEqual(noReplyFirst(list, fs).map((x) => x.id), ["d", "c", "a", "b"]);
  assert.deepEqual([...noReplyIds(fs)], ["c", "d"]);
  assert.equal(noReplyFirst(list, []), list);
});

test("send keys: one per attempt, kept after a lost answer, new after an answer or a changed text", async () => {
  const { attemptKey, endAttempt, isNetworkError } = await import("./sendlater.ts");
  const reply = { kind: "reply" as const, body: { text: "hello" } };
  const edited = { ...reply, body: { text: "hello, edited" } };
  const a = attemptKey("reply:t1", reply);
  assert.equal(attemptKey("reply:t1", reply), a, "a retry after no answer sends the same key: the service returns the same send");
  assert.notEqual(attemptKey("reply:t2", reply), a, "another conversation has its own");
  const b = attemptKey("reply:t1", edited);
  assert.notEqual(b, a, "a changed text is a new attempt");
  endAttempt("reply:t1");
  assert.notEqual(attemptKey("reply:t1", edited), b, "after an answer the next Send is a new attempt");
  // Only a lost answer keeps the key; an error the service gave ends it.
  assert.equal(isNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkError(new DOMException("timed out", "TimeoutError")), true);
  assert.equal(isNetworkError(new Error("HTTP 502")), true, "a proxy's bare 502: the service may have it");
  assert.equal(isNetworkError(new Error("The conversation is gone.")), false);
  assert.equal(isNetworkError(new Error("HTTP 400")), false);
  // Every try of the request rule got no answer (api.ts): the service may have the send.
  const { LostError } = await import("./connection.ts");
  assert.equal(isNetworkError(new LostError("Failed to fetch", "noAnswer")), true);
});

test("a late answer for one mail leaves the next mail's retry key alone", async () => {
  const { attemptKey, endAttempt } = await import("./sendlater.ts");
  const first = attemptKey("compose", { kind: "compose", body: { text: "First mail" } });
  const secondMail = { kind: "compose" as const, body: { text: "Second mail" } };
  const second = attemptKey("compose", secondMail);
  endAttempt("compose", first);
  assert.equal(attemptKey("compose", secondMail), second);
  endAttempt("compose", second);
  assert.notEqual(attemptKey("compose", secondMail), second);
  endAttempt("compose");
});

test("a send retry key identifies its account, schedule and reminder as well as its text", async () => {
  const { attemptKey, endAttempt } = await import("./sendlater.ts");
  const scope = "compose:options";
  const send = { kind: "compose" as const, source: "mail-a", body: { text: "Hello" } };
  const first = attemptKey(scope, send);
  assert.equal(attemptKey(scope, { ...send, body: { ...send.body } }), first);
  const otherAccount = attemptKey(scope, { ...send, source: "mail-b" });
  assert.notEqual(otherAccount, first);
  const scheduled = attemptKey(scope, { ...send, source: "mail-b", sendAt: 600_000 });
  assert.notEqual(scheduled, otherAccount);
  const withReminder = attemptKey(scope, { ...send, source: "mail-b", sendAt: 600_000, remind: { after: DAY } });
  assert.notEqual(withReminder, scheduled);
  endAttempt(scope, withReminder);
});

test("givenBackText: a send's text back in the reply box keeps what is there now", () => {
  assert.equal(givenBackText("First reply", ""), "First reply", "an empty box takes it as it was");
  assert.equal(givenBackText("First reply", "  \n"), "First reply");
  assert.equal(givenBackText("First reply", "First reply"), "First reply", "the same text is not doubled");
  assert.equal(givenBackText("First reply", "First reply\n\nP.S. one more thing"), "First reply\n\nP.S. one more thing", "an edit of it stays as it is");
  assert.equal(givenBackText("First reply", "A newer draft"), "First reply\n\nA newer draft", "a newer draft stays, under it");
  assert.equal(givenBackText("", "A newer draft"), "A newer draft");
});

test("Undo while the send is in flight cancels at once, retries once after the send settled, and fails honestly", async () => {
  const run = async (answers: ("ok" | "no")[], sent: boolean) => {
    let calls = 0;
    const cancel = () => (answers[calls++] === "ok" ? Promise.resolve() : Promise.reject(new Error("No such send")));
    const pending = sent ? Promise.resolve() : Promise.reject(new Error("down"));
    const r = await cancelInFlight(cancel, pending).then(() => "undone", (e: Error) => e.message);
    return { r, calls };
  };
  assert.deepEqual(await run(["ok"], true), { r: "undone", calls: 1 });
  assert.deepEqual(await run(["no", "ok"], true), { r: "undone", calls: 2 });
  assert.deepEqual(await run(["no", "no"], true), { r: "No such send", calls: 2 });
  assert.deepEqual(await run(["no"], false), { r: "undone", calls: 1 });
});

test("Undo needs a confirmed cancellation when the send response is lost", async () => {
  let calls = 0;
  const offline = async () => {
    calls++;
    throw new TypeError("Failed to fetch");
  };
  await assert.rejects(cancelInFlight(offline, Promise.reject(new TypeError("Failed to fetch"))), /Failed to fetch/);
  assert.equal(calls, 2);

  calls = 0;
  await cancelInFlight(async () => {
    if (++calls === 1) throw new Error("No such send");
  }, Promise.reject(new Error("HTTP 504")));
  assert.equal(calls, 2);
});

test("outbox retention keeps recently finished sends regardless of when they were queued", () => {
  const now = 30 * DAY;
  const recent = item({ id: "recent", state: "sent", sentAt: now, createdAt: 1, sendAt: now });
  const cancelled = item({ id: "cancelled", state: "cancelled", cancelledAt: now - 8 * DAY, sendAt: now + DAY });
  const sending = item({ id: "sending", state: "sending" });
  const old = Array.from({ length: 500 }, (_, i) => item({
    id: `older-${i}`, state: "sent", sentAt: now - DAY + i,
  }));
  const ids = pruneItems([recent, cancelled, sending, ...old], now).map((entry) => entry.id);
  assert.equal(ids.length, 501);
  assert.deepEqual(ids.slice(0, 3), ["recent", "sending", "older-1"]);
});

test("Undo of Send later gives a new mail back without replacing a newer draft", () => {
  const mail = item({ kind: "compose", thread: undefined, undo: false, state: "cancelled" });
  assert.equal(restoreOnScheduleUndo(mail, () => null), true);
  assert.equal(restoreOnScheduleUndo(mail, () => '{"text":"Another mail"}'), false);
  assert.equal(restoreOnScheduleUndo(item({ undo: false, state: "cancelled" }), () => null), false);
});
