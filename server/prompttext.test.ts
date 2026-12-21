// Prompts handed to the model (prompts.ts): a long failure text keeps whole characters at its limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { careRepairPrompt } from './prompts.ts';

test('careRepairPrompt keeps a long failure text whole at 1500 characters', () => {
  const repair = careRepairPrompt({ n: 'Ann', id: 'f1', kind: 'job', text: `${'f'.repeat(1499)}\u{1F600}tail`, paused: false });
  assert.ok(repair.includes(`What failed (job): ${'f'.repeat(1499)}\n`));
});
