// The reply box and a card's form (cardtarget.ts, docs/cards.md "Form"): a value typed for a field goes with the form,
// the message that waited in the box before the form came in never does. iPhone DockTests and Android CardTargetTest
// check the same rule.
import { test } from "node:test";
import assert from "node:assert/strict";

(globalThis as { window?: unknown }).window ??= new EventTarget();
const { holdsMessage, registerDraft, setCardTarget, setTargetDraft, takeFieldDraft } = await import("./cardtarget.ts");

test("a form never takes the message that waited in the reply box, and takes what was typed for its field", () => {
  const box = { text: "Also export March" };
  registerDraft("t", { get: () => box.text, clear: () => void (box.text = ""), put: (t) => void (box.text = t), set: (t) => void (box.text = t), focus: () => {} });
  const at = (field: number) => setCardTarget({ task: "t", card: "form", field, label: "", send: async () => true }, { focus: false });
  at(0);
  assert.equal(takeFieldDraft("t", "form"), null);
  assert.equal(holdsMessage("t"), true);
  // The next field (Enter in a row) does not write its value over the message either.
  at(1);
  setTargetDraft("t", "old value");
  assert.equal(box.text, "Also export March");
  assert.equal(takeFieldDraft("t", "form"), null);
  // Typed for the field since: it is the field's value and leaves the box.
  box.text = " 553127 ";
  assert.equal(holdsMessage("t"), false);
  assert.deepEqual(takeFieldDraft("t", "form"), { field: 1, text: "553127" });
  assert.equal(box.text, "");
});
