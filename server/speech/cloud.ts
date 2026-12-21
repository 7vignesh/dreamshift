// Cloud speech to text the person picks in Settings › Voice: OpenAI, OpenRouter (only
// providers that keep no data, `zdr`), Google's Gemini API (a free tier; Google may use free-tier data), xAI, ElevenLabs, or any OpenAI-compatible endpoint the person runs (a
// self-hosted faster-whisper/speaches, LocalAI, vLLM with an open model). The key is the person's own, in the key store
// under the name below (the server's TASKDESK_SECRET_<NAME> works too); never sent back to an app.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { blocked, safeLookup } from '../mailimg.ts';
import { readKeyFor } from '../providers.ts';
import { isMultiplayer } from '../people.ts';
import { internalAddress } from '../netaddr.ts';
import type { Cloud, CloudProvider } from './prefs.ts';
import { openaiUrl } from './openaibase.ts';
import { clip } from '../../web/imagerefs.ts';

export const KEY_NAMES: Record<CloudProvider, string> = {
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  gemini: 'GEMINI_API_KEY',
  xai: 'XAI_API_KEY',
  elevenlabs: 'ELEVENLABS_API_KEY',
  custom: 'SPEECH_API_KEY',
};
export const DEFAULT_MODELS: Record<CloudProvider, string> = {
  openai: 'gpt-transcribe',
  openrouter: 'openai/whisper-large-v3-turbo',
  gemini: 'gemini-2.5-flash-lite',
  xai: 'grok-voice-transcribe-2.0',
  elevenlabs: 'scribe_v3',
  custom: 'whisper-1',
};
export const CLOUD_LABELS: Record<CloudProvider, string> = { openai: 'OpenAI', openrouter: 'OpenRouter', gemini: 'Gemini', xai: 'xAI', elevenlabs: 'ElevenLabs', custom: 'Custom endpoint' };
const URLS: Record<Exclude<CloudProvider, 'custom' | 'gemini'>, string> = {
  openai: 'https://api.openai.com/v1/audio/transcriptions',
  openrouter: 'https://openrouter.ai/api/v1/audio/transcriptions',
  xai: 'https://api.x.ai/v1/stt',
  elevenlabs: 'https://api.elevenlabs.io/v1/speech-to-text',
};

/** The key for a provider: the person's own, else the server's (env, older names too; never for `custom`). */
export function cloudKey(provider: CloudProvider, person: string | null | undefined): string | null {
  const name = KEY_NAMES[provider];
  const own = readKeyFor(name, person ?? null);
  if (own) return own;
  // A custom address is the person's pick: it only ever gets their own key, never the server's.
  if (provider === 'custom') return null;
  const env = process.env[`TASKDESK_SECRET_${name}`]?.trim();
  if (env) return env;
  if (provider === 'openai') return process.env.TASKDESK_SECRET_OPENAI_KEY?.trim() || null;
  if (provider === 'openrouter') return process.env.TASKDESK_SECRET_OPENROUTER_KEY?.trim() || null;
  return null;
}

/** The server's own OpenAI key from the env (either name), if any. */
function serverOpenaiKey(): string | null {
  return process.env[`TASKDESK_SECRET_${KEY_NAMES.openai}`]?.trim() || process.env.TASKDESK_SECRET_OPENAI_KEY?.trim() || null;
}

/** Whether a cloud choice can run now: a key (a custom endpoint may go without), and an address for a custom one. */
export function cloudReady(c: Cloud | null, person: string | null | undefined): boolean {
  if (!c) return false;
  if (c.provider === 'custom') return !!c.url;
  return !!cloudKey(c.provider, person);
}

/** A custom endpoint's transcription address from what the person typed: the base (with or without /v1) or the
 *  whole path, which is used as typed. A base gets /v1 only when its path has no version yet (DeepInfra's base is
 *  `…/v1/openai`); a query (`?api-version=…`) stays at the end. Pure. */
export function customUrl(typed: string): string {
  const [, path = '', query = ''] = /^([^?#]*)(\?[^#]*)?/.exec(typed.trim()) ?? [];
  const base = path.replace(/\/+$/, '');
  if (/\/audio\/transcriptions$/.test(base)) return base + query;
  const versioned = /\/v\d+(?:beta\d*)?(?:\/|$)/i.test(base.replace(/^[a-z]+:\/\/[^/]*/i, ''));
  return `${base}${versioned ? '' : '/v1'}/audio/transcriptions${query}`;
}

/** The request for one provider. Pure (tested): the form fields each API takes, the person's words as key terms. */
export function cloudRequest(c: Cloud, key: string | null, wav: Buffer, language: string, words: string[], opts: { removeFillers?: boolean; filterSilence?: boolean } = {}): { url: string; init: RequestInit } {
  const model = c.model || DEFAULT_MODELS[c.provider];
  const form = new FormData();
  const file = () => form.set('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav');
  const terms = words.slice(0, 100);
  if (c.provider === 'gemini') {
    // Gemini has no transcription endpoint: the audio goes into one generateContent call with an instruction to write
    // down exactly what is said (the clean-up runs after it, as for every engine). Thinking off: a transcript is no task.
    const lang = language === 'auto' ? '' : ` The speech is in ${language === 'de' ? 'German' : language === 'en' ? 'English' : language}.`;
    const mixed = language === 'en' ? '' : ' Keep English words, technical terms, and product names in English when mixed into another language.';
    const words = terms.length ? ` Names and terms the speaker uses: ${terms.join(', ').slice(0, 800)}.` : '';
    const body = {
      contents: [{ role: 'user', parts: [{ text: `Transcribe this audio verbatim. Reply with the transcript only, no comments; reply with nothing when no one speaks.${lang}${mixed}${words}` }, { inline_data: { mime_type: 'audio/wav', data: wav.toString('base64') } }] }],
      generationConfig: { temperature: 0, thinkingConfig: { thinkingBudget: 0 } },
    };
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      init: { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-goog-api-key': key } : {}) }, body: JSON.stringify(body) },
    };
  }
  if (c.provider === 'elevenlabs') {
    form.set('model_id', model);
    if (language !== 'auto') form.set('language_code', language);
    // Scribe takes key terms of up to 50 characters and five words.
    for (const t of terms) if (t.length <= 50 && t.split(/\s+/).length <= 5) form.append('keyterms', t);
    form.set('tag_audio_events', 'false');
    file();
    return { url: URLS.elevenlabs, init: { method: 'POST', headers: key ? { 'xi-api-key': key } : {}, body: form } };
  }
  form.set('model', model);
  if (c.provider === 'xai') {
    if (language !== 'auto') {
      form.set('language', language);
      form.set('format', 'true');
    }
    for (const t of terms) form.append('keyterm', t);
    // xAI has its own filler-word and silence handling: it follows the person's switches (Dreamshift does both itself too).
    form.set('filler_words', String(opts.removeFillers === false));
    if (opts.filterSilence === false) form.set('vad_threshold', '0');
  } else {
    form.set('response_format', 'json');
    if (language !== 'auto') form.set('language', language);
    // The person's words steer the model through the prompt (the field every OpenAI-compatible API knows).
    if (terms.length) form.set('prompt', terms.join(', ').slice(0, 800));
  }
  // xAI ignores options after the file part.
  file();
  // The server's own OpenAI key goes where TASKDESK_OPENAI_BASE_URL says (a gateway may hold the real one); a person's
  // own OpenAI key always goes to OpenAI itself.
  const url = c.provider === 'custom' ? customUrl(c.url ?? '') : c.provider === 'openai' && key && key === serverOpenaiKey() ? openaiUrl('/audio/transcriptions') : URLS[c.provider as keyof typeof URLS];
  return { url, init: { method: 'POST', headers: key ? { authorization: `Bearer ${key}` } : {}, body: form } };
}

/** On a shared server a custom address must not be the server itself or a network behind it (its services, the
 *  Dreamshift network, the cloud's metadata): the request would come from the service. A person's own computer may use one. */
export async function checkCustomHost(url: string, shared = isMultiplayer(), lookup = (h: string) => dns.lookup(h, { all: true })): Promise<void> {
  if (!shared) return;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  // An address written as such gets no lookup at connection time (pinnedFetch): the stricter rule of mailimg.ts here.
  if (net.isIP(host) && blocked(host)) throw new Error('Custom endpoint: on a shared server it must be a public address.');
  const all = await lookup(host).catch(() => []);
  if (!all.length) throw new Error(`Custom endpoint: ${host} was not found.`);
  if (all.some((a) => internalAddress(a.address))) throw new Error('Custom endpoint: on a shared server it must be a public address.');
}

/** A custom address on a shared server: the connection goes to the address its own DNS lookup gave, checked there
 *  (mailimg.ts safeLookup), so a second answer cannot send it inside after checkCustomHost (no DNS rebinding).
 *  No redirect is followed, as with fetch's redirect "error". */
export async function pinnedFetch(url: string, init: RequestInit, signal: AbortSignal, lookup: net.LookupFunction = safeLookup): Promise<Response> {
  const req = new Request(url, init);
  const body = Buffer.from(await req.arrayBuffer());
  const u = new URL(url);
  const headers = { ...Object.fromEntries(req.headers), 'content-length': String(body.length) };
  return new Promise((resolve, reject) => {
    const out = (u.protocol === 'https:' ? https : http).request(u, { method: req.method, headers, lookup, agent: false, signal }, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
        res.destroy();
        return reject(new Error(status >= 300 && status < 400 ? 'Custom endpoint: it answered with a redirect.' : `Custom endpoint: it answered ${status}.`));
      }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve(new Response([204, 205].includes(status) ? null : Buffer.concat(chunks), { status })));
    });
    out.on('error', reject);
    out.end(body);
  });
}

/** fetch, or pinnedFetch for a custom address on a shared server. */
function speechFetch(url: string, init: RequestInit, custom: boolean, signal: AbortSignal): Promise<Response> {
  if (custom && isMultiplayer()) return pinnedFetch(url, init, signal);
  // A custom address follows no redirect (it could lead to an internal one).
  return fetch(url, { ...init, ...(custom ? { redirect: 'error' as const } : {}), signal });
}

/** Transcribes a WAV with the person's cloud choice. */
export async function cloudTranscribe(c: Cloud, person: string | null | undefined, wav: Buffer, language: string, words: string[], opts: { removeFillers?: boolean; filterSilence?: boolean; signal?: AbortSignal } = {}): Promise<string> {
  const key = cloudKey(c.provider, person);
  if (!key && c.provider !== 'custom') throw new Error(`Add your ${CLOUD_LABELS[c.provider]} key in Settings › Voice.`);
  const { url, init } = cloudRequest(c, key, wav, language, words, opts);
  const custom = c.provider === 'custom';
  if (custom) await checkCustomHost(url);
  // A custom address's answer stays out of the error.
  const res = await speechFetch(url, init, custom, opts.signal ? AbortSignal.any([AbortSignal.timeout(90_000), opts.signal]) : AbortSignal.timeout(90_000));
  // clip, not slice: the provider's words never end in half an emoji.
  if (!res.ok) throw new Error(`${CLOUD_LABELS[c.provider]} ${res.status}${custom ? '' : `: ${clip(await res.text(), 200)}`}`);
  return cloudText(c.provider, await res.json()).replace(/\s+/g, ' ').trim();
}

/** The transcript in a provider's answer. Pure (tested). */
export function cloudText(provider: CloudProvider, body: unknown): string {
  if (provider === 'gemini') {
    const parts = (body as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] }).candidates?.[0]?.content?.parts ?? [];
    return parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('');
  }
  return (body as { text?: string }).text ?? '';
}

/** One second of quiet noise as a 16 kHz mono WAV: the smallest real request a key check can send. */
export function checkWav(): Buffer {
  const n = 16_000;
  const wav = Buffer.alloc(44 + n * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + n * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) wav.writeInt16LE(Math.round(Math.sin(i * 0.37) * 40 + Math.sin(i * 1.7) * 25), 44 + i * 2);
  return wav;
}

export type KeyCheck = { ok: true } | { ok: false; reason: 'refused' | 'permission' | 'credit' | 'unreachable' | 'address'; message: string };

/** What a provider's answer to the check says about the key. Pure (tested): an answer past the sign-in (2xx, or one that
 *  refuses the quiet audio itself: 400, 413, 415, 422, a rate limit) means the key works; nothing else counts. */
export function keyCheckOf(provider: CloudProvider, status: number, body: string): KeyCheck {
  const name = CLOUD_LABELS[provider];
  if (status === 402 || (status === 429 && /insufficient|credit|balance|quota|billing/i.test(body))) return { ok: false, reason: 'credit', message: `${name} accepted the key, but the account has no credit left.` };
  if (status === 401 || status === 403) {
    // Gemini: "The Gemini API free tier is not available for this project ... set up billing" (a Workspace project).
    if (/free tier is not available|set up billing/i.test(body)) return { ok: false, reason: 'credit', message: `${name} accepted the key, but its free tier is not open for this account. Use a key of a personal Google account, or set up billing in Google AI Studio.` };
    if (/permission|scope|not allowed|speech_to_text/i.test(body)) return { ok: false, reason: 'permission', message: `${name} accepted the key, but it may not use speech to text. Give the key that permission.` };
    if (/credit|balance|billing|payment/i.test(body)) return { ok: false, reason: 'credit', message: `${name} accepted the key, but the account has no credit.` };
    return { ok: false, reason: 'refused', message: `${name} refused this key.` };
  }
  // Some services answer a wrong key with 400 and say so in words (xAI: "Incorrect API key provided").
  if (status === 400 && /(incorrect|invalid|wrong|unknown)[^."]{0,20}(api[ _-]?)?key|API_KEY_INVALID/i.test(body)) return { ok: false, reason: 'refused', message: `${name} refused this key.` };
  if (status >= 500 || status === 0) return { ok: false, reason: 'unreachable', message: `${name} did not answer (${status || 'no connection'}). Try again in a moment.` };
  if ((status >= 200 && status < 300) || [400, 413, 415, 422, 429].includes(status)) return { ok: true };
  if (provider === 'custom' && (status === 404 || status === 405)) return { ok: false, reason: 'address', message: 'Nothing answers speech to text at this address. Check the address.' };
  return { ok: false, reason: 'unreachable', message: `${name} answered ${status}, not a speech-to-text answer. Try again in a moment.` };
}

/** Sends one second of quiet audio with `key`: does the key work for speech to text? Nothing is saved. */
export async function checkCloudKey(c: Cloud, key: string): Promise<KeyCheck> {
  const { url, init } = cloudRequest(c, key || null, checkWav(), 'auto', []);
  const custom = c.provider === 'custom';
  try {
    if (custom) await checkCustomHost(url);
    const res = await speechFetch(url, init, custom, AbortSignal.timeout(20_000));
    return keyCheckOf(c.provider, res.status, custom ? '' : (await res.text()).slice(0, 500));
  } catch (e) {
    return { ok: false, reason: 'unreachable', message: custom ? (e as Error).message : `${CLOUD_LABELS[c.provider]} did not answer. Try again in a moment.` };
  }
}

/** OpenRouter's speech-to-text models that keep no data (the model picker for OpenRouter). Cached for 12 h. */
let orModels: { at: number; list: { id: string; name: string }[] } | null = null;
export async function openRouterSpeechModels(): Promise<{ id: string; name: string }[]> {
  if (orModels && Date.now() - orModels.at < 12 * 3600_000) return orModels.list;
  try {
    const res = await fetch('https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true', { signal: AbortSignal.timeout(15_000) });
    const body = (await res.json()) as { data?: { id: string; name?: string }[] };
    const list = (body.data ?? []).filter((m) => typeof m.id === 'string').map((m) => ({ id: m.id, name: m.name || m.id }));
    if (list.length) orModels = { at: Date.now(), list };
    return list;
  } catch {
    return orModels?.list ?? [];
  }
}
