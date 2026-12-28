// The chat core (channels.ts) with a fake messenger: which of the chat task's events go out, once, and how a button
// press of an old card is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-ch-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

const store = await import('./store.ts');
const ch = await import('./channels.ts');
const { withRest } = await import('./email.ts');
const { until } = await import('./testuntil.ts');
const { isRunning } = await import('./runner.ts');

// A messenger with buttons that records what it sends.
const sent: { parts: string[]; choices?: { label: string }[]; card?: string }[] = [];
let refuse = ''; // the messenger's error for the next send (a blocked bot, a closed socket)
ch.registerChannel({
  id: 'email',
  label: 'Fake',
  available: () => true,
  live: () => true,
  linked: () => true,
  format: (md) => md,
  maxLen: 4000,
  maxFile: 25_000_000,
  buttons: true,
  async send(_p, msg) {
    if (refuse) throw new Error(refuse);
    sent.push(msg);
  },
});
ch.startChannels();

const task = store.createTask({ prompt: 'hi', cwd: dir, model: 'x', channel: 'whatsapp', title: 'Personal Assistant' });
// A question card as the product puts one up: links and commands are always there (asks.ts reads them).
type Ask = Extract<import('./store.ts').ChatEvent, { kind: 'ask' }>;
type AskIn = Omit<Ask, 'id' | 'at' | 'kind' | 'links' | 'commands'> & Partial<Pick<Ask, 'id' | 'links' | 'commands'>>;
const askEv = (o: AskIn): Ask => ({ id: 'a', at: 1, kind: 'ask', links: [], commands: [], ...o });
const addAsk = (o: AskIn) => store.addEvent(task.id, { kind: 'ask', links: [], commands: [], ...o });
fs.mkdirSync(path.join(data, 'assistant'), { recursive: true });
fs.writeFileSync(path.join(data, 'assistant', 'local.json'), JSON.stringify({ taskId: task.id, via: 'email' }));
const settle = () => new Promise((r) => setTimeout(r, 30));

test('a question card goes out when it opens (ask_user opens it with an update), once, and not when answered', async () => {
  sent.length = 0;
  const ask = addAsk({ question: 'Apples or pears?', options: [{ label: 'Apples' }, { label: 'Pears' }], deciding: true });
  await settle();
  assert.equal(sent.length, 0, 'still deciding: the orchestrator may answer it');
  store.patchEvent(task.id, ask.id, { deciding: false });
  await settle();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].choices, [{ label: 'Apples' }, { label: 'Pears' }]);
  assert.equal(sent[0].card, ask.id, 'the buttons carry the card');
  store.patchEvent(task.id, ask.id, { deciding: false });
  store.patchEvent(task.id, ask.id, { answered: 'Pears' });
  await settle();
  assert.equal(sent.length, 1, 'neither again nor once answered');
});

test('a card answered or replaced takes no pick from its old button', async () => {
  const open = addAsk({ question: 'Now?', options: [{ label: 'Yes' }] });
  assert.equal(ch.cardOpen(null, open.id), true);
  store.patchEvent(task.id, open.id, { answered: 'Yes' });
  assert.equal(ch.cardOpen(null, open.id), false);
  assert.equal(ch.cardOpen(null, 'no-such-card'), false);
});

test('the agent text goes out; the person typing in the app is mirrored; nothing for another task', async () => {
  sent.length = 0;
  store.addEvent(task.id, { kind: 'assistant', text: 'Done **now**.' } as never);
  store.addEvent(task.id, { kind: 'user', text: 'from the app', by: 'person' } as never);
  const other = store.createTask({ prompt: 'x', cwd: dir, model: 'x' });
  store.addEvent(other.id, { kind: 'assistant', text: 'not for the chat' } as never);
  await settle();
  assert.deepEqual(
    sent.map((m) => m.parts.join('')),
    ['Done **now**.', '💻 In Dreamshift: from the app'],
  );
});

test('a short line right after an open question does not go out; a real text does', async () => {
  sent.length = 0;
  const ask = addAsk({ question: 'Dinner?', options: [{ label: 'Pasta' }] });
  store.addEvent(task.id, { kind: 'orchestrator', action: 'escalate', text: '' } as never);
  store.addEvent(task.id, { kind: 'assistant', text: 'Waiting for your pick.' } as never);
  await settle();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].parts[0].startsWith('❓ **Dinner?**'));
  store.patchEvent(task.id, ask.id, { answered: 'Pasta' });
  store.addEvent(task.id, { kind: 'assistant', text: 'Pasta it is.' } as never);
  await settle();
  assert.equal(sent.at(-1)!.parts[0], 'Pasta it is.');
});

test('the question once more in the agent’s own words after the card does not go out either', async () => {
  sent.length = 0;
  const ask = addAsk({ question: 'Which humidifier?', options: [{ label: 'Send details' }, { label: 'Later' }] });
  store.addEvent(task.id, { kind: 'orchestrator', action: 'escalate', text: '' } as never);
  store.addEvent(task.id, { kind: 'assistant', text: 'I asked you how to go on with the humidifier. Answer with the number or in your own words:\n\n1. You send me the room size and budget, then I pick one.\n2. Later.' } as never);
  await settle();
  assert.equal(sent.length, 1, 'only the question itself');
  assert.match(sent[0].parts.join(''), /Which humidifier\?/);
  store.patchEvent(task.id, ask.id, { answered: 'Later' });
});

test('cardAsk: callouts read as signs, fields as lines to fill in', () => {
  const text = ch.cardAsk(askEv({ question: 'Delete them?', context: '> [!WARNING]\n> This cannot be undone.', options: [], fields: [{ label: 'VAT ID', placeholder: 'DE123456789' }, { label: 'Code', kind: 'code' }] }));
  assert.match(text, /> ⚠️\n> This cannot be undone\./);
  assert.match(text, /VAT ID: \(e\.g\. DE123456789\)\nCode: …/);
});

test('cardAsk: a command is a code block of its own, so no messenger reads its first word as the language', () => {
  const text = ch.cardAsk(askEv({ question: 'Restart it?', options: [], commands: [{ label: 'Restart', command: 'sudo systemctl restart nginx' }] }));
  assert.match(text, /▶ Restart:\n```\nsudo systemctl restart nginx\n```\n/);
});

test('messengerLink: share links become the app deep link, server pages (also an old chat\'s *.ts.net page) are left out, public links stay', async () => {
  const { messengerLink } = await import('./channels.ts');
  const hosts = ['box.tailxxxx.ts.net', 'taskdesk.mesh.internal'];
  assert.equal(messengerLink('taskdesk://netshare/0123456789abcdef', hosts), 'taskdesk://netshare/0123456789abcdef');
  assert.equal(messengerLink('https://box.tailxxxx.ts.net/s/0123456789abcdef/', hosts), 'taskdesk://netshare/0123456789abcdef');
  assert.equal(messengerLink('http://0123456789abcdef.share.localhost:23456/', hosts), 'taskdesk://netshare/0123456789abcdef');
  assert.equal(messengerLink('https://box.tailxxxx.ts.net:5173/', hosts), null);
  assert.equal(messengerLink('https://other.tailxxxx.ts.net/', hosts), null);
  assert.equal(messengerLink('http://taskdesk.mesh.internal/', hosts), null);
  assert.equal(messengerLink('/preview/abc/index.html', hosts), null);
  assert.equal(messengerLink('http://localhost:5173/', hosts), null);
  assert.equal(messengerLink('https://github.com/example/repo/pull/1', hosts), 'https://github.com/example/repo/pull/1');
});

test('a card link the phone cannot open from a messenger says where to open it', async () => {
  const { cardDone } = await import('./channels.ts');
  const text = cardDone({ summary: 'Done', links: [{ label: 'Preview', url: 'https://box.tailxxxx.ts.net:5173/' }, { label: 'PR', url: 'https://github.com/example/repo/pull/1' }] } as never);
  assert.match(text, /🔗 Preview \(open it in the Dreamshift app\)/);
  assert.match(text, /🔗 PR: https:\/\/github.com\/example\/repo\/pull\/1/);
});

test('cardDone: a summary that starts with a heading keeps it at the line start, so messengers show a heading, not "✅ ##"', () => {
  const done = (summary: string) => ch.cardDone({ id: 'd', at: 1, kind: 'done', summary, links: [] } as never);
  const md = done('## Shipped the login fix\n\nThe form now keeps the email.');
  assert.match(md, /^## ✅ Shipped the login fix\n/);
  assert.equal(ch.toChatText(md).split('\n')[0], '*✅ Shipped the login fix*');
  assert.equal(done('Booked.'), '✅ Booked.');
  assert.equal(done('#3 is fixed.'), '✅ #3 is fixed.');
});

test('cards: the hints follow the person’s language, the agent’s words stay as they are', () => {
  const ask = (more: Partial<AskIn>, buttons = false, lang: 'en' | 'de' = 'de') =>
    ch.cardAsk(askEv({ question: 'Welche Routinen?', options: [{ label: 'Morgenbriefing' }, { label: 'Abendcheck' }], ...more }), buttons, lang);
  // The footer of a multi-pick card: German, the choices as the agent wrote them (issue #1435).
  const multi = ask({ multi: true });
  assert.match(multi, /1\. Morgenbriefing\n2\. Abendcheck/);
  assert.match(multi, /_Antworte mit einer oder mehreren Zahlen \(z\. B\. 1, 3\) oder schreib\._$/);
  assert.doesNotMatch(multi, /Answer with/);
  assert.match(ask({ multi: true }, true), /_Tippe auf eine, oder schreib mehrere Zahlen \(z\. B\. 1, 3\)\._$/);
  assert.match(ask({}), /_Antworte mit einer Zahl oder schreib\._$/);
  assert.match(ask({ input: {} }, true), /_Tippe auf eine Auswahl oder antworte in eigenen Worten\._$/);
  const fields = ask({ options: [], fields: [{ label: 'USt-IdNr.', placeholder: 'DE123456789' }] });
  assert.match(fields, /✏️ Antworte mit je einer Zeile:\nUSt-IdNr\.: \(z\. B\. DE123456789\)/);
  assert.match(ask({ approval: { url: 'https://guard.example/a', label: 'Die Zahlung' } }), /🔑 Die Zahlung wartet in der Dreamshift-App\./);
  assert.match(ask({ approval: { url: 'https://guard.example/a' } }), /🔑 Eine Passkey-Freigabe wartet in der Dreamshift-App\./);
  assert.match(ask({ links: [{ label: 'Vorschau', url: 'http://localhost:5173/' }] }), /🔗 Vorschau \(in der Dreamshift-App öffnen\)/);
  const done = ch.cardDone({ id: 'd', at: 1, kind: 'done', summary: 'Gebucht.', links: [], nextSteps: [{ label: 'Alice Bescheid geben' }] } as never, false, 'de');
  assert.match(done, /\*\*Weiter:\*\*\n1\. Alice Bescheid geben\n\n_Antworte mit einer Zahl \(oder mehreren\), um weiterzumachen\._/);
  // English (the default) stays word for word as before.
  assert.match(ask({ multi: true }, false, 'en'), /_Answer with one or more numbers \(e\.g\. 1, 3\), or write\._$/);
  assert.match(ch.cardDone({ id: 'd', at: 1, kind: 'done', summary: 'Booked.', links: [], nextSteps: [{ label: 'Tell Alice' }] } as never, true), /\*\*Next:\*\*\n1\. Tell Alice\n\n_Tap a step to go on\._/);
});

test('picks: "and" between the numbers in each of the app\'s languages', () => {
  for (const t of ['1, 3', '1 and 3', '1 und 3', '1 y 3', '1 et 3', '1 Y 3.']) assert.deepEqual(ch.picks(t, 3), [1, 3], t);
  assert.deepEqual(ch.picks('1, 2 y 3', 3), [1, 2, 3]);
  // Anything else is a message, and so is a number no choice has.
  for (const t of ['1 o 3', '1 y mañana', 'y 3', '1 et 4']) assert.equal(ch.picks(t, 3), null, t);
  const ask = askEv({ question: '¿Qué rutinas?', multi: true, options: [{ label: 'Resumen' }, { label: 'Correo' }, { label: 'Cierre' }] });
  assert.deepEqual(ch.routeReply([ask], '1 y 3').body, { text: 'Resumen\nCierre', askId: 'a' });
});

test('picks: full-width digits and commas, as a Japanese or Chinese keyboard types them', () => {
  assert.deepEqual(ch.picks('２', 3), [2]);
  for (const t of ['1，3', '１，３', '１ y ３', '1、3', '１、３。']) assert.deepEqual(ch.picks(t, 3), [1, 3], t);
  // Still a message: a number no choice has, and words.
  for (const t of ['４', '２ please', 'ｏｋ', '1、来週']) assert.equal(ch.picks(t, 3), null, t);
  const ask = askEv({ question: 'どれにしますか？', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] });
  assert.deepEqual(ch.routeReply([ask], '２').body, { text: 'B', askId: 'a' });
});

test('outgoingMd: a card goes out in the language it is given', () => {
  const ev = askEv({ id: 'm', question: 'Welche?', options: [{ label: 'A' }, { label: 'B' }], multi: true });
  assert.match(ch.outgoingMd(ev, false, 'de')!.text, /Antworte mit einer oder mehreren Zahlen/);
  assert.match(ch.outgoingMd(ev)!.text, /Answer with one or more numbers/);
});

test('a question the agent text just asked goes out once: the card adds only its hint and buttons', async () => {
  sent.length = 0;
  store.addEvent(task.id, { kind: 'assistant', text: 'Hi! Which routines should I set up? You can pick several:\n1. Morning briefing\n2. Evening check' } as never);
  const ask = addAsk({ question: 'Which routines should I set up?', multi: true, options: [{ label: 'Morning briefing' }, { label: 'Evening check' }] });
  await settle();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].parts.join(''), '_Tap one, or write several numbers (e.g. 1, 3)._');
  assert.deepEqual(sent[1].choices, [{ label: 'Morning briefing' }, { label: 'Evening check' }], 'the buttons still pick');
  store.patchEvent(task.id, ask.id, { answered: 'Evening check' });
});

test('a scheduled run whose text stayed in the chat still sends its card with the question', async () => {
  sent.length = 0;
  store.updateTask(task.id, { freshRun: { jobId: 'j1', sessionId: null, lastUuid: null, startedAt: Date.now() } });
  store.addEvent(task.id, { kind: 'assistant', text: 'Your 3 pm meeting moved. Should I reply to Bob that 5 pm works?' } as never);
  const ask = addAsk({ question: 'Reply to Bob that 5 pm works?', options: [{ label: 'Yes, reply' }, { label: 'No, leave it' }] });
  try {
    await until('the card', () => sent.length);
    assert.match(sent[0].parts.join(''), /^❓ \*\*Reply to Bob that 5 pm works\?/);
  } finally {
    store.patchEvent(task.id, ask.id, { answered: 'Yes, reply' });
    store.updateTask(task.id, { freshRun: null });
  }
});

test('a scheduled run stays silent until the person writes to it: then its text is their answer', async () => {
  sent.length = 0;
  store.updateTask(task.id, { freshRun: { jobId: 'j1', sessionId: null, lastUuid: null, startedAt: Date.now() } });
  try {
    store.addEvent(task.id, { kind: 'user', text: 'Wait', by: 'person', queued: true } as never);
    store.addEvent(task.id, { kind: 'assistant', text: 'Nothing new in the calendar.' } as never);
    store.addEvent(task.id, { kind: 'user', text: 'Yes, reply', by: 'person' } as never);
    store.addEvent(task.id, { kind: 'assistant', text: 'Done: I told Bob 5 pm works.' } as never);
    await until('the answer', () => sent.length > 2);
    assert.deepEqual(sent.map((m) => m.parts.join('')), ['💻 In Dreamshift: Wait', '💻 In Dreamshift: Yes, reply', 'Done: I told Bob 5 pm works.']);
  } finally {
    store.updateTask(task.id, { freshRun: null });
  }
});

test('repeatsAsk: the question or every choice in the text; the repeat hint in the person’s language', () => {
  const ev = askEv({ id: 'q', question: 'Which routines should I set up?', options: [{ label: 'Morning briefing' }, { label: 'Mail follow-ups' }] });
  assert.equal(ch.repeatsAsk(ev, '**Which routines should I set up?** Pick several.'), true);
  assert.equal(ch.repeatsAsk(ev, 'I can do:\n1. *Morning briefing* (7:30)\n2. Mail follow-ups'), true);
  assert.equal(ch.repeatsAsk(ev, 'Booked your train for Friday.'), false);
  assert.equal(ch.repeatsAsk(ev, 'Morning briefing is set.'), false, 'one choice alone is no copy');
  assert.equal(ch.cardAsk(ev, false, 'en', true), '_Answer with a number, or write._');
  assert.equal(ch.cardAsk({ ...ev, multi: true }, false, 'de', true), '_Antworte mit einer oder mehreren Zahlen (z. B. 1, 3) oder schreib._');
});

test('Dreamshift’s own replies in the chat follow the person’s language: a command, a closed question, a login notice', async () => {
  const { saveSettings } = await import('./settings.ts');
  const { chatText } = await import('./logins.ts');
  const closed = addAsk({ question: 'Done?', options: [{ label: 'Yes' }] });
  store.patchEvent(task.id, closed.id, { answered: 'Yes' });
  await settle();
  sent.length = 0;
  saveSettings({ language: 'de' }, null);
  try {
    await ch.inbound(null, 'email', { text: '/help' });
    // As a Chinese or Japanese keyboard types it: the same command (web/textin.ts).
    await ch.inbound(null, 'email', { text: '／ｈｅｌｐ' });
    await ch.inbound(null, 'email', { text: '1', pick: true, card: closed.id });
    await ch.notifyChat(null, chatText([{ kind: 'connector', id: 'connector:files', name: 'files', reason: 'Not signed in' }]));
  } finally {
    saveSettings({ language: 'en' }, null);
  }
  assert.deepEqual(
    sent.map((m) => m.parts.join('\n')),
    [
      'Schreib oder sprich mit mir wie in jedem Chat. Mit Zahlen beantwortest du meine Fragen und wählst nächste Schritte.\n/new: einen neuen Chat starten\n/stop: stoppen, was ich gerade tue',
      'Schreib oder sprich mit mir wie in jedem Chat. Mit Zahlen beantwortest du meine Fragen und wählst nächste Schritte.\n/new: einen neuen Chat starten\n/stop: stoppen, was ich gerade tue',
      'Diese Frage ist schon geschlossen.',
      '🔑 files: Nicht angemeldet. Melde dich unter Einstellungen › Konnektoren erneut an.',
    ],
  );
});

test('a long quoted message keeps a whole emoji in its quote line', async () => {
  const quoted = `${'q'.repeat(298)}📅tail`;
  await ch.inbound(null, 'email', { text: 'Answer', quoted });
  await settle();
  const ev = store.getEvents(task.id).findLast((e): e is Extract<typeof e, { kind: 'user' }> => e.kind === 'user' && e.text.includes('Replying to:'));
  assert.ok(ev);
  assert.equal(ev.text.split('\n')[0].replace(/^\[#\d+\] /, ''), `(Replying to: "${'q'.repeat(298)}…")`);
  assert.ok(!/[\uD800-\uDBFF]/.test(ev.text), 'no half an emoji');
});

test('a command sent as a reply to a message still works', async () => {
  sent.length = 0;
  await ch.inbound(null, 'email', { text: '/help', quoted: 'Done. What next?' });
  await settle();
  assert.equal(sent.length, 1);
  assert.match(sent[0].parts.join('\n'), /\/new/);
});

test('a mail that answers "2" with "Sent from my iPhone" below picks the second choice', async () => {
  addAsk({ question: 'Book the big room for Friday?', options: [{ label: 'Yes' }, { label: 'No' }] });
  await ch.inbound(null, 'email', { text: withRest('2', 'Sent from my iPhone'), own: '2' });
  const user = () => store.getEvents(task.id).findLast((e): e is Extract<typeof e, { kind: 'user' }> => e.kind === 'user' && /^(No|\[#\d+\] 2)/.test(e.text));
  await until('the answer to the card', user);
  assert.equal(user()!.text, 'No');
  // The turn that reads the answer: the test ends only after it, so a throw in it (markAnswered reads the card) fails here.
  const answer = user()!.id;
  await until('the turn the answer started is over', () => !isRunning(task.id) && store.getEvents(task.id).findIndex((e) => e.id === answer) < store.getEvents(task.id).length - 1);
});

test('POST /api/chat/send: a message the messenger refused is an error, not { ok: true }', async () => {
  refuse = 'Forbidden: bot was blocked by the user';
  await assert.rejects(ch.sendText(null, 'The 9:00 check: the deploy failed'), /blocked by the user/);
  refuse = '';
  const n = sent.length;
  assert.deepEqual(await ch.sendText(null, 'The 9:00 check: the deploy failed'), { ok: true });
  assert.equal(sent.length, n + 1);
});

test('toPlainText: code keeps its tags and its # lines', () => {
  assert.equal(ch.toPlainText('```bash\n# install deps\necho "<b>hi</b>"\n```'), '# install deps\necho "<b>hi</b>"\n');
  assert.equal(ch.toPlainText('Use `List<String>` and **bold** here'), 'Use List<String> and bold here');
  assert.equal(ch.toPlainText('```c++\nint x = 1;\n```'), 'int x = 1;\n');
  assert.equal(ch.toPlainText('```TypeScript\nconst _x_ = 1;\n```'), 'const _x_ = 1;\n');
  assert.equal(ch.toPlainText('```\n_hello_\n```'), '_hello_\n');
  assert.equal(ch.toPlainText('Run `_private_` and _italic_'), 'Run _private_ and italic');
  assert.equal(ch.toPlainText('Use *one* and `*glob*`'), 'Use one and *glob*');
  assert.equal(ch.toPlainText('Add *.log and *.tmp, wait 5 * 60 * 1000 ms'), 'Add *.log and *.tmp, wait 5 * 60 * 1000 ms');
  assert.equal(ch.toPlainText('Keep _ a _ and _ b _ as text'), 'Keep _ a _ and _ b _ as text');
});

test('toChatText: ** with a space inside or between slashes stays, in a heading too; **word** is still bold', () => {
  assert.equal(ch.toChatText('a ** 2 + b ** 2, src/**/*.ts and test/**/*.ts, **done**'), 'a ** 2 + b ** 2, src/**/*.ts and test/**/*.ts, *done*');
  assert.equal(ch.toChatText('## a ** 2 + b ** 2 is **fast**'), '*a ** 2 + b ** 2 is fast*');
  assert.equal(ch.toPlainText('a ** 2 + b ** 2 is **fast**'), 'a ** 2 + b ** 2 is fast');
});

test('toChatText: no mark rule runs inside an address, a link\'s or a bare one', () => {
  assert.equal(ch.toChatText('Fixed in [__init__.py](https://example.com/pkg/__init__.py), **done**'), 'Fixed in *init*.py (https://example.com/pkg/__init__.py), *done*');
  assert.equal(ch.toChatText('Open https://example.com/pkg/__init__.py now'), 'Open https://example.com/pkg/__init__.py now');
  assert.equal(ch.toChatText('**https://example.com/a_b_c**.'), '*https://example.com/a_b_c*.');
  assert.equal(ch.toChatText('[https://example.com/__a__](https://example.com/__a__)'), 'https://example.com/__a__');
  assert.equal(ch.toChatText('[https://example.com/Foo_(bar)](https://example.com/Foo_(bar))'), 'https://example.com/Foo_(bar)');
  assert.equal(ch.toChatText('[Foo](https://example.com/Foo_(bar))'), 'Foo (https://example.com/Foo_(bar))');
  assert.equal(ch.toChatText('![Mercury](https://upload.wikimedia.org/wiki/Mercury_(planet).png)'), 'https://upload.wikimedia.org/wiki/Mercury_(planet).png');
});

test('asideUrls: the address ends before the punctuation that ends a sentence', () => {
  const set = (s: string) => ch.asideUrls(s, (u) => `[${u}]`);
  assert.equal(set('see https://example.com/a.'), 'see [https://example.com/a].');
  assert.equal(set('(see https://example.com/a)'), '(see [https://example.com/a])');
  assert.equal(set('https://en.wikipedia.org/wiki/Foo_(bar)'), '[https://en.wikipedia.org/wiki/Foo_(bar)]');
  assert.equal(set('HTTPS://example.com/pkg/__init__.py'), '[HTTPS://example.com/pkg/__init__.py]');
  assert.equal(set('Https://example.com/pkg/__init__.py'), '[Https://example.com/pkg/__init__.py]');
  assert.equal(set('**https://example.com/x**, then'), '**[https://example.com/x]**, then');
  assert.equal(set('&lt;ada@example.com&gt;'), '[ada@example.com]');
  assert.equal(set('https://example.com/x&gt; and'), '[https://example.com/x]&gt; and');
  assert.equal(set('just https:// alone'), 'just https:// alone');
  // Chinese and Japanese text has no space after its punctuation: the address ends there, and the bold after it is bold.
  assert.equal(set('请看 https://example.org/报告?日期=今天，明天确认。'), '请看 [https://example.org/报告?日期=今天]，明天确认。');
  // The other scripts of web/urlfind.ts too: Arabic's comma, Hindi's danda, a Japanese quote.
  assert.equal(set('انظر https://example.org/a، ثم'), 'انظر [https://example.org/a]، ثم');
  assert.equal(set('देखें https://example.org/a। फिर'), 'देखें [https://example.org/a]। फिर');
  assert.equal(set('「https://example.org/a」'), '「[https://example.org/a]」');
  assert.equal(set('こちら（https://example.org/a）、よろしく'), 'こちら（[https://example.org/a]）、よろしく');
  assert.equal(ch.toChatText('请看 https://example.org/report，**明天**确认。'), '请看 https://example.org/report，*明天*确认。');
});

test('toChatText and toPlainText: ***bold italic*** leaves no stray stars', () => {
  assert.equal(ch.toChatText('***Important:*** back up first, **now**'), '*_Important:_* back up first, *now*');
  assert.equal(ch.toChatText('## ***Summary***'), '*Summary*');
  assert.equal(ch.toPlainText('***Important:*** back up first'), 'Important: back up first');
  assert.equal(ch.toChatText('Run `a ***b*** c`'), 'Run `a ***b*** c`');
  // The same with underscores; inside a word they stay as they were.
  assert.equal(ch.toChatText('___Important:___ back up first, __now__'), '*_Important:_* back up first, *now*');
  assert.equal(ch.toChatText('## ___Summary___'), '*Summary*');
  assert.equal(ch.toPlainText('___Important:___ back up first'), 'Important: back up first');
  // And bold in underscores around italic in stars, and italic in stars around bold in underscores.
  assert.equal(ch.toChatText('Please read __*carefully*__ first, __now__'), 'Please read *_carefully_* first, *now*');
  assert.equal(ch.toChatText('## __*Summary*__'), '*Summary*');
  assert.equal(ch.toPlainText('__*Important:*__ back up first'), 'Important: back up first');
  assert.equal(ch.toChatText('Please read *__carefully__* first, __now__'), 'Please read *_carefully_* first, *now*');
  assert.equal(ch.toChatText('## *__Summary__*'), '*Summary*');
  assert.equal(ch.toPlainText('*__Important:__* back up first'), 'Important: back up first');
  // __bold__ follows the same rule: inside a word (a Django lookup, a BEM class) or with a space inside it stays text.
  assert.equal(ch.toChatText('Filter on author__name__icontains, card__title__icon and a __ b __ c, __now__'), 'Filter on author__name__icontains, card__title__icon and a __ b __ c, *now*');
  assert.equal(ch.toPlainText('## Use author__name__icontains'), 'Use author__name__icontains');
});

test('toChatText: an autolink keeps its address, a type in angle brackets stays, HTML tags go', () => {
  assert.equal(ch.toChatText('Docs: <https://example.com/setup>'), 'Docs: https://example.com/setup');
  assert.equal(ch.toChatText('Write to Ada <ada@example.com>'), 'Write to Ada ada@example.com');
  assert.equal(ch.toChatText('<https://example.com/pkg/__init__.py>, **done**'), 'https://example.com/pkg/__init__.py, *done*');
  assert.equal(ch.toChatText('It returns Promise<void> and a Map<string, number> now'), 'It returns Promise<void> and a Map<string, number> now');
  assert.equal(ch.toChatText('<details><summary>Log</summary>a<br/>b</details> <a href="https://example.com">x</a>'), 'Loga\nb x');
  assert.equal(ch.toChatText('After <b>this</b> and <EM>that</EM>'), 'After this and that');
});

// Last in the file: what the delivered caption starts in the chat reaches no other test's count.
test('a voice note that does not convert is a lost file: its caption and quote still arrive, the line names no size; a file over maxFile names it', async () => {
  sent.length = 0;
  await ch.inbound(null, 'email', { text: 'See the clip', quoted: 'Send me the notes', audio: Buffer.from('not audio') });
  await until('the caption in the chat', () => store.getEvents(task.id).some((e) => e.kind === 'user' && e.text.includes('See the clip')));
  await until('the lost-file line', () => sent.some((m) => m.parts.join('\n') === '⚠️ Dreamshift could not load a file from your message.'));
  await ch.inbound(null, 'email', { text: 'The scan', lostFile: 'big' });
  await until('the line with the limit', () => sent.some((m) => m.parts.join('\n') === '⚠️ Dreamshift could not load a file from your message (files up to 25 MB).'));
  await settle();
});
