// A person removed from a shared server (removeperson.ts) gets no more notifications: their phones and browsers are
// forgotten, and a push to a phone or browser of someone no longer in people.json is not sent (push.ts, webpush.ts).
// A phone or browser saved before accounts (no person) gets nothing on a shared server until it signs in again.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-removeperson-push-'));
fs.mkdirSync(path.join(dir, 'events'), { recursive: true });
process.env.TASKDESK_DATA = dir;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_PEOPLE_HOME = path.join(dir, 'home');
process.env.TASKDESK_PUSH_RELAY = 'https://relay.example.com/api/taskdesk-push/v1';
for (const k of ['TASKDESK_SECRET_APNS_KEY', 'TASKDESK_APNS_KEY', 'TASKDESK_APNS_KEY_FILE', 'TASKDESK_SECRET_FCM_KEY', 'TASKDESK_FCM_KEY', 'TASKDESK_FCM_KEY_FILE', 'TASKDESK_SECRET_VAPID_PRIVATE_KEY']) delete process.env[k];
const person = (id: string, admin = false) => ({ id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin, git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
const write = (people: object[]) => fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify({ people }));

// Nothing leaves the process: the relay and a browser push service answer here, and say who got what.
let got: string[] = [];
let unregistered: string[] = [];
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (!init?.method) return Response.json({ topic: 'com.example.dreamshift', fcm: null });
  if (u.startsWith('https://fcm.googleapis.com/fcm/send/')) {
    got.push(`browser of ${u.split('/').pop()}`);
    return new Response('', { status: 201 });
  }
  if (!u.startsWith('https://relay.example.com/')) throw new Error(`unexpected request to ${u}`);
  const b = JSON.parse(String(init.body));
  if (u.endsWith('/register')) return Response.json({ ok: true, handle: `phone-of-${({ a: 'ana', b: 'max', c: 'nobody' } as Record<string, string>)[b.token[0]]}-xxxxxxxxxxx`, secret: 's'.repeat(32) });
  if (u.endsWith('/send')) got.push(`phone of ${String(b.handle).split('-')[2]}`);
  if (u.endsWith('/unregister')) unregistered.push(String(b.handle).split('-')[2]);
  return Response.json({ ok: true });
}) as typeof fetch;

write([person('max', true), person('ana')]);
const store = await import('./store.ts');
const { reloadPeople } = await import('./people.ts');
const push = await import('./push.ts');
const web = await import('./webpush.ts');
const { removePerson } = await import('./removeperson.ts');

const key = randomBytes(32).toString('base64');
async function signUp(who: string | null, letter: string) {
  await push.registerPhone({ token: letter.repeat(64), env: 'production', bundle: 'com.example.dreamshift', key }, who);
  web.addWebSub({ endpoint: `https://fcm.googleapis.com/fcm/send/${who ?? 'nobody'}`, keys: { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') } }, who);
}
/** A chat of max that ana follows, waiting for a reply. */
const followed = () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', owner: 'max' });
  return store.updateTask(t.id, { title: 'Customer escalation', status: 'input', pending: 'reply', followers: ['ana'] } as never)!;
};

beforeEach(async () => {
  for (const f of ['push-devices.json', 'webpush-subs.json']) fs.rmSync(path.join(dir, f), { force: true });
  write([person('max', true), person('ana')]);
  reloadPeople();
  await signUp('max', 'b');
  await signUp('ana', 'a');
  got = [];
  unregistered = [];
});

test('before the removal a follower gets the push on their phone and browser', async () => {
  await push.notifyTask(followed());
  assert.deepEqual(got.sort(), ['browser of ana', 'browser of max', 'phone of ana', 'phone of max']);
});

test('a removed person gets no push, and their phones and browsers are forgotten', async () => {
  const task = followed();
  assert.equal((await removePerson('ana')).ok, true);
  await push.notifyTask(store.getTask(task.id)!);
  assert.deepEqual(got.sort(), ['browser of max', 'phone of max']);
  assert.deepEqual(push.phonesOf('ana'), []);
  assert.deepEqual(web.webSubscriptions().map((s) => s.person), ['max']);
  assert.deepEqual(unregistered, ['ana'], 'their relay phone is signed off there');
});

test('a person no longer in people.json (removed by hand) gets no push, even with their phone still saved', async () => {
  write([person('max', true)]);
  reloadPeople();
  await push.notifyTask(followed());
  assert.deepEqual(got.sort(), ['browser of max', 'phone of max']);
});

test('a phone or browser saved before accounts gets none of anyone\'s pushes on a shared server', async () => {
  await signUp(null, 'c');
  got = [];
  await push.notifyTask(followed());
  await push.notifyTodo({ person: 'ana', key: '1440@2026-12-25', title: 'To-do due in 1 day', body: 'Call the bank', ref: { todo: 't1' }, fire: { before: 1440 } });
  assert.deepEqual(got.sort(), ['browser of ana', 'browser of ana', 'browser of max', 'phone of ana', 'phone of ana', 'phone of max']);
});

test('reaches: one rule for every phone and browser filter', () => {
  assert.equal(push.reaches('ana', 'ana'), true);
  assert.equal(push.reaches('ana', null), true, 'a notification for everyone');
  assert.equal(push.reaches('ana', 'max'), false);
  assert.equal(push.reaches('ana', (p) => p === 'ana'), true);
  assert.equal(push.reaches(null, 'ana'), false, 'saved before accounts, on a shared server');
  assert.equal(push.reaches('gone', null), false, 'no longer on the server');
});
