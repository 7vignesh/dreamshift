import assert from "node:assert/strict";
import { test } from "node:test";
import { headline, noMarks, plainLine, plainLines } from "./headline.ts";

test("a name with underscores keeps them", () => {
  assert.equal(headline("Fixed the `parse_date` helper in date_utils.ts. 3 tests fixed."), "Fixed the parse_date helper in date_utils.ts.");
  assert.equal(noMarks("Set MAX_RETRIES and __init__ in my_config.py"), "Set MAX_RETRIES and init in my_config.py");
  assert.equal(noMarks("snake_case_name and class_"), "snake_case_name and class_");
});

test("emphasis marks still go", () => {
  assert.equal(noMarks("_Done_, **all** tests __pass__ with `pnpm test`"), "Done, all tests pass with pnpm test");
  assert.equal(headline("## **Fixed** the [login page](https://example.com/x). More."), "Fixed the login page.");
  assert.equal(headline("\n\n> _Shipped_ it!"), "Shipped it!");
});

test("a numbered list ahead of the first sentence is not the sentence", () => {
  assert.equal(headline("1. Fixed the login bug.\n2. Added tests."), "Fixed the login bug.");
  assert.equal(headline("- 2. step one done. Then more."), "step one done.");
  assert.equal(headline("3) **Shipped** it! Next."), "Shipped it!");
  assert.equal(headline("+ Moved the files. Done."), "Moved the files.");
  assert.equal(headline("2026 was the year. More."), "2026 was the year.");
});

test("headline: a sign that is no list or heading mark stays", () => {
  assert.equal(headline("#4512 is fixed. More."), "#4512 is fixed.");
  assert.equal(headline("- #4512: **merged**. More."), "#4512: merged.");
  assert.equal(headline("--force works now."), "--force works now.");
  assert.equal(headline("---\n\n* Moved the files."), "Moved the files.");
});

test("inline code keeps its signs, only its backticks go", () => {
  assert.equal(noMarks("Fixed `__init__.py` and `**kwargs`"), "Fixed __init__.py and **kwargs");
  assert.equal(headline("Moved `__main__.py` into `src/`. Then more."), "Moved __main__.py into src/.");
  assert.equal(noMarks("**Shipped** `_private` and _this_"), "Shipped _private and this");
  assert.equal(noMarks("a `b\nc `__init__.py` _x_"), "a b\nc __init__.py x");
});

test("a link reads as its text, outside inline code", () => {
  assert.equal(plainLine("Merge [the PR](https://example.com/pull/1) now?"), "Merge the PR now?");
  assert.equal(noMarks("See [**the docs**](https://example.com/d) and `[x](y)`"), "See the docs and [x](y)");
  assert.equal(headline("Renamed [`user_id`](https://example.com/a) and ![logo](a.png). More."), "Renamed user_id and logo.");
  assert.equal(noMarks("[Rust](https://w.org/Rust_(lang)) and [`**kwargs`](u)"), "Rust and **kwargs");
  assert.equal(noMarks("Check [draft\nSee [the PR](u)"), "Check [draft\nSee the PR");
});

test("plainLine: a folded card's question without its marks, on one line", () => {
  assert.equal(plainLine("Ship **it** now?"), "Ship it now?");
  assert.equal(plainLine("## Rename `user_id`?\n\n> in #4512"), "Rename user_id? in #4512");
});

test("plainLines: each line with text, plain; empty lines and bare marks go", () => {
  assert.deepEqual(plainLines("## Ship **it**\n\n> in #4512\n#\n"), ["Ship it", "in #4512"]);
  assert.deepEqual(plainLines(""), []);
});
