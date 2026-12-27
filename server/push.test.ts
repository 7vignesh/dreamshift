import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH, generateKeyPairSync, randomBytes, verify } from 'node:crypto';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-push-'));
const { apnsConfig, approvalBody, cardOf, categoryOf, devicesFor, forDevice, groupId, kindOf, message, notifyPersonTask, providerToken, registerDevice, removeDevice, shouldNotify, shouldRetract, sid8, sidOf, taskAps, viewOf, wants, webActions, withSid } = await import('./push.ts');
const { saveSettings } = await import('./settings.ts');
const { fcmData } = await import('./fcm.ts');

const base = { status: 'input' as const, busy: false, pending: 'ask' as const, remindAt: null, workflow: null };

test('notifies when the agent stops for the person or a reminder is due', () => {
  assert.equal(shouldNotify('working', 'input', 'ask'), true);
  assert.equal(shouldNotify('working', 'input', 'done'), true);
  assert.equal(shouldNotify('reminders', 'input', 'reply'), true);
  assert.equal(shouldNotify(undefined, 'input', 'ask'), false); // known at startup
  assert.equal(shouldNotify('input', 'input', 'ask'), false);
  assert.equal(shouldNotify('working', 'input', 'stopped'), false); // the person stopped it
  assert.equal(shouldNotify('archived', 'input', 'done'), false); // the person unarchived it
  assert.equal(shouldNotify('working', 'workflows', null), false);
});

test('viewOf: busy wins over input, reminders and workflows', () => {
  assert.equal(viewOf(base), 'input');
  assert.equal(viewOf({ ...base, busy: true }), 'working');
  assert.equal(viewOf({ ...base, remindAt: Date.now() + 60_000 }), 'reminders');
  assert.equal(viewOf({ ...base, pending: null, workflow: { jobs: [{ id: 'j', cron: '* * * * *', prompt: '', nextRunAt: 0 }] } }), 'workflows');
});

test('viewOf: an archived workflow still runs, so it shows (and can notify) as a workflow', () => {
  const workflow = { jobs: [{ id: 'j', cron: '* * * * *', prompt: '', nextRunAt: 0 }] };
  assert.equal(viewOf({ ...base, status: 'archived', pending: null, workflow }), 'workflows');
  assert.equal(viewOf({ ...base, status: 'archived', pending: null }), 'archived');
  assert.equal(viewOf({ ...base, pending: 'done', workflow }), 'input', 'a done card still counts for the badge and the push');
  assert.equal(viewOf({ ...base, status: 'archived', pending: 'ask', workflow }), 'input', 'an archived workflow with a question needs the person');
  assert.equal(viewOf({ ...base, status: 'archived', pending: null, asking: true, workflow }), 'input');
  assert.equal(viewOf({ ...base, status: 'archived', pending: 'reply', workflow }), 'workflows');
});

test('viewOf: an open card shows the task under Needs input, also while its agent works', () => {
  assert.equal(viewOf({ ...base, status: 'working', busy: true, pending: null, asking: true }), 'input');
  assert.equal(viewOf({ ...base, status: 'working', busy: true, pending: null, asking: false }), 'working');
  assert.equal(viewOf({ ...base, busy: true, asking: true, remindAt: Date.now() + 60_000 }), 'reminders');
  assert.equal(shouldNotify(viewOf({ ...base, status: 'working', busy: true, pending: null }), viewOf({ ...base, status: 'working', busy: true, pending: null, asking: true }), null), true);
});

test('message: the open question, or why the task waits', () => {
  const task = { ...base, id: 't', title: 'Fix login', owner: undefined } as never;
  const ask = message(task, [{ id: 'e', at: 1, kind: 'ask', question: 'Merge **now**?', options: [], links: [], commands: [] }] as never);
  assert.deepEqual(ask, { title: 'Fix login', body: 'Merge now?' });
  assert.equal(message({ ...(task as object), pending: 'limit' } as never, []).body, 'Usage limit');
});

test('message: names, numbers and arrows keep their _, # and >; only Markdown marks go', () => {
  const task = { ...base, id: 't', title: 'Fix login', owner: undefined };
  const ask = message(task as never, [{ id: 'e', at: 1, kind: 'ask', question: 'Rename `user_id` in MAX_RETRIES, as #4512 says (a > b)?', options: [], links: [], commands: [] }] as never);
  assert.equal(ask.body, 'Rename user_id in MAX_RETRIES, as #4512 says (a > b)?');
  const done = message({ ...task, pending: 'done' } as never, [{ id: 'd', at: 1, kind: 'done', summary: '## _Shipped_ the `parse_date` fix\n> **Sign in** again' }] as never);
  assert.equal(done.body, 'Done: Shipped the parse_date fix Sign in again');
});

test('devices: one entry per token, each person gets only theirs', () => {
  const tok = (c: string) => c.repeat(64);
  registerDevice({ token: tok('a'), name: 'iPhone' }, 'ann');
  registerDevice({ token: tok('b'), env: 'production' }, 'bob');
  registerDevice({ token: tok('A').toLowerCase(), name: 'iPhone again' }, 'ann');
  assert.throws(() => registerDevice({ token: 'nope' }, null));
  const list = JSON.parse(fs.readFileSync(path.join(process.env.TASKDESK_DATA!, 'push-devices.json'), 'utf8'));
  assert.equal(list.length, 2);
  assert.deepEqual(devicesFor({ owner: 'ann' }, list).map((d: { name?: string }) => d.name), ['iPhone again']);
  assert.equal(devicesFor({ owner: undefined }, list).length, 2);
  assert.equal(devicesFor({ owner: 'ann' }, [{ token: tok('c'), env: 'development', person: null, at: 0 }]).length, 1); // single-user
  removeDevice(tok('b'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.TASKDESK_DATA!, 'push-devices.json'), 'utf8')).length, 1);
});

test('a device name cut at 80 keeps a whole emoji', () => {
  const tok = 'e'.repeat(64);
  const d = registerDevice({ token: tok, name: `${'a'.repeat(79)}📅` }, 'ann');
  assert.equal(d.name, 'a'.repeat(79));
  removeDevice(tok);
});

test('the phone’s own switch: a muted device gets nothing, and turning it on again (the next registration) brings it back', () => {
  const tok = 'd'.repeat(64);
  registerDevice({ token: tok, name: 'muted', muted: true }, 'ann');
  assert.equal(devicesFor({ owner: 'ann' }).some((d) => d.token === tok), false);
  registerDevice({ token: tok, name: 'on again' }, 'ann');
  assert.equal(devicesFor({ owner: 'ann' }).some((d) => d.token === tok), true);
  removeDevice(tok);
});

test('provider token: an ES256 JWT Apple can verify', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.equal(apnsConfig({}), null);
  const c = apnsConfig({ TASKDESK_APNS_KEY: pem, TASKDESK_APNS_KEY_ID: 'KEYIDXXXXX', TASKDESK_APNS_TEAM_ID: 'TEAMIDXXXX' })!;
  assert.equal(c.topic, 'dev.taskdesk.mobile');
  // The server's env file holds it as base64 in one line.
  assert.ok(apnsConfig({ TASKDESK_SECRET_APNS_KEY: Buffer.from(pem).toString('base64'), TASKDESK_APNS_KEY_ID: 'K', TASKDESK_APNS_TEAM_ID: 'T' }));
  const jwt = providerToken(c, 1_800_000_000_000);
  const [h, p, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'ES256', kid: 'KEYIDXXXXX' });
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url').toString()), { iss: 'TEAMIDXXXX', iat: 1_800_000_000 });
  assert.equal(Buffer.from(s, 'base64url').length, 64);
  assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('cardOf: the open question and its first real option answer from the notification', () => {
  const ask = (extra: object) => ({ id: 'a1', at: 1, kind: 'ask', question: 'Ship?', links: [], commands: [], ...extra });
  const opts = [{ label: 'Later', kind: 'remind', at: '+1h' }, { label: 'Yes, ship (Recommended)', reply: 'Ship it.' }, { label: 'No' }];
  assert.deepEqual(cardOf({ pending: 'ask' } as never, [ask({ options: opts })] as never), { kind: 'ask', askId: 'a1', answer: 'Ship it.', answerLabel: 'Yes, ship (Recommended)' });
  // A text-field card: options are only suggestions, so no one-tap answer.
  assert.deepEqual(cardOf({ pending: 'ask' } as never, [ask({ options: opts, input: {} })] as never), { kind: 'ask', askId: 'a1' });
  // Several questions on one card: one tap would answer only the first.
  assert.deepEqual(cardOf({ pending: 'ask' } as never, [ask({ options: opts, more: [{ question: 'When?', options: [{ label: 'Now' }] }] })] as never), { kind: 'ask', askId: 'a1' });
  // A merge, split or Mac proposal is Dreamshift's own question: never answered blind from the lock screen.
  assert.deepEqual(cardOf({ pending: 'ask', asking: true } as never, [ask({ options: [{ label: 'Split' }], proposal: { kind: 'split' } })] as never), { kind: 'ask', askId: 'a1' });
  // An agent's GitHub draft posts in public: the person reads its text on the card first.
  assert.deepEqual(cardOf({ pending: 'ask' } as never, [ask({ options: [{ label: 'Report it (via GitHub)', reply: 'report-send' }, { label: 'Not now', reply: 'report-no' }], report: 'r1' })] as never), { kind: 'ask', askId: 'a1' });
  // Answered or closed cards do not count; a done card does.
  assert.equal(cardOf({ pending: 'ask' } as never, [ask({ options: opts, answered: true })] as never), null);
  assert.deepEqual(cardOf({ pending: 'done' } as never, []), { kind: 'done' });
  assert.equal(categoryOf({ kind: 'ask', askId: 'a', answer: 'x', answerLabel: 'x' }), 'td-ask-option');
  assert.equal(categoryOf({ kind: 'ask', askId: 'a' }), 'td-task');
  assert.equal(categoryOf({ kind: 'done' }), 'td-done');
  assert.equal(categoryOf(null), 'td-task');
});

test('shouldRetract: only when a task leaves Needs input', () => {
  assert.equal(shouldRetract('input', 'working'), true);
  assert.equal(shouldRetract('input', 'archived'), true);
  assert.equal(shouldRetract('input', 'reminders'), true);
  assert.equal(shouldRetract('working', 'input'), false);
  assert.equal(shouldRetract(undefined, 'archived'), false);
});

test('kinds: each phone turns single kinds off; unknown kinds are dropped, a phone without a list gets all', () => {
  const tok = 'e'.repeat(64);
  const d = registerDevice({ token: tok, off: ['done', 'todo', 'nonsense'] }, 'ann');
  assert.deepEqual(d.off, ['done', 'todo']);
  assert.equal(wants(d, 'done'), false);
  assert.equal(wants(d, 'question'), true);
  assert.equal(wants({ muted: true }, 'question'), false);
  assert.equal(wants({}, 'approval'), true);
  assert.equal(registerDevice({ token: tok }, 'ann').off, undefined);
  removeDevice(tok);
});

test('kindOf: a due reminder, a done card, a problem, a passkey card, else a question', () => {
  const ask = (approval?: object) => [{ id: 'e', at: 1, kind: 'ask', question: 'Q?', options: [], links: [], commands: [], ...(approval ? { approval } : {}) }] as never;
  assert.equal(kindOf({ pending: 'done' }, [], 'reminders'), 'reminder');
  assert.equal(kindOf({ pending: 'done' }, [], 'working'), 'done');
  assert.equal(kindOf({ pending: 'error' }, [], 'working'), 'problem');
  assert.equal(kindOf({ pending: 'limit' }, [], 'working'), 'problem');
  assert.equal(kindOf({ pending: 'ask' }, ask({ url: 'https://example.com' }), 'working'), 'approval');
  assert.equal(kindOf({ pending: 'ask' }, ask(), 'working'), 'question');
  assert.equal(kindOf({ pending: 'reply' }, [], 'working'), 'question');
});

test('Android phones: an FCM token keeps its case, is told apart from an iPhone token, and goes on removal', () => {
  const fcmToken = `cAbC-12_x:APA91b${'Zz09_-'.repeat(25)}`;
  const d = registerDevice({ token: fcmToken, platform: 'fcm', name: 'Pixel' }, 'alice');
  assert.equal(d.token, fcmToken);
  assert.equal(d.platform, 'fcm');
  assert.throws(() => registerDevice({ token: 'not a token', platform: 'fcm' }, 'alice'));
  assert.throws(() => registerDevice({ token: fcmToken }, 'alice'), 'an FCM token is no APNs token');
  removeDevice(fcmToken);
  assert.ok(!devicesFor({ owner: 'alice' } as never).some((x) => x.token === fcmToken));
});

test('fcmData: the APNs payload as flat string data for the Android app', async () => {
  const { fcmData } = await import('./fcm.ts');
  const data = fcmData({ aps: { alert: { title: 'Fix login', body: 'Merge it?', subtitle: 'Recommended: Yes' }, badge: 3, category: 'td-ask-option', 'thread-id': 't1', 'interruption-level': 'time-sensitive' }, taskId: 't1', askId: 'a1', answer: 'Yes', clear: ['t1', 't2'], todoIndex: null });
  assert.deepEqual(data, { title: 'Fix login', body: 'Merge it?', subtitle: 'Recommended: Yes', badge: '3', category: 'td-ask-option', thread: 't1', urgent: '1', taskId: 't1', askId: 'a1', answer: 'Yes', clear: 't1,t2' });
  assert.deepEqual(fcmData({ aps: { 'content-available': 1 }, clear: ['t1'], badge: 0 }), { clear: 't1', badge: '0' });
});

test('FCM: the service account JSON from the env, and an RS256 assertion Google can verify', async () => {
  const { fcmConfig, assertion } = await import('./fcm.ts');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const json = JSON.stringify({ project_id: 'demo', client_email: 'push@example.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  assert.equal(fcmConfig({}), null);
  const c = fcmConfig({ TASKDESK_SECRET_FCM_KEY: Buffer.from(json).toString('base64') });
  assert.equal(c?.projectId, 'demo');
  const [h, p, s] = assertion(c!, 1_000_000).split('.');
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(claims.iss, 'push@example.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(claims.exp - claims.iat, 3600);
  assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')));
});

test('sid: optional, a string of at most 256 characters; stored on the device, a re-registration updates it', () => {
  assert.equal(sidOf(undefined), undefined);
  assert.equal(sidOf(''), undefined);
  assert.equal(sidOf('net:control.example.com'), 'net:control.example.com');
  assert.equal(sidOf('x'.repeat(256))?.length, 256);
  assert.throws(() => sidOf('x'.repeat(257)), /Bad sid/);
  assert.throws(() => sidOf(42), /Bad sid/);
  assert.throws(() => sidOf('a\nb'), /Bad sid/);
  const tok = 'ef'.repeat(32);
  assert.equal(registerDevice({ token: tok, sid: 'phone://192.0.2.1:4280' }, 'ann').sid, 'phone://192.0.2.1:4280');
  assert.equal(registerDevice({ token: tok, sid: 'phone://192.0.2.2:4280' }, 'ann').sid, 'phone://192.0.2.2:4280');
  const saved = JSON.parse(fs.readFileSync(path.join(process.env.TASKDESK_DATA!, 'push-devices.json'), 'utf8')) as { token: string; sid?: string }[];
  assert.deepEqual(saved.filter((d) => d.token === tok).map((d) => d.sid), ['phone://192.0.2.2:4280']);
  assert.equal(registerDevice({ token: tok }, 'ann').sid, undefined, 'an older app sends none');
  assert.throws(() => registerDevice({ token: tok, sid: 'x'.repeat(300) }, 'ann'), /Bad sid/);
  removeDevice(tok);
});

test('sid8 and groupId: `<first 8 hex of SHA-256(sid)>:<id>`, the id alone without a sid', () => {
  assert.equal(sid8('phone://example.com:4280'), '38ae36c2');
  assert.equal(groupId('phone://example.com:4280', 't-123'), '38ae36c2:t-123');
  assert.equal(groupId(undefined, 't-123'), 't-123');
  assert.equal(groupId('', 't-123'), 't-123');
});

test('withSid: sid as a plain top-level field and the thread-id grouped per server; nothing changes without a sid', () => {
  const sid = 'phone://example.com:4280';
  const alert = { aps: { alert: { title: 'T', body: 'B' }, badge: 2, 'thread-id': 't1' }, taskId: 't1' };
  assert.deepEqual(withSid(alert, sid), { aps: { alert: { title: 'T', body: 'B' }, badge: 2, 'thread-id': '38ae36c2:t1' }, taskId: 't1', sid });
  assert.equal(alert.aps['thread-id'], 't1', 'the shared payload is not changed');
  assert.deepEqual(withSid({ aps: { 'content-available': 1 }, clear: ['t1'], badge: 0 }, sid), { aps: { 'content-available': 1 }, clear: ['t1'], badge: 0, sid });
  assert.deepEqual(withSid({ aps: { badge: 3 } }, sid), { aps: { badge: 3 }, sid });
  assert.equal(withSid(alert, undefined), alert);
});

test('the sid cases the phones check their own grouping against are current', () => {
  const sids = ['phone://example.com:4280', 'phone://192.0.2.1:4280', 'net:control.example.com', 'phone://[2001:db8::1]:4280'];
  const want = { cases: sids.map((sid) => ({ sid, sid8: sid8(sid), group: groupId(sid, 't-123') })), none: groupId(undefined, 't-123') };
  const file = path.join(import.meta.dirname, 'pushsid.cases.json');
  if (process.env.UPDATE_CASES === '1') fs.writeFileSync(file, `${JSON.stringify(want, null, 1)}\n`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), want);
});

test('badgeSum: stored only when true; a re-registration without it turns it off', () => {
  const tok = 'fa'.repeat(32);
  assert.equal(registerDevice({ token: tok, badgeSum: true }, 'ann').badgeSum, true);
  assert.equal(registerDevice({ token: tok, badgeSum: 'yes' }, 'ann').badgeSum, undefined);
  assert.equal(registerDevice({ token: tok }, 'ann').badgeSum, undefined);
  removeDevice(tok);
});

test('forDevice: a phone that sums its servers gets the count inside the payload, never as aps.badge', () => {
  const sid = 'phone://example.com:4280';
  const alert = { aps: { alert: { title: 'T', body: 'B' }, sound: 'default', badge: 2, 'thread-id': 't1' }, taskId: 't1' };
  const sum = { sid, badgeSum: true as const };
  assert.deepEqual(forDevice(sum, alert, 'alert'), { type: 'alert', payload: { aps: { alert: { title: 'T', body: 'B' }, sound: 'default', 'thread-id': '38ae36c2:t1', 'mutable-content': 1 }, taskId: 't1', badge: 2, sid } });
  // A badge-only push becomes a silent background push with the count.
  assert.deepEqual(forDevice(sum, { aps: { badge: 3 } }, 'alert'), { type: 'background', payload: { aps: { 'content-available': 1 }, badge: 3, sid } });
  // The silent clear push already carries its count next to sid.
  assert.deepEqual(forDevice(sum, { aps: { 'content-available': 1 }, clear: ['t1'], badge: 0 }, 'background'), { type: 'background', payload: { aps: { 'content-available': 1 }, clear: ['t1'], badge: 0, sid } });
  // An alert without a count (a login, the test push) only gets sid.
  assert.deepEqual(forDevice(sum, { aps: { alert: { title: 'T', body: 'B' } } }, 'alert'), { type: 'alert', payload: { aps: { alert: { title: 'T', body: 'B' } }, sid } });
  // Without badgeSum: unchanged apart from sid.
  assert.deepEqual(forDevice({ sid }, { aps: { badge: 3 } }, 'alert'), { type: 'alert', payload: { aps: { badge: 3 }, sid } });
  assert.deepEqual(forDevice({}, alert, 'alert'), { type: 'alert', payload: alert });
});

test('approvalBody: at most 220 characters, never half an emoji (the notification extension could not open it)', () => {
  assert.equal(approvalBody('Shop', 'Sign in'), 'Shop: Sign in');
  const b = approvalBody('T', `${'a'.repeat(216)}🚀 then more`);
  assert.equal(b, `T: ${'a'.repeat(216)}`);
  assert.doesNotMatch(b, /[\ud800-\udbff]$/);
  assert.equal(approvalBody('T', 'x'.repeat(400)).length, 220);
});

test("a task's push runs the iPhone's notification service extension, which plays the phone's own Needs you sound", () => {
  const aps = taskAps({ title: 'T', body: 'B' }, 3, 't1', 'td-task', false);
  assert.equal(aps['mutable-content'], 1);
  // Without the extension (an older app) the system's sound.
  assert.equal(aps.sound, 'default');
  assert.equal(aps['interruption-level'], undefined);
  assert.equal(taskAps({ title: 'T', body: 'B' }, 3, 't1', 'td-task', true)['interruption-level'], 'time-sensitive');
});

test('silent mint pushes: background type with sid and flat FCM data for remint and forget', () => {
  const sid = 'phone://example.com:4280';
  const remint = { aps: { 'content-available': 1 }, mintRemint: 'login_abc' };
  const forget = { aps: { 'content-available': 1 }, mintForget: 'login_abc' };
  assert.deepEqual(forDevice({ sid, badgeSum: true }, remint, 'background'), {
    type: 'background',
    payload: { aps: { 'content-available': 1 }, mintRemint: 'login_abc', sid },
  });
  assert.deepEqual(fcmData({ ...remint, sid }), { mintRemint: 'login_abc', sid });
  assert.deepEqual(fcmData({ ...forget, sid }), { mintForget: 'login_abc', sid });
});

test('webActions: recommended answer, archive on done, remind and reply, translated per person', () => {
  saveSettings({ language: 'en' });
  const ask = webActions({ kind: 'ask', askId: 'a1', answer: 'Ship it', answerLabel: 'Ship it' }, null);
  assert.deepEqual(ask, {
    actions: [
      { action: 'answer', title: 'Send the recommended answer' },
      { action: 'remind', title: 'Remind in 1 hour' },
      { action: 'reply', title: 'Reply' },
    ],
    answer: 'Ship it',
    askId: 'a1',
  });
  // An oversized recommended answer is omitted so the encrypted web push stays in one record.
  const huge = webActions({ kind: 'ask', askId: 'a2', answer: 'x'.repeat(1000), answerLabel: 'Huge' }, null);
  assert.deepEqual(huge.actions?.map((a) => a.action), ['remind', 'reply']);
  assert.equal(huge.answer, undefined);
  assert.equal(huge.askId, undefined);
  // Done card: Archive (verb) in English and German.
  const doneEn = webActions({ kind: 'done' }, null);
  assert.deepEqual(doneEn.actions, [
    { action: 'archive', title: 'Archive' },
    { action: 'remind', title: 'Remind in 1 hour' },
    { action: 'reply', title: 'Reply' },
  ]);
  saveSettings({ language: 'de' });
  const doneDe = webActions({ kind: 'done' }, null);
  assert.deepEqual(doneDe.actions, [
    { action: 'archive', title: 'Archivieren' },
    { action: 'remind', title: 'In 1 Stunde erinnern' },
    { action: 'reply', title: 'Antworten' },
  ]);
  const askDe = webActions({ kind: 'ask', askId: 'a1', answer: 'Go', answerLabel: 'Go' }, null);
  assert.equal(askDe.actions?.[0]?.title, 'Empfohlene Antwort senden');
  saveSettings({ language: 'en' });
});

test('the badge counts what the lists show: not the assistant’s chat between its answers (#4713)', async () => {
  const { createTask, updateTask } = await import('./store.ts');
  const { badgeFor } = await import('./push.ts');
  const before = badgeFor(null);
  const assistant = createTask({ prompt: 'What is on my calendar today?', cwd: '/tmp', model: 'sonnet', channel: 'whatsapp', title: 'WhatsApp' });
  updateTask(assistant.id, { status: 'input', pending: 'reply' });
  assert.equal(badgeFor(null), before, 'a reply read in the messenger has no row');
  updateTask(assistant.id, { pending: 'ask', asking: true });
  assert.equal(badgeFor(null), before + 1, 'an open card does');
});

test('notifyPersonTask: a handover offer follows the account switch, not question', async (ctx) => {
  const { addWebSub } = await import('./webpush.ts');
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  addWebSub({ endpoint: 'https://fcm.googleapis.com/fcm/send/account-off', keys, off: ['account'] }, 'bob');
  addWebSub({ endpoint: 'https://fcm.googleapis.com/fcm/send/question-off', keys, off: ['question'] }, 'bob');
  const pushed: string[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: string) => (pushed.push(url), new Response(null, { status: 201 })));
  await notifyPersonTask('bob', 't1', 'Take over Deploy bot?', 'Ann hands this Bot over to you.');
  assert.deepEqual(pushed, ['https://fcm.googleapis.com/fcm/send/question-off']);
});

test('notifyPersonTask: with kind question, follows the question switch instead of account (#8163)', async (ctx) => {
  const { addWebSub } = await import('./webpush.ts');
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  addWebSub({ endpoint: 'https://fcm.googleapis.com/fcm/send/account-off-q', keys, off: ['account'] }, 'ann');
  addWebSub({ endpoint: 'https://fcm.googleapis.com/fcm/send/question-off-q', keys, off: ['question'] }, 'ann');
  const pushed: string[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: string) => (pushed.push(url), new Response(null, { status: 201 })));
  await notifyPersonTask('ann', 't2', 'Bob wrote in your chat', 'Their message waits for your OK.', 'question');
  assert.deepEqual(pushed, ['https://fcm.googleapis.com/fcm/send/account-off-q']);
});
