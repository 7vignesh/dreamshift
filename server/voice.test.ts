// Voice messages: sent at once, transcribed afterwards; the agent reads them in the order they were sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-voice-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const voice = await import('./voice.ts');
const { send, retryVoiceMessage, cancelVoiceMessage } = await import('./runner.ts');

/** A 16 kHz mono 16-bit WAV of `seconds` silence. */
function wav(seconds: number): Buffer {
  const data = Math.round(seconds * 16000) * 2;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + data, 4);
  b.write('WAVE', 8);
  b.write('fmt ', 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(data, 40);
  return b;
}

test('the length of a recording comes from its header', () => {
  assert.equal(voice.wavSeconds(wav(2.5)), 2.5);
  assert.throws(() => voice.saveVoice(Buffer.from('not a wav'), null));
});

test('a recording is transcribed once, belongs to its person and is sent once', async () => {
  let calls = 0;
  voice._resetVoice(async () => {
    calls++;
    return 'Bitte den Deploy prüfen.';
  });
  const v = voice.saveVoice(wav(1), 'bob');
  assert.equal(v.seconds, 1);
  assert.equal(voice.voiceOf(v.id, 'alice'), null);
  assert.deepEqual(voice.voiceOf(v.id, 'bob'), v);
  assert.deepEqual(await voice.voiceResult(v.id), { state: 'done', text: 'Bitte den Deploy prüfen.' });
  await voice.voiceResult(v.id);
  assert.equal(calls, 1);
  assert.equal(voice.claimVoice(v.id, 't1'), true);
  assert.equal(voice.claimVoice(v.id, 't1'), false);
  assert.equal(voice.voiceTask(v.id), 't1');
  // After a restart (memory gone) the saved result is read, not transcribed again.
  voice._resetVoice(async () => {
    calls++;
    return 'other';
  });
  assert.equal((await voice.voiceResult(v.id)).text, 'Bitte den Deploy prüfen.');
  assert.equal(calls, 1);
});

test('a failed transcription is tried again, then the agent gets the audio path', async () => {
  let calls = 0;
  voice._resetVoice(async () => {
    calls++;
    if (calls < 2) throw new Error('503');
    return 'ok';
  });
  const v = voice.saveVoice(wav(1), null);
  assert.equal((await voice.voiceResult(v.id)).text, 'ok');
  assert.match(voice.voiceForAgent('', { state: 'failed', text: '', error: 'down' }, v.id), /transcription failed \(down\).*\.wav/);
  assert.match(voice.voiceForAgent('Hi', { state: 'done', text: 'there' }, v.id), /^Hi\n\nthere\n\n\[Dreamshift: this came as a voice message/);
  assert.equal(voice.voiceForAgent('', { state: 'empty', text: '' }, v.id), '');
});

test('the transcript goes before the file list and the picked elements, so clients read it as text', async () => {
  const { splitAttachments } = await import('../web/imagerefs.ts');
  const { splitPicks, PICKED_HEAD } = await import('../web/picker.ts');
  const files = 'Attached files (open them with the Read tool):\n- /tmp/a.png (image #1)';
  // Only a file, nothing typed: the spoken words are the message, the file stays a file.
  const onlyFile = voice.joinVoice(files, 'Look at this.\nAnd fix it.');
  assert.deepEqual(splitAttachments(onlyFile), { body: 'Look at this.\nAnd fix it.', files: ['/tmp/a.png'], refs: new Map([[1, '/tmp/a.png']]) });
  // Typed text, then the transcript, then the file list.
  assert.equal(voice.joinVoice(`See [image #1]\n\n${files}`, 'Make it blue.'), `See [image #1]\n\nMake it blue.\n\n${files}`);
  // With picked elements the transcript goes before their block too.
  const picked = `Fix it\n\n${PICKED_HEAD}\n1. button#save\n\n${files}`;
  const joined = voice.joinVoice(picked, 'Make it blue.');
  assert.ok(joined.startsWith('Fix it\n\nMake it blue.\n\n'));
  assert.equal(splitPicks(splitAttachments(joined).body).body.trim(), 'Fix it\n\nMake it blue.');
  // No file list: as before.
  assert.equal(voice.joinVoice('Hi', 'there'), 'Hi\n\nthere');
  assert.equal(voice.joinVoice('', 'there'), 'there');
});

test('a message after a voice message waits for its transcript', async () => {
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  voice._resetVoice(async () => {
    await slow;
    return 'first';
  });
  const v = voice.saveVoice(wav(1), null);
  const order: string[] = [];
  const a = voice.voiceGate('task-a', v.id);
  void Promise.all([a.before, a.result]).then(() => order.push('voice'));
  const b = voice.voiceGate('task-a');
  void Promise.resolve(b.before).then(() => order.push('text'));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(order, []);
  release();
  await until('both transcriptions finished', () => order.length === 2, 2000);
  assert.deepEqual(order, ['voice', 'text']);
  // Another task does not wait.
  assert.equal(voice.voiceGate('task-b').before, undefined);
});

test('the chat shows a voice message at once and its transcript when it is ready', async () => {
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  voice._resetVoice(async () => {
    await slow;
    return 'Mach den Header grün.';
  });
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'sonnet' });
  store.updateTask(task.id, { status: 'input', pending: 'done' });
  const v = voice.saveVoice(wav(3), null);
  void send(task.id, '', 'continue', 'person', undefined, { voice: v });
  await until('user event saved', () => store.getEvents(task.id).some((e) => e.kind === 'user'), 2000);
  const ev = store.getEvents(task.id).find((e) => e.kind === 'user')!;
  assert.equal(ev.kind === 'user' && ev.voice?.state, 'pending');
  assert.equal(ev.kind === 'user' && ev.text, '');
  // Sent: the task shows as working while the text is made.
  assert.equal(store.getTask(task.id)?.status, 'working');
  release();
  await until('voice state updated', () => {
    const e = store.getEvents(task.id).find((x) => x.id === ev.id);
    return e?.kind === 'user' && e.voice?.state === 'done';
  });
  const done = store.getEvents(task.id).find((x) => x.id === ev.id)!;
  assert.equal(done.kind === 'user' && done.text, 'Mach den Header grün.');
  assert.deepEqual(done.kind === 'user' && done.voice, { id: v.id, seconds: 3, state: 'done', text: 'Mach den Header grün.' });
});

test('silence sends nothing to the agent and puts the task back', async () => {
  voice._resetVoice(async () => '');
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'sonnet' });
  store.updateTask(task.id, { status: 'input', pending: 'done' });
  const v = voice.saveVoice(wav(1), null);
  await send(task.id, '', 'continue', 'person', undefined, { voice: v });
  const ev = store.getEvents(task.id).find((e) => e.kind === 'user')!;
  assert.equal(ev.kind === 'user' && ev.voice?.state, 'empty');
  assert.equal(store.getTask(task.id)?.status, 'input');
  assert.equal(store.getTask(task.id)?.pending, 'done');
});

test('a recording can be played back by its id, nothing else', () => {
  voice._resetVoice(async () => 'x');
  const v = voice.saveVoice(wav(1), null);
  assert.ok(voice.voiceAudio(v.id)?.endsWith(`${v.id}.wav`));
  assert.equal(voice.voiceAudio('../../etc/passwd'), null);
  assert.equal(voice.voiceAudio('00000000-0000-0000-0000-000000000000'), null);
});

test('a held first message and every message after it wait; the chat keeps the order they were sent', async () => {
  voice._resetVoice(async () => 'x');
  const order: string[] = [];
  let choose!: () => void;
  const chosen = new Promise<void>((r) => (choose = r));
  const first = voice.voiceGate('task-h', undefined, chosen);
  void Promise.resolve(first.before).then(() => order.push('first'));
  const second = voice.voiceGate('task-h');
  void Promise.resolve(second.before).then(() => order.push('second'));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(order, []);
  choose();
  await until('both transcriptions finished', () => order.length === 2, 2000);
  assert.deepEqual(order, ['first', 'second']);
});

test('a new task with a voice message: a text sent while it is held shows below it', async () => {
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  voice._resetVoice(async () => {
    await slow;
    return 'Bitte den Header grün machen.';
  });
  const task = store.createTask({ prompt: '', cwd: dir, model: 'sonnet' });
  const v = voice.saveVoice(wav(2), null);
  let choose!: () => void;
  const chosen = new Promise<void>((r) => (choose = r));
  void send(task.id, '', 'continue', 'person', undefined, { voice: v, hold: chosen });
  await until('user event saved', () => store.getEvents(task.id).some((e) => e.kind === 'user'), 2000);
  void send(task.id, 'Für Dreamshift', 'continue', 'person');
  await until('two user events saved', () => store.getEvents(task.id).filter((e) => e.kind === 'user').length === 2, 2000);
  const users = () => store.getEvents(task.id).filter((e) => e.kind === 'user');
  assert.equal(users()[0].kind === 'user' && !!users()[0].voice, true);
  assert.equal(users()[1].kind === 'user' && users()[1].text, 'Für Dreamshift');
  release();
  choose();
  await until('voice state updated', () => {
    const e = users()[0];
    return e.kind === 'user' && e.voice?.state === 'done';
  });
  assert.equal(users()[0].kind === 'user' && users()[0].text, 'Bitte den Header grün machen.');
  assert.equal(users()[1].kind === 'user' && users()[1].text, 'Für Dreamshift');
});

test('a failed transcription names a recording the agent gets a copy of: only one sent to its own task', () => {
  voice._resetVoice(async () => 'x');
  const v = voice.saveVoice(wav(1), 'bob');
  assert.equal(voice.claimVoice(v.id, 'task-a'), true);
  const msg = voice.voiceForAgent('', { state: 'failed', text: '', error: 'down' }, v.id);
  assert.deepEqual(voice.taskVoiceFiles(msg, 'task-a'), [voice.voiceFile(v.id)]);
  assert.deepEqual(voice.taskVoiceFiles(msg, 'task-b'), [], 'another task does not get it');
  const other = voice.saveVoice(wav(1), 'bob');
  assert.deepEqual(voice.taskVoiceFiles(`see ${voice.voiceFile(other.id)}`, 'task-a'), [], 'a recording not sent anywhere');
  assert.deepEqual(voice.taskVoiceFiles(`see ${voice.voiceFile(v.id).replace('.wav', '.json')}`, 'task-a'), [], 'only the audio');
});

test('"Transcribe again": a voice message that failed or heard nothing is transcribed again, once at a time', async () => {
  voice._resetVoice(async () => '');
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'sonnet' });
  store.updateTask(task.id, { status: 'input', pending: 'done' });
  const v = voice.saveVoice(wav(2), null);
  await send(task.id, '', 'continue', 'person', undefined, { voice: v });
  const ev = () => store.getEvents(task.id).find((e) => e.kind === 'user')!;
  assert.equal(ev().kind === 'user' && ev().voice?.state, 'empty');
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  voice._resetVoice(async () => {
    await slow;
    return 'Jetzt mit Ton.';
  });
  assert.equal(retryVoiceMessage(task.id, ev().id), null);
  // The bubble shows "Transcribing…" again; a second click while it runs does nothing.
  assert.equal(ev().kind === 'user' && ev().voice?.state, 'pending');
  assert.match(retryVoiceMessage(task.id, ev().id) ?? '', /already/);
  // A message sent meanwhile waits for the transcript, as after a new voice message.
  assert.notEqual(voice.voiceGate(task.id).before, undefined);
  release();
  await until('voice state updated', () => {
    const e = ev();
    return e.kind === 'user' && e.voice?.state === 'done';
  });
  assert.equal(ev().kind === 'user' && ev().text, 'Jetzt mit Ton.');
  assert.match(retryVoiceMessage(task.id, ev().id) ?? '', /transcribed already/);
  assert.match(retryVoiceMessage(task.id, 'nope') ?? '', /No such voice message/);
});

test('the recording itself decides whether it can be transcribed again', async () => {
  voice._resetVoice(async () => 'fine');
  const v = voice.saveVoice(wav(1), null);
  await voice.voiceResult(v.id);
  assert.equal(voice.retryVoice(v.id), false); // done
  assert.equal(voice.retryVoice('../../etc/passwd'), false);
  assert.equal(voice.retryVoice('00000000-0000-0000-0000-000000000000'), false);
});

test('what the agent reads after "Transcribe again"', () => {
  const done = { state: 'done' as const, text: 'Bitte deployen.' };
  // It read the failure note before: the transcript comes as a follow-up.
  assert.match(voice.retriedForAgent('', done, 'x', true), /^\[Dreamshift: the voice message whose transcription failed was transcribed again\. It says:\]\n\nBitte deployen\./);
  // It read nothing of it (silence, no typed text): the message as if it had worked the first time.
  assert.match(voice.retriedForAgent('', done, 'x', false), /^Bitte deployen\.\n\n\[Dreamshift: this came as a voice message/);
  assert.equal(voice.retriedForAgent('Hi', { state: 'failed', text: '', error: 'down' }, 'x', true), '');
});

test('Cancel on a voice message still transcribing: the engine is told to stop, it fails at once, the task goes on (#1238)', async () => {
  let signal: AbortSignal | undefined;
  // An engine that never answers and ignores the stop: the wait still ends at once.
  voice._resetVoice(async (_w, _l, _p, s) => {
    signal = s;
    return new Promise<string>(() => {});
  });
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'sonnet' });
  store.updateTask(task.id, { status: 'input', pending: 'done' });
  const v = voice.saveVoice(wav(2), null);
  const sent = send(task.id, '', 'continue', 'person', undefined, { voice: v });
  const ev = () => store.getEvents(task.id).find((e) => e.kind === 'user')!;
  await until('user event appears', () => ev()?.kind === 'user', 2000);
  assert.equal(ev().kind === 'user' && ev().voice?.state, 'pending');
  // A message sent meanwhile waits behind it.
  const later = voice.voiceGate(task.id).before;
  assert.notEqual(later, undefined);
  let through = false;
  void Promise.resolve(later).then(() => (through = true));
  assert.equal(cancelVoiceMessage(task.id, ev().id), null);
  assert.equal(signal?.aborted, true, 'the engine got the stop');
  await until('voice state updated', () => {
    const e = ev();
    return e.kind === 'user' && e.voice?.state === 'failed';
  });
  const e = ev();
  assert.equal(e.kind === 'user' && e.voice?.error, voice.CANCELLED);
  await until('transcription passed through', () => through, 2000);
  assert.equal(through, true, 'the voice gate is free');
  await sent;
  // Not transcribing any more: nothing to cancel; "Transcribe again" works on it.
  assert.match(cancelVoiceMessage(task.id, ev().id) ?? '', /not being transcribed/);
  assert.match(cancelVoiceMessage(task.id, 'nope') ?? '', /No such voice message/);
  assert.equal(voice.cancelVoice(v.id), false);
  voice._resetVoice(async () => 'Doch noch.');
  assert.equal(retryVoiceMessage(task.id, ev().id), null);
  await until('voice state updated', () => {
    const x = ev();
    return x.kind === 'user' && x.voice?.state === 'done';
  });
});

test('a cancelled transcription is not tried again, and the agent gets the audio path', async () => {
  let calls = 0;
  voice._resetVoice(async (_w, _l, _p, s) => {
    calls++;
    return new Promise<string>((_, fail) => s.addEventListener('abort', () => fail(new Error('aborted by the engine'))));
  });
  const v = voice.saveVoice(wav(1), null);
  const r = voice.voiceResult(v.id);
  await until('single transcribe call', () => calls === 1, 2000);
  assert.equal(voice.cancelVoice(v.id), true);
  assert.deepEqual(await r, { state: 'failed', text: '', error: voice.CANCELLED });
  await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(calls, 1);
  assert.match(voice.voiceForAgent('Kurz dazu', await r, v.id), /^Kurz dazu\n\n\[Dreamshift: a voice message came with this, but its transcription was cancelled\. The audio is .*\.wav/);
});

test('dictated text: the reply box waits for it, and a send before it is ready shows as a plain message', async () => {
  let release: (s: string) => void = () => {};
  voice._resetVoice(() => new Promise<string>((ok) => (release = ok)));
  const v = voice.saveVoice(wav(1), null);
  // Not ready within the wait: pending, the app asks again.
  assert.deepEqual(await voice.voiceText(v.id, 20), { state: 'pending', text: '' });
  const later = voice.voiceText(v.id, 5000);
  release('Bitte prüfen.');
  assert.deepEqual(await later, { state: 'done', text: 'Bitte prüfen.' });
  assert.deepEqual(voice.voiceMeta({ ...v, asText: true }), { id: v.id, seconds: 1, state: 'pending', asText: true });
  assert.equal(voice.voiceMeta({ ...v, asText: true }, { state: 'done', text: 'x' }).asText, true);
  assert.equal(voice.voiceMeta(v).asText, undefined);
  assert.match(voice.voiceForAgent('', { state: 'done', text: 'Bitte prüfen.' }, v.id, true), /^Bitte prüfen\.\n\n\[Dreamshift: dictated/);
});

test('a dictated send keeps asText on the chat row through the transcript', async () => {
  voice._resetVoice(async () => 'Mach weiter.');
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'sonnet' });
  const v = voice.saveVoice(wav(1), null);
  void send(t.id, '', 'wait', 'person', undefined, { voice: { ...v, asText: true } });
  await until('voice state updated', () => store.getEvents(t.id).some((e) => e.kind === 'user' && e.voice?.state === 'done'));
  const ev = store.getEvents(t.id).find((e) => e.kind === 'user' && e.voice);
  assert.ok(ev && ev.kind === 'user');
  assert.equal(ev.text, 'Mach weiter.');
  assert.equal(ev.voice?.asText, true);
});

test('a failed transcription keeps a long error whole at 200 characters', async () => {
  try {
    voice._resetVoice(async () => {
      throw new Error(`${'e'.repeat(199)}\u{1F600}tail`);
    });
    const v = voice.saveVoice(wav(0.1), null);
    const r = await voice.voiceResult(v.id);
    assert.deepEqual(r, { state: 'failed', text: '', error: 'e'.repeat(199) });
  } finally {
    voice._resetVoice();
  }
});
