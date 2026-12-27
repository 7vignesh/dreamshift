// The search rule (web/search.ts): every case of web/search.cases.json, the same cases the iPhone (SearchMatchTests)
// and Android (SearchMatchTest) run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { filterBy, fold, highlight, hitParts, matches, rankBy, score, terms } from "./search.ts";
import { hasPr, prQuery } from "./prs.ts";

type Case = { name: string; fold?: string; folded?: string; terms?: string; list?: string[]; fields?: (string | null)[]; q?: string; score?: number | null; text?: string; ranges?: [number, number][]; pr?: string; prs?: string[]; hit?: boolean };
const cases: Case[] = JSON.parse(readFileSync(new URL("./search.cases.json", import.meta.url), "utf8")).cases;

test("every case of search.cases.json", () => {
  assert.ok(cases.length >= 40);
  for (const c of cases) {
    if (c.fold !== undefined) assert.equal(fold(c.fold), c.folded, c.name);
    else if (c.terms !== undefined) assert.deepEqual(terms(c.terms), c.list, c.name);
    else if (c.fields !== undefined) {
      assert.equal(score(c.fields, c.q!), c.score, c.name);
      assert.equal(matches(c.fields, c.q!), c.score !== null, c.name);
    } else if (c.text !== undefined) assert.deepEqual(highlight(c.text, c.q!), c.ranges, c.name);
    else if (c.pr !== undefined) {
      // The chat list finds a chat by its pull request too (App.tsx searchHit; the phones' lists the same).
      const pr = prQuery(c.pr);
      assert.equal(!!pr && hasPr(c.prs, pr), c.hit, c.name);
    } else assert.fail(`unknown case ${c.name}`);
  }
});

test("a single string is one field", () => {
  assert.equal(score("Deploy", "dep"), 1);
  assert.ok(matches("Café", "cafe"));
});

test("filterBy keeps the order, rankBy puts the best first", () => {
  const rows = ["Redeploy", "Notes", "Deploy", "Deploy flow"];
  assert.deepEqual(filterBy(rows, "deploy", (r) => r), ["Redeploy", "Deploy", "Deploy flow"]);
  assert.deepEqual(rankBy(rows, "deploy", (r) => r), ["Deploy", "Deploy flow", "Redeploy"]);
  assert.deepEqual(rankBy(rows, "  ", (r) => r), rows);
});

test("hitParts cuts the text at the highlights", () => {
  assert.deepEqual(hitParts("Straße 5", "ss"), [{ text: "Stra", hit: false }, { text: "ß", hit: true }, { text: "e 5", hit: false }]);
  assert.deepEqual(hitParts("Deploy", ""), [{ text: "Deploy", hit: false }]);
  assert.deepEqual(hitParts("", "x"), [{ text: "", hit: false }]);
});

test("all modern Hangul syllables fold and highlight alike in NFC and NFD", () => {
  for (let cp = 0xac00; cp <= 0xd7a3; cp++) {
    const syllable = String.fromCodePoint(cp);
    const decomposed = syllable.normalize("NFD");
    assert.equal(fold(decomposed), syllable);
    assert.equal(score([decomposed], syllable), 0);
    assert.equal(score([syllable], decomposed), 0);
    assert.deepEqual(highlight(decomposed, syllable), [[0, decomposed.length]]);
    assert.deepEqual(highlight(syllable, decomposed), [[0, 1]]);
  }
});
