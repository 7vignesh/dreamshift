import { test } from "node:test";
import assert from "node:assert/strict";
import { findCount, fold, hasFolded, keepMatch, matchRanges, matchesIn, pieceRanges, stepMatch } from "./find.ts";

test("matchesIn: case-insensitive, no overlaps, empty finds nothing", () => {
  assert.deepEqual(matchesIn("Deploy the deploy script", "deploy"), [0, 11]);
  assert.deepEqual(matchesIn("aaaa", "aa"), [0, 2]);
  assert.deepEqual(matchesIn("text", ""), []);
  assert.deepEqual(matchesIn("text", "   "), []);
  assert.deepEqual(matchesIn("text", "x y"), []);
});

test("matchesIn: a Turkish İ or ı keeps the search case-insensitive and the offsets right", () => {
  assert.deepEqual(matchesIn("İstanbul: Project meeting", "project"), [10]);
  assert.deepEqual(matchesIn("İstanbul, istanbul, ISTANBUL", "istanbul"), [0, 10, 20]);
  assert.deepEqual(matchesIn("istanbul", "İSTANBUL"), [0]);
  assert.deepEqual(matchesIn("IŞIK, ışık", "ışık"), [0, 6]);
});

test("stepMatch wraps both ways", () => {
  assert.equal(stepMatch(-1, 3, 1), 0);
  assert.equal(stepMatch(-1, 3, -1), 2);
  assert.equal(stepMatch(2, 3, 1), 0);
  assert.equal(stepMatch(0, 3, -1), 2);
  assert.equal(stepMatch(0, 0, 1), -1);
});

test("findCount", () => {
  assert.equal(findCount(0, 0, ""), "");
  assert.equal(findCount(-1, 0, "zz"), "No results");
  assert.equal(findCount(2, 12, "a"), "3 of 12");
  // While older pages are still loading, never claim "No results" or look final.
  assert.equal(findCount(-1, 0, "", true), "Loading…");
  assert.equal(findCount(-1, 0, "zz", true), "Searching…");
  assert.equal(findCount(1, 2, "a", true), "2 of 2…");
});

test("keepMatch keeps the current match when older matches arrive in front", () => {
  const same = (a: string, b: string) => a === b;
  // Empty result always yields -1.
  assert.equal(keepMatch(["m1"], 0, [], same), -1);
  // Nothing matched yet -> pick the newest match once matches arrive.
  assert.equal(keepMatch([], -1, ["o1", "o2"], same), 1);
  // Older matches prepended in front -> stay on m2 (index shifts 1 -> 4).
  assert.equal(keepMatch(["m1", "m2"], 1, ["o1", "o2", "o3", "m1", "m2"], same), 4);
  // Live matches appended at the end -> stay on m1 (index stays 0).
  assert.equal(keepMatch(["m1", "m2"], 0, ["m1", "m2", "n1"], same), 0);
  // Current match disappeared -> clamp safely.
  assert.equal(keepMatch(["m1", "m2"], 1, ["x1"], same), 0);
});

test("hasFolded: the sidebar's task search finds a title with a Turkish İ or ı however it is typed", () => {
  for (const typed of ["istanbul", "İstanbul", "ISTANBUL", "ıstanbul"]) assert.ok(hasFolded("İstanbul meeting", fold(typed)), typed);
  assert.ok(hasFolded("Kırmızı button", fold("kirmizi")));
  assert.ok(!hasFolded("İzmir", fold("ankara")));
});

test("pieceRanges: a match crosses the pieces of one block, each end mapped back to [piece, offset]", () => {
  // A shell block's line as the chat draws it: "npm" and "--save" are colored spans of their own (web/md.tsx colorShell).
  assert.deepEqual(pieceRanges(["npm", " install ", "--save", " marked"], "npm install"), [{ start: [0, 0], end: [1, 8] }]);
  assert.deepEqual(pieceRanges(["Run ", "pnpm test", " before you push."], "run pnpm test"), [{ start: [0, 0], end: [1, 9] }]);
  // Folding changes the length (ß is ss); an empty piece is passed over; one word in one piece is found as before.
  assert.deepEqual(pieceRanges(["Die Straße", "", " und Weg"], "strasse und"), [{ start: [0, 4], end: [2, 4] }]);
  assert.deepEqual(pieceRanges(["pnpm", " test", " pnpm"], "pnpm"), [{ start: [0, 0], end: [0, 4] }, { start: [2, 1], end: [2, 5] }]);
});

test("matchRanges: accents and ß fold, the range covers the original letters", () => {
  assert.deepEqual(matchRanges("Die Straße", "strasse"), [[4, 10]]);
  assert.deepEqual(matchRanges("ßs", "s"), [[0, 1], [1, 2]]);
  assert.deepEqual(matchRanges("Café, cafe", "cafe"), [[0, 4], [6, 10]]);
  assert.deepEqual(matchesIn("Café, cafe", "cafe"), [0, 6]);
});
