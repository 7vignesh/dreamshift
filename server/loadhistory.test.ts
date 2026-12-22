import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MIN_MINUTES, advise, bucketMinutes, bucketsOf, computerDir, computerSample, cpuSaturated, memTight, parseLine, percentile, prune, readHistory, readPressure, statsOf, summarize, type LoadSample } from './loadhistory.ts';

const T0 = Date.UTC(2026, 0, 10, 0, 0);
const sample = (i: number, over: Partial<LoadSample> = {}): LoadSample => ({ at: T0 + i * 60_000, cpu: 30, load: 2, cores: 8, mem: 50, memGb: 24, disk: 40, memPsi: 0, cpuPsi: 0, tasks: 3, ...over });
/** `n` minutes, of which every k-th is `busy`. */
const day = (n: number, busyEvery: number, busy: Partial<LoadSample>, base: Partial<LoadSample> = {}) => Array.from({ length: n }, (_, i) => sample(i, i % busyEvery === 0 ? { ...base, ...busy } : base));

test('a saturated minute: 90 % CPU or a run queue of twice the cores', () => {
  assert.equal(cpuSaturated(sample(0)), false);
  assert.equal(cpuSaturated(sample(0, { cpu: 92 })), true);
  assert.equal(cpuSaturated(sample(0, { load: 16 })), true);
  assert.equal(cpuSaturated(sample(0, { load: 15.9 })), false);
});

test('tight memory: 90 % used or processes stalled on memory', () => {
  assert.equal(memTight(sample(0)), false);
  assert.equal(memTight(sample(0, { mem: 91 })), true);
  assert.equal(memTight(sample(0, { memPsi: 6 })), true);
  assert.equal(memTight(sample(0, { memPsi: null })), false);
});

test('percentile picks the nearest rank', () => {
  assert.equal(percentile([], 95), 0);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
});

test('too little data: still collecting, no verdict', () => {
  const s = day(MIN_MINUTES - 1, 1, { cpu: 100, load: 50 });
  assert.equal(advise(statsOf(s), s).verdict, 'collecting');
});

test('a quiet machine is ok', () => {
  const s = day(1440, 50, { cpu: 95 });
  const a = advise(statsOf(s), s);
  assert.deepEqual([a.verdict, a.reasons], ['ok', []]);
});

test('CPU saturated half the time: upgrade, with more cores sized for the busy hours', () => {
  const s = day(1440, 2, { cpu: 100, load: 53 });
  const st = statsOf(s);
  assert.equal(Math.round(st.cpuBusyShare * 100), 50);
  const a = advise(st, s);
  assert.equal(a.verdict, 'upgrade');
  assert.deepEqual(a.reasons.map((r) => [r.kind, r.level]), [['cpu', 'upgrade']]);
  // 95th percentile demand is the run queue of 53: 53 / 0.7 = 76 cores, but the next step is at most double: 16.
  assert.equal(a.suggest.cores, 16);
  assert.equal(a.suggest.memGb, undefined);
});

test('CPU busy now and then: watch, no size yet', () => {
  const s = day(1440, 7, { cpu: 95 });
  const a = advise(statsOf(s), s);
  assert.equal(a.verdict, 'watch');
  assert.equal(a.suggest.cores, undefined);
});

test('tight memory and a full disk: upgrade both', () => {
  const s = day(1440, 5, { mem: 96 }, { disk: 93 });
  const a = advise(statsOf(s), s);
  assert.equal(a.verdict, 'upgrade');
  assert.deepEqual(a.reasons.map((r) => r.kind), ['memory', 'disk']);
  // 95th percentile 96 % of 24 GB = 23 GB, / 0.75 = 30.7, up to 32.
  assert.equal(a.suggest.memGb, 32);
  assert.equal(a.suggest.disk, true);
});

test('a suggestion is always above what the machine has', () => {
  // A small box: 90 % of 2 cores needs 1.8 / 0.7 = 3 cores, but the suggestion is at least two more than now.
  const small = day(1440, 3, { cpu: 90, load: 1 }, { cores: 2 });
  assert.equal(advise(statsOf(small), small).suggest.cores, 4);
  // A big one: 100 % of 64 cores, sized to 70 % busy (under double).
  const big = day(1440, 3, { cpu: 100, load: 1 }, { cores: 64 });
  assert.equal(advise(statsOf(big), big).suggest.cores, 92);
  // Memory never more than double in one step either.
  const mem = day(1440, 2, { mem: 100 }, { memGb: 4 });
  assert.equal(advise(statsOf(mem), mem).suggest.memGb, 8);
});

test('a suggestion on a small machine is still at most double', () => {
  const oneCore = day(1440, 2, { cpu: 100, load: 1 }, { cores: 1 });
  assert.equal(advise(statsOf(oneCore), oneCore).suggest.cores, 2);
  const twoGb = day(1440, 2, { mem: 96 }, { memGb: 2 });
  assert.equal(advise(statsOf(twoGb), twoGb).suggest.memGb, 4);
});

test('buckets: the size grows with the days, each bucket averages CPU and keeps the peaks', () => {
  assert.deepEqual([bucketMinutes(1), bucketMinutes(7), bucketMinutes(30)], [15, 60, 240]);
  const b = bucketsOf([sample(0, { cpu: 10, tasks: 1 }), sample(1, { cpu: 100, mem: 70, tasks: 5 }), sample(60, { cpu: 40 })], 60);
  assert.equal(b.length, 2);
  assert.deepEqual(b[0], { at: T0, cpu: 55, cpuMax: 100, load: 2, mem: 70, tasks: 5, busy: 0.5 });
  assert.equal(b[1].cpu, 40);
});

test('summarize puts it together', () => {
  const h = summarize(day(1440, 2, { cpu: 100 }), 1);
  assert.equal(h.bucketMin, 15);
  assert.equal(h.buckets.length, 96);
  assert.equal(h.advice.verdict, 'upgrade');
});

test('PSI lines', () => {
  const text = 'some avg10=1.00 avg60=12.50 avg300=3.00 total=1\nfull avg10=0.00 avg60=2.25 avg300=0.00 total=1\n';
  assert.equal(readPressure(text, 'some'), 12.5);
  assert.equal(readPressure(text, 'full'), 2.25);
  assert.equal(readPressure('', 'full'), null);
});

test('day files: read the window back, skip broken lines, prune old days', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-load-'));
  const now = T0 + 2 * 86_400_000 + 3_600_000;
  const at = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dir, `${at(now)}.jsonl`), `${JSON.stringify({ ...sample(0), at: now - 60_000 })}\n{"at": 1, "cp\n`);
  fs.writeFileSync(path.join(dir, `${at(now - 86_400_000)}.jsonl`), `${JSON.stringify({ ...sample(0), at: now - 86_400_000 })}\n`);
  fs.writeFileSync(path.join(dir, '2025-01-01.jsonl'), `${JSON.stringify(sample(0))}\n`);
  assert.equal(readHistory(1, now, dir).length, 2);
  assert.equal(readHistory(1, now, dir)[0].at < readHistory(1, now, dir)[1].at, true);
  assert.equal(parseLine('{"at":1}'), null);
  prune(now, dir);
  assert.equal(fs.existsSync(path.join(dir, '2025-01-01.jsonl')), false);
  assert.equal(fs.readdirSync(dir).length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a computer sample: its own CPU number, memory from what is free, no PSI', () => {
  const s = computerSample({ cpuPct: 41, load: 8.21, cpus: 11, memTotalMb: 36864, memAvailableMb: 16957, diskFree: 116e9, diskTotal: 494e9 }, 2, T0);
  assert.deepEqual(s, { at: T0, cpu: 41, load: 8.2, cores: 11, mem: 54, memGb: 36, disk: 77, memPsi: null, cpuPsi: null, tasks: 2, cpuOnly: true });
  // Without its own CPU number: the load per core, at most 100 %.
  assert.equal(computerSample({ load: 4, cpus: 8, memTotalMb: 16384 }, 0, T0)?.cpu, 50);
  assert.equal(computerSample({ load: 40, cpus: 8, memTotalMb: 16384 }, 0, T0)?.cpu, 100);
  // Before the computer sent its stats: no sample.
  assert.equal(computerSample({}, 0, T0), null);
});

test("a computer's CPU counts, not its load average (macOS counts far more there)", () => {
  const mac = computerSample({ cpuPct: 75, load: 74.7, cpus: 11, memTotalMb: 36864, memAvailableMb: 13271 }, 6, T0)!;
  assert.equal(cpuSaturated(mac), false);
  assert.equal(cpuSaturated({ ...mac, cpu: 93 }), true);
  // The same numbers from the server itself would count as saturated (run queue over twice the cores).
  assert.equal(cpuSaturated({ ...mac, cpuOnly: undefined }), true);
  // The suggested size follows the CPU only, not the load average.
  const busy = Array.from({ length: MIN_MINUTES }, (_, i) => ({ ...mac, at: T0 + i * 60_000, cpu: 95 }));
  assert.equal(advise(statsOf(busy), busy).suggest.cores, 16);
});

test("each person's computer has its own folder", () => {
  assert.equal(path.basename(computerDir('jakob', '/d')), 'jakob');
  assert.equal(computerDir(null, '/d'), path.join('/d', 'computer', '_'));
  assert.equal(path.basename(computerDir('../x', '/d')), '___x');
});
