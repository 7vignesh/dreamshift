// Apple's built-in speech to text on the Mac the desktop app runs on, also when Dreamshift itself runs on a server
// (Settings › Voice › "On this Mac: Apple Speech"). The audio stays on this Mac; only the text goes to Dreamshift (its
// dictionary, filler words and clean-up, POST /api/dictate/cleanup with `finish`). The same Swift helper as the Mac's
// own service uses (native/applespeech.swift, server/speech/apple.ts): in the app's bundle
// (Resources/service/bin/taskdesk-applespeech) or built by install.sh (~/.taskdesk/bin/taskdesk-applespeech). macOS 26.
// The choice is this Mac's own (~/.taskdesk/dictation.json `speech: "apple"`), like the iPhone's Speech to text.
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PREPARE_TIMEOUT = 10 * 60_000; // the first time in a language downloads Apple's model
const TRANSCRIBE_TIMEOUT = 2 * 60_000;

/** Where the helper may be, the app's own first. */
function candidates({ resourcesPath = process.resourcesPath, home = os.homedir(), env = process.env } = {}) {
  return [env.TASKDESK_APPLE_SPEECH_BIN, resourcesPath && path.join(resourcesPath, 'service', 'bin', 'taskdesk-applespeech'), path.join(require('./dreamshift-paths.cjs').homeDataDir(home), 'bin', 'taskdesk-applespeech')].filter(Boolean);
}

/** Why Apple's speech to text cannot run on this computer, or null when it can. */
function missing({ platform = process.platform, release = os.release(), exists = isExe, ...o } = {}) {
  if (platform !== 'darwin' && o.env?.TASKDESK_APPLE_SPEECH_ANYOS !== '1') return 'mac-only';
  if (platform === 'darwin' && Number(String(release).split('.')[0]) < 25) return 'needs-macos-26';
  return candidates(o).some(exists) ? null : 'not-in-build';
}

function isExe(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function helper(o = {}) {
  return missing(o) ? null : candidates(o).find(o.exists || isExe) || null;
}

/** Runs the helper: {code, value, error}; code null = killed (timeout). */
function run(bin, args, timeout) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const why = String(stderr || '').trim().split('\n').pop() || '';
      if (err) {
        const code = typeof err.code === 'number' ? err.code : null;
        return resolve({ code, error: code === null ? `timed out after ${Math.round(timeout / 1000)} s` : why || `exit ${code}` });
      }
      try {
        const v = JSON.parse(String(stdout).trim().split('\n').pop() || '');
        if (v && typeof v.value === 'string') return resolve({ code: 0, value: v.value, error: '' });
      } catch {}
      resolve({ code: 1, error: 'the helper gave no answer' });
    });
  });
}

const norm = (id) => String(id || '').trim().replace(/_/g, '-').toLowerCase();
const langOf = (id) => norm(id).split('-')[0];
const HOME_REGION = { en: 'us', zh: 'cn', pt: 'br', ar: 'sa', ko: 'kr', ja: 'jp', sv: 'se', da: 'dk', nb: 'no', uk: 'ua', he: 'il', el: 'gr', cs: 'cz', hi: 'in' };

/** The first of `wanted` (locales or languages, in order) that Apple supports here, as Apple names it. Same rule as
 *  appleLocaleFor in server/speech/apple.ts: the exact locale, else the language in its usual region. */
function pickLocale(available, wanted) {
  for (const w of wanted) {
    const n = norm(w);
    if (!n || n === 'auto') continue;
    const exact = available.find((a) => norm(a) === n);
    if (exact) return exact;
    const lang = langOf(n);
    const same = available.filter((a) => langOf(a) === lang);
    if (same.length) return same.find((a) => norm(a) === `${lang}-${HOME_REGION[lang] ?? lang}`) ?? same[0];
  }
  return undefined;
}

/** The helper's `score` answer "<confidence>\t<text>" as {confidence, text}; null when it is not one. */
function parseScore(value) {
  const s = String(value ?? '');
  const tab = s.indexOf('\t');
  const confidence = tab > 0 ? Number(s.slice(0, tab)) : NaN;
  return Number.isFinite(confidence) ? { confidence, text: s.slice(tab + 1).trim() } : null;
}

/** The most confident of the results; on a tie the earlier one (the person's first language). */
function bestScore(results) {
  return results.reduce((best, r) => (r && (!best || r.confidence > best.confidence) ? r : best), null);
}

/** 16 kHz mono 16-bit PCM bytes wrapped in a 44-byte WAV header (for the live fallback when an older helper has no `stream`). */
function pcmToWav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** At most this many languages are tried at once: each one runs Apple's model on the whole recording. */
const MAX_DETECT = 3;
const LIVE_FALLBACK_MS = 900;
const LIVE_MAX_BYTES = 16000 * 2 * 60; // 60 s of 16 kHz mono 16-bit PCM

function create(o = {}) {
  let locales = null;
  const prepared = new Map();
  let queue = Promise.resolve();

  async function available() {
    const bin = helper(o);
    if (!bin) return [];
    if (locales) return locales;
    const r = await run(bin, ['available'], 60_000);
    if (r.code === 0) locales = [...new Set(String(r.value).split(',').map((s) => s.trim()).filter(Boolean))];
    else if (r.code === 3) locales = [];
    return locales ?? [];
  }

  /** {available, why, locales}: for Settings › Voice. */
  async function status() {
    const why = missing(o);
    return { available: !why, why, locales: why ? [] : await available() };
  }

  /** Apple's model for `locale` is on this Mac (the first time downloads it). One at a time. */
  function prepare(bin, locale) {
    if (prepared.has(locale)) return Promise.resolve(prepared.get(locale));
    const p = queue.then(async () => {
      const r = await run(bin, ['prepare', locale], PREPARE_TIMEOUT);
      if (r.code === 0 && r.value) {
        prepared.set(locale, r.value);
        return r.value;
      }
      if (r.code === 2) throw new Error("Apple's speech to text does not support this language");
      if (r.code === 3) throw new Error("Apple's speech to text is not available on this Mac (it needs macOS 26)");
      throw new Error(`Apple's speech model could not be downloaded: ${r.error}`);
    });
    queue = p.catch(() => {});
    return p;
  }

  /** The text of a 16-bit mono WAV. `wanted`: languages in order (the one heard first, then the person's). `detect`:
   *  the person's languages when they speak several; Apple cannot tell the language itself, so each one runs and the
   *  text Apple is most confident in wins. */
  async function transcribe(wav, wanted, detect = []) {
    const bin = helper(o);
    if (!bin) throw new Error("Apple's speech to text is not available on this Mac (it needs macOS 26)");
    const avail = await available();
    const options = [...new Set(detect.map((d) => pickLocale(avail, [d])).filter(Boolean))].slice(0, MAX_DETECT);
    if (options.length > 1) {
      const found = await detectAndTranscribe(bin, wav, options);
      if (found) return found;
    }
    const locale = pickLocale(await available(), wanted);
    if (!locale) throw new Error("Apple's speech to text does not support your language");
    const ready = await prepare(bin, locale);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-applespeech-'));
    const file = path.join(dir, 'audio.wav');
    try {
      fs.writeFileSync(file, wav, { mode: 0o600 });
      const r = await run(bin, ['transcribe', ready, file], TRANSCRIBE_TIMEOUT);
      if (r.code === 0) return { text: String(r.value).trim(), locale: ready };
      throw new Error(`Apple's speech to text failed: ${r.error}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Each locale in parallel with `score`; null when the helper has no `score` yet (an older build). */
  async function detectAndTranscribe(bin, wav, options) {
    const ready = [];
    for (const l of options) ready.push(await prepare(bin, l).catch(() => null));
    const locales = ready.filter(Boolean);
    if (locales.length < 2) return null;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-applespeech-'));
    const file = path.join(dir, 'audio.wav');
    try {
      fs.writeFileSync(file, wav, { mode: 0o600 });
      const runs = await Promise.all(locales.map((l) => run(bin, ['score', l, file], TRANSCRIBE_TIMEOUT)));
      const best = bestScore(runs.map((r, i) => (r.code === 0 ? { ...parseScore(r.value), locale: locales[i] } : null)).filter((r) => r && Number.isFinite(r.confidence)));
      return best ? { text: best.text, locale: best.locale, confidence: best.confidence } : null;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Live on-device transcription while recording: streams 16 kHz mono 16-bit PCM into `taskdesk-applespeech stream`,
   *  falling back to periodic `transcribe` when an older helper binary has no `stream` subcommand yet. Returns null
   *  when Apple Speech is unavailable here. `stop()` waits until the recognizer has exited so the final transcription
   *  never hits macOS's concurrent-recognizer limit. */
  async function startLive(wanted, detect = [], onText = () => {}) {
    const bin = helper(o);
    if (!bin) return null;
    const avail = await available();
    const options = [...new Set(detect.map((d) => pickLocale(avail, [d])).filter(Boolean))].slice(0, MAX_DETECT);
    const localesToRun = options.length > 1 ? options : [pickLocale(avail, wanted)].filter(Boolean);
    if (!localesToRun.length) return null;
    const readyList = [];
    for (const l of localesToRun) {
      const r = await prepare(bin, l).catch(() => null);
      if (r) readyList.push(r);
    }
    if (!readyList.length) return null;

    let stopped = false;
    let streamOk = false;
    let pcmChunks = [];
    let pcmBytes = 0;
    let totalPcmBytes = 0;
    let lastFallbackBytes = 0;
    let fallbackBusy = false;
    let fallbackTimer = null;
    let fallbackInFlight = null;
    let stopPromise = null;

    const child = spawn(bin, ['stream', ...readyList], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    let outBuf = '';
    const exited = new Promise((resolve) => {
      child.once('close', (code) => resolve(code));
      // A helper that cannot start (missing binary) never closes: settle stop() anyway.
      child.once('error', () => resolve(-1));
    });

    const runFallback = () => {
      if (stopped || fallbackBusy || totalPcmBytes <= lastFallbackBytes || pcmBytes < 16000) return;
      fallbackBusy = true;
      lastFallbackBytes = totalPcmBytes;
      const wav = pcmToWav(Buffer.concat(pcmChunks));
      const p = transcribe(wav, wanted, detect)
        .then((r) => {
          if (stopped) return;
          if (r?.text) onText(r.text);
        })
        .catch(() => {})
        .finally(() => {
          fallbackBusy = false;
          if (fallbackInFlight === p) fallbackInFlight = null;
        });
      fallbackInFlight = p;
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      let nl;
      while ((nl = outBuf.indexOf('\n')) >= 0) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const v = JSON.parse(line);
          if (v && typeof v.live === 'string') {
            if (!streamOk) {
              streamOk = true;
              pcmChunks = [];
              pcmBytes = 0;
              totalPcmBytes = 0;
            }
            if (!stopped) onText(v.live);
          }
        } catch {}
      }
    });

    void exited.then((code) => {
      if (stopped || streamOk || code === 0) return;
      // Older helper binary without `stream`: fall back to periodic `transcribe`.
      fallbackTimer = setInterval(runFallback, o.liveFallbackMs || LIVE_FALLBACK_MS);
      fallbackTimer.unref?.();
      runFallback();
    });

    return {
      push(buf) {
        if (stopped || !buf || !buf.length) return;
        const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        if (!streamOk) {
          pcmChunks.push(b);
          pcmBytes += b.length;
          totalPcmBytes += b.length;
          while (pcmBytes > LIVE_MAX_BYTES && pcmChunks.length > 1) {
            pcmBytes -= pcmChunks.shift().length;
          }
        }
        if (!child.killed && child.exitCode === null && child.stdin.writable) {
          try {
            child.stdin.write(b);
          } catch {}
        }
      },
      stop() {
        if (stopPromise) return stopPromise;
        stopped = true;
        if (fallbackTimer) {
          clearInterval(fallbackTimer);
          fallbackTimer = null;
        }
        pcmChunks = [];
        pcmBytes = 0;
        totalPcmBytes = 0;
        try {
          child.stdin.end();
        } catch {}
        stopPromise = (async () => {
          const killer = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill('SIGKILL');
            } catch {}
          }, 600);
          killer.unref?.();
          await exited;
          clearTimeout(killer);
          if (fallbackInFlight) {
            await Promise.race([fallbackInFlight, new Promise((r) => setTimeout(r, 1500))]);
          }
        })();
        return stopPromise;
      },
    };
  }

  return { status, transcribe, startLive };
}

module.exports = { create, missing, pickLocale, candidates, parseScore, bestScore, pcmToWav };
