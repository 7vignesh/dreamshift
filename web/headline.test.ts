import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { noMarks, plainLines } from "./headline.ts";

const cases = JSON.parse(fs.readFileSync(new URL("./headline.cases.json", import.meta.url), "utf8")) as { noMarks: { name: string; text: string; want: string }[] };

test("noMarks: every case of headline.cases.json (the iPhone and Android run them too)", () => {
  for (const c of cases.noMarks) assert.equal(noMarks(c.text), c.want, c.name);
});

test("plainLines: each line with text, plain; empty lines and bare marks go", () => {
  assert.deepEqual(plainLines("## Ship **it**\n\n> in #4512\n#\n"), ["Ship it", "in #4512"]);
  assert.deepEqual(plainLines(""), []);
});
