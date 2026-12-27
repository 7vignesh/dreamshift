// Training on the person's chats: every provider that can train has a note and a page (KIND_TRAINING, shown on the
// sign-in step of every app), and Dreamshift's own agent loop asks OpenRouter only for providers that do not collect data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KIND_TRAINING, KINDS } from './providers.ts';
import { OPENROUTER_LOOP_BODY } from './runner.ts';

test('every cloud provider has a training note with an https page of the provider itself', () => {
  const hosts: Record<string, RegExp> = { claude: /(^|\.)claude\.ai$/, codex: /(^|\.)openai\.com$/, antigravity: /(^|\.)antigravity\.google$/, openrouter: /(^|\.)openrouter\.ai$/ };
  for (const kind of ['claude', 'codex', 'antigravity', 'openrouter'] as const) {
    const t = KIND_TRAINING[kind];
    assert.ok(t && t.note.trim().endsWith('.'), kind);
    const u = new URL(t.url);
    assert.equal(u.protocol, 'https:', kind);
    assert.match(u.hostname, hosts[kind], kind);
  }
  // Local servers keep everything on the computer; the custom endpoint is the person's own.
  for (const kind of ['ollama', 'lmstudio', 'anthropic'] as const) assert.equal(KIND_TRAINING[kind], undefined, kind);
  for (const kind of Object.keys(KIND_TRAINING)) assert.ok(kind in KINDS, kind);
});

test('the agent loop asks OpenRouter only for providers that neither store nor train on the data', () => {
  assert.deepEqual(OPENROUTER_LOOP_BODY, { usage: { include: true }, provider: { data_collection: 'deny' } });
});
