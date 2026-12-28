import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { bucketOf, dueAt, dueLabel } from "./todos.ts";

const file = JSON.parse(fs.readFileSync(new URL("./todos.cases.json", import.meta.url), "utf8")) as {
  cases: { name: string; now: string; due: string | null; text: string | null; tone: string | null; bucket: string }[];
};

test("the to-do list's due label and heading (the iPhone and Android run the same cases), in every zone", () => {
  assert.ok(file.cases.length > 10);
  const was = process.env.TZ;
  try {
    // Local wall-clock times: the same words in every zone, also where the clocks change that week.
    for (const zone of ["UTC", "Europe/Berlin", "America/New_York", "Australia/Sydney"]) {
      process.env.TZ = zone;
      for (const c of file.cases) {
        const now = dueAt(c.now);
        assert.equal(bucketOf(c.due, now), c.bucket, `${zone}: ${c.name}`);
        if (c.due) assert.deepEqual(dueLabel(c.due, now), { text: c.text, tone: c.tone }, `${zone}: ${c.name}`);
      }
    }
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
});
