// Apple Speech on the Mac the desktop app runs on (applespeech.cjs), with a fake helper in place of
// native/applespeech.swift.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { until } = require('../server/testuntil.ts');
const { create, missing, pickLocale, parseScore, bestScore, pcmToWav } = require('./applespeech.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-applespeech-app-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function fake(script) {
  const bin = path.join(dir, `helper-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { platform: 'darwin', release: '25.0.0', env: { TASKDESK_APPLE_SPEECH_BIN: bin }, resourcesPath: dir, home: dir };
}

test('missing: macOS 26 only, and a helper must be there', () => {
  assert.equal(missing({ platform: 'win32', env: {} }), 'mac-only');
  assert.equal(missing({ platform: 'darwin', release: '24.6.0', env: {} }), 'needs-macos-26');
  assert.equal(missing({ platform: 'darwin', release: '25.1.0', env: {}, resourcesPath: dir, home: dir }), 'not-in-build');
  assert.equal(missing(fake('exit 0')), null);
});

test('pickLocale: the language heard first, then the person\'s, in Apple\'s names', () => {
  const av = ['de-DE', 'en-GB', 'en-US', 'fr-FR'];
  assert.equal(pickLocale(av, [undefined, 'de', 'en']), 'de-DE');
  assert.equal(pickLocale(av, ['en', 'de']), 'en-US');
  assert.equal(pickLocale(av, ['it', 'en-GB']), 'en-GB');
  assert.equal(pickLocale(av, ['auto', 'it']), undefined);
});

test('transcribe: prepares the language once, sends the WAV, gives the text', async () => {
  const log = path.join(dir, 'calls.log');
  const o = fake(`echo "$1 $2" >> ${log}
case "$1" in
  available) echo '{"value":"de-DE,en-US"}' ;;
  prepare) echo "{\\"value\\":\\"$2\\"}" ;;
  transcribe) [ -s "$3" ] && echo '{"value":" Hallo Welt "}' ;;
esac`);
  const a = create(o);
  assert.deepEqual(await a.status(), { available: true, why: null, locales: ['de-DE', 'en-US'] });
  assert.deepEqual(await a.transcribe(Buffer.alloc(64, 1), ['de', 'en']), { text: 'Hallo Welt', locale: 'de-DE' });
  await a.transcribe(Buffer.alloc(64, 1), ['de']);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split(' ')[0]);
  assert.deepEqual(calls, ['available', 'prepare', 'transcribe', 'transcribe']);
});

test('parseScore / bestScore: confidence and text; the most confident wins, the first on a tie', () => {
  assert.deepEqual(parseScore('0.9973\tHallo Welt'), { confidence: 0.9973, text: 'Hallo Welt' });
  assert.equal(parseScore('Hallo'), null);
  assert.equal(bestScore([{ confidence: 0.35, text: 'a' }, { confidence: 0.99, text: 'b' }]).text, 'b');
  assert.equal(bestScore([{ confidence: 0.5, text: 'a' }, { confidence: 0.5, text: 'b' }]).text, 'a');
});

test('transcribe with several languages: each one runs, the most confident text wins', async () => {
  const o = fake(`case "$1" in
  available) echo '{"value":"de-DE,en-US"}' ;;
  prepare) echo "{\\"value\\":\\"$2\\"}" ;;
  score) if [ "$2" = de-DE ]; then printf '%s\\n' '{"value":"0.9973\\tHallo Welt"}'; else printf '%s\\n' '{"value":"0.3531\\tHello Velt"}'; fi ;;
esac`);
  const a = create(o);
  assert.deepEqual(await a.transcribe(Buffer.alloc(64, 1), ['en', 'de'], ['en', 'de']), { text: 'Hallo Welt', locale: 'de-DE', confidence: 0.9973 });
});

test('transcribe with several languages: an older helper without score falls back to the first language', async () => {
  const o = fake(`case "$1" in
  available) echo '{"value":"de-DE,en-US"}' ;;
  prepare) echo "{\\"value\\":\\"$2\\"}" ;;
  transcribe) echo '{"value":"Hello"}' ;;
  *) echo usage >&2; exit 1 ;;
esac`);
  const a = create(o);
  assert.deepEqual(await a.transcribe(Buffer.alloc(64, 1), ['en', 'de'], ['en', 'de']), { text: 'Hello', locale: 'en-US' });
});

test('transcribe: clear errors', async () => {
  await assert.rejects(create(fake(`[ "$1" = available ] && echo '{"value":"fr-FR"}'`)).transcribe(Buffer.alloc(8), ['de']), /does not support your language/);
  await assert.rejects(create(fake(`[ "$1" = available ] && echo '{"value":"de-DE"}' && exit 0; exit 2`)).transcribe(Buffer.alloc(8), ['de']), /does not support this language/);
  await assert.rejects(create({ platform: 'darwin', release: '24.0.0', env: {} }).transcribe(Buffer.alloc(8), ['de']), /needs macOS 26/);
});

test('startLive: streams live text lines with all detect locales and stops cleanly', async () => {
  const argsLog = path.join(dir, 'stream-args.log');
  const o = fake(`case "$1" in
  available) echo '{"value":"de-DE,en-US"}' ;;
  prepare) echo "{\\"value\\":\\"$2\\"}" ;;
  stream)
    shift
    echo "$@" > ${argsLog}
    echo '{"live":"Hallo"}'
    cat >/dev/null
    ;;
esac`);
  const a = create(o);
  const seen = [];
  const live = await a.startLive(['en', 'de'], ['en', 'de'], (t) => seen.push(t));
  assert.ok(live);
  live.push(Buffer.alloc(3200));
  await until('Apple Speech to emit a stream transcript', () => seen.length, 10_000);
  assert.deepEqual(seen, ['Hallo']);
  assert.equal(fs.readFileSync(argsLog, 'utf8').trim(), 'en-US de-DE');
  await live.stop();
});

test('startLive: falls back to periodic transcribe when an older helper has no stream', async () => {
  const o = {
    ...fake(`case "$1" in
  available) echo '{"value":"de-DE,en-US"}' ;;
  prepare) echo "{\\"value\\":\\"$2\\"}" ;;
  transcribe) echo '{"value":"Fallback text"}' ;;
  *) echo usage >&2; exit 1 ;;
esac`),
    liveFallbackMs: 40,
  };
  const a = create(o);
  const seen = [];
  const live = await a.startLive(['de'], [], (t) => seen.push(t));
  assert.ok(live);
  // Push >= 0.5 s of 16 kHz mono 16-bit PCM (16000 bytes).
  live.push(Buffer.alloc(16000, 1));
  await until('Apple Speech to emit a fallback transcript', () => seen.length, 10_000);
  assert.deepEqual(seen, ['Fallback text']);
  await live.stop();
  assert.equal(pcmToWav(Buffer.alloc(8)).slice(0, 4).toString(), 'RIFF');
});

test('startLive: a UTF-8 character can span helper output chunks', async () => {
  const o = fake(`case "$1" in
  available) echo '{"value":"de-DE"}' ;;
  prepare) echo '{"value":"de-DE"}' ;;
  stream)
    printf '{"live":"started"}\\n{"live":"caf\\303'
    IFS= read -r next
    printf '\\251"}\\n'
    ;;
esac`);
  const a = create(o);
  const seen = [];
  const live = await a.startLive(['de'], [], (text) => seen.push(text));
  assert.ok(live);
  try {
    // The first line and the first byte of "é" are written together. The helper
    // waits for input before writing the next byte, forcing a chunk boundary.
    await until('the first helper message', () => seen.length, 10_000);
    assert.equal(seen[0], 'started');
    live.push(Buffer.from('\n'));
    await until('the split UTF-8 transcript', () => seen.length >= 2, 10_000);
    assert.equal(seen[1], 'café');
  } finally {
    await live.stop();
  }
});

test('startLive: fallback transcription keeps updating past the 60 s buffer cap', async () => {
  const o = {
    ...fake(`case "$1" in
  available) echo '{"value":"de-DE"}' ;;
  prepare) echo '{"value":"de-DE"}' ;;
  transcribe) echo '{"value":"tick"}' ;;
  *) exit 1 ;;
esac`),
    liveFallbackMs: 30,
  };
  const seen = [];
  const live = await create(o).startLive(['de'], [], (t) => seen.push(t));
  assert.ok(live);
  try {
    const sec = Buffer.alloc(32000, 1);
    for (let i = 0; i < 60; i++) live.push(sec);
    await until('first fallback at 60 s cap', () => seen.length >= 1, 10_000);
    live.push(sec);
    await until('second fallback after 60 s cap', () => seen.length >= 2, 10_000);
  } finally {
    await live.stop();
  }
});
