import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { cardExp, cardProblem } from "./pwcard.ts";

const cases: { exp: string; saved: string | null }[] = JSON.parse(fs.readFileSync(new URL("./cardexp.cases.json", import.meta.url), "utf8")).cases;

test("a card is never saved half: fields without a number, or a hidden expiry left out", () => {
  for (const f of ["name", "exp", "cvc", "zip"]) assert.equal(cardProblem({ [f]: "1" }, false), "number", f);
  assert.equal(cardProblem({ number: "", cvc: "" }, true), null);
  assert.equal(cardProblem({ number: "4111111111111111" }, false), null);
  assert.equal(cardProblem({ number: "4111111111111111" }, true), "expiry");
  assert.equal(cardProblem({ number: "4111111111111111", exp: "1229" }, true), "expiry");
  assert.equal(cardProblem({ number: "4111111111111111", exp: "12/29" }, true), null);
  assert.equal(cardProblem({ number: "4111111111111111", exp: "1 / 2029" }, true), null);
});

test("a typed expiry that would not be saved is asked for again", () => {
  for (const exp of ["1229", "13/29"]) assert.equal(cardProblem({ number: "4111111111111111", exp }, false), "expiry", exp);
});

test("the expiry rule the phones share (cardexp.cases.json)", () => {
  for (const c of cases) {
    const e = cardExp(c.exp);
    assert.equal(e === null ? null : e === "" ? "" : `${e.expMonth}/${e.expYear}`, c.saved, JSON.stringify(c.exp));
    assert.equal(cardProblem({ number: "4111111111111111", exp: c.exp }, false), c.saved === null ? "expiry" : null, JSON.stringify(c.exp));
  }
});
