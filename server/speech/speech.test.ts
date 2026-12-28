// The pure rules of server/speech (catalog, prefs, cloud requests, words) and the model store's download (resume,
// checksum) against a fake fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-speech-test-'));
process.env.TASKDESK_DATA = tmp;
process.env.TASKDESK_SPEECH_MODELS = path.join(tmp, 'models');
process.env.HF_HOME = path.join(tmp, 'hf');

const { SPEECH_MODELS, effectiveLanguage, recommend, setupModel, speechModel } = await import('./catalog.ts');
const { prefsOf, automaticEngines } = await import('./prefs.ts');
const { cloudRequest, customUrl } = await import('./cloud.ts');
const { removeSpeechFillerWords, makeSpeechTextCorrector } = await import('./words.ts');
const store = await import('./store.ts');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('catalog: every model is pinned (revision, size, sha256) and has languages', () => {
  assert.ok(SPEECH_MODELS.length > 10);
  for (const m of SPEECH_MODELS) {
    assert.match(m.revision, /^[0-9a-f]{40}$/, m.id);
    assert.match(m.sha256, /^[0-9a-f]{64}$/, m.id);
    assert.ok(m.size > 0 && m.languages.length > 0, m.id);
  }
});

test('recommend: one model per role for the languages; none without languages or tier', () => {
  const roles = recommend(SPEECH_MODELS, ['en', 'de'], 'cpu');
  const byRole = [...roles].reduce<Record<string, string>>((o, [id, r]) => ({ ...o, [r]: id }), {});
  assert.ok(byRole.recommended);
  for (const id of roles.keys()) assert.ok(speechModel(id)!.languages.includes('de'));
  assert.equal(new Set(roles.values()).size, roles.size);
  assert.equal(recommend(SPEECH_MODELS, [], 'cpu').size, 0);
  assert.equal(recommend(SPEECH_MODELS, ['en'], undefined).size, 0);
});

test('setupModel: a recommended model that speaks both languages', () => {
  const m = setupModel(SPEECH_MODELS, ['en', 'de'], 'cpu')!;
  assert.ok(m.languages.includes('en') && m.languages.includes('de'));
});

test('effectiveLanguage: the only language, the pick, auto when it detects, else English', () => {
  assert.equal(effectiveLanguage({ languages: ['en'], supportsLanguageDetection: false }, 'de'), 'en');
  assert.equal(effectiveLanguage({ languages: ['en', 'de'], supportsLanguageDetection: false }, 'de'), 'de');
  assert.equal(effectiveLanguage({ languages: ['en', 'de'], supportsLanguageDetection: true }, 'auto'), 'auto');
  assert.equal(effectiveLanguage({ languages: ['de', 'en'], supportsLanguageDetection: false }, 'auto'), 'en');
});

test('automaticEngines: Apple Speech first where it runs (a Mac on macOS 26), else the local model, then the old path', () => {
  assert.deepEqual(automaticEngines({ apple: true }), ['apple', 'local', 'legacy']);
  assert.deepEqual(automaticEngines({ apple: false }), ['local', 'legacy']);
});

test('prefsOf: defaults, unknown values dropped, a custom address only with http(s)', () => {
  const d = prefsOf(undefined);
  assert.equal(d.engine, 'auto');
  assert.equal(d.filterSilence, true);
  assert.equal(d.removeFillers, true);
  assert.equal(d.cleanup.on, true);
  assert.equal(prefsOf({ engine: 'nope' }).engine, 'auto');
  assert.equal(prefsOf({ cloud: { provider: 'nope' } }).cloud, null);
  assert.equal(prefsOf({ cloud: { provider: 'custom', url: 'file:///etc/passwd' } }).cloud?.url, undefined);
  assert.equal(prefsOf({ cloud: { provider: 'custom', url: 'http://localhost:8000/v1/' } }).cloud?.url, 'http://localhost:8000/v1');
});

test('cloud: each provider gets its own address, key header and fields', () => {
  const wav = Buffer.from('RIFF');
  const oa = cloudRequest({ provider: 'openai' }, 'k', wav, 'de', ['Dreamshift']);
  assert.equal(oa.url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal((oa.init.headers as Record<string, string>).authorization, 'Bearer k');
  assert.equal((oa.init.body as FormData).get('model'), 'gpt-transcribe');
  assert.equal((oa.init.body as FormData).get('language'), 'de');
  // xAI: language with format, keyterms, its own filler and silence switches, and the file as the last part.
  const xa = cloudRequest({ provider: 'xai' }, 'k', wav, 'de', ['Dreamshift'], { removeFillers: true, filterSilence: false });
  const xf = xa.init.body as FormData;
  assert.equal(xa.url, 'https://api.x.ai/v1/stt');
  assert.equal((xa.init.headers as Record<string, string>).authorization, 'Bearer k');
  assert.equal(xf.get('model'), 'grok-voice-transcribe-2.0');
  assert.equal(xf.get('language'), 'de');
  assert.equal(xf.get('format'), 'true');
  assert.deepEqual(xf.getAll('keyterm'), ['Dreamshift']);
  assert.equal(xf.get('filler_words'), 'false');
  assert.equal(xf.get('vad_threshold'), '0');
  assert.equal([...xf.keys()].at(-1), 'file');
  const xa2 = cloudRequest({ provider: 'xai' }, 'k', wav, 'auto', [], { removeFillers: false });
  assert.equal((xa2.init.body as FormData).get('format'), null);
  assert.equal((xa2.init.body as FormData).get('filler_words'), 'true');
  assert.equal((xa2.init.body as FormData).get('vad_threshold'), null);
  const el = cloudRequest({ provider: 'elevenlabs' }, 'k', wav, 'auto', ['Dreamshift', 'a very long phrase with far too many words in it']);
  assert.equal((el.init.headers as Record<string, string>)['xi-api-key'], 'k');
  assert.deepEqual((el.init.body as FormData).getAll('keyterms'), ['Dreamshift']);
  assert.equal(customUrl('http://localhost:8000'), 'http://localhost:8000/v1/audio/transcriptions');
  assert.equal(customUrl('http://x/v1/audio/transcriptions'), 'http://x/v1/audio/transcriptions');
});

test('a custom speech address keeps a version inside its path (DeepInfra: …/v1/openai), a whole path and a query as typed', () => {
  assert.equal(customUrl('https://api.deepinfra.com/v1/openai'), 'https://api.deepinfra.com/v1/openai/audio/transcriptions');
  assert.equal(customUrl('https://api.deepinfra.com/v1/openai/audio/transcriptions'), 'https://api.deepinfra.com/v1/openai/audio/transcriptions');
  assert.equal(customUrl('https://example.com/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01'), 'https://example.com/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01');
  assert.equal(customUrl('https://api.groq.com/openai'), 'https://api.groq.com/openai/v1/audio/transcriptions');
});

test('words: a name in capitals and a unit after a number are not filler words', () => {
  for (const [s, lang] of [['Send it to HM Revenue and Customs', 'en'], ['I go to UM in Michigan', 'en'], ['Die Tour hat 800 hm und 12 km', 'de'], ['A 100 Ah battery', 'en']]) assert.equal(removeSpeechFillerWords(s, lang), s);
  assert.equal(removeSpeechFillerWords('Take 3, hm, or uh 4', 'en'), 'Take 3, or 4');
});

test('words: a filler joined to a word by a hyphen is part of it (Uh-huh, Mm-hmm, uh-oh)', () => {
  for (const [s, lang] of [["Uh-huh, that's right.", 'en'], ['Mm-hmm, send it.', 'en'], ['Uh-oh, the build failed.', 'en'], ['Er sagte ähm-ja.', 'de']]) assert.equal(removeSpeechFillerWords(s, lang), s);
  assert.equal(removeSpeechFillerWords('Well - um, ok', 'en'), 'Well - ok');
});

test('words: a filler at the end of a sentence leaves the sentence its mark', () => {
  for (const [said, want] of [
    ['I think we should go, um. Then we eat.', 'I think we should go. Then we eat.'],
    ['Is it ready, um? Yes, uh!', 'Is it ready? Yes!'],
    ['Um. So we go.', 'So we go.'], // a filler that is a sentence of its own goes with its mark
  ]) assert.equal(removeSpeechFillerWords(said!, 'en'), want);
});

test('words: filler words out, the dictionary spells names', () => {
  assert.equal(removeSpeechFillerWords('Um, I think, uh, we should go.', 'en'), 'I think, we should go.');
  assert.equal(removeSpeechFillerWords('Hm, ähm, ich wollte öhm kurz fragen, ähem.', 'de'), 'ich wollte kurz fragen.');
  const fix = makeSpeechTextCorrector(['Dreamshift'], [{ term: 'Dreamshift', aliases: ['task desk'] }]);
  assert.equal(fix('Open task desk now'), 'Open Dreamshift now');
});

test('words: a dictionary term does not replace the same words with another number', () => {
  const terms = ['iPhone 16', 'Q4 2026', 'ABC-1234', 'Microsoft Office'];
  const fix = makeSpeechTextCorrector(terms, terms.map((term) => ({ term, aliases: [] })));
  for (const s of ['My iPhone 15 is broken', 'Send the Q3 2026 report', 'Close ABC-1235', 'Microsoft Office 3 is out']) assert.equal(fix(s), s);
  assert.equal(fix('My iPhon 16 and abc 1234'), 'My iPhone 16 and ABC-1234');
});

test("words: a corrected name keeps the ending after its apostrophe (Versel'e is Vercel'e, not Vercel)", () => {
  const terms = ['Vercel', 'Kauai', "Postgres'e"];
  const fix = makeSpeechTextCorrector(terms, terms.map((term) => ({ term, aliases: [] })));
  assert.equal(fix("Projeyi Versel'e yükle, Versel'll break."), "Projeyi Vercel'e yükle, Vercel'll break.");
  // As before: letters that can be the name's own go, and a name saved with an ending gets no second one.
  assert.equal(fix("Kawa'i, Postgress'ten al."), "Kauai, Postgres'e al.");
});

test('store: downloads with resume, checks the hash, refuses a wrong file', async () => {
  const body = crypto.randomBytes(4096);
  const m = { id: 'test/model', revision: 'r', filename: 'test.gguf', size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  // A half download from before: the next try asks only for the rest.
  fs.mkdirSync(store.MODELS_DIR, { recursive: true });
  fs.writeFileSync(path.join(store.MODELS_DIR, 'test.gguf.part'), body.subarray(0, 1000));
  const ranges: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const range = (init.headers as Record<string, string>).range;
    ranges.push(range ?? '');
    const from = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    return new Response(body.subarray(from), { status: range ? 206 : 200 });
  }) as typeof fetch;
  try {
    assert.equal(store.stateOf(m.id).state, 'downloadable');
    const file = await store.download(m);
    assert.deepEqual(ranges, ['bytes=1000-']);
    assert.ok(store.isReady(m));
    assert.deepEqual(fs.readFileSync(file), body);
    store.remove(m);
    assert.equal(store.isReady(m), false);
    // A file that does not match its checksum is thrown away.
    const bad = { ...m, id: 'test/bad', filename: 'bad.gguf', sha256: '0'.repeat(64) };
    await assert.rejects(store.download(bad), /checksum/);
    assert.equal(fs.existsSync(path.join(store.MODELS_DIR, 'bad.gguf.part')), false);
    assert.match(store.stateOf('test/bad').error ?? '', /checksum/);
  } finally {
    globalThis.fetch = real;
  }
});

test('store: fetchInto rejects cleanly when opening the output file fails instead of crashing', async () => {
  const body = crypto.randomBytes(256);
  const m = { id: 'test/eisdir', revision: 'r', filename: 'eisdir.gguf', size: 1_000_000, sha256: '0'.repeat(64) };
  const part = path.join(store.MODELS_DIR, 'eisdir.gguf.part');
  fs.mkdirSync(part, { recursive: true });
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 206 })) as typeof fetch;
  try {
    await assert.rejects(
      store.fetchInto(m, part, { downloaded: 0, abort: new AbortController() }),
      (err: NodeJS.ErrnoException) => err.code === 'EISDIR',
    );
  } finally {
    globalThis.fetch = real;
    fs.rmSync(part, { recursive: true, force: true });
  }
});

test('clean-up without a pick: a cheap model of the main provider', async () => {
  const { mainCleanupModel } = await import('./llm.ts');
  const prov = (id: string, kind: string, models: string[] = []) => ({ id, name: id, kind, models }) as never;
  const tiers = async (p: { kind: string }) => (p.kind === 'codex' ? { strong: 'gpt-big', fast: 'gpt-mini' } : p.kind === 'antigravity' ? { strong: 'gemini-pro', fast: 'gemini-flash' } : { strong: '', fast: '' });
  const none = async () => ({ strong: '', fast: '' });
  assert.deepEqual(await mainCleanupModel(null, [prov('claude', 'claude')]), { provider: 'claude', model: 'haiku' });
  assert.deepEqual(await mainCleanupModel(null, [prov('or', 'openrouter')], () => 'cheap/model'), { provider: 'or', model: 'cheap/model' });
  assert.deepEqual(await mainCleanupModel(null, [prov('ol', 'ollama', ['qwen3'])]), { provider: 'ol', model: 'qwen3' });
  // Every subscription gets its own cheap model: ChatGPT (Codex) and Gemini (Antigravity) too.
  assert.deepEqual(await mainCleanupModel(null, [prov('cx', 'codex')], undefined, tiers), { provider: 'cx', model: 'gpt-mini' });
  assert.deepEqual(await mainCleanupModel(null, [prov('ag', 'antigravity')], undefined, tiers), { provider: 'ag', model: 'gemini-flash' });
  assert.equal(await mainCleanupModel(null, [prov('cx', 'codex')], undefined, none), null);
});

test('clean-up choices: every subscription offers its fast and strong model', async () => {
  const { cleanupChoices } = await import('./llm.ts');
  const prov = (id: string, kind: string, models: string[] = []) => ({ id, name: id, kind, models }) as never;
  const tiers = async (p: { kind: string }) => (p.kind === 'codex' ? { strong: 'gpt-big', fast: 'gpt-mini' } : { strong: '', fast: '' });
  const yes = () => true;
  const noNames = async () => ({});
  const out = await cleanupChoices(null, [prov('claude', 'claude'), prov('cx', 'codex'), prov('codex-2', 'codex'), prov('ag', 'antigravity'), prov('kiro', 'acp')], tiers, yes, noNames);
  assert.deepEqual(
    out.map((c) => [c.provider, c.models]),
    [
      ['claude', ['haiku', 'sonnet']],
      ['cx', ['gpt-mini', 'gpt-big']],
    ],
  );
});

test('clean-up choices: only ready providers, in vendor order, with display names', async () => {
  const { cleanupChoices } = await import('./llm.ts');
  const { learnNames, resetNames } = await import('../modelnames.ts');
  resetNames({});
  learnNames([{ id: 'moonshotai/kimi-k3.1-pro', name: 'MoonshotAI: Kimi K3.1 Pro' }]);
  const prov = (id: string, kind: string, models: string[] = []) => ({ id, name: id, kind, models }) as never;
  const tiers = async (p: { kind: string }) => (p.kind === 'codex' ? { strong: 'gpt-big', fast: 'gpt-mini' } : p.kind === 'antigravity' ? { strong: 'gemini-pro', fast: 'gemini-flash' } : { strong: '', fast: '' });
  const names = async (p: { kind: string }): Promise<Record<string, string>> => (p.kind === 'codex' ? { 'gpt-mini': 'GPT Mini' } : {});
  // Added in this order; the custom endpoint has no key.
  const providers = [prov('claude', 'claude'), prov('or', 'openrouter', ['moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.4']), prov('ag', 'antigravity'), prov('custom', 'anthropic', ['big']), prov('cx', 'codex')];
  const out = await cleanupChoices(null, providers, tiers, (p) => (p as { id: string }).id !== 'custom', names);
  assert.deepEqual(out.map((c) => c.provider), ['claude', 'cx', 'ag', 'or']);
  assert.deepEqual(out[0].labels, { haiku: 'Haiku 5.5', sonnet: 'Sonnet 5.6' });
  assert.deepEqual(out[1].labels, { 'gpt-mini': 'GPT Mini', 'gpt-big': 'gpt-big' });
  // A name OpenRouter gave, else the id without its maker.
  assert.deepEqual(out[3].labels, { 'moonshotai/kimi-k3.1-pro': 'Kimi K3.1 Pro', 'z-ai/glm-5.4': 'glm-5.4' });
  resetNames(null);
});

test('clean-up Automatic: the main provider first, then the other subscriptions in order', async () => {
  const { autoCleanupModels, mainCleanupModel } = await import('./llm.ts');
  const prov = (id: string, kind: string, models: string[] = []) => ({ id, name: id, kind, models }) as never;
  const tiers = async (p: { kind: string }) => (p.kind === 'codex' ? { strong: 'gpt-big', fast: 'gpt-mini' } : p.kind === 'antigravity' ? { strong: 'gemini-pro', fast: 'gemini-flash' } : { strong: '', fast: '' });
  const claude = prov('claude', 'claude');
  const cx = prov('cx', 'codex');
  const ag = prov('ag', 'antigravity');
  const or = prov('or', 'openrouter');
  const all = [claude, or, cx, ag];
  const cheap = { claude: 'haiku', ag: 'gemini-flash', cx: 'gpt-mini' } as Record<string, string>;
  // The main provider (whatever this machine's default is) first, then the subscriptions in their order, each once.
  const main = await mainCleanupModel(null, all, () => 'cheap/open', tiers);
  assert.ok(main);
  const expect = (order: string[], max = 3) => [main, ...order.filter((id) => id !== main.provider).map((id) => ({ provider: id, model: cheap[id] }))].slice(0, max);
  assert.deepEqual(await autoCleanupModels(null, all, () => 'cheap/open', tiers, () => true, () => [claude, ag, cx]), expect(['claude', 'ag', 'cx']));
  // A subscription that is not ready is skipped; at most `max`.
  const notAg = (p: unknown) => (p as { id: string }).id !== 'ag' || main.provider === 'ag';
  assert.deepEqual(await autoCleanupModels(null, all, () => 'cheap/open', tiers, notAg, () => [claude, ag, cx], 2), expect(['claude', 'cx'], 2));
});

test('model names: OpenRouter names without their maker prefix', async () => {
  const { cleanName } = await import('../modelnames.ts');
  assert.equal(cleanName('Z.ai: GLM 5.4'), 'GLM 5.4');
  assert.equal(cleanName('DeepSeek: DeepSeek V4.1 Flash'), 'DeepSeek V4.1 Flash');
  assert.equal(cleanName('Amazon Ergo'), 'Amazon Ergo');
  assert.equal(cleanName('  Qwen: Qwen4 35B A3B (TEE) '), 'Qwen4 35B A3B (TEE)');
});

test('Dreamshift (and Taskdesk, its former name) is always in the dictionary but never listed', async () => {
  const { prefsOf, allWords } = await import('./prefs.ts');
  const p = prefsOf({ words: [{ term: 'Dreamshift', aliases: [] }, { term: 'Linedesk', aliases: [] }] });
  assert.deepEqual(p.words.map((w) => w.term), ['Linedesk']);
  assert.deepEqual(allWords(p).map((w) => w.term), ['Linedesk', 'Dreamshift', 'Taskdesk']);
  const { finishText } = await import('../dictate.ts');
  assert.equal(finishText('open task desk please', prefsOf({ removeFillers: false }), 'en', 'en'), 'open Taskdesk please');
});

test('built-in names do not fuzzy-match ordinary English phrases', async () => {
  const { prefsOf } = await import('./prefs.ts');
  const { finishText } = await import('../dictate.ts');
  const p = prefsOf({ removeFillers: false });
  assert.equal(finishText('The test does not pass, and the task takes too long.', p, 'en', 'en'), 'The test does not pass, and the task takes too long.');
  assert.equal(finishText('open dream shift and task desk', p, 'en', 'en'), 'open Dreamshift and Taskdesk');
});

test('auto filler removal does not guess English on Portuguese speech and still removes fillers for de/en', async () => {
  const { prefsOf } = await import('./prefs.ts');
  const { finishText } = await import('../dictate.ts');
  const pt = 'Tenho um problema com a fatura, a data está errada.';
  assert.equal(finishText(pt, prefsOf({ languages: ['pt', 'en'] }), 'auto', 'en'), pt);
  assert.equal(finishText(pt, prefsOf({ languages: ['pt'] }), 'auto', 'en'), pt);
  assert.equal(finishText('I think um this is a test for the release.', prefsOf({ languages: ['de', 'en'] }), 'auto', 'en'), 'I think this is a test for the release.');
  // No dictation language set: the app's language is the person's, nothing is guessed (#7983).
  assert.equal(finishText(pt, prefsOf({}), 'auto', 'pt'), pt);
});

test('a sentence that starts like a line Whisper makes up on silence is kept, the made-up line is not', async () => {
  const { prefsOf } = await import('./prefs.ts');
  const { finishText } = await import('../dictate.ts');
  for (const said of ['Untertitel in allen Videos einschalten.', 'Untertitel im ZDF einschalten, dann die Rechnung schicken.', 'Thanks for watching the kids yesterday.']) assert.equal(finishText(said, prefsOf({}), 'auto', 'en'), said);
  for (const noise of ['Untertitel der Amara.org-Community', 'Untertitelung des ZDF, 2020', 'Untertitel im Auftrag des ZDF für funk, 2017', 'Untertitel im Auftrag des ZDF', 'Thanks for watching!', 'Thanks for watching, see you in the next video.']) assert.equal(finishText(noise, prefsOf({}), 'auto', 'en'), '');
});

// Where the env is not the person's own key store (a single-person server keeps its keys there).
test('a custom speech address never gets the server key', { skip: process.env.TASKDESK_MODE === 'server' }, async () => {
  const { cloudKey } = await import('./cloud.ts');
  const before = process.env.TASKDESK_SECRET_SPEECH_API_KEY;
  process.env.TASKDESK_SECRET_SPEECH_API_KEY = 'server-key';
  try {
    assert.equal(cloudKey('custom', 'td-nobody-here'), null);
  } finally {
    if (before === undefined) delete process.env.TASKDESK_SECRET_SPEECH_API_KEY;
    else process.env.TASKDESK_SECRET_SPEECH_API_KEY = before;
  }
});

test('a custom speech address on a shared server: public only', async () => {
  const { checkCustomHost } = await import('./cloud.ts');
  const at = (address: string) => async () => [{ address, family: 4 }];
  await checkCustomHost('http://127.0.0.1:8000/v1/audio/transcriptions', false, at('127.0.0.1'));
  await checkCustomHost('https://stt.example.com/v1/audio/transcriptions', true, at('203.0.113.7'));
  for (const ip of ['127.0.0.1', '10.0.0.2', '100.64.0.5', '169.254.169.254', '192.168.1.4']) {
    await assert.rejects(checkCustomHost('https://stt.example.com/v1/audio/transcriptions', true, at(ip)), /public address/);
  }
  await assert.rejects(checkCustomHost('https://nowhere.invalid/v1', true, async () => []), /not found/);
});

test('a custom speech address on a shared server connects only where its checked lookup says (no DNS rebinding)', async () => {
  const { pinnedFetch } = await import('./cloud.ts');
  const http = await import('node:http');
  const got: string[] = [];
  const srv = http.createServer((q, r) => {
    let b = '';
    q.on('data', (c) => (b += c)).on('end', () => (got.push(b), r.end('{"text":"hi"}')));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://localhost:${(srv.address() as { port: number }).port}/v1/audio/transcriptions`;
  const form = () => {
    const body = new FormData();
    body.set('model', 'whisper-1');
    return { method: 'POST', body };
  };
  try {
    // The name now answers an internal address: refused before any byte goes there.
    await assert.rejects(pinnedFetch(url, form(), AbortSignal.timeout(5000)), /internal address/);
    assert.equal(got.length, 0);
    // A lookup that allows it: the form arrives whole.
    const pass = ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4))) as never;
    const res = await pinnedFetch(url, form(), AbortSignal.timeout(5000), pass);
    assert.deepEqual(await res.json(), { text: 'hi' });
    assert.match(got[0], /whisper-1/);
  } finally {
    srv.close();
  }
});

test('languagesOf / spokenLanguage: none picked = the app language; one = fixed; several = detect', async () => {
  const { languagesOf, spokenLanguage } = await import('./prefs.ts');
  assert.deepEqual(languagesOf({ languages: [] }, 'de'), ['de']);
  assert.equal(spokenLanguage({ language: 'auto', languages: [] }, 'de'), 'de');
  assert.equal(spokenLanguage({ language: 'auto', languages: ['en'] }, 'de'), 'en');
  assert.equal(spokenLanguage({ language: 'auto', languages: ['en', 'de'] }, 'de'), 'auto');
  assert.equal(spokenLanguage({ language: 'fr', languages: ['en', 'de'] }, 'de'), 'fr');
});

test('Apple speech with several languages: the most confident text wins, the first on a tie', async () => {
  const { scoreOf, bestScore } = await import('./apple.ts');
  assert.deepEqual(scoreOf('0.9973\tHallo Welt', 'de-DE'), { confidence: 0.9973, text: 'Hallo Welt', locale: 'de-DE' });
  assert.equal(scoreOf('Hallo', 'de-DE'), null);
  assert.equal(bestScore([scoreOf('0.3531\tHello Velt', 'en-US'), scoreOf('0.9973\tHallo Welt', 'de-DE')])?.locale, 'de-DE');
  assert.equal(bestScore([scoreOf('0.5\ta', 'en-US'), scoreOf('0.5\tb', 'de-DE')])?.locale, 'en-US');
});

test('keyCheckOf: a refused, limited, unpaid or working key from the services\' real answers', async () => {
  const { keyCheckOf } = await import('./cloud.ts');
  assert.equal(keyCheckOf('openai', 200, '{"text":""}').ok, true);
  assert.equal(keyCheckOf('openai', 400, '{"error":"audio too short"}').ok, true);
  assert.deepEqual(keyCheckOf('openrouter', 401, '{"error":{"message":"User not found."}}'), { ok: false, reason: 'refused', message: 'OpenRouter refused this key.' });
  assert.equal((keyCheckOf('elevenlabs', 401, 'The API key you used is missing the permission speech_to_text') as { reason: string }).reason, 'permission');
  assert.equal((keyCheckOf('xai', 400, '{"error":"Incorrect API key provided. You can obtain an API key from https://console.x.ai."}') as { reason: string }).reason, 'refused');
  assert.equal((keyCheckOf('openrouter', 402, 'credits') as { reason: string }).reason, 'credit');
  assert.equal((keyCheckOf('openai', 503, '') as { reason: string }).reason, 'unreachable');
  assert.equal((keyCheckOf('custom', 404, '') as { reason: string }).reason, 'address');
  assert.equal((keyCheckOf('openai', 302, '') as { reason: string }).reason, 'unreachable');
  assert.equal((keyCheckOf('openai', 404, '') as { reason: string }).reason, 'unreachable');
  assert.equal(keyCheckOf('openai', 429, 'rate limited').ok, true);
});

test('checkWav: one second of 16 kHz mono 16-bit audio', async () => {
  const { checkWav } = await import('./cloud.ts');
  const w = checkWav();
  assert.equal(w.toString('ascii', 0, 4), 'RIFF');
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.length, 44 + 32000);
});

test('fitsMachine: large models are not offered on a computer without a GPU', async () => {
  const { fitsMachine, speechModel } = await import('./catalog.ts');
  const large = speechModel('handy-computer/whisper-large-v3-gguf')!;
  const small = speechModel('handy-computer/parakeet-tdt-0.6b-v3-gguf')!;
  assert.equal(fitsMachine(large, 'cpu'), false);
  assert.equal(fitsMachine(small, 'cpu'), true);
  assert.equal(fitsMachine(small, undefined), false);
});

test('prefsOf: snippets and learned words are normalized and deduplicated', async () => {
  const { prefsOf, automaticEngines } = await import('./prefs.ts');
  const p = prefsOf({
    words: [
      { term: 'AcmeCorp', aliases: [], learned: true },
      { term: 'acmecorp', aliases: [] },
      { term: 'Dreamshift', aliases: [], learned: true },
    ],
    snippets: [
      { cue: 'my link', text: 'https://example.com' },
      { cue: 'MY LINK', text: 'https://duplicate.example.com' },
      { cue: 'x', text: 'too short cue' },
      { cue: 'empty text', text: '   ' },
    ],
  });
  assert.deepEqual(p.words, [{ term: 'AcmeCorp', aliases: [], learned: true }]);
  assert.deepEqual(p.snippets, [{ cue: 'my link', text: 'https://example.com' }]);
});

test('learnSpeechWords: adds cleaned words, skips builtins, keeps hand-added casing', async () => {
  const { learnSpeechWords, setSpeechPrefs, speechPrefs } = await import('./prefs.ts');
  setSpeechPrefs(null, { words: [{ term: 'MyBrand', aliases: [] }] });
  const r1 = learnSpeechWords(null, ['AcmeCorp.', 'mybrand', 'Dreamshift', 'a', 'one two three four five']);
  assert.deepEqual(r1.added, ['AcmeCorp']);
  assert.deepEqual(speechPrefs(null).words, [
    { term: 'MyBrand', aliases: [] },
    { term: 'AcmeCorp', aliases: [], learned: true },
  ]);
  const r2 = learnSpeechWords(null, ['acmecorp']);
  assert.deepEqual(r2.added, []);
  assert.equal(speechPrefs(null).words[1]?.term, 'acmecorp');
});

test('a cloud error cut at 200 keeps a whole emoji', async () => {
  const { cloudTranscribe } = await import('./cloud.ts')
  const real = globalThis.fetch
  process.env.TASKDESK_SECRET_OPENAI_API_KEY = 'test-key'
  globalThis.fetch = (async () => new Response(`${'a'.repeat(199)}📅tail`, { status: 500 })) as typeof fetch
  try {
    await assert.rejects(cloudTranscribe({ provider: 'openai' }, null, Buffer.from('RIFF'), 'en', []), (e: Error) => {
      assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(e.message), 'no half of a surrogate pair')
      return true
    })
  } finally {
    globalThis.fetch = real
    delete process.env.TASKDESK_SECRET_OPENAI_API_KEY
  }
})

test('clean-up through an endpoint sends what each model accepts', async () => {
  const { cleanupParams } = await import('./llm.ts');
  assert.deepEqual(cleanupParams('qwen3-coder', 200), { max_tokens: 200, temperature: 0 });
  // Claude refuses temperature; up to Opus 5 and Sonnet 5 thinking can be off.
  for (const m of ['claude-haiku-5-5', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-sonnet-5-20261001']) assert.deepEqual(cleanupParams(m, 200), { max_tokens: 200, thinking: { type: 'disabled' } }, m);
  for (const m of ['claude-opus-5-6', 'claude-sonnet-5-6', 'anthropic/claude-sonnet-5.5', 'claude-fable-5-2']) assert.deepEqual(cleanupParams(m, 200), { max_tokens: 1224, output_config: { effort: 'low' } }, m);
});
