// The app's one recorder (recorder.ts): only the person stops or deletes a recording. Cards that open or are replaced,
// a turn that ends, the reply box closing or remounting, another task and the preview only change which views show it.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as recorder from './recorder.ts';
import type { Mic } from './recorder.ts';
import type { Recording } from './voice.ts';

type FakeMic = Mic & { blocks: number; feed(n: number): void; stopped: boolean; cancelled: boolean; level: (l: number) => void };
let mics: FakeMic[] = [];
let failNext: unknown = null;

function fake(onLevel: (l: number) => void): FakeMic {
  const m: FakeMic = {
    started: 0,
    blocks: 0,
    stopped: false,
    cancelled: false,
    level: onLevel,
    feed(n) {
      if (this.stopped || this.cancelled) return;
      this.blocks += n;
      for (let i = 0; i < n; i++) onLevel(0.5);
    },
    async start() {
      if (failNext) {
        const e = failNext;
        failNext = null;
        throw e;
      }
      this.started = Date.now();
    },
    async stop(): Promise<Recording> {
      this.stopped = true;
      // One block is a second of loud speech.
      return { wav: new Blob([new Uint8Array(44 + this.blocks * 32000)]), seconds: this.blocks, heard: this.blocks > 0 };
    },
    cancel() {
      this.cancelled = true;
    },
  };
  mics.push(m);
  return m;
}

beforeEach(() => {
  recorder.resetForTests();
  mics = [];
  recorder.setup((onLevel) => fake(onLevel));
});

const noErr = () => 'mic error';

/** A box as Chat.tsx mounts it: its handler, and its recording bar while the box is open. */
function mountBox(box: string, got: (Recording | null)[]) {
  const detach = recorder.attach(box, (r) => got.push(r));
  let hide: (() => void) | null = null;
  return {
    openBar() {
      hide ??= recorder.show(box);
    },
    closeBar() {
      hide?.();
      hide = null;
    },
    unmount() {
      hide?.();
      hide = null;
      detach();
    },
  };
}

test('a card that opens mid-recording, and one that replaces it, never stop the recording', async () => {
  const got: (Recording | null)[] = [];
  const box = mountBox('task-a', got);
  box.openBar();
  await recorder.start('task-a', { label: 'Draft mails', fallback: () => assert.fail('the box is mounted'), micError: noErr });
  mics[0].feed(3);
  // The card opens: the reply box lets go (closes): its bar goes, the recording stays.
  box.closeBar();
  assert.equal(recorder.recordingIn('task-a'), true);
  assert.equal(recorder.needsPill(), true, 'the recording pill shows it while no bar does');
  mics[0].feed(2);
  // The card is replaced by another one, the box remounts (a new chat render), the bar comes back.
  box.unmount();
  const again = mountBox('task-a', got);
  again.openBar();
  assert.equal(recorder.needsPill(), false);
  mics[0].feed(4);
  assert.equal(mics[0].cancelled, false);
  // The person stops it: every second is there.
  await recorder.finish('task-a');
  assert.equal(got.length, 1);
  assert.equal(got[0]!.seconds, 9);
  assert.equal(recorder.active(), null);
});

test('a turn that ends and new events (re-renders) keep the audio intact', async () => {
  const got: (Recording | null)[] = [];
  const box = mountBox('t', got);
  box.openBar();
  await recorder.start('t', { fallback: () => {}, micError: noErr });
  for (let turn = 0; turn < 5; turn++) {
    mics[0].feed(1);
    // Each re-render attaches the same box's newest handler again.
    box.unmount();
    mountBox('t', got).openBar();
  }
  const rec = await recorder.stop('t');
  assert.equal(rec!.seconds, 5);
  assert.equal(mics.length, 1, 'one microphone the whole time, never a second start');
});

test('switching tasks: the recording runs on, and the pill stops it into the task it was for', async () => {
  const got: (Recording | null)[] = [];
  const fallback: (Recording | null)[] = [];
  const a = mountBox('task-a', got);
  a.openBar();
  await recorder.start('task-a', { label: 'Draft mails', fallback: (r) => fallback.push(r), micError: noErr });
  mics[0].feed(2);
  // Another task opens: chat A unmounts (Chat is keyed by the task), chat B mounts.
  a.unmount();
  const b = mountBox('task-b', []);
  b.openBar();
  assert.equal(recorder.recordingIn('task-a'), true);
  assert.equal(recorder.busyElsewhere('task-b'), true, "B's mic waits: one microphone");
  assert.equal(recorder.active()?.label, 'Draft mails');
  assert.equal(recorder.needsPill(), true);
  mics[0].feed(3);
  // B cannot start a second recording over it.
  await recorder.start('task-b', { fallback: () => {}, micError: noErr });
  assert.equal(mics.length, 1);
  // The pill's check: the recording goes to task A (its fallback: the text into A's saved draft).
  await recorder.finish('task-a');
  assert.equal(got.length, 0);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0]!.seconds, 5);
});

test('opening the preview, a page or Settings changes nothing', async () => {
  const box = mountBox('t', []);
  box.openBar();
  await recorder.start('t', { fallback: () => {}, micError: noErr });
  mics[0].feed(1);
  // The preview pane or a page takes the chat's place: the bar goes away for a while and comes back.
  box.closeBar();
  mics[0].feed(1);
  box.openBar();
  mics[0].feed(1);
  assert.equal((await recorder.stop('t'))!.seconds, 3);
});

test('only the person deletes it, and only for its own box', async () => {
  await recorder.start('a', { fallback: () => {}, micError: noErr });
  recorder.cancel('b');
  assert.equal(recorder.recordingIn('a'), true, "another box's x is not this recording's");
  assert.equal(await recorder.stop('b'), null);
  assert.equal(recorder.recordingIn('a'), true);
  recorder.cancel('a');
  assert.equal(mics[0].cancelled, true);
  assert.equal(recorder.active(), null);
});

test('a short recording that heard speech is kept; only silence is dropped', async () => {
  await recorder.start('a', { fallback: () => {}, micError: noErr });
  mics[0].stop = async () => ({ wav: new Blob([new Uint8Array(44)]), seconds: 0.4, heard: true });
  assert.equal((await recorder.stop('a'))!.seconds, 0.4);
  await recorder.start('b', { fallback: () => {}, micError: noErr });
  mics[1].stop = async () => ({ wav: new Blob([new Uint8Array(44)]), seconds: 0.4, heard: false });
  assert.equal(await recorder.stop('b'), null);
});

test('a microphone that does not start shows its problem in that box', async () => {
  failNext = Object.assign(new Error('x'), { name: 'NotAllowedError' });
  await recorder.start('a', { fallback: () => {}, micError: () => 'blocked' });
  assert.equal(recorder.errorOf('a'), 'blocked');
  assert.equal(recorder.errorProblemOf('a'), 'blocked');
  assert.equal(recorder.errorOf('b'), null);
  assert.equal(recorder.errorProblemOf('b'), null);
  assert.equal(recorder.active(), null);
  recorder.clearError('a');
  assert.equal(recorder.errorOf('a'), null);
  assert.equal(recorder.errorProblemOf('a'), null);
});

test('levels and live text reach the views of the recording box', async () => {
  let n = 0;
  const off = recorder.subscribe(() => n++);
  await recorder.start('a', { fallback: () => {}, micError: noErr });
  mics[0].feed(2);
  assert.equal(recorder.active()!.levels.length, 2);
  assert.ok(n >= 3);
  off();
});

test('browser preview uses the active track, stops on cancel or send and ignores stale text', async () => {
  const track = {} as MediaStreamTrack;
  const callbacks: Array<(text: string) => void> = [];
  let stopped = 0;
  recorder.setup((level) => Object.assign(fake(level), { track }), () => null, (source, onText) => {
    assert.equal(source, track);
    callbacks.push(onText);
    return () => { stopped++; };
  });
  const opts = { fallback: () => {}, micError: noErr };
  await recorder.start('a', opts);
  recorder.cancel('a');
  assert.equal(stopped, 1);
  await recorder.start('b', opts);
  mics[1].feed(1);
  callbacks[1]('current');
  callbacks[0]('stale');
  assert.equal((await recorder.stop('b'))?.live, 'current');
  assert.equal(stopped, 2);
});
