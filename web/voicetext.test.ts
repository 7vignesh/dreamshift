// Dictation into a box (voicetext.ts): where the text goes, and Send while it is still being written down.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
// The service: POST /api/voice gives an id; GET /api/voice/<id>/text gives the text once `ready` is called.
let ready: (text: string) => void = () => {};
let textReady = new Promise<string>((ok) => (ready = ok));
(globalThis as { fetch?: unknown }).fetch = async (url: string, init?: { method?: string }) => {
  const json = (v: unknown) => ({ ok: true, status: 200, json: async () => v });
  if (url.startsWith('/api/voice?') && init?.method === 'POST') return json({ id: 'rec-1', seconds: 2 });
  if (url === '/api/voice/rec-1/text') return json({ state: 'done', text: await textReady });
  throw new Error(`unexpected ${url}`);
};

const v = await import('./voicetext.ts');
const recording = { wav: new Blob([new Uint8Array(44)]), seconds: 2, heard: true };
const tick = () => new Promise((r) => setTimeout(r, 0));

test('insertAt puts the text at the cursor with spaces where needed', () => {
  assert.deepEqual(v.insertAt('', 0, ' Hallo '), { text: 'Hallo', caret: 5 });
  assert.deepEqual(v.insertAt('Bitte prüfen', 5, 'den Deploy'), { text: 'Bitte den Deploy prüfen', caret: 16 });
  assert.deepEqual(v.insertAt('Ende.', 99, 'Weiter'), { text: 'Ende. Weiter', caret: 12 });
  assert.deepEqual(v.insertAt('a ', 2, 'b'), { text: 'a b', caret: 3 });
  assert.deepEqual(v.insertAt('x', 1, '  '), { text: 'x', caret: 1 });
  assert.equal(v.appendSaid('', ' a '), 'a');
  assert.equal(v.appendSaid('Hi \n', 'du'), 'Hi du');
  assert.equal(v.joinSaid(' typed ', ' said '), 'typed\n\nsaid');
  assert.equal(v.joinSaid('', 'said'), 'said');
});

test('insertAt adds no space before the punctuation after the cursor, nor inside brackets and quotes', () => {
  const at = (marked: string, said = 'Anna') => v.insertAt(marked.replace('|', ''), marked.indexOf('|'), said).text;
  assert.equal(at('Send it to|.'), 'Send it to Anna.');
  assert.equal(at('Hi |, how are you?'), 'Hi Anna, how are you?');
  assert.equal(at('Ask someone (|) today'), 'Ask someone (Anna) today');
  assert.equal(at('Call it "|" now'), 'Call it "Anna" now');
  assert.equal(at('Name „|“, bitte'), 'Name „Anna“, bitte');
  assert.equal(at('¿|?', 'Vienes'), '¿Vienes?');
  // The next word still gets its space, also one that starts with a dot or a quote, and so does text after a quote.
  assert.equal(at('open |.env', 'the file'), 'open the file .env');
  assert.equal(at('say |"hello"', 'then'), 'say then "hello"');
  assert.equal(at('He said "no"|', 'twice'), 'He said "no" twice');
  // Punctuation outside ASCII follows without a space too, in any script: Chinese and Japanese, the Devanagari danda.
  assert.equal(at('明天|。', '开会'), '明天开会。');
  assert.equal(at('「|」', '東京'), '「東京」');
  assert.equal(at('मीटिंग |।', 'कल'), 'मीटिंग कल।');
  // Chinese and Japanese go in without spaces, also after their punctuation; next to Latin text they keep them.
  assert.equal(at('我们|下午开会', '明天'), '我们明天下午开会');
  assert.equal(at('好的，|', '明天见'), '好的，明天见');
  assert.equal(at('会議は|です', '十時から'), '会議は十時からです');
  assert.equal(at('Meeting |', '明天'), 'Meeting 明天');
  assert.equal(at('明天|', 'meeting'), '明天 meeting');
  // An opening bracket or quote, or the Spanish "¿", after the cursor still gets its space.
  assert.equal(at('Llamo a |¿vienes?', 'Ana'), 'Llamo a Ana ¿vienes?');
  assert.equal(at('Wort |「引用」', 'dann'), 'Wort dann 「引用」');
  // The cursor lands right after the words, before the punctuation.
  assert.deepEqual(v.insertAt('Send it to.', 10, 'Anna'), { text: 'Send it to Anna.', caret: 15 });
});

test('dictated text joined in the app goes before the file list, as the service joins it (#2503)', async () => {
  const { splitAttachments } = await import('./imagerefs.ts');
  const sent = v.joinSaid('See [image #1]\n\nAttached files (open them with the Read tool):\n- /tmp/a.png (image #1)', 'Make it blue.');
  assert.deepEqual(splitAttachments(sent).files, ['/tmp/a.png']);
  assert.equal(splitAttachments(sent).body, 'See [image #1]\n\nMake it blue.');
});

test('around keeps the box text nearest the cursor, never half an emoji', () => {
  // No cursor (an unfocused box): the end, cut at 1500 without starting on an emoji's second half.
  const value = `${'a'.repeat(10)}🚀${'b'.repeat(1499)}`;
  const d = v.around({ value, selectionStart: null }, false);
  assert.equal(d.before, 'b'.repeat(1499));
  assert.equal(d.after, '');
  // A cursor between the two halves of one emoji.
  const text = 'hello 🚀 world';
  const at = text.indexOf('🚀') + 1;
  assert.deepEqual(v.around({ value: text, selectionStart: at }, true), { before: 'hello ', after: ' world' });
});

test('a text that is ready goes into the open box, else into its saved draft', async () => {
  v._reset();
  const got: string[] = [];
  const close = v.showBox('t1', (s) => got.push(s));
  v.dictate('t1', recording);
  assert.equal(v.working('t1'), 1);
  ready('Erster Satz.');
  for (let i = 0; i < 20 && v.working('t1'); i++) await tick();
  assert.deepEqual(got, ['Erster Satz.']);
  assert.equal(v.working('t1'), 0);
  // The box was left (another task open): the next text waits in the task's draft.
  close();
  textReady = new Promise<string>((ok) => (ready = ok));
  store.set('draft:t1', 'Schon getippt');
  v.dictate('t1', recording);
  ready('Zweiter Satz.');
  for (let i = 0; i < 20 && v.working('t1'); i++) await tick();
  assert.equal(store.get('draft:t1'), 'Schon getippt Zweiter Satz.');
  assert.deepEqual(got, ['Erster Satz.']);
});

test('Send while it is written down takes the recording; its text then goes nowhere else', async () => {
  v._reset();
  textReady = new Promise<string>((ok) => (ready = ok));
  const got: string[] = [];
  v.showBox('t2', (s) => got.push(s));
  assert.equal(v.takeWorking('t2'), null);
  v.dictate('t2', recording);
  const take = v.takeWorking('t2');
  assert.ok(take);
  assert.equal(v.working('t2'), 0);
  assert.equal(await take.rec, 'rec-1');
  ready('Gesendet.');
  assert.equal(await take.text(), 'Gesendet.');
  await tick();
  assert.deepEqual(got, []);
});

test('previewOf keeps the live grey preview until the final text replaces it, or it is dropped/sent', async () => {
  v._reset();
  textReady = new Promise<string>((ok) => (ready = ok));
  const got: string[] = [];
  v.showBox('t4', (s) => got.push(s));
  v.dictate('t4', { wav: new Blob([new Uint8Array(44)]), seconds: 2, heard: true, live: '  Hallo Welt  ' } as never);
  assert.equal(v.previewOf('t4'), 'Hallo Welt');
  ready('Hallo, Welt!');
  for (let i = 0; i < 20 && v.working('t4'); i++) await tick();
  assert.equal(v.previewOf('t4'), '');
  assert.deepEqual(got, ['Hallo, Welt!']);

  // Drop clears the preview immediately.
  textReady = new Promise<string>((ok) => (ready = ok));
  v.dictate('t4', { wav: new Blob([new Uint8Array(44)]), seconds: 1.5, heard: true, live: 'Zweiter Test' } as never);
  assert.equal(v.previewOf('t4'), 'Zweiter Test');
  v.dropWorking('t4');
  assert.equal(v.previewOf('t4'), '');
});

// Start each recording immediately and choose when its transcription finishes.
const { api } = await import('./api.ts');
function dictations(t: TestContext) {
  v._reset();
  store.clear();
  let id = 0;
  const replies: Promise<string>[] = [];
  t.mock.method(api, 'voice', async () => ({ id: String(id++), seconds: recording.seconds }));
  t.mock.method(api, 'voiceText', async (id: string) => ({ state: 'done', text: await replies[Number(id)] }));
  return (box: string, live = '') => {
    let finish!: (text: string | Error) => void;
    replies.push(new Promise<string>((resolve, reject) => {
      finish = (s) => s instanceof Error ? reject(s) : resolve(s);
    }));
    v.dictate(box, { ...recording, live });
    return (text: string | Error) => {
      finish(text);
      return setImmediate(); // Let the transcription's promise callbacks run before the next action.
    };
  };
}

test('a correction that finishes first goes after the original words, in one cursor insertion', async (t) => {
  const record = dictations(t);
  const got: string[] = [];
  v.showBox('new', (s) => got.push(s));
  const first = record('new', 'Monday');
  const next = record('new', 'Tuesday');
  await next('Actually, use Tuesday.');
  assert.deepEqual(got, []);
  assert.equal(v.previewOf('new'), 'Monday Tuesday');
  await first('Schedule it for Monday.');
  assert.deepEqual(got, ['Schedule it for Monday. Actually, use Tuesday.']);
  assert.equal(v.working('new'), 0);
});

test('Send takes the whole pending dictation, including a later part that is already ready', async (t) => {
  const record = dictations(t);
  const first = record('send');
  const next = record('send');
  await next('two');
  const take = v.takeWorking('send');
  assert.ok(take);
  assert.equal(await take.rec, null);
  assert.equal(take.seconds, 4);
  assert.equal(v.takeWorking('send'), null);
  await first('one');
  assert.equal(await take.text(), 'one two');
  assert.equal(store.has('draft:send'), false);
});

test('Drop releases the box and a late result cannot change the next draft', async (t) => {
  const record = dictations(t);
  const first = record('drop');
  const last = record('drop');
  await last('old');
  v.dropWorking('drop');
  const fresh = record('drop');
  await first(new Error('discarded'));
  assert.equal(v.errorOf('drop'), null);
  assert.equal(v.working('drop'), 1);
  await fresh('new');
  assert.equal(store.get('draft:drop'), 'new');
});

test('failed and empty recordings let the next words through', async (t) => {
  const record = dictations(t);
  const first = record('gap');
  const empty = record('gap');
  const last = record('gap');
  await last('kept');
  await first(new Error('no speech'));
  assert.equal(store.has('draft:gap'), false);
  await empty('  ');
  assert.equal(store.get('draft:gap'), 'kept');
  assert.equal(v.errorOf('gap'), 'no speech');
  assert.equal(v.working('gap'), 0);
});

test('a failed transcription shows in the box until dismissed', async () => {
  v._reset();
  (globalThis as { fetch?: unknown }).fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: 'Speech to text is not set up on this Dreamshift.' }) });
  v.dictate('t3', recording);
  for (let i = 0; i < 20 && v.working('t3'); i++) await tick();
  assert.equal(v.errorOf('t3'), 'Speech to text is not set up on this Dreamshift.');
  v.clearError('t3');
  assert.equal(v.errorOf('t3'), null);
});

test('a failed dictation retries the same recording and puts its text in the box', async (t) => {
  v._reset();
  const uploads: Blob[] = [];
  let fail = true;
  t.mock.method(api, 'voice', async (wav: Blob) => {
    uploads.push(wav);
    return { id: String(uploads.length), seconds: 2 };
  });
  t.mock.method(api, 'voiceText', async () => fail ? { state: 'failed', error: 'Transcription failed' } : { state: 'done', text: 'Recovered words' });
  const got: string[] = [];
  v.showBox('reply', (text) => got.push(text));
  v.dictate('reply', recording);
  for (let i = 0; i < 20 && v.working('reply'); i++) await tick();
  assert.equal(v.errorOf('reply'), 'Transcription failed');
  assert.deepEqual(got, []);

  fail = false;
  assert.equal(v.retryFailed('reply'), true);
  for (let i = 0; i < 20 && v.working('reply'); i++) await tick();
  assert.deepEqual(uploads, [recording.wav, recording.wav]);
  assert.deepEqual(got, ['Recovered words']);
  assert.equal(v.errorOf('reply'), null);
});

test('a new dictation keeps an older failed recording until Close discards it', async (t) => {
  v._reset();
  let calls = 0;
  t.mock.method(api, 'voice', async () => {
    if (++calls === 1) throw new Error('Upload failed');
    return { id: String(calls), seconds: 2 };
  });
  t.mock.method(api, 'voiceText', async () => ({ state: 'done', text: 'New words' }));
  const got: string[] = [];
  v.showBox('new', (text) => got.push(text));
  v.dictate('new', recording);
  for (let i = 0; i < 20 && v.working('new'); i++) await tick();
  assert.equal(v.errorOf('new'), 'Upload failed');

  v.dictate('new', recording);
  for (let i = 0; i < 20 && v.working('new'); i++) await tick();
  assert.deepEqual(got, ['New words']);
  assert.equal(v.errorOf('new'), 'Upload failed');
  v.clearError('new');
  assert.equal(v.errorOf('new'), null);
  assert.equal(v.retryFailed('new'), false);
});

test('two failed dictations remain available in recording order', async (t) => {
  const record = dictations(t);
  const first = record('two');
  const second = record('two');
  await second(new Error('second failed'));
  await first(new Error('first failed'));
  assert.equal(v.errorOf('two'), 'first failed');
  v.clearError('two');
  assert.equal(v.errorOf('two'), 'second failed');
  v.clearError('two');
  assert.equal(v.errorOf('two'), null);
});

test("fitQuery: box text for the URL stays under 4 KB encoded, keeping the part next to the cursor", async () => {
  const { fitQuery } = await import("./api.ts");
  const cyr = "Привет ".repeat(250);
  const before = fitQuery(cyr + "КОНЕЦ", "end");
  assert.ok(encodeURIComponent(before).length <= 4000);
  assert.ok(before.endsWith("КОНЕЦ"));
  const after = fitQuery("НАЧАЛО" + cyr, "start");
  assert.ok(after.startsWith("НАЧАЛО"));
  assert.equal(fitQuery("short", "end"), "short");
});

test("fitQuery: a long text with emoji is cut between emoji, not through one", async () => {
  const { fitQuery } = await import("./api.ts");
  for (const text of ["Hi " + "😀".repeat(600) + " see you", "x" + "👍🏽".repeat(400)]) {
    for (const keep of ["start", "end"] as const) {
      const t = fitQuery(text, keep);
      assert.ok(t && encodeURIComponent(t).length <= 4000, `${keep}: ${t.length}`);
    }
  }
});

test('retry a sent dictation after a lost upload without silently skipping part of the message', async (t) => {
  v._reset();
  let uploads = 0;
  t.mock.method(api, 'voice', async () => {
    if (++uploads === 1) throw new TypeError('offline');
    return { id: String(uploads), seconds: 2 };
  });
  t.mock.method(api, 'voiceText', async (id: string) => ({ state: 'done', text: id === '2' ? 'second' : 'first' }));
  v.dictate('chat', recording);
  v.dictate('chat', recording);
  const send = v.takeWorking('chat')!;
  await assert.rejects(send.text(), /offline/);
  assert.equal(await send.text(), 'first second');
  assert.equal(await send.text(), 'first second');
  assert.equal(uploads, 3);
});
