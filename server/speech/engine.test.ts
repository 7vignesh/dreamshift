// Cancelling one local transcription leaves the others alone (engine.ts). The real worker runs with a stand-in for
// transcribe-cpp: a run notes that it started, ends once the file `go` is there and answers with its model's name.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-speechengine-'));
const lib = path.join(dir, 'transcribe.mjs');
fs.writeFileSync(
  lib,
  `import fs from 'node:fs';
const later = (ms) => new Promise((r) => setTimeout(r, ms));
export class TranscribeModel {
  static async load(file) { return new TranscribeModel(file); }
  constructor(file) {
    this.file = file;
    this.backend = 'cpu';
    this.arch = 'fake';
    this.capabilities = { languages: [], maxAudioMs: 60000 };
  }
  supports() { return false; }
  dispose() {}
  createSession() {
    return { run: async () => { fs.appendFileSync(process.env.TD_TEST_RUNS, this.file + ' '); while (!fs.existsSync(process.env.TD_TEST_GO)) await later(20); return { text: this.file }; }, dispose() {} };
  }
}
export const getAvailableBackendsAsync = async () => [];
`,
);
const runs = path.join(dir, 'runs');
const go = path.join(dir, 'go');
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.TASKDESK_TRANSCRIBE_MODULE = pathToFileURL(lib).href;
process.env.TD_TEST_RUNS = runs;
process.env.TD_TEST_GO = go;
fs.mkdirSync(path.join(dir, 'data'), { recursive: true });

// Each diagnostic report the engine asks for: whether its network part (a DNS lookup per open connection) was off.
const reports: unknown[] = [];
const report = process.report as NodeJS.ProcessReport & { excludeNetwork?: boolean };
const { getReport } = report;
report.getReport = (err) => {
  reports.push(report.excludeNetwork);
  return getReport.call(report, err);
};

const { until } = await import('../testuntil.ts');
const { benchWav } = await import('./bench.ts');
const { engineSupported, localTranscribe, stopEngine } = await import('./engine.ts');
after(() => {
  stopEngine();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const wav = benchWav(1);
const started = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split(' ') : []);
const say = (model: string, signal?: AbortSignal) => localTranscribe(wav, { model, vad: null, filterSilence: false, language: 'auto', translate: false, vocabulary: [] }, signal).then((r) => r.text, (e: Error) => e.message);

test('the glibc check reads the report once and without its DNS lookups', () => {
  engineSupported();
  engineSupported();
  assert.deepEqual(reports, process.platform === 'linux' ? [true] : []);
});

test('a cancel stops only its own transcription, waiting or running', { skip: !engineSupported() && 'no local speech to text here' }, async () => {
  const waits = new AbortController();
  const a = say('a');
  const b = say('b', waits.signal);
  await until('a runs', () => started().includes('a'), 20_000);
  waits.abort();
  assert.equal(await b, 'Cancelled', 'at once, while a still runs');
  fs.writeFileSync(go, '');
  assert.equal(await a, 'a');

  fs.rmSync(go);
  const runs = new AbortController();
  const c = say('c', runs.signal);
  const d = say('d');
  await until('c runs', () => started().includes('c'), 20_000);
  runs.abort();
  const e = say('e');
  fs.writeFileSync(go, '');
  assert.deepEqual(await Promise.all([c, d, e]), ['Cancelled', 'd', 'e']);
  assert.deepEqual(started(), ['a', 'c', 'd', 'e'], 'b never started');
});
