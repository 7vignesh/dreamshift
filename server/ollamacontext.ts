// How much context a local Ollama gives a model, and whether Claude Code's prompt fits into it (#5783).
//
// Ollama runs a model with the num_ctx of its Modelfile, else the server's default (OLLAMA_CONTEXT_LENGTH; 4096 in many
// installs), never the length the model was trained for, and cuts a longer prompt without a word: the model then
// answers without Dreamshift's instructions and tools. Only Ollama's native chat API takes num_ctx per request
// (`options.num_ctx`); its OpenAI and Anthropic endpoints ignore it (checked against ollama 0.40). Dreamshift's own agent
// loop therefore calls the native API with the size it needs (agentloop.ts `ollamaContext`, loopturn.ts `loopWindow`).
// Claude Code calls the Anthropic endpoint, which Dreamshift cannot give a size: before such a turn the runner asks
// Ollama what the model runs with (`/api/ps` once it is loaded) and stops with plain words when Claude Code's prompt
// cannot fit, or notes once in the chat that it may not. Tests: ollamacontext.test.ts.

/** Claude Code's own prompt (system prompt and tools, no conversation yet) is about 25k tokens without connectors (and
 *  over 50k with many); a context below this cuts it at the first request: the turn stops. */
export const CLAUDE_CODE_MIN_CONTEXT = 32_768;
/** Ollama's own advice for Claude Code: 64k or more. Between the two the turn runs, with a note in the chat. */
export const SUGGESTED_CONTEXT = 65_536;

type Fetch = typeof fetch;

/** `name` and `name:latest` are the same model to Ollama. */
const same = (a: string, b: string) => {
  const n = (s: string) => {
    const name = s.trim();
    const leaf = name.slice(name.lastIndexOf('/') + 1);
    return leaf.includes(':') ? name : `${name}:latest`;
  };
  return n(a) === n(b);
};

/** The context a loaded model runs with, from `/api/ps` (`context_length`, Ollama 0.12 and newer), or null. */
export function loadedContext(ps: unknown, model: string): number | null {
  const list = (ps as { models?: { name?: string; model?: string; context_length?: unknown }[] } | null)?.models;
  if (!Array.isArray(list)) return null;
  const m = list.find((x) => (x.name && same(x.name, model)) || (x.model && same(x.model, model)));
  return typeof m?.context_length === 'number' && m.context_length > 0 ? m.context_length : null;
}

/** The num_ctx a model's Modelfile sets (`/api/show`'s `parameters`), or null. */
export function modelfileContext(show: { parameters?: string } | null | undefined): number | null {
  const n = Number(/(?:^|\n)\s*num_ctx\s+(\d+)/.exec(show?.parameters ?? '')?.[1]);
  return n > 0 ? n : null;
}

async function json(f: Fetch, url: string, init: RequestInit, ms: number): Promise<unknown> {
  const r = await f(url, { ...init, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/**
 * The context Ollama runs `model` with for a request that names no num_ctx (what Claude Code's requests get), or null
 * when Ollama does not say (an older Ollama, a model that does not load, no answer). Only a loaded model's context is
 * known, and a model loaded by a request with its own num_ctx (Dreamshift's agent loop) runs with that one: an empty
 * `/api/generate` with no options first loads it as Claude Code's request would (at once when it already runs so; else
 * the load that request would cause anyway). Its Modelfile's num_ctx is the answer when `/api/ps` has none.
 */
export async function ollamaRunContext(baseUrl: string, model: string, f: Fetch = fetch, loadMs = 120_000): Promise<number | null> {
  const base = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  try {
    await json(f, `${base}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) }, loadMs);
    const loaded = loadedContext(await json(f, `${base}/api/ps`, {}, 5000), model);
    if (loaded) return loaded;
  } catch {
    /* below: the Modelfile, else unknown */
  }
  try {
    return modelfileContext((await json(f, `${base}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) }, 5000)) as { parameters?: string });
  } catch {
    return null;
  }
}

/** What the chat says when Claude Code's prompt does not fit into the model's context on Ollama. Ends with "Pick another
 *  model" (no bug report offer, `notABug`). */
export function tooSmallText(provider: string, model: string, context: number): string {
  return `${provider} runs ${model} with a context of ${context.toLocaleString('en-US')} tokens, but Claude Code's prompt alone needs about 25,000, so ${provider} would cut it and the model would answer without seeing it. Give ${provider} a bigger context (start it with OLLAMA_CONTEXT_LENGTH=${SUGGESTED_CONTEXT}, set the context length in its settings, or put PARAMETER num_ctx ${SUGGESTED_CONTEXT} into the model's Modelfile), then press Resume. Or pick another model: ⌘⇧M (⌘K → Model…).`;
}

/** The note a Claude Code turn on Ollama gets once per chat when the context holds Claude Code's prompt, but maybe not
 *  with its connectors and the conversation: Ollama would then cut it without a word. */
export function tightText(provider: string, model: string, context: number): string {
  return `${provider} runs ${model} with a context of ${context.toLocaleString('en-US')} tokens. Claude Code's prompt can need more with connectors and a longer conversation, and ${provider} cuts what does not fit without a word. For reliable answers give ${provider} ${SUGGESTED_CONTEXT.toLocaleString('en-US')} tokens or more (OLLAMA_CONTEXT_LENGTH=${SUGGESTED_CONTEXT}, the context length in its settings, or PARAMETER num_ctx ${SUGGESTED_CONTEXT} in the model's Modelfile).`;
}

const fits = new Map<string, number>();
const FIT_TTL = 10 * 60_000;

/**
 * Whether a Claude Code turn on Ollama can run with the model's context: `stop` (the words of the error) below
 * CLAUDE_CODE_MIN_CONTEXT, `note` (one status row per chat, the runner's job) below SUGGESTED_CONTEXT, nothing when it
 * fits or Ollama does not say. A fit is kept for 10 minutes (no check before every turn); anything less is checked again
 * at the next turn, so a raised context works at once.
 */
export async function claudeCodeContextProblem(p: { name: string; baseUrl?: string }, model: string, f: Fetch = fetch, now = Date.now()): Promise<{ stop?: string; note?: string }> {
  const base = p.baseUrl || 'http://127.0.0.1:11434';
  const key = `${base}\0${model}`;
  if ((fits.get(key) ?? 0) > now) return {};
  const n = await ollamaRunContext(base, model, f);
  if (n === null) return {};
  if (n < CLAUDE_CODE_MIN_CONTEXT) return { stop: tooSmallText(p.name, model, n) };
  if (n < SUGGESTED_CONTEXT) return { note: tightText(p.name, model, n) };
  fits.set(key, now + FIT_TTL);
  return {};
}

/** For tests. */
export function _resetOllamaContextCache(): void {
  fits.clear();
}
