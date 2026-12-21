// The WhatsApp chat: who may write, how cards look in WhatsApp, how a typed number answers a card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-wa-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

const wa = await import('./whatsapp.ts');
const { until } = await import('./testuntil.ts');
const ch = await import('./channels.ts');
type Ev = Parameters<typeof wa.outgoing>[0];
const ev = (e: Record<string, unknown>): Ev => ({ id: String(e.id ?? Math.random()), at: 1, ...e }) as Ev;

test('numbers: country code kept, formats normalized, junk refused', () => {
  assert.equal(wa.normalizeNumber('+1 555 0123'), '15550123');
  assert.equal(wa.normalizeNumber('001 555 0123'), '15550123');
  assert.equal(wa.normalizeNumber('15550123'), '15550123');
  assert.equal(wa.normalizeNumber('+49 (0) 170 1234567'), '491701234567'); // private-scan: allow made-up number
  assert.equal(wa.normalizeNumber('0049 (0)170 1234567'), '491701234567');
  assert.equal(wa.normalizeNumber('12'), null);
  assert.equal(wa.normalizeNumber('abc'), null);
});

test('sender: phone jid, LID with its phone twin, LID mapped, groups and own messages not direct', async () => {
  assert.equal(await wa.senderNumber({ remoteJid: '15550123@s.whatsapp.net' }), '15550123');
  assert.equal(await wa.senderNumber({ remoteJid: '1234567@lid', remoteJidAlt: '15550123@s.whatsapp.net' }), '15550123');
  assert.equal(await wa.senderNumber({ remoteJid: '1234567@lid' }), null);
  assert.equal(await wa.senderNumber({ remoteJid: '1234567@lid' }, () => '15550123:2@s.whatsapp.net'), '15550123');
  // Baileys 7: the LID lookup is async
  assert.equal(await wa.senderNumber({ remoteJid: '1234567@lid' }, async () => '15550123@s.whatsapp.net'), '15550123');
  assert.equal(await wa.senderNumber({ remoteJid: '1234567@lid' }, async () => null), null);
  assert.equal(wa.isDirect({ remoteJid: '12345-678@g.us' }), false); // private-scan: allow fake WhatsApp group id
  assert.equal(wa.isDirect({ remoteJid: 'status@broadcast' }), false);
  assert.equal(wa.isDirect({ remoteJid: '15550123@s.whatsapp.net', fromMe: true }), false);
  assert.equal(wa.isDirect({ remoteJid: '1234567@lid' }), true);
});

test('allowlist: only the person sets it, never an agent', () => {
  const person = { person: 'bob', actor: { kind: 'person', person: 'bob' } } as const;
  const agent = { person: 'bob', actor: { kind: 'agent', taskId: 'abcd1234', person: 'bob' } } as const;
  assert.throws(() => wa.setAllow(agent, ['+15550124']), /Only the person/);
  assert.throws(() => wa.setAllow({ ...person, via: 'abcd1234' }, ['+15550124']), /Only the person/);
  assert.deepEqual(wa.readConfig('bob').allow ?? [], []);
  wa.setAllow(person, ['+1 555 0123', '15550123']);
  assert.deepEqual(wa.readConfig('bob').allow, ['15550123']);
  assert.throws(() => wa.setAllow(person, ['12']), /country code/);
});

test('markdown becomes WhatsApp text; long text is cut at paragraphs', () => {
  assert.equal(wa.toWhatsApp('## Plan\n**Done** see [PR](https://x.y/1)'), '*Plan*\n*Done* see PR (https://x.y/1)');
  const long = `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`;
  assert.deepEqual(ch.chunks(long).map((c) => c[0]), ['a', 'b']);
});

test('WhatsApp: code goes out as written, the text around it is still rewritten', () => {
  assert.equal(wa.toWhatsApp('```bash\n# install deps\necho "<b>hi</b>"\n```'), '```bash\n# install deps\necho "<b>hi</b>"\n```');
  assert.equal(
    wa.toWhatsApp('Run `List<String>` or `__init__` then **go**\n## After <b>this</b>'),
    'Run `List<String>` or `__init__` then *go*\n*After this*',
  );
});

test('markdown: bold inside a heading is not doubled', () => {
  assert.equal(wa.toWhatsApp('## **Summary**'), '*Summary*');
  assert.equal(wa.toWhatsApp('### Step 1: **Install** it'), '*Step 1: Install it*');
});

test('cards: question with numbered options, done with numbered next steps; orchestrator rows stay out', () => {
  const ask = wa.outgoing(ev({ kind: 'ask', question: 'Which one?', options: [{ label: 'A (Recommended)' }, { label: 'B' }, { label: 'Later', kind: 'remind', at: '+1h' }], links: [], commands: [] }));
  assert.match(ask!.text, /Which one\?/);
  assert.match(ask!.text, /1\. A \(Recommended\)\n2\. B/);
  assert.doesNotMatch(ask!.text, /Later/);
  const done = wa.outgoing(ev({ kind: 'done', summary: 'Booked.', links: [{ label: 'Calendar', url: 'https://c' }], nextSteps: [{ label: 'Tell Alice', kind: 'here', description: 'a Slack note' }] }));
  assert.match(done!.text, /✅ Booked\.[\s\S]*1\. Tell Alice – a Slack note[\s\S]*Calendar: https:\/\/c/);
  assert.equal(wa.outgoing(ev({ kind: 'orchestrator', action: 'continue', text: 'go on' })), null);
  assert.equal(wa.outgoing(ev({ kind: 'ask', question: 'x', options: [], links: [], commands: [], deciding: true })), null);
});

test('a typed number answers the open card or picks next steps; other text is a reply', () => {
  const ask = ev({ id: 'q1', kind: 'ask', question: 'Which?', options: [{ label: 'A', reply: 'Take A' }, { label: 'B' }], links: [], commands: [] });
  assert.deepEqual(wa.routeReply([ask], '1'), { action: 'reply', body: { text: 'Take A', askId: 'q1' } });
  assert.deepEqual(wa.routeReply([ask], 'neither, do C'), { action: 'reply', body: { text: 'neither, do C', askId: 'q1' } });
  // single choice: "1, 2" is no pick
  assert.deepEqual(wa.routeReply([ask], '1, 2'), { action: 'reply', body: { text: '1, 2', askId: 'q1' } });
  const done = ev({ kind: 'done', summary: 's', links: [], nextSteps: [{ label: 'X', kind: 'here' }, { label: 'Soon', kind: 'remind', at: '+1h' }, { label: 'Y', kind: 'here' }] });
  assert.deepEqual(wa.routeReply([done], '1 und 2'), { action: 'next', body: { indices: [0, 2] } });
  assert.deepEqual(wa.routeReply([done], '7'), { action: 'reply', body: { text: '7' } });
  // Alternatives (one_of): one number starts that step, several are a plain message.
  const either = ev({ kind: 'done', summary: 's', links: [], oneOf: true, nextSteps: [{ label: 'Fix A', kind: 'here' }, { label: 'Fix B', kind: 'here' }] });
  assert.deepEqual(wa.routeReply([either], '2'), { action: 'next', body: { indices: [1] } });
  assert.deepEqual(wa.routeReply([either], '1 und 2'), { action: 'reply', body: { text: '1 und 2' } });
  assert.match(wa.outgoing(either)!.text, /Reply with one number to go on\./);
  // after the person wrote, the done card is no longer open
  assert.deepEqual(wa.routeReply([done, ev({ kind: 'user', text: 'hi', by: 'person', mode: 'continue' })], '1'), { action: 'reply', body: { text: '1' } });
  assert.deepEqual(wa.routeReply([], 'hi', 'v1'), { action: 'reply', body: { text: 'hi', voice: 'v1' } });
});

test('a GitHub card in the messenger says to answer 1 to send it', () => {
  const card = ev({ id: 'g1', kind: 'ask', question: 'Send this bug report to the Dreamshift team on GitHub?', context: '**Title**\n\nBody', report: 'br_1', options: [{ label: 'Send', reply: 'report-send' }, { label: 'Not now', reply: 'report-no' }], links: [], commands: [] });
  assert.deepEqual(wa.routeReply([card], '1'), { action: 'reply', body: { text: 'report-send', askId: 'g1' } });
  assert.match(wa.outgoing(card)!.text, /Answer 1 to send it, 2 to drop it/);
  const both = ev({ id: 'g2', kind: 'ask', question: 'Report this bug report to the Dreamshift team?', context: '**Title**\n\nBody', report: 'br_2', options: [{ label: 'Report it (via GitHub)', reply: 'report-send' }, { label: 'Report it (via Email)', reply: 'report-email' }, { label: 'Not now', reply: 'report-no' }], links: [], commands: [] });
  assert.deepEqual(wa.routeReply([both], '2'), { action: 'reply', body: { text: 'report-email', askId: 'g2' } });
  assert.match(wa.outgoing(both)!.text, /Answer 1 for GitHub, 2 for email, 3 to drop it/);
});

test('shared line: a guest joins with a one-time code and then writes to their own agent', () => {
  const bob = { person: 'bob', actor: { kind: 'person', person: 'bob' } } as const;
  const agent = { person: 'bob', actor: { kind: 'agent', taskId: 'abcd1234', person: 'bob' } } as const;
  assert.throws(() => wa.invite(agent, 'carol'), /Only the person/);
  assert.throws(() => wa.invite({ ...bob, via: 'abcd1234' }, 'carol'), /Only the person/);
  const { code } = wa.invite(bob, 'alice');
  const cfg = wa.readConfig('bob');
  // Alice put her own number on her own allowlist (Settings › WhatsApp); the code joins only that number.
  const allowOf = (p: string) => (p === 'alice' ? ['15550199'] : []);
  assert.deepEqual(wa.whoWrites(cfg, 'bob', '15550123', 'hi', Date.now(), allowOf), { person: 'bob' });
  assert.equal(wa.whoWrites(cfg, 'bob', '15550199', 'hi', Date.now(), allowOf), null);
  assert.deepEqual(wa.whoWrites(cfg, 'bob', '15550199', `activate ${code.toLowerCase()}`, Date.now(), allowOf), { person: 'alice', joined: true });
  assert.equal(wa.whoWrites(cfg, 'bob', '15550198', `${code}`, Date.now(), allowOf), null);
  assert.equal(wa.whoWrites(cfg, 'bob', '15550199', `${code}`, Date.now() + 25 * 3600_000, allowOf), null);
  assert.deepEqual(wa.whoWrites({ ...cfg, guests: { '15550199': 'alice' } }, 'bob', '15550199', 'hi', Date.now(), allowOf), { person: 'alice' });
});

test('replyRef: a leading [re #n] marks the message an answer quotes', () => {
  assert.deepEqual(wa.replyRef('[re #12] Done.'), { ref: 12, text: 'Done.' });
  assert.deepEqual(wa.replyRef('  [RE #3]\nHi'), { ref: 3, text: 'Hi' });
  assert.deepEqual(wa.replyRef('See [re #3] later'), { ref: null, text: 'See [re #3] later' });
});

test('the own number is masked in the summary: country code start and the last 3 digits only', () => {
  assert.equal(wa.maskNumber('+1 555 0123'), '+15 ••• 123');
  assert.equal(wa.maskNumber('15550126'), '+15 ••• 126');
  assert.equal(wa.maskNumber(null), null);
  assert.equal(wa.maskNumber('abc'), null);
});

test("the chat's folder: default in the home, relative or ~/ paths, never outside the home", () => {
  // path.resolve and path.join, so the same paths hold with a drive letter and backslashes (Windows)
  const home = path.resolve('/home/ann');
  const def = path.join(home, '.claude', 'wa');
  assert.equal(wa.notesDir(null, home), def);
  assert.equal(wa.notesDir('', home), def);
  assert.equal(wa.notesDir('assistant', home), path.join(home, 'assistant'));
  assert.equal(wa.notesDir('~/notes/wa', home), path.join(home, 'notes', 'wa'));
  assert.equal(wa.notesDir(path.join(home, 'wa'), home), path.join(home, 'wa'));
  // out of the home: the default (the service reads threads.md from there into the agent's context)
  assert.equal(wa.notesDir('../ben/.claude/wa', home), def);
  assert.equal(wa.notesDir(path.resolve('/etc'), home), def);
  assert.equal(wa.notesDir(`${home}x`, home), def);
  assert.equal(wa.notesDir('~/../ben', home), def);
});

test("the chat's folder is the person's config, not code: config.json `notes`, shown as ~/… in the prompt", () => {
  const cfgDir = path.join(dir, 'data', 'whatsapp', 'cara');
  fs.mkdirSync(cfgDir, { recursive: true });
  const home = path.resolve('/home/cara');
  assert.equal(wa.chatNotesDir('cara', home), path.join(home, '.claude', 'wa'));
  assert.equal(wa.chatNotesShown('cara', home), '~/.claude/wa');
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ allow: ['+1 555 0124'], notes: 'assistant/wa' }));
  assert.equal(wa.readConfig('cara').notes, 'assistant/wa');
  assert.equal(wa.chatNotesDir('cara', home), path.join(home, 'assistant', 'wa'));
  assert.equal(wa.chatNotesShown('cara', home), '~/assistant/wa');
});

test('the prompt names the configured folder and no fixed person, path or routine', async () => {
  const { whatsappNote } = await import('./prompts.ts');
  const p = whatsappNote('Cara', '~/assistant/wa');
  assert.match(p, /~\/assistant\/wa\/threads\.md/);
  assert.doesNotMatch(p, /\.claude\/wa/);
  assert.doesNotMatch(p, /\bTim\b|Janik|reminders\.json|7:30/);
  assert.match(p, /no ask_user for it/, 'the routine question goes out once, not as text and card');
  assert.match(p, /Never both a question in your text and the same question on ask_user/);
  assert.match(whatsappNote('Cara'), /~\/\.claude\/wa\/threads\.md/);
});

test('GET /api/whatsapp summary: cheap, masked, with the allow count; off when TASKDESK_WHATSAPP=off', () => {
  const s = wa.summary('cara');
  assert.deepEqual(Object.keys(s).sort(), ['allowed', 'available', 'linked', 'number', 'state']);
  assert.equal(s.available, true);
  assert.equal(s.linked, false);
  assert.equal(s.state, 'off');
  assert.equal(s.number, null);
  assert.equal(s.allowed, 1);
  const auth = path.join(dir, 'data', 'whatsapp', 'cara', 'auth');
  fs.mkdirSync(auth, { recursive: true });
  fs.writeFileSync(path.join(auth, 'creds.json'), JSON.stringify({ me: { id: '15550125:7@s.whatsapp.net' } }));
  assert.deepEqual(wa.summary('cara'), { available: true, linked: true, state: 'off', number: '+15 ••• 125', allowed: 1 });
  process.env.TASKDESK_WHATSAPP = 'off';
  try {
    assert.deepEqual(wa.summary('cara'), { available: false, linked: false, state: 'off', number: null, allowed: 0 });
    assert.equal(wa.whatsappAvailable(), false);
  } finally {
    delete process.env.TASKDESK_WHATSAPP;
  }
});

test('incoming messages of one line go one after the other: a voice note is not overtaken by a text after it', async () => {
  const got: string[] = [];
  const voice = ch.inOrder('line-a', async () => {
    await new Promise((r) => setTimeout(r, 40)); // the download and the WAV
    got.push('voice');
  });
  const text = ch.inOrder('line-a', async () => void got.push('text'));
  const other = ch.inOrder('line-b', async () => void got.push('other line'));
  await Promise.all([voice, text, other]);
  assert.deepEqual(got, ['other line', 'voice', 'text']);
  // A failed one lets the next go; a hung one only for a while.
  await assert.rejects(ch.inOrder('line-c', async () => Promise.reject(new Error('download failed'))));
  await ch.inOrder('line-c', async () => void got.push('after failure'));
  void ch.inOrder('line-d', () => new Promise(() => {}));
  await ch.inOrder('line-d', async () => void got.push('after hung'), 20);
  assert.deepEqual(got.slice(-2), ['after failure', 'after hung']);
});

test('unlink while connect() is awaiting version check aborts without creating a socket', async () => {
  let resolveVersion!: (v: { version: [number, number, number] }) => void;
  const versionPromise = new Promise<{ version: [number, number, number] }>((r) => (resolveVersion = r));
  let onVersionCalled!: () => void;
  const versionCalled = new Promise<void>((r) => (onVersionCalled = r));
  let socketsMade = 0;
  wa.setBaileysForTest({
    useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
    fetchLatestWaWebVersion: () => {
      onVersionCalled();
      return versionPromise;
    },
    makeWASocket: () => {
      socketsMade++;
      return { ev: { on() {} }, end() {}, logout: async () => {} };
    },
    makeCacheableSignalKeyStore: (k: unknown) => k,
    Browsers: { ubuntu: () => ['Ubuntu', 'Chrome', '1'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  } as never);
  try {
    const linking = wa.link('race-user');
    await versionCalled;
    await wa.unlink('race-user');
    resolveVersion({ version: [2, 3000, 1] });
    const st = await linking;
    assert.equal(socketsMade, 0);
    assert.equal(st.state, 'off');
  } finally {
    wa.setBaileysForTest(null);
  }
});

// The person's own WhatsApp (the number they write from, on the allowlist) can never be the linked one: a WhatsApp
// account cannot chat with itself. Refused before the link (pairing code) and right after it (a QR code scanned with it).
function fakeBaileys(me: string) {
  const handlers: Record<string, (u: unknown) => void> = {};
  const calls = { logout: 0, pair: 0 };
  const sent: string[] = [];
  const mock = {
    useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1] }),
    makeWASocket: () => ({
      user: { id: `${me}:7@s.whatsapp.net` },
      ev: { on: (name: string, fn: (u: unknown) => void) => void (handlers[name] = fn) },
      end() {},
      logout: async () => void calls.logout++,
      requestPairingCode: async () => (calls.pair++, 'ABCDEFGH'),
      readMessages: async () => {},
      sendMessage: async (_to: string, m: { text: string }) => void sent.push(m.text),
    }),
    makeCacheableSignalKeyStore: (k: unknown) => k,
    Browsers: { ubuntu: () => ['Ubuntu', 'Chrome', '1'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  };
  return { mock, handlers, calls, sent };
}

test('quotedText: replies sent as a voice note, photo, video, file or sticker keep the quoted message (and captions)', () => {
  assert.equal(wa.quotedText({ extendedTextMessage: { text: 'yes', contextInfo: { quotedMessage: { conversation: 'Book the 9am flight?' } } } }), 'Book the 9am flight?');
  assert.equal(wa.quotedText({ audioMessage: { mimetype: 'audio/ogg', contextInfo: { quotedMessage: { conversation: 'Book the 9am flight?' } } } }), 'Book the 9am flight?');
  assert.equal(wa.quotedText({ ephemeralMessage: { message: { imageMessage: { caption: 'here it is', contextInfo: { quotedMessage: { extendedTextMessage: { text: 'Send the receipt' } } } } } } }), 'Send the receipt');
  assert.equal(wa.quotedText({ videoMessage: { contextInfo: { quotedMessage: { imageMessage: { caption: 'Invoice #42' } } } } }), 'Invoice #42');
  assert.equal(wa.quotedText({ documentWithCaptionMessage: { message: { documentMessage: { fileName: 'signed.pdf', contextInfo: { quotedMessage: { documentMessage: { caption: 'Contract draft' } } } } } } }), 'Contract draft');
  assert.equal(wa.quotedText({ stickerMessage: { contextInfo: { quotedMessage: { conversation: 'Done!' } } } }), 'Done!');
  assert.equal(wa.quotedText({ audioMessage: { contextInfo: { quotedMessage: { imageMessage: {} } } } }), undefined);
  assert.equal(wa.quotedText({ conversation: 'hello' }), undefined);
});

test('the own WhatsApp number is refused as the linked one', async () => {
  const person = { person: 'gina', actor: { kind: 'person', person: 'gina' } } as const;
  wa.setAllow(person, ['+1 555 0177']);
  const own = fakeBaileys('15550177');
  wa.setBaileysForTest(own.mock as never);
  try {
    // A pairing code for the own number: refused before anything starts.
    await assert.rejects(wa.link('gina', '+1 555 0177'), /your own WhatsApp number/);
    assert.equal(own.calls.pair, 0);
    // A QR code scanned with the own WhatsApp: logged out again at once, the error says why.
    const linking = wa.link('gina');
    await until('the socket listens', () => own.handlers['connection.update']);
    own.handlers['connection.update']({ qr: 'qr-data' });
    await linking;
    own.handlers['connection.update']({ connection: 'open' });
    const st = await wa.status('gina');
    assert.equal(st.state, 'off');
    assert.match(st.error ?? '', /your own WhatsApp number/);
    await until('logged out again', () => own.calls.logout === 1);
    // The linked number cannot be put on the allowlist either.
    const second = fakeBaileys('15550188');
    wa.setBaileysForTest(second.mock as never);
    const l2 = wa.link('gina');
    await until('the second socket listens', () => second.handlers['connection.update']);
    second.handlers['connection.update']({ qr: 'qr-data' });
    await l2;
    second.handlers['connection.update']({ connection: 'open' });
    assert.equal((await wa.status('gina')).state, 'connected');
    assert.throws(() => wa.setAllow(person, ['+15550177', '+15550188']), /linked to/);
    await wa.unlink('gina');
  } finally {
    wa.setBaileysForTest(null);
  }
});

test('messages that waited while Dreamshift was away run in order before a live one; older than 24 hours: one line says so', async () => {
  wa.setAllow({ person: 'hana', actor: { kind: 'person', person: 'hana' } }, ['+1 555 0100']);
  const fake = fakeBaileys('15550188');
  wa.setBaileysForTest(fake.mock as never);
  try {
    const linking = wa.link('hana');
    await until('the socket listens', () => fake.handlers['messages.upsert']);
    fake.handlers['connection.update']({ qr: 'qr-data' });
    await linking;
    const msg = (text: string, hoursAgo: number, key: object = {}) => ({ key: { id: `${text}${hoursAgo}`, remoteJid: '15550100@s.whatsapp.net', fromMe: false, ...key }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) - hoursAgo * 3600 });
    const ignored = [msg('own', 1, { fromMe: true }), msg('group', 1, { remoteJid: '1@g.us' }), msg('stranger', 1, { remoteJid: '15550199@s.whatsapp.net' })]; // private-scan: allow fake WhatsApp group id
    // WhatsApp can hand these over before the connection counts as open.
    fake.handlers['messages.upsert']({ type: 'append', messages: [...ignored, msg('/new', 26), msg('/new', 25), msg('/new', 23)] });
    await new Promise((r) => setImmediate(r));
    fake.handlers['connection.update']({ connection: 'open' });
    fake.handlers['messages.upsert']({ type: 'notify', messages: [msg('/help', 0)] });
    await until('the live message answered', () => fake.sent.some((t) => /Numbers answer/.test(t)));
    assert.deepEqual(fake.sent.slice(0, -1), ['Dreamshift was away. Your messages from more than 24 hours ago did not run: send them again if you still need them.', 'OK, the next message starts a fresh chat.']);
    const chat = path.join(dir, 'data', 'whatsapp', 'hana', 'chat');
    const log = fs.readdirSync(chat).flatMap((f) => fs.readFileSync(path.join(chat, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { from: string; text: string }));
    assert.deepEqual(log.filter((l) => l.from === 'person').map((l) => l.text), ['/new', '/help']);
  } finally {
    await wa.unlink('hana');
    wa.setBaileysForTest(null);
  }
});
