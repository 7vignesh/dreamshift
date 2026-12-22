// New mail's rules (web/mailcompose.ts): contacts from synced mail, the autocomplete, the recipients check and which
// channel a new mail goes out from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { attemptKey, endAttempt } from "./sendlater.ts";
import { composePayload, contactsOf, emailsIn, isBlank, emptyDraft, lastPart, matchContacts, pickInto, recipientsProblem, sendingSource } from "./mailcompose.ts";
import type { InboxSource, InboxThread } from "./inbox-rules.ts";

const msg = (o: Partial<InboxThread["messages"][number]>) => ({ id: "m", from: "", at: 1, text: "x", ...o });

test("contactsOf: whom the person wrote to counts most, senders and co-recipients too, never the person", () => {
  const threads = [
    { messages: [msg({ from: "Jane Doe", addr: "jane@example.com", at: 5, to: "Me <me@example.com>, Carla <carla@example.com>" }), msg({ fromMe: true, at: 6, to: "Bob <BOB@example.com>" })] },
    { messages: [msg({ fromMe: true, at: 2, to: "bob@example.com, jane@example.com" }), msg({ from: "x", at: 3, to: "not an address" })] },
  ];
  const c = contactsOf(threads, ["me@example.com"]);
  assert.deepEqual(c.map((x) => [x.email, x.n]), [["bob@example.com", 6], ["jane@example.com", 4], ["carla@example.com", 1]]);
  assert.equal(c[0].name, "Bob", "the newest name");
  assert.equal(c[1].name, "Jane Doe");
});

test("contactsOf: the people in Cc are suggested too, mine count like the ones in To", () => {
  const threads = [{ messages: [msg({ from: "Ann", addr: "ann@example.com", at: 5, to: "me@example.com", cc: "Bob <bob@example.com>" }), msg({ fromMe: true, at: 6, to: "ann@example.com", cc: "Cleo <cleo@example.com>, me@example.com" })] }];
  assert.deepEqual(contactsOf(threads, ["me@example.com"]).map((x) => [x.email, x.name, x.n]), [["ann@example.com", "Ann", 4], ["cleo@example.com", "Cleo", 3], ["bob@example.com", "Bob", 1]]);
});

test("matchContacts and pickInto: start of an address or a name word first, none already in the mail", () => {
  const all = [
    { name: "Jane Doe", email: "jane@example.com", n: 2, at: 1 },
    { name: "Bob Janssen", email: "bob@example.com", n: 9, at: 1 },
    { name: "", email: "info@benjamin.example", n: 1, at: 1 },
  ];
  assert.deepEqual(matchContacts(all, "jan").map((c) => c.email), ["jane@example.com", "bob@example.com"]);
  assert.deepEqual(matchContacts(all, "jan", new Set(["jane@example.com"])).map((c) => c.email), ["bob@example.com"]);
  assert.deepEqual(matchContacts(all, "jam").map((c) => c.email), ["info@benjamin.example"], "inside a word last");
  assert.deepEqual(matchContacts(all, " "), []);
  const accented = [
    { name: "José Müller", email: "jm@example.com", n: 1, at: 1 },
  ];
  assert.deepEqual(matchContacts(accented, "muller").map((c) => c.email), ["jm@example.com"], "typed without accents");
  assert.deepEqual(lastPart("a@example.com, Ja"), { before: "a@example.com, ", part: "Ja" });
  assert.equal(pickInto("a@example.com, Ja", all[0]), "a@example.com, Jane Doe <jane@example.com>, ");
  assert.equal(pickInto("", { name: "Doe, Max", email: "max@example.com" }), '"Doe, Max" <max@example.com>, ');
  assert.deepEqual([...emailsIn('"Doe, Max" <max@example.com>, b@example.com, nope')], ["max@example.com", "b@example.com"]);
});

test("contact suggestions replace the whole quoted name, including its commas", () => {
  const max = { name: "Doe, Max", email: "max@example.com", n: 1, at: 1 };
  const before = '"Smith, Bob" <bob@example.com>, ';
  const input = before + '"Doe, Ma';
  assert.deepEqual(lastPart(input), { before, part: '"Doe, Ma' });
  assert.deepEqual(matchContacts([max], lastPart(input).part), [max]);
  const to = pickInto(input, max);
  assert.equal(to, before + '"Doe, Max" <max@example.com>, ');
  assert.deepEqual([...emailsIn(to)], ["bob@example.com", "max@example.com"]);
  assert.equal(recipientsProblem({ to, cc: "", bcc: "" }), null);
});

test("contact suggestions keep escaped quotes inside the name being typed", () => {
  const max = { name: 'Doe, "Max, Jr."', email: "max@example.com", n: 1, at: 1 };
  const input = String.raw`"Doe, \"Max, J`;
  assert.deepEqual(lastPart(input), { before: "", part: input });
  assert.deepEqual(matchContacts([max], lastPart(input).part), [max]);
  assert.equal(pickInto(input, max), '"Doe, Max, Jr." <max@example.com>, ');
});

test("recipientsProblem: someone in To, every part an address", () => {
  assert.equal(recipientsProblem({ to: "Jane <jane@example.com>, ", cc: "", bcc: "" }), null);
  assert.deepEqual(recipientsProblem({ to: "", cc: "a@example.com", bcc: "" }), { field: "to" });
  assert.deepEqual(recipientsProblem({ to: "jane@example.com", cc: "bob", bcc: "" }), { field: "cc", bad: "bob" });
  assert.equal(recipientsProblem({ to: '"Doe, Max" <max@example.com>', cc: "", bcc: "" }), null, "a comma inside quotes");
});

test("recipientsProblem and lastPart: a semicolon separates like a comma, as Outlook copies a list (#3037)", () => {
  assert.equal(recipientsProblem({ to: "a@example.com; Bob <b@example.com>;", cc: "", bcc: "" }), null);
  assert.equal(recipientsProblem({ to: '"Doe; Max" <max@example.com>', cc: "", bcc: "" }), null, "a semicolon inside quotes");
  assert.deepEqual(recipientsProblem({ to: "a@example.com", cc: "b@example.com; bob", bcc: "" }), { field: "cc", bad: "bob" });
  assert.deepEqual(lastPart("a@example.com; Ja"), { before: "a@example.com, ", part: "Ja" });
  assert.deepEqual(composePayload({ ...emptyDraft("work"), to: "a@example.com; ", cc: "b@example.com;", bcc: "c@example.com, " }).body, { to: "a@example.com", cc: "b@example.com", bcc: "c@example.com", subject: "", text: "" });
});

test("sendingSource: the draft's channel, else the filtered one, else the first mail channel; isBlank", () => {
  const s = (id: string, channel = "email", connector: string | undefined = "g") => ({ id, channel, connector, account: id, level: 1, addedAt: 0, styleState: "none" }) as InboxSource;
  const sources = [s("slack1", "slack"), s("m1"), s("m2"), s("m3", "email", "")];
  assert.equal(sendingSource(sources, null, null), "m1");
  assert.equal(sendingSource(sources, null, "m2"), "m2");
  assert.equal(sendingSource(sources, "m1", "m2"), "m1");
  assert.equal(sendingSource(sources, null, "slack1"), "m1", "a Slack filter: the first mail channel");
  assert.equal(sendingSource(sources, "m3", null), "m1", "no connector: cannot send");
  assert.equal(sendingSource([s("slack1", "slack")], null, null), null);
  assert.equal(isBlank(emptyDraft("m1")), true);
  assert.equal(isBlank({ ...emptyDraft(), subject: "x" }), false);
});

test("retrying a restored new mail keeps the same reminder and send key", () => {
  const scope = "compose-retry";
  const draft = { ...emptyDraft("work"), to: "jane@example.com, ", text: "Hello" };
  for (const remind of [{ after: 86400000 }, { at: 1900000000000 }]) {
    const first = composePayload({ ...draft, remind });
    const key = attemptKey(scope, { kind: "compose", source: "work", body: first.body, remind });
    const retry = composePayload(JSON.parse(JSON.stringify(first.snapshot)));
    assert.deepEqual(retry.remind, remind);
    assert.equal(attemptKey(scope, { kind: "compose", source: "work", body: retry.body, remind: retry.remind ?? undefined }), key);
    assert.notEqual(attemptKey(scope, { kind: "compose", source: "work", body: retry.body }), key);
    endAttempt(scope);
  }
});

test("contactsOf picks the latest name even when the latest mail has only an address", () => {
  const addr = "team@example.com";
  const old = { messages: [msg({ from: "Alice", addr, at: 1 })] };
  const recent = { messages: [msg({ from: "Jane", addr, at: 2 })] };
  const bare = { messages: [msg({ fromMe: true, to: addr, at: 3 })] };
  for (const threads of [[bare, old, recent], [old, bare, recent], [recent, bare, old]]) {
    assert.deepEqual(contactsOf(threads, []), [{ name: "Jane", email: addr, at: 3, n: 5 }]);
  }
});
