import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseNumber, plainInput } from "./textin.ts";

const cases = JSON.parse(fs.readFileSync(new URL("./textin.cases.json", import.meta.url), "utf8"));

for (const c of cases.plain) test(`plainInput ${c.in} (${c.why})`, () => assert.equal(plainInput(c.in), c.out));
for (const c of cases.number) test(`parseNumber ${JSON.stringify(c.in)}`, () => assert.equal(parseNumber(c.in), c.out));
