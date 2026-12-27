import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { acceptLanguages, csvText } from "./csvtext.ts";

// The same cases the iPhone's CsvTextTests and Android's CsvTextTest run.
const cases = JSON.parse(fs.readFileSync(new URL("./csvtext.cases.json", import.meta.url), "utf8"));

for (const c of cases.decode)
  test(`csvText: ${c.name}`, () => {
    assert.equal(csvText(Uint8Array.from(Buffer.from(c.hex, "hex")), c.languages ?? []), c.text);
  });

test("acceptLanguages: an Accept-Language header, most wanted first", () => {
  assert.deepEqual(acceptLanguages("ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7"), ["ja-JP", "ja", "en-US", "en"]);
  assert.deepEqual(acceptLanguages("en;q=0.5, zh-TW"), ["zh-TW", "en"]);
  assert.deepEqual(acceptLanguages("*, ko;q=0"), []);
  assert.deepEqual(acceptLanguages(undefined), []);
});
