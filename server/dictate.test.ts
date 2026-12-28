// Speech to text in the cloud: no text for silence, and a second try when a model skipped part of the speech.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TASKDESK_MODE = 'server';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-dictate-'));
process.env.HOME = dir;
process.env.TASKDESK_DATA = path.join(dir, 'data');
delete process.env.TASKDESK_SECRET_OPENROUTER_KEY;
process.env.TASKDESK_SECRET_OPENAI_KEY = 'test-key';
const { speechSeconds, hasSpeech, looksCut, transcribe, guessLanguage, heardLanguage, legacyLanguage, needsCleanup, whisperThreads } = await import('./dictate.ts');
const { setSpeechPrefs } = await import('./speech/prefs.ts');

/** A 16 kHz mono 16-bit WAV: `loud` seconds of a 220 Hz tone at about -10 dBFS, then `quiet` seconds of silence. */
function wav(loud: number, quiet = 0): Buffer {
  const n = Math.round((loud + quiet) * 16000);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < loud * 16000; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / 16000) * 10000), 44 + i * 2);
  return b;
}

const words = (n: number) => Array.from({ length: n }, (_, i) => `Wort${i}`).join(' ');

test('speechSeconds counts the loud part only', () => {
  const s = speechSeconds(wav(2, 3));
  assert.ok(s !== null && Math.abs(s - 2) < 0.1, String(s));
  assert.equal(hasSpeech(wav(0, 2)), false);
  assert.equal(hasSpeech(wav(1)), true);
  // Not a 16-bit WAV: unknown, counts as speech.
  assert.equal(speechSeconds(Buffer.from('RIFF....WAVE')), null);
  assert.equal(speechSeconds(Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00fmt \x10\x00\x00\x00')), null);

  // Malformed fmt chunk: 0 channels (previously infinite loop), 0 sample rate, or truncated fmt (previously RangeError).
  const zeroChannels = wav(0.5);
  zeroChannels.writeUInt16LE(0, 22);
  assert.equal(speechSeconds(zeroChannels), null);
  assert.equal(hasSpeech(zeroChannels), true);

  const zeroRate = wav(0.5);
  zeroRate.writeUInt32LE(0, 24);
  assert.equal(speechSeconds(zeroRate), null);

  const truncatedFmt = wav(0.5).subarray(0, 28);
  assert.equal(speechSeconds(truncatedFmt), null);
});

test('looksCut: far too few words for the speech', () => {
  // The lost half of 2026-12-05: 8 words for about 8 s of speech is still normal; 6 words for 12 s is not.
  assert.equal(looksCut(words(30), 8), false);
  assert.equal(looksCut(words(6), 12.3), true);
  assert.equal(looksCut(words(2), 3), false); // short recordings are left alone
  assert.equal(looksCut('', null), false);
});

function fakeOpenAI(reply: Record<string, string>) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: { body: FormData; headers: Record<string, string> }) => {
    if (url.endsWith('/chat/completions')) {
      calls.push('merge');
      if (reply.merge === undefined || reply.merge === 'FAIL') return new Response('busy', { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: reply.merge } }] }), { status: 200 });
    }
    const model = String(init.body.get('model'));
    calls.push(model);
    // Each engine gets its own key.
    assert.equal(init.headers.authorization, url.includes('openrouter') ? 'Bearer or-key' : 'Bearer test-key');
    if (reply[model] === 'FAIL') return new Response('busy', { status: 503 });
    if (reply[model] === 'SLOW')
      return new Promise((_, no) => (init as unknown as { signal: AbortSignal }).signal.addEventListener('abort', () => no(new Error('timeout'))));
    return new Response(JSON.stringify({ text: reply[model] ?? '' }), { status: 200 });
  }) as typeof fetch;
  return calls;
}

test('a complete transcript: one call with gpt-transcribe', async () => {
  const calls = fakeOpenAI({ 'gpt-transcribe': words(40) });
  assert.equal(await transcribe(wav(12), 'auto'), words(40));
  assert.deepEqual(calls, ['gpt-transcribe']);
});

test('a cut transcript goes once more through the second model, the longer one wins', async () => {
  const calls = fakeOpenAI({ 'gpt-transcribe': 'Schick mir das bitte nochmal.', 'whisper-1': words(40) });
  assert.equal(await transcribe(wav(12), 'auto'), words(40));
  assert.deepEqual(calls, ['gpt-transcribe', 'whisper-1']);
});

test('the second model being no better keeps the first transcript', async () => {
  const calls = fakeOpenAI({ 'gpt-transcribe': 'Kurz.', 'whisper-1': '' });
  assert.equal(await transcribe(wav(12), 'auto'), 'Kurz.');
  assert.equal(calls.length, 2);
});

test('a transcript in a language without spaces: complete it takes one call, cut the fuller second one wins', async () => {
  for (const [full, cut] of [
    ['今天下午我们开会讨论了新版本的发布计划，然后决定下周一上线。', '今天下午。'],
    ['今日は会議で新しいバージョンのリリース計画について話し合いました。', '今日は。'],
    ['วันนี้เราประชุมกันเรื่องแผนการเปิดตัวเวอร์ชันใหม่และตัดสินใจเปิดตัววันจันทร์หน้า', 'วันนี้เรา'],
  ]) {
    let calls = fakeOpenAI({ 'gpt-transcribe': full });
    assert.equal(await transcribe(wav(6), 'auto'), full);
    assert.deepEqual(calls, ['gpt-transcribe']);
    calls = fakeOpenAI({ 'gpt-transcribe': cut, 'whisper-1': full });
    assert.equal(await transcribe(wav(6), 'auto'), full);
    assert.deepEqual(calls, ['gpt-transcribe', 'whisper-1']);
  }
});

test('silence never goes to the cloud', async () => {
  const calls = fakeOpenAI({ 'gpt-transcribe': 'Dzień dobry.' });
  assert.equal(await transcribe(wav(0, 3), 'auto'), '');
  assert.equal(calls.length, 0);
});

const VOX = 'mistralai/voxtral-small-transcribe-3-0';

test('voice messages go to Voxtral on OpenRouter first; live dictation stays on gpt-transcribe', async () => {
  process.env.TASKDESK_SECRET_OPENROUTER_KEY = 'or-key';
  try {
    // gpt-transcribe starts at once as the backup; both transcripts are merged into one.
    let calls = fakeOpenAI({ [VOX]: words(40), 'gpt-transcribe': words(38), merge: `${words(39)} merged` });
    assert.equal(await transcribe(wav(12), 'auto', { person: null, voice: true }), `${words(39)} merged`);
    assert.deepEqual([...calls].sort(), ['gpt-transcribe', 'merge', VOX]);
    calls = fakeOpenAI({ 'gpt-transcribe': words(40) });
    assert.equal(await transcribe(wav(12), 'auto'), words(40));
    assert.deepEqual(calls, ['gpt-transcribe']);
  } finally {
    delete process.env.TASKDESK_SECRET_OPENROUTER_KEY;
  }
});

test('merge: same text, a failed or far too short merge keep Voxtral\'s transcript', async () => {
  process.env.TASKDESK_SECRET_OPENROUTER_KEY = 'or-key';
  try {
    let calls = fakeOpenAI({ [VOX]: words(40), 'gpt-transcribe': words(40).toUpperCase() + '.' });
    assert.equal(await transcribe(wav(12), 'auto', { voice: true }), words(40));
    assert.ok(!calls.includes('merge'));
    calls = fakeOpenAI({ [VOX]: words(40), 'gpt-transcribe': words(38), merge: 'FAIL' });
    assert.equal(await transcribe(wav(12), 'auto', { voice: true }), words(40));
    assert.ok(calls.includes('merge'));
    fakeOpenAI({ [VOX]: words(40), 'gpt-transcribe': words(38), merge: 'Kurz.' });
    assert.equal(await transcribe(wav(12), 'auto', { voice: true }), words(40));
  } finally {
    delete process.env.TASKDESK_SECRET_OPENROUTER_KEY;
  }
});

test('merge: an answer the model could not finish keeps the first transcript whole', async () => {
  process.env.TASKDESK_SECRET_OPENROUTER_KEY = 'or-key';
  try {
    const first = '今天下午我们开会讨论了新版本的发布计划，然后决定下周一上线。'.repeat(3);
    fakeOpenAI({ [VOX]: first, 'gpt-transcribe': first.replace('下午', '上午') });
    const inner = globalThis.fetch;
    const answer = { choices: [{ finish_reason: 'length', message: { content: `{"text": "${first.slice(0, -10)}` } }] };
    let merged = 0;
    globalThis.fetch = (async (url: string, init: RequestInit) => (url.endsWith('/chat/completions') ? (merged++, new Response(JSON.stringify(answer))) : inner(url, init))) as typeof fetch;
    assert.equal(await transcribe(wav(12), 'auto', { voice: true }), first);
    assert.equal(merged, 1);
  } finally {
    delete process.env.TASKDESK_SECRET_OPENROUTER_KEY;
  }
});

test('merge: transcripts that differ only in vowel signs (Hindi, Lao) are not the same text', async () => {
  process.env.TASKDESK_SECRET_OPENROUTER_KEY = 'or-key';
  try {
    for (const [first, second] of [['मुझे दान में फोन करना', 'मुझे दिन में फोन करना'], ['ມື້ນີ້ມີປາ', 'ມື້ນີ້ມືປາ']]) {
      const calls = fakeOpenAI({ [VOX]: first, 'gpt-transcribe': second, merge: second });
      assert.equal(await transcribe(wav(3), 'auto', { voice: true }), second);
      assert.ok(calls.includes('merge'));
    }
    // The same text with an accent written as its own character needs no merge.
    const calls = fakeOpenAI({ [VOX]: 'Schönen Gruß', 'gpt-transcribe': 'Scho\u0308nen Gruß' });
    assert.equal(await transcribe(wav(3), 'auto', { voice: true }), 'Schönen Gruß');
    assert.ok(!calls.includes('merge'));
  } finally {
    delete process.env.TASKDESK_SECRET_OPENROUTER_KEY;
  }
});

test('OpenRouter down: the voice message goes to OpenAI; a cut Voxtral transcript gets a second try there', async () => {
  process.env.TASKDESK_SECRET_OPENROUTER_KEY = 'or-key';
  try {
    let calls = fakeOpenAI({ [VOX]: 'FAIL', 'gpt-transcribe': words(40) });
    assert.equal(await transcribe(wav(12), 'auto', { voice: true }), words(40));
    assert.deepEqual([...calls].sort(), ['gpt-transcribe', VOX]);
    calls = fakeOpenAI({ [VOX]: 'Kurz.', 'gpt-transcribe': words(40) });
    assert.equal(await transcribe(wav(12), 'auto', { voice: true }), words(40));
    assert.deepEqual([...calls].sort(), ['gpt-transcribe', VOX]);
  } finally {
    delete process.env.TASKDESK_SECRET_OPENROUTER_KEY;
  }
});

test('without an OpenRouter key a voice message goes to OpenAI', async () => {
  const calls = fakeOpenAI({ 'gpt-transcribe': words(40) });
  assert.equal(await transcribe(wav(12), 'auto', { person: null, voice: true }), words(40));
  assert.deepEqual(calls, ['gpt-transcribe']);
});

test('Voxtral too slow: the backup that started with it answers', async () => {
  process.env.TASKDESK_SECRET_OPENROUTER_KEY = 'or-key';
  process.env.TASKDESK_VOICE_STT_WAIT_MS = '200';
  try {
    const calls = fakeOpenAI({ [VOX]: 'SLOW', 'gpt-transcribe': words(40) });
    const t0 = Date.now();
    const alive = setInterval(() => {}, 50); // AbortSignal.timeout does not hold the process open
    after(() => clearInterval(alive));
    assert.equal(await transcribe(wav(12), 'auto', { voice: true }), words(40));
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(calls.length, 2);
  } finally {
    delete process.env.TASKDESK_SECRET_OPENROUTER_KEY;
    delete process.env.TASKDESK_VOICE_STT_WAIT_MS;
  }
});

test('a server with only an OpenRouter key dictates through it too', async () => {
  const oa = process.env.TASKDESK_SECRET_OPENAI_KEY;
  delete process.env.TASKDESK_SECRET_OPENAI_KEY;
  process.env.TASKDESK_SECRET_OPENROUTER_KEY = 'or-key';
  try {
    const calls = fakeOpenAI({ [VOX]: words(40) });
    assert.equal(await transcribe(wav(12), 'auto'), words(40));
    assert.deepEqual(calls, [VOX]);
  } finally {
    process.env.TASKDESK_SECRET_OPENAI_KEY = oa;
    delete process.env.TASKDESK_SECRET_OPENROUTER_KEY;
  }
});

/** What one transcription sends to its engine: the `language` and `prompt` form fields. */
async function sent(language: string): Promise<{ language: string | null; prompt: string }> {
  let form = new FormData();
  globalThis.fetch = (async (_url: string, init: { body: FormData }) => {
    form = init.body;
    return new Response(JSON.stringify({ text: words(40) }), { status: 200 });
  }) as typeof fetch;
  await transcribe(wav(12), language);
  return { language: form.get('language') as string | null, prompt: String(form.get('prompt')) };
}

test('a fixed language reaches the Automatic engines; only German and English, or a German speaker, get the mixed-language hint', async () => {
  const mixed = 'Deutsch und Englisch, oft gemischt.';
  // Before, only "de" and "en" were sent: Turkish or French was detected, next to a prompt that named German and English.
  for (const code of ['tr', 'fr']) {
    const s = await sent(code);
    assert.equal(s.language, code);
    assert.ok(!s.prompt.includes(mixed), s.prompt);
    assert.ok(s.prompt.includes('Dreamshift')); // the vocabulary still goes along
  }
  for (const code of ['de', 'en']) {
    const s = await sent(code);
    assert.equal(s.language, code);
    assert.ok(s.prompt.startsWith(mixed));
  }
  assert.equal((await sent('pt-BR')).language, 'pt');
  // A code Whisper does not know is detected, as before; the hint names German, so it needs a person who speaks it.
  const unknown = await sent('xx');
  assert.equal(unknown.language, null);
  assert.ok(!unknown.prompt.includes(mixed), unknown.prompt);
  // Several languages are detected too: German and English keep the hint, French and English get the vocabulary only.
  const { setSpeechPrefs } = await import('./speech/prefs.ts');
  try {
    setSpeechPrefs(null, { languages: ['de', 'en'] });
    const both = await sent('auto');
    assert.equal(both.language, null);
    assert.ok(both.prompt.startsWith(mixed));
    setSpeechPrefs(null, { languages: ['fr', 'en'] });
    const french = await sent('auto');
    assert.equal(french.language, null);
    assert.ok(!french.prompt.includes(mixed), french.prompt);
    assert.ok(french.prompt.includes('Dreamshift'));
  } finally {
    setSpeechPrefs(null, { languages: [] });
  }
});

test('an engine that refuses the language code is asked again without it (Voxtral refuses he, sw, cy, …)', async () => {
  const calls: (string | null)[] = [];
  globalThis.fetch = (async (_url: string, init: { body: FormData }) => {
    const lang = init.body.get('language') as string | null;
    calls.push(lang);
    if (lang) return new Response(JSON.stringify({ error: { message: `HTTP 400: Model does not support language '${lang}'` } }), { status: 400 });
    return new Response(JSON.stringify({ text: words(40) }), { status: 200 });
  }) as typeof fetch;
  assert.equal(await transcribe(wav(12), 'sw'), words(40));
  assert.deepEqual(calls, ['sw', null]);
  // Another 400 is no language problem: no second call.
  calls.length = 0;
  globalThis.fetch = (async (_url: string, init: { body: FormData }) => {
    calls.push(init.body.get('language') as string | null);
    return new Response(`${'f'.repeat(199)}📅tail`, { status: 400 });
  }) as typeof fetch;
  // The engine's answer is cut at 200 for the error: never through an emoji.
  await assert.rejects(transcribe(wav(12), 'sw'), (e: Error) => {
    assert.ok(!/[\uD800-\uDBFF]/.test(e.message), 'no half of a surrogate pair');
    return true;
  });
  assert.ok(calls.every((l) => l === 'sw'), String(calls));
  globalThis.fetch = (async () => new Response(`${'g'.repeat(199)}📅tail`, { status: 500 })) as typeof fetch;
  await assert.rejects(transcribe(wav(12), 'sw'), (e: Error) => {
    assert.ok(!/[\uD800-\uDBFF]/.test(e.message), 'no half of a surrogate pair');
    return true;
  });
});

test("legacyLanguage: Whisper's two-letter code, else auto", () => {
  assert.equal(legacyLanguage('tr'), 'tr');
  assert.equal(legacyLanguage('pt-BR'), 'pt');
  assert.equal(legacyLanguage('EN'), 'en');
  assert.equal(legacyLanguage('auto'), 'auto');
  assert.equal(legacyLanguage('haw'), 'auto'); // three letters: the cloud engines take two
  assert.equal(legacyLanguage('xx'), 'auto');
});

test('guessLanguage: German, English, or unsure; /api/dictate answers it only for a person who speaks those', () => {
  assert.equal(guessLanguage('Kannst du das bitte morgen erledigen und mir Bescheid geben?'), 'de');
  assert.equal(guessLanguage('Ich will den Pull Request heute mergen, also deploy auf Staging.'), 'de');
  assert.equal(guessLanguage('Can you please ship the fix today and tell the team?'), 'en');
  assert.equal(guessLanguage('Okay, Dreamshift.'), null);
  assert.equal(guessLanguage('Merge Staging Deploy Sentry Slack Linear'), null);
  // It knows no other language: French and Spanish have "on" and "a" too, and read as English to it. The desktop app
  // asks for the answered language for the rest of the dictation, so a person who speaks them gets no answer.
  const french = 'On a un problème avec la page de connexion';
  const spanish = 'Voy a revisar el error y a subir el arreglo';
  assert.equal(guessLanguage(french), 'en');
  try {
    setSpeechPrefs(null, { languages: ['fr'] });
    assert.equal(heardLanguage(french), null);
    setSpeechPrefs(null, { languages: ['es', 'en'] });
    assert.equal(heardLanguage(spanish), null);
    setSpeechPrefs(null, { languages: ['de', 'en'] });
    assert.equal(heardLanguage('Can you please ship the fix today and tell the team?'), 'en');
  } finally {
    setSpeechPrefs(null, { languages: [] });
  }
  assert.equal(heardLanguage('Kannst du das bitte morgen erledigen und mir Bescheid geben?'), 'de');
});

test('needsCleanup: only text with something to fix goes to the model', () => {
  // whisper's usual output: punctuated, no fillers
  assert.equal(needsCleanup('Kannst du das bitte morgen erledigen und mir Bescheid geben, ob das geklappt hat?'), false);
  assert.equal(needsCleanup('Wir treffen uns um 10 Uhr, um die neue Version zu besprechen.'), false);
  assert.equal(needsCleanup('Okay, dann mach bitte als nächstes einen PR.'), false);
  assert.equal(needsCleanup('Can you please ship the fix today and tell the team?'), false);
  // fillers, self-corrections, spoken lists, repeated words
  assert.equal(needsCleanup('Ähm, kannst du das bitte morgen erledigen?'), true);
  assert.equal(needsCleanup('So um, I think we should ship it.'), true);
  assert.equal(needsCleanup('Am Montag, nein, ich meine am Dienstag.'), true);
  assert.equal(needsCleanup('Erstens die Rechnung, zweitens der Termin.'), true);
  assert.equal(needsCleanup('We should ship the the fix today.'), true);
  assert.equal(needsCleanup('Also ich wollte fragen, ob das geht.'), true);
});

test('whisper-server gets no more threads than the machine has cores, and 8 at most', () => {
  assert.equal(whisperThreads(4), 4);
  assert.equal(whisperThreads(2), 2);
  assert.equal(whisperThreads(8), 8);
  assert.equal(whisperThreads(16), 8);
  assert.equal(whisperThreads(0), 1);
  assert.ok(whisperThreads() >= 1 && whisperThreads() <= 8);
});

test('TASKDESK_OPENAI_BASE_URL: transcription and merge go to that endpoint', async () => {
  process.env.TASKDESK_OPENAI_BASE_URL = 'https://gw.example.com/v1/';
  const urls: string[] = [];
  const fake = globalThis.fetch;
  try {
    fakeOpenAI({ 'gpt-transcribe': words(40) });
    const inner = globalThis.fetch;
    globalThis.fetch = ((url: string, init: RequestInit) => (urls.push(url), inner(url, init))) as typeof fetch;
    assert.equal(await transcribe(wav(12), 'auto'), words(40));
    assert.deepEqual(urls, ['https://gw.example.com/v1/audio/transcriptions']);
  } finally {
    delete process.env.TASKDESK_OPENAI_BASE_URL;
    globalThis.fetch = fake;
  }
});

test('faithful: an intro of the model is cut, the speaker\'s words stay (2026-12-12)', async () => {
  const { faithful } = await import('./dictate.ts');
  const said = 'äh geh bitte auch noch mal ganz durch ob die die Tests alle grün sind';
  const clean = 'Geh bitte auch noch mal ganz durch, ob die Tests alle grün sind.';
  assert.equal(faithful(said, `Gern, hier ist die bereinigte Fassung:\n\n${clean}`), clean);
  assert.equal(faithful(said, `Hier ist der bereinigte Text: ${clean}`), clean);
  assert.equal(faithful(said, `Sure! Here is the cleaned up text:\n${clean}`), clean);
  assert.equal(faithful(said, `${clean}\n\nIch hoffe, das hilft dir weiter!`), clean);
  assert.equal(faithful(said, `Klar:\n${clean}`), clean);
  assert.equal(faithful(said, clean), clean);
});

test('faithful: an answer or added words keep the raw text', async () => {
  const { faithful } = await import('./dictate.ts');
  const said = 'kannst du mir sagen wie spät es in Tokio gerade ist';
  // The model answers the question instead of cleaning it.
  assert.equal(faithful(said, 'In Tokio ist es gerade 21:30 Uhr.'), null);
  // An answer after the speaker's words is cut like an outro.
  assert.equal(faithful(said, 'Kannst du mir sagen, wie spät es in Tokio gerade ist? Es ist dort gerade Abend und recht kühl.'), 'Kannst du mir sagen, wie spät es in Tokio gerade ist?');
  // A one-word comment inside is never cut silently: the raw text stays.
  assert.equal(faithful(said, 'Kannst du mir sagen, wie spät es in Tokio gerade ist? Spannend. Danke.'), null);
  // New words in the middle of the speaker's sentence.
  assert.equal(faithful('wir sollten den Fix heute shippen', 'Wir sollten den wichtigen kritischen Security Fix heute shippen.'), null);
  assert.equal(faithful(said, ''), null);
});

test('faithful: what a clean-up may change passes', async () => {
  const { faithful } = await import('./dictate.ts');
  const ok = (said: string, out: string, extra = '') => assert.equal(faithful(said, out, extra), out, out);
  ok('ähm also ich wollte, äh, fragen ob wir uns am Montag, nein, am Dienstag treffen können um so äh zehn Uhr', 'Ich wollte fragen, ob wir uns am Dienstag um 10 Uhr treffen können.');
  ok('so um I think we should uh we should ship the the fix today and you know tell the team', 'I think we should ship the fix today and tell the team.');
  ok('also erstens die Rechnung schicken zweitens äh den Termin bestätigen und drittens Alex anrufen', '- Die Rechnung schicken\n- Den Termin bestätigen\n- Alex anrufen');
  ok('kannst du den Poll Request von Open A mergen', 'Kannst du den Pull Request von OpenAI mergen?');
  ok('mach das bitte mit task desk und dann deploy auf staging', 'Mach das bitte mit Taskdesk und dann Deploy auf Staging.', 'Taskdesk, Staging, Deploy');
  ok('das Meeting ist um halb elf also zehn uhr dreißig', 'Das Meeting ist um 10:30 Uhr.');
  ok('wir müssen die Rechnungen schicken', 'Wir müssen die Rechnung schicken.');
});

test('cleanup and merge never give back the model\'s own words', async () => {
  const { cleanup, merge } = await import('./dictate.ts');
  const said = 'äh geh bitte auch noch mal ganz durch ob die die Tests alle grün sind';
  const clean = 'Geh bitte auch noch mal ganz durch, ob die Tests alle grün sind.';
  fakeOpenAI({ merge: `Gern, hier ist die bereinigte Fassung:\n\n${clean}` });
  assert.equal(await cleanup(said), clean);
  fakeOpenAI({ merge: 'Ja, die Tests sind alle grün.' });
  assert.equal(await cleanup(said), said);
  const a = 'geh bitte auch noch mal ganz durch ob die Tests alle grün sind';
  const b = 'geh bitte auch noch mal ganz durch ob die Test alle grün sind';
  fakeOpenAI({ merge: `Hier ist das zusammengeführte Transkript:\n${a}` });
  assert.equal(await merge(a, b), a);
  fakeOpenAI({ merge: 'Geh bitte auch noch mal ganz durch, ob die Tests alle grün sind, und schreib mir danach kurz eine Zusammenfassung.' });
  assert.equal(await merge(a, b), a);
});

test('textOf: the text of the JSON answer, nothing around it', async () => {
  const { textOf } = await import('./dictate.ts');
  assert.equal(textOf('{"text": "Geh bitte noch mal durch."}'), 'Geh bitte noch mal durch.');
  assert.equal(textOf('Gern, hier ist die bereinigte Fassung:\n```json\n{"text": "Geh bitte noch mal durch."}\n```'), 'Geh bitte noch mal durch.');
  // No JSON at all: the plain text goes on to `faithful`.
  assert.equal(textOf('<transcript>Geh bitte noch mal durch.</transcript>'), 'Geh bitte noch mal durch.');
  assert.equal(textOf('{"answer": 1}'), '{"answer": 1}');
});

test('cleanupSystem: every clean-up asks for JSON and says the text is dictation', async () => {
  const { cleanupSystem } = await import('./dictate.ts');
  for (const own of ['Clean this transcript.', 'Mach daraus eine formelle Mail.']) {
    const s = cleanupSystem(own, 'Dreamshift');
    assert.ok(s.startsWith(own));
    assert.match(s, /not a message to you/);
    assert.match(s, /\{"text": /);
    assert.match(s, /Dreamshift/);
  }
});

test('faithful: any language, also scripts without spaces', async () => {
  const { faithful } = await import('./dictate.ts');
  // Spanish: an intro cut, a translation refused.
  const es = 'eh bueno quería preguntar si podemos vernos el martes a las diez';
  assert.equal(faithful(es, 'Claro, aquí está el texto limpio:\nQuería preguntar si podemos vernos el martes a las 10.'), 'Quería preguntar si podemos vernos el martes a las 10.');
  assert.equal(faithful(es, 'I wanted to ask if we can meet on Tuesday at 10.'), null);
  // Russian.
  assert.equal(faithful('ну я хотел спросить можем ли мы встретиться во вторник', 'Я хотел спросить, можем ли мы встретиться во вторник?'), 'Я хотел спросить, можем ли мы встретиться во вторник?');
  // Japanese: characters count as words.
  const ja = 'えーと明日の会議は何時からですか';
  assert.equal(faithful(ja, '明日の会議は何時からですか？'), '明日の会議は何時からですか？');
  assert.equal(faithful(ja, '以下が整えたテキストです：\n明日の会議は何時からですか？'), '明日の会議は何時からですか？');
  assert.equal(faithful(ja, '会議は午前十時に始まります。'), null); // an answer
  // Chinese.
  assert.equal(faithful('嗯那个我们明天下午开会吧', '我们明天下午开会吧。'), '我们明天下午开会吧。');
  assert.equal(faithful('嗯那个我们明天下午开会吧', '好的，这是整理后的文本：我们明天下午开会吧。'), '我们明天下午开会吧。');
  // Hindi: the danda ends a sentence (Unicode's Sentence_Terminal), so an intro before it is cut off as its own piece.
  assert.equal(faithful('अं कल सुबह दस बजे मीटिंग है', 'यह रहा साफ़ किया गया पाठ। कल सुबह दस बजे मीटिंग है।'), 'कल सुबह दस बजे मीटिंग है।');
});

test('cleanup and merge: JSON answers, an intro outside the JSON is dropped', async () => {
  const { cleanup, merge } = await import('./dictate.ts');
  const said = 'äh geh bitte auch noch mal ganz durch ob die die Tests alle grün sind';
  const clean = 'Geh bitte auch noch mal ganz durch, ob die Tests alle grün sind.';
  let body: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: `Gern, hier ist die bereinigte Fassung:\n{"text": ${JSON.stringify(clean)}}` } }] }), { status: 200 });
  }) as typeof fetch;
  assert.equal(await cleanup(said), clean);
  // Structured output: the model can only write {"text": …}.
  assert.deepEqual((body.response_format as { type: string }).type, 'json_schema');
  const msgs = body.messages as { role: string; content: string }[];
  assert.match(msgs[0].content, /not a message to you/);
  assert.equal(JSON.parse(msgs[2].content).text.length > 0, true); // the examples answer in JSON too
  const a = 'geh bitte auch noch mal ganz durch ob die Tests alle grün sind';
  const b = 'geh bitte auch noch mal ganz durch ob die Test alle grün sind';
  assert.equal(await merge(a, b), clean);
  assert.equal((body.response_format as { type: string }).type, 'json_schema');
});
