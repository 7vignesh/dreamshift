import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { excerptOf, splitQuote, withQuote, sourceOf, whoOf, isQuotable, QUOTE_CHARS } from "./quote.ts";

const cases = JSON.parse(fs.readFileSync(new URL("./quote.cases.json", import.meta.url), "utf8"));

for (const c of cases.split)
  test(`splitQuote: ${c.name}`, () => {
    const r = splitQuote(c.text);
    assert.deepEqual(r.quote, c.quote);
    assert.equal(r.body, c.body);
  });

for (const c of cases.source)
  test(`sourceOf: ${c.name}`, () => {
    assert.equal(sourceOf(c.events, { who: "the agent's message", excerpt: c.excerpt }, c.reply)?.id ?? null, c.source);
  });

for (const c of cases.excerpt)
  test(`excerptOf: ${c.name}`, () => {
    const e = excerptOf(c.text);
    assert.equal(e, c.excerpt);
    assert.ok(e.length <= QUOTE_CHARS + 2);
  });

test("withQuote and splitQuote round-trip", () => {
  const q = { who: "the agent's message", excerpt: excerptOf("Line one\nLine two\n\n- item") };
  const sent = withQuote("My answer\n\nwith two paragraphs", q);
  assert.deepEqual(splitQuote(sent), { quote: q, body: "My answer\n\nwith two paragraphs" });
});

test("withQuote: an empty text (files only) still carries the quote", () => {
  const q = { who: "my message", excerpt: "x" };
  assert.deepEqual(splitQuote(withQuote("", q)).quote, q);
});

test("withQuote: no quote or an empty one leaves the text", () => {
  assert.equal(withQuote("hi", null), "hi");
  assert.equal(withQuote("hi", { who: "my message", excerpt: " " }), "hi");
});

test("a reply to a reply quotes only the newer text", () => {
  const first = withQuote("Yes", { who: "the agent's message", excerpt: "Merge?" });
  const second = withQuote("And deploy", { who: "my message", excerpt: excerptOf(first) });
  const r = splitQuote(second);
  assert.equal(r.quote?.excerpt, "Yes");
  assert.equal(r.body, "And deploy");
});

test("whoOf", () => {
  const name = (id: string) => (id === "alice" ? "Alice" : id);
  assert.equal(whoOf({ kind: "assistant" }, "tim", name), "the agent's message");
  assert.equal(whoOf({ kind: "user", person: "tim" }, "tim", name), "my message");
  assert.equal(whoOf({ kind: "user" }, "tim", name), "my message");
  assert.equal(whoOf({ kind: "user", person: "alice" }, "tim", name), "Alice's message");
  assert.equal(whoOf({ kind: "user", by: "coordinator" }, "tim", name), "the coordinator's message");
});

test("sourceOf finds the newest message with that excerpt", () => {
  const evs = [
    { id: "1", text: "Shall I merge?" },
    { id: "2", text: "Other" },
    { id: "3", text: "Shall I merge?" },
  ];
  assert.equal(sourceOf(evs, { who: "x", excerpt: "Shall I merge?" })?.id, "3");
  assert.equal(sourceOf(evs, { who: "x", excerpt: "nope" }), undefined);
});

test("isQuotable: the person's and the agent's messages, not the orchestrator's message the chat never shows", () => {
  const user = (by: string) => ({ id: by, kind: "user", by, text: "Yes, add the test and run the whole suite." });
  assert.deepEqual(["person", "orchestrator", "system"].filter((by) => isQuotable(user(by), new Set())), ["person"]);
  assert.equal(isQuotable({ id: "a", kind: "assistant", text: "Added the test." }, new Set()), true);
});

test("isQuotable: a question on a card shows in the card, not as a quotable message (a queued one still shows)", () => {
  const q = { id: "q1", kind: "user", by: "person", explain: true, text: "Does this delete files?", cardQ: { card: "c1", q: "q-1" } };
  assert.equal(isQuotable(q, new Set()), false);
  assert.equal(isQuotable({ ...q, queued: true }, new Set()), true);
});
