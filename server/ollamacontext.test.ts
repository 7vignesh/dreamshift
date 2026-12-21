// The context check before a Claude Code turn on Ollama (#5783).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { claudeCodeContextProblem, CLAUDE_CODE_MIN_CONTEXT, loadedContext, modelfileContext, ollamaRunContext, SUGGESTED_CONTEXT, tightText, tooSmallText, _resetOllamaContextCache } from './ollamacontext.ts';
import { notABug } from './bugreport.ts';
import { loopHttpText } from './loopturn.ts';
import { serverTextIn } from '../web/i18n/server.ts';

beforeEach(() => _resetOllamaContextCache());

/**
 * A fake Ollama behind `fetch`. `loaded`: what `/api/ps` lists at the start (a model may run with another num_ctx, as
 * Dreamshift's loop loads it); `/api/generate` without options (re)loads the model with the server's default context
 * `defaultCtx` (none: an older Ollama whose `/api/ps` has no context_length).
 */
function fakeOllama(o: { loaded?: { name: string; context_length?: number }[]; defaultCtx?: number; parameters?: string; down?: boolean }) {
  const calls: string[] = [];
  let loaded = [...(o.loaded ?? [])];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (o.down) throw new TypeError('fetch failed');
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path === '/api/ps') return json({ models: loaded });
    if (path === '/api/generate') {
      const { model, options } = JSON.parse(String(init?.body)) as { model: string; options?: unknown };
      assert.equal(options, undefined, 'loaded as a request without num_ctx');
      loaded = [...loaded.filter((m) => m.name !== model), { name: model, ...(o.defaultCtx ? { context_length: o.defaultCtx } : {}) }];
      return json({ done: true });
    }
    if (path === '/api/show') return json({ parameters: o.parameters ?? '' });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

test('loadedContext: the context a loaded model runs with, by name with or without :latest', () => {
  const ps = { models: [{ name: 'qwen2.5:0.5b', model: 'qwen2.5:0.5b', context_length: 4096 }, { name: 'llama3.2:latest', context_length: 65536 }] };
  assert.equal(loadedContext(ps, 'qwen2.5:0.5b'), 4096);
  assert.equal(loadedContext(ps, 'llama3.2'), 65536);
  assert.equal(loadedContext(ps, 'gemma3:1b'), null);
  const registry = { models: [{ name: 'models.example.com:5000/team/llama:latest', context_length: 8192 }] };
  assert.equal(loadedContext(registry, 'models.example.com:5000/team/llama'), 8192);
  assert.equal(loadedContext(registry, 'models.example.com:5000/team/llama:8b'), null);
  assert.equal(loadedContext({ models: [{ name: 'old:1b' }] }, 'old:1b'), null, 'an older Ollama does not say');
  assert.equal(loadedContext(null, 'x'), null);
});

test('modelfileContext: num_ctx of the Modelfile', () => {
  assert.equal(modelfileContext({ parameters: 'stop "<|eot|>"\nnum_ctx                        65536' }), 65536);
  assert.equal(modelfileContext({ parameters: 'temperature 0.7' }), null);
  assert.equal(modelfileContext(undefined), null);
});

test('ollamaRunContext: the model is loaded as a request without num_ctx would load it, then /api/ps says its context', async () => {
  const o = fakeOllama({ defaultCtx: 8192 });
  assert.equal(await ollamaRunContext('http://127.0.0.1:11434/v1', 'qwen2.5:0.5b', o.f), 8192);
  assert.deepEqual(o.calls, ['/api/generate', '/api/ps']);
});

test('ollamaRunContext: a model the loop loaded with 32k counts with the default it gets without num_ctx', async () => {
  const o = fakeOllama({ loaded: [{ name: 'qwen2.5:0.5b', context_length: 32768 }], defaultCtx: 4096 });
  assert.equal(await ollamaRunContext('http://127.0.0.1:11434', 'qwen2.5:0.5b', o.f), 4096);
});

test('ollamaRunContext: an Ollama without context_length falls back to the Modelfile, else unknown', async () => {
  assert.equal(await ollamaRunContext('http://127.0.0.1:11434', 'm', fakeOllama({ parameters: 'num_ctx 2048' }).f), 2048);
  assert.equal(await ollamaRunContext('http://127.0.0.1:11434', 'm', fakeOllama({}).f), null);
  assert.equal(await ollamaRunContext('http://127.0.0.1:11434', 'm', fakeOllama({ down: true }).f), null);
});

test('claudeCodeContextProblem: a 4k context stops the turn with plain words and no bug report offer', async () => {
  const o = fakeOllama({ defaultCtx: 4096 });
  const r = await claudeCodeContextProblem({ name: 'Ollama', baseUrl: 'http://127.0.0.1:11434' }, 'qwen2.5:1.5b', o.f);
  assert.deepEqual(r, { stop: tooSmallText('Ollama', 'qwen2.5:1.5b', 4096) });
  assert.match(r.stop!, /context of 4,096 tokens/);
  assert.match(r.stop!, /OLLAMA_CONTEXT_LENGTH=65536/);
  assert.match(r.stop!, /PARAMETER num_ctx 65536/);
  assert.ok(notABug(r.stop!));
  // Checked again at the next turn: a raised context works at once.
  await claudeCodeContextProblem({ name: 'Ollama' }, 'qwen2.5:1.5b', o.f);
  assert.equal(o.calls.length, 4);
});

test('claudeCodeContextProblem: 32k runs with a note, 64k without', async () => {
  const tight = await claudeCodeContextProblem({ name: 'Ollama' }, 'qwen2.5-coder:7b', fakeOllama({ defaultCtx: CLAUDE_CODE_MIN_CONTEXT }).f);
  assert.deepEqual(tight, { note: tightText('Ollama', 'qwen2.5-coder:7b', CLAUDE_CODE_MIN_CONTEXT) });
  assert.match(tight.note!, /context of 32,768 tokens/);
  assert.deepEqual(await claudeCodeContextProblem({ name: 'Ollama' }, 'qwen3-coder:30b', fakeOllama({ defaultCtx: SUGGESTED_CONTEXT }).f), {});
});

test('claudeCodeContextProblem: a big enough context passes and is not asked again for 10 minutes', async () => {
  const o = fakeOllama({ defaultCtx: SUGGESTED_CONTEXT * 2 });
  const now = Date.now();
  assert.deepEqual(await claudeCodeContextProblem({ name: 'Ollama' }, 'qwen3-coder:30b', o.f, now), {});
  assert.deepEqual(await claudeCodeContextProblem({ name: 'Ollama' }, 'qwen3-coder:30b', o.f, now + 60_000), {});
  assert.equal(o.calls.length, 2);
  await claudeCodeContextProblem({ name: 'Ollama' }, 'qwen3-coder:30b', o.f, now + 11 * 60_000);
  assert.equal(o.calls.length, 4);
});

test('the texts of #5783 and #5784 show in German, Spanish and French', () => {
  const small = tooSmallText('Ollama', 'qwen2.5:1.5b', 4096);
  const failed = loopHttpText({ name: 'Ollama' }, 500, 'llama runner process has terminated: signal: killed', true);
  const bare = loopHttpText({ name: 'Ollama' }, 500, '', true);
  const tight = tightText('Ollama', 'qwen2.5-coder:7b', 32768);
  for (const lang of ['de', 'es', 'fr'] as const) {
    for (const t of [small, failed, bare, tight]) {
      const out = serverTextIn(lang, t);
      assert.notEqual(out, t, `${lang}: ${t}`);
      assert.match(out, /Ollama/);
    }
    assert.match(serverTextIn(lang, small), /qwen2\.5:1\.5b/);
    assert.match(serverTextIn(lang, small), /4,096/);
    assert.match(serverTextIn(lang, failed), /llama runner process has terminated: signal: killed/);
  }
});

test('claudeCodeContextProblem: an Ollama that does not say never stops the turn', async () => {
  assert.deepEqual(await claudeCodeContextProblem({ name: 'Ollama' }, 'm', fakeOllama({ down: true }).f), {});
  assert.deepEqual(await claudeCodeContextProblem({ name: 'Ollama' }, 'm', fakeOllama({}).f), {});
});
