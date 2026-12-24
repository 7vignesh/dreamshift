// Local speech to text with transcribe.cpp: one worker process (worker.ts) with the last model loaded,
// ended after the machine's idle time so the model's memory goes back. The machine's own settings (hardware and the
// idle time) are in <data>/speech/config.json; what a person picks (model, language, …) is in their settings (speech).
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../store.ts';
import type { Tier } from './catalog.ts';

export type Acceleration = 'auto' | 'cpu' | 'gpu';
/** Minutes without a transcription before the model leaves memory; 0: right after each one; -1: never. */
export type Unload = 0 | 5 | 15 | 60 | -1;
export type MachineConfig = { acceleration: Acceleration; unload: Unload };
const UNLOADS: Unload[] = [0, 5, 15, 60, -1];

const CONFIG = path.join(DATA_DIR, 'speech', 'config.json');
export function machineConfig(): MachineConfig {
  let raw: Partial<MachineConfig> = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG, 'utf8')) as Partial<MachineConfig>;
  } catch {
    /* defaults */
  }
  const envIdle = process.env.TASKDESK_DICTATION_IDLE_MIN;
  const fallbackUnload: Unload = envIdle === '0' ? -1 : 15;
  return {
    acceleration: raw.acceleration === 'cpu' || raw.acceleration === 'gpu' ? raw.acceleration : 'auto',
    unload: UNLOADS.includes(raw.unload as Unload) ? (raw.unload as Unload) : fallbackUnload,
  };
}
export function setMachineConfig(patch: Partial<MachineConfig>): MachineConfig {
  const next = { ...machineConfig(), ...patch };
  if (!['auto', 'cpu', 'gpu'].includes(next.acceleration) || !UNLOADS.includes(next.unload)) throw new Error('Unknown value');
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(next));
  if (patch.acceleration !== undefined) stopEngine();
  return next;
}

/** Whether this Linux has glibc, read once. Without the report's network part: it looks up every open connection in
 *  DNS, and the whole service waits while that is slow. */
const GLIBC = (() => {
  const report = process.report as (NodeJS.ProcessReport & { excludeNetwork?: boolean }) | undefined;
  if (process.platform !== 'linux' || !report) return false;
  const { excludeNetwork } = report;
  report.excludeNetwork = true;
  const { header } = report.getReport() as { header?: { glibcVersionRuntime?: string } };
  report.excludeNetwork = excludeNetwork;
  return !!header?.glibcVersionRuntime;
})();

/** Platforms transcribe-cpp ships native libraries for (Linux: glibc only). */
export function engineSupported(platform = process.platform, arch = process.arch, glibc = GLIBC): boolean {
  return (platform !== 'linux' || glibc) && ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64', 'linux-arm64'].includes(`${platform}-${arch}`);
}

const WORKER = fileURLToPath(new URL('./worker.ts', import.meta.url));
let child: ChildProcess | null = null;
let seq = 0;
/** What was sent and has no answer yet, each with the worker it went to. */
const waiting = new Map<number, { to: ChildProcess; ok: (v: unknown) => void; fail: (e: Error) => void }>();
let idle: ReturnType<typeof setTimeout> | null = null;
let busy = 0;

function worker(): ChildProcess {
  if (child && child.connected) return child;
  const c = fork(WORKER, [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: process.execArgv.filter((a) => !a.startsWith('--inspect')), env: { ...process.env } });
  c.stderr?.on('data', (d: Buffer) => {
    const line = d.toString().trim();
    if (line && !/^(ggml_|load_backend|whisper_|transcribe:)/.test(line)) console.error(`[speech] ${line.slice(0, 300)}`);
  });
  c.on('message', (m: { id: number; ok: boolean; value?: unknown; error?: string }) => {
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.ok) w.ok(m.value);
    else w.fail(new Error(m.error || 'speech worker failed'));
  });
  const failAll = (err: Error) => {
    if (child === c) child = null;
    for (const [id, w] of waiting) {
      if (w.to !== c) continue; // A worker ended by a cancel leaves after the next one started.
      waiting.delete(id);
      w.fail(err);
    }
  };
  // A fork that fails (EAGAIN, EMFILE) or a broken channel emits 'error'; without a listener it would end the service.
  c.on('error', (err) => failAll(new Error(`The speech engine failed (${err.message})`)));
  c.on('exit', (code, signal) => failAll(new Error(signal ? `The speech engine stopped (${signal})` : `The speech engine stopped (exit ${code})`)));
  child = c;
  return c;
}

function ask<V>(msg: Record<string, unknown>, ms: number, signal?: AbortSignal): Promise<V> {
  const id = ++seq;
  return new Promise<V>((ok, fail) => {
    if (signal?.aborted) return fail(abortError(signal));
    // Cancelled (the voice bubble's Cancel) or too slow: the native call cannot be stopped halfway, so the worker ends
    // and the next request starts a fresh one; nothing queues behind a run nobody waits for.
    const onAbort = () => {
      waiting.delete(id);
      clearTimeout(timer);
      fail(abortError(signal!));
      stopEngine();
    };
    const timer = setTimeout(() => {
      waiting.delete(id);
      signal?.removeEventListener('abort', onAbort);
      fail(new Error('The speech engine took too long'));
      // A stuck native call: end the process, the next request starts a fresh one.
      stopEngine();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    const c = worker();
    waiting.set(id, {
      to: c,
      ok: (v) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        ok(v as V);
      },
      fail: (e) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fail(e);
      },
    });
    c.send({ id, ...msg }, (err) => {
      if (err) c.emit('error', err);
    });
  });
}

let last: Promise<void> = Promise.resolve();
/** One transcription at a time, in order: only the running one is with the worker, so a cancel that ends the worker
 *  hits no other. One cancelled before its turn ends at once and never starts. */
function inTurn<V>(run: () => Promise<V>, signal?: AbortSignal): Promise<V> {
  const before = last;
  const turn = new Promise<V>((ok, fail) => {
    const leave = () => fail(abortError(signal!));
    if (signal?.aborted) return leave();
    signal?.addEventListener('abort', leave, { once: true });
    void before.then(() => {
      signal?.removeEventListener('abort', leave);
      if (!signal?.aborted) run().then(ok, fail);
    });
  });
  const over = turn.then(() => {}, () => {});
  last = before.then(() => over);
  return turn;
}

/** The error an aborted request ends with: the signal's own reason when it gave one, else "Cancelled". */
export function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error && signal.reason.name !== 'AbortError' ? signal.reason : new Error('Cancelled');
}

/** Ends the worker: the model's memory goes back to the system. */
export function stopEngine() {
  if (idle) clearTimeout(idle);
  idle = null;
  const c = child;
  child = null;
  c?.kill();
}

function touch() {
  if (idle) clearTimeout(idle);
  idle = null;
  const { unload } = machineConfig();
  if (unload === -1 || busy) return;
  idle = setTimeout(stopEngine, unload * 60_000);
  idle.unref?.();
}

export type Device = { kind: string; deviceType: string; name: string; description: string };
let devices: Promise<Device[]> | null = null;
/** The compute devices transcribe.cpp sees (asked once; the worker ends again when idle). */
export function speechDevices(): Promise<Device[]> {
  if (!engineSupported()) return Promise.resolve([]);
  devices ??= ask<Device[]>({ op: 'backends' }, 60_000)
    .catch((e: Error) => {
      console.error(`[speech] backends: ${e.message}`);
      devices = null;
      return [] as Device[];
    })
    .finally(touch);
  return devices;
}

/** The benchmark tier this machine is closest to: a GPU (Metal, Vulkan, CUDA) or only the CPU. */
export async function speechTier(): Promise<Tier> {
  if (machineConfig().acceleration === 'cpu') return 'cpu';
  return (await speechDevices()).some((d) => d.deviceType === 'gpu' || d.deviceType === 'igpu') ? 'accelerated' : 'cpu';
}

/** 16-bit (or 32-bit float) PCM WAV → mono Float32 at 16 kHz. Other rates are resampled linearly. */
export function wavToPcm(wav: Buffer): Float32Array {
  let i = 12;
  let rate = 16000;
  let bits = 16;
  let channels = 1;
  let format = 1;
  while (i + 8 <= wav.length) {
    const id = wav.toString('ascii', i, i + 4);
    const size = wav.readUInt32LE(i + 4);
    if (id === 'fmt ') {
      format = wav.readUInt16LE(i + 8);
      channels = wav.readUInt16LE(i + 10) || 1;
      rate = wav.readUInt32LE(i + 12) || 16000;
      bits = wav.readUInt16LE(i + 22) || 16;
    } else if (id === 'data') {
      const start = i + 8;
      const end = size > 0 && start + size <= wav.length ? start + size : wav.length;
      const step = (bits / 8) * channels;
      const n = Math.floor((end - start) / step);
      const mono = new Float32Array(n);
      for (let k = 0; k < n; k++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
          const o = start + k * step + c * (bits / 8);
          sum += format === 3 && bits === 32 ? wav.readFloatLE(o) : bits === 16 ? wav.readInt16LE(o) / 32768 : bits === 32 ? wav.readInt32LE(o) / 2147483648 : (wav.readUInt8(o) - 128) / 128;
        }
        mono[k] = sum / channels;
      }
      if (rate === 16000) return mono;
      const out = new Float32Array(Math.floor((n * 16000) / rate));
      for (let k = 0; k < out.length; k++) {
        const x = (k * rate) / 16000;
        const a = Math.floor(x);
        const f = x - a;
        out[k] = (mono[a] ?? 0) * (1 - f) + (mono[a + 1] ?? mono[a] ?? 0) * f;
      }
      return out;
    }
    i += 8 + size + (size % 2);
  }
  throw new Error('Send a WAV recording.');
}

export type LocalRequest = { model: string; vad: string | null; filterSilence: boolean; language: string; translate: boolean; vocabulary: string[] };

/** Transcribes a WAV with a model file on this machine. One at a time, in order (inTurn). */
export async function localTranscribe(wav: Buffer, r: LocalRequest, signal?: AbortSignal): Promise<{ text: string; ms: number; backend: string }> {
  if (!engineSupported()) throw new Error(`Local speech to text does not run on ${process.platform}-${process.arch}.`);
  const pcm = wavToPcm(wav);
  if (!pcm.length) return { text: '', ms: 0, backend: '' };
  const { acceleration } = machineConfig();
  busy++;
  if (idle) clearTimeout(idle);
  try {
    return await inTurn(() => ask<{ text: string; ms: number; backend: string }>({ op: 'transcribe', model: r.model, backend: acceleration === 'cpu' ? 'cpu' : 'auto', threads: Math.max(1, Math.min(8, os.availableParallelism())), vad: r.vad, filterSilence: r.filterSilence, pcm, language: r.language, translate: r.translate, vocabulary: r.vocabulary }, 5 * 60_000, signal), signal);
  } finally {
    busy--;
    if (machineConfig().unload === 0 && !busy) stopEngine();
    else touch();
  }
}

/** Whether the worker holds a model right now. */
export const engineLoaded = () => !!child;
