import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AUTO_RESEND_MS, isOutboxEcho, resendNow, stillKept, type OutboxEvent, type OutboxMsg, type ResendCtx, type ResendState } from "./outbox.ts";

const cases = JSON.parse(fs.readFileSync(new URL("./outbox.cases.json", import.meta.url), "utf8")) as {
  autoResendMs: number;
  echo: { name: string; msg: OutboxMsg; event: OutboxEvent; want: boolean }[];
  settle: { name: string; msgs: OutboxMsg[]; events: OutboxEvent[]; want: number[] }[];
  resend: { name: string; msg: { at: number; state: ResendState }; ctx: ResendCtx; want: boolean }[];
};

test("the outbox rule of every app (the iPhone and Android run the same cases)", () => {
  assert.equal(AUTO_RESEND_MS, cases.autoResendMs);
  for (const c of cases.echo) assert.equal(isOutboxEcho(c.msg, c.event), c.want, c.name);
  for (const c of cases.settle) assert.deepEqual(stillKept(c.msgs, c.events), c.want, c.name);
  for (const c of cases.resend) assert.equal(resendNow(c.msg, c.ctx), c.want, c.name);
});
