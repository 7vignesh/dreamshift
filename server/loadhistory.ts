// Load history of this machine: is it big enough? system.ts only knows the last minute (the sidebar line); this keeps
// one sample a minute for 35 days in `<data>/load/YYYY-MM-DD.jsonl` (UTC days) and reads them back as a chart and an
// upgrade verdict (Settings › Load, `GET /api/system/history`). The rules are pure (`summarize`, `advise`) and tested;
// the sampler only adds the numbers of the moment. `TASKDESK_LOAD_HISTORY=off` turns the sampler off.
// Server mode also keeps each person's paired computer (the numbers its Dreamshift sends every minute over the computer
// channel) in `<data>/load/computer/<person>/`, so Settings › Load shows how busy the computer is that tasks move to.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR, listTasks } from './store.ts';
import { lastSystem } from './system.ts';

/** One minute: CPU busy % (1-minute average), load average per the 1-minute window, memory and disk used %, memory
 *  and CPU pressure (Linux PSI avg60, else null) and how many tasks were working. */
export type LoadSample = { at: number; cpu: number; load: number; cores: number; mem: number; memGb: number; disk: number; memPsi: number | null; cpuPsi: number | null; tasks: number; cpuOnly?: boolean };

export type LoadBucket = { at: number; cpu: number; cpuMax: number; load: number; mem: number; tasks: number; busy: number };

export type Verdict = 'collecting' | 'ok' | 'watch' | 'upgrade';
export type LoadReason = { kind: 'cpu' | 'memory' | 'disk'; level: 'watch' | 'upgrade'; share?: number; pct?: number };

export type LoadStats = {
  minutes: number;
  /** Share of the minutes in which the CPU was saturated (`cpuSaturated`) or memory tight (`memTight`). */
  cpuBusyShare: number;
  memTightShare: number;
  cpuP95: number;
  loadP95: number;
  memP95: number;
  tasksP95: number;
  tasksMax: number;
  disk: number;
  cores: number;
  memGb: number;
};

export type LoadAdvice = { verdict: Verdict; reasons: LoadReason[]; suggest: { cores?: number; memGb?: number; disk?: boolean } };
export type LoadHistory = { days: number; bucketMin: number; buckets: LoadBucket[]; stats: LoadStats; advice: LoadAdvice };

const DIR = path.join(DATA_DIR, 'load');
const KEEP_DAYS = 35;
/** Less than this many minutes of samples: no verdict yet. */
export const MIN_MINUTES = 6 * 60;

/** A minute in which the CPU could not keep up: 90 % busy or more, or twice as many runnable processes as cores. A
 *  computer's sample (`cpuOnly`) counts its CPU only: macOS counts far more than runnable processes in its load average
 *  (load 70 on 11 cores at 75 % CPU is normal there). */
export const cpuSaturated = (s: LoadSample) => s.cpu >= 90 || (!s.cpuOnly && s.cores > 0 && s.load / s.cores >= 2);
/** A minute in which memory was tight: 90 % used or more, or processes stalled on memory (PSI full avg60 ≥ 5 %). */
export const memTight = (s: LoadSample) => s.mem >= 90 || (s.memPsi ?? 0) >= 5;

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const round1 = (x: number) => Math.round(x * 10) / 10;

export function statsOf(samples: LoadSample[]): LoadStats {
  const n = samples.length;
  const last = samples.at(-1);
  return {
    minutes: n,
    cpuBusyShare: n ? samples.filter(cpuSaturated).length / n : 0,
    memTightShare: n ? samples.filter(memTight).length / n : 0,
    cpuP95: Math.round(percentile(samples.map((s) => s.cpu), 95)),
    loadP95: round1(percentile(samples.map((s) => s.load), 95)),
    memP95: Math.round(percentile(samples.map((s) => s.mem), 95)),
    tasksP95: percentile(samples.map((s) => s.tasks), 95),
    tasksMax: Math.max(0, ...samples.map((s) => s.tasks)),
    disk: Math.round(last?.disk ?? 0),
    cores: last?.cores ?? 0,
    memGb: last?.memGb ?? 0,
  };
}

/** The verdict: upgrade when the CPU was saturated a quarter of the time or memory tight a tenth of it (or the disk is
 *  90 % full); watch from 10 % / 2 % (80 % disk). The suggestion is the next step: a size at which the busy hours
 *  (95th percentile) use about 70 % of the cores and 75 % of the memory, but at most double what the machine has (the
 *  load average also counts processes waiting for the disk, and a bigger machine is measured again anyway). */
export function advise(st: LoadStats, samples: LoadSample[]): LoadAdvice {
  if (st.minutes < MIN_MINUTES) return { verdict: 'collecting', reasons: [], suggest: {} };
  const reasons: LoadReason[] = [];
  const cpuLevel = st.cpuBusyShare >= 0.25 ? 'upgrade' : st.cpuBusyShare >= 0.1 ? 'watch' : null;
  if (cpuLevel) reasons.push({ kind: 'cpu', level: cpuLevel, share: st.cpuBusyShare });
  const memLevel = st.memTightShare >= 0.1 ? 'upgrade' : st.memTightShare >= 0.02 ? 'watch' : null;
  if (memLevel) reasons.push({ kind: 'memory', level: memLevel, share: st.memTightShare });
  const diskLevel = st.disk >= 90 ? 'upgrade' : st.disk >= 80 ? 'watch' : null;
  if (diskLevel) reasons.push({ kind: 'disk', level: diskLevel, pct: st.disk });
  const verdict: Verdict = reasons.some((r) => r.level === 'upgrade') ? 'upgrade' : reasons.length ? 'watch' : 'ok';
  const suggest: LoadAdvice['suggest'] = {};
  if (cpuLevel === 'upgrade' && st.cores) {
    // Demand in cores: the busy share of the cores, or the run queue when it is longer (the CPU was the limit).
    const demand = percentile(samples.map((s) => Math.max((s.cpu / 100) * s.cores, s.cpuOnly ? 0 : s.load)), 95);
    const want = Math.ceil(demand / 0.7);
    suggest.cores = Math.min(st.cores * 2, Math.max(st.cores + 2, want + (want % 2)));
  }
  if (memLevel === 'upgrade' && st.memGb) {
    const usedGb = percentile(samples.map((s) => (s.mem / 100) * s.memGb), 95);
    suggest.memGb = Math.min(st.memGb * 2, Math.max(st.memGb + 4, Math.ceil(usedGb / 0.75 / 4) * 4));
  }
  if (diskLevel === 'upgrade') suggest.disk = true;
  return { verdict, reasons, suggest };
}

/** Buckets for the chart: 15 minutes for up to 2 days, an hour up to 7, then 4 hours. */
export const bucketMinutes = (days: number) => (days <= 2 ? 15 : days <= 7 ? 60 : 240);

export function bucketsOf(samples: LoadSample[], bucketMin: number): LoadBucket[] {
  const size = bucketMin * 60_000;
  const groups = new Map<number, LoadSample[]>();
  for (const s of samples) {
    const at = Math.floor(s.at / size) * size;
    const g = groups.get(at);
    if (g) g.push(s);
    else groups.set(at, [s]);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([at, g]) => ({
      at,
      cpu: Math.round(g.reduce((a, s) => a + s.cpu, 0) / g.length),
      cpuMax: Math.max(...g.map((s) => s.cpu)),
      load: round1(g.reduce((a, s) => a + s.load, 0) / g.length),
      mem: Math.max(...g.map((s) => s.mem)),
      tasks: Math.max(...g.map((s) => s.tasks)),
      busy: round1(g.filter(cpuSaturated).length / g.length),
    }));
}

export function summarize(samples: LoadSample[], days: number): LoadHistory {
  const stats = statsOf(samples);
  const bucketMin = bucketMinutes(days);
  return { days, bucketMin, buckets: bucketsOf(samples, bucketMin), stats, advice: advise(stats, samples) };
}

/** One line of a day file; a broken line (a crash mid-write) is skipped. */
export function parseLine(line: string): LoadSample | null {
  try {
    const s = JSON.parse(line) as LoadSample;
    return typeof s.at === 'number' && typeof s.cpu === 'number' ? s : null;
  } catch {
    return null;
  }
}

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The samples of the last `days` days, oldest first. */
export function readHistory(days: number, now = Date.now(), dir = DIR): LoadSample[] {
  const from = now - days * 86_400_000;
  const out: LoadSample[] = [];
  for (let d = days; d >= 0; d--) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(dir, `${dayOf(now - d * 86_400_000)}.jsonl`), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const s = line ? parseLine(line) : null;
      if (s && s.at >= from && s.at <= now) out.push(s);
    }
  }
  return out;
}

export const loadHistory = (days: number, dir = DIR) => summarize(readHistory(days, Date.now(), dir), days);

/** The folder of a person's paired computer (server mode; `_` without people). */
export const computerDir = (person: string | null, dir = DIR) => path.join(dir, 'computer', person ? person.replace(/[^A-Za-z0-9_-]/g, '_') : '_');

/** What a computer sends every minute over the computer channel (macagent.ts `machine()`). */
export type ComputerStats = { cpuPct?: number; load?: number; cpus?: number; memTotalMb?: number; memAvailableMb?: number; diskFree?: number; diskTotal?: number };

/** A computer's minute from its stats; null before it sent any. CPU is the computer's own number (else its load per
 *  core), memory from what it has free; it has no PSI. `tasks`: Dreamshift tasks working there. */
export function computerSample(i: ComputerStats, tasks: number, at = Date.now()): LoadSample | null {
  if (!i.cpus || !i.memTotalMb) return null;
  const load = i.load ?? 0;
  const cpu = i.cpuPct ?? Math.min(100, (100 * load) / i.cpus);
  return {
    at,
    cpu: Math.round(cpu),
    load: round1(load),
    cores: i.cpus,
    mem: i.memAvailableMb === undefined ? 0 : Math.max(0, Math.min(100, Math.round(100 * (1 - i.memAvailableMb / i.memTotalMb)))),
    memGb: Math.round(i.memTotalMb / 1024),
    disk: i.diskTotal ? Math.round((100 * (i.diskTotal - (i.diskFree ?? 0))) / i.diskTotal) : 0,
    memPsi: null,
    cpuPsi: null,
    tasks,
    cpuOnly: true,
  };
}

/** Server mode: the paired computers online now, one sample each (set in index.ts, which knows the computer channel). */
type ComputerSource = () => { person: string | null; sample: LoadSample }[];
let computers: ComputerSource | null = null;
export const setComputerSource = (fn: ComputerSource | null) => void (computers = fn);

function append(dir: string, s: LoadSample) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${dayOf(s.at)}.jsonl`), `${JSON.stringify(s)}\n`);
}

/** PSI avg60 of one line ("some" or "full") of a /proc/pressure file. */
export function readPressure(text: string, line: 'some' | 'full'): number | null {
  const v = new RegExp(`^${line} .*?avg60=([\\d.]+)`, 'm').exec(text)?.[1];
  return v === undefined ? null : Number(v);
}

function pressure(file: string, line: 'some' | 'full'): number | null {
  try {
    return readPressure(fs.readFileSync(`/proc/pressure/${file}`, 'utf8'), line);
  } catch {
    return null;
  }
}

function sampleNow(): LoadSample | null {
  const s = lastSystem();
  if (!s) return null;
  return {
    at: Date.now(),
    cpu: s.cpuAvg,
    load: round1(os.loadavg()[0]),
    cores: os.availableParallelism(),
    mem: s.memTotal ? Math.round((100 * s.memUsed) / s.memTotal) : 0,
    memGb: Math.round(s.memTotal / 1024 ** 3),
    disk: s.total ? Math.round((100 * (s.total - s.free)) / s.total) : 0,
    memPsi: pressure('memory', 'full'),
    cpuPsi: pressure('cpu', 'some'),
    tasks: listTasks().filter((t) => t.status === 'working').length,
  };
}

/** Day files older than KEEP_DAYS go. */
export function prune(now = Date.now(), dir = DIR) {
  const oldest = dayOf(now - KEEP_DAYS * 86_400_000);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(0, 10) < oldest) fs.rmSync(path.join(dir, n), { force: true });
}

/** prune for every computer's folder too. */
function pruneAll(now: number) {
  prune(now);
  let people: string[] = [];
  try {
    people = fs.readdirSync(path.join(DIR, 'computer'));
  } catch {
    return;
  }
  for (const p of people) prune(now, path.join(DIR, 'computer', p));
}

let timer: NodeJS.Timeout | null = null;
/** One sample a minute (after system.ts has its first minute of CPU samples), pruned once a day. */
export function startLoadHistory() {
  if (timer || process.env.TASKDESK_LOAD_HISTORY === 'off') return;
  let lastPrune = 0;
  const tick = () => {
    const s = sampleNow();
    if (!s) return;
    try {
      append(DIR, s);
      for (const c of computers?.() ?? []) append(computerDir(c.person), { ...c.sample, at: s.at });
      if (s.at - lastPrune > 86_400_000) {
        lastPrune = s.at;
        pruneAll(s.at);
      }
    } catch (e) {
      console.error(`[load] ${(e as Error).message}`);
    }
  };
  timer = setInterval(tick, 60_000);
  timer.unref();
}
