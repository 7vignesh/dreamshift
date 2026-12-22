// Questions on a card (cardqa.ts, cardqaflow.ts): the person asks about an option of a question card, a done card's
// next step or a decision stack card; the question is stored on the card, the agent answers into it (card_answer), a
// turn that ends without one takes the chat text, and nothing is picked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cardqa-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { addQuestion, answerFromChat, answerQuestion, hasOpenQuestion, MAX_QUESTIONS, defaultQuestion } = await import('./cardqa.ts');
const { askOnCard, answerOnCard, fillFromChat, openQuestionsOf, stackTextAsks } = await import('./cardqaflow.ts');
const { changeStack } = await import('./stackflow.ts');
const { applyChange, stackSummary } = await import('./stack.ts');
const { send, openAsks } = await import('./runner.ts');
const { agentAppend } = await import('./prompts.ts');

const task = () => store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
const ask = (taskId: string) =>
  store.addEvent(taskId, { kind: 'ask', question: 'Which database?', options: [{ label: 'Postgres', description: 'Managed' }, { label: 'SQLite' }], links: [], commands: [] });

test('addQuestion / answerQuestion: ids, option, cap, a second answer replaces the first', () => {
  const { list, question } = addQuestion(undefined, { q: '  Why?  ', option: 1, by: 'ann' }, 5);
  assert.equal(question.q, 'Why?');
  assert.equal(question.option, 1);
  assert.equal(question.at, 5);
  assert.match(question.id, /^q-[0-9a-f]{8}$/);
  assert.ok(hasOpenQuestion(list));
  const a = answerQuestion(list, question.id, { text: 'Because.' }, 9)!;
  assert.equal(a[0].a, 'Because.');
  assert.equal(a[0].aAt, 9);
  assert.ok(!hasOpenQuestion(a));
  assert.equal(answerQuestion(a, question.id, { text: 'Better.' })![0].a, 'Better.');
  // A long answer cut at 6,000 keeps a whole emoji: half a surrogate is invalid text for the apps.
  assert.equal(answerQuestion(a, question.id, { text: `${'x'.repeat(5999)}📅tail` })![0].a, 'x'.repeat(5999));
  assert.equal(answerQuestion(a, 'nope', { text: 'x' }), null);
  assert.equal(addQuestion(undefined, { q: 'whole card', option: -1 }).question.option, undefined);
  // A long question is cut at 2,000 keeping a whole emoji (the dedupe key is cut the same way).
  const longQ = `${'a'.repeat(1999)}📅tail`;
  const long = addQuestion(undefined, { q: longQ }, 5).question;
  assert.equal(long.q, 'a'.repeat(1999));
  assert.equal(addQuestion([long], { q: longQ }, 6).existing, true, 'the same long question is still one');
  assert.equal(answerFromChat(['Not logged in · Please run /login']), null, 'an engine error line is never an answer');
  assert.equal(answerFromChat(['API Error: 500', ' Yes. ']), 'Yes.');
  let many = list;
  for (let i = 0; i < MAX_QUESTIONS + 5; i++) many = addQuestion(many, { q: `q${i}` }).list;
  assert.equal(many.length, MAX_QUESTIONS);
  assert.equal(many.at(-1)!.q, `q${MAX_QUESTIONS + 4}`, 'the oldest go first');
});

test('a second answer without media drops the first answer\'s media and fromChat', () => {
  const { list, question } = addQuestion(undefined, { q: 'Why?', by: 'ann' }, 5);
  const first = answerQuestion(list, question.id, { text: 'Because.', media: ['/x/a.png'], fromChat: true }, 9)!;
  const second = answerQuestion(first, question.id, { text: 'New.' }, 12)!;
  assert.deepEqual(second[0], { id: question.id, q: 'Why?', by: 'ann', at: 5, a: 'New.', aAt: 12 });
});

test('a question on an option of a question card: stored on the card, sent as a question, the card stays open', async () => {
  const t = task();
  store.updateTask(t.id, { lastMode: 'wait', status: 'input', pending: 'ask' });
  const a = ask(t.id);
  const asked = askOnCard(t.id, { cardId: a.id, index: 0 }, 'Is it hosted?', 'Ann', 'ann')!;
  assert.equal(asked.chat, 'Is it hosted?');
  assert.match(asked.note, /card_answer tool \(question "q-/);
  assert.match(asked.note, /the option "Postgres" \(Managed\)/);
  assert.match(asked.note, /not a choice/);
  const ev = store.getEvents(t.id).find((e) => e.id === a.id);
  assert.equal(ev?.kind === 'ask' && ev.qa?.[0].q, 'Is it hosted?');
  assert.equal(ev?.kind === 'ask' && ev.qa?.[0].option, 0);
  await send(t.id, asked.chat, 'wait', 'person', undefined, { explain: asked.note, cardQ: asked.ref });
  const msg = store.getEvents(t.id).find((e) => e.kind === 'user');
  assert.deepEqual(msg?.kind === 'user' && msg.cardQ, { card: a.id, q: asked.question.id });
  assert.equal(msg?.kind === 'user' && msg.explain, true, 'answers no card');
  assert.deepEqual(openAsks(t.id).map((e) => e.id), [a.id], 'the card stays open');
  assert.equal(openQuestionsOf(t.id).length, 1);
  const r = answerOnCard(t.id, asked.question.id, 'Yes, managed by the cloud.');
  assert.ok(r.ok);
  const after = store.getEvents(t.id).find((e) => e.id === a.id);
  assert.equal(after?.kind === 'ask' && after.qa?.[0].a, 'Yes, managed by the cloud.');
  assert.equal(openQuestionsOf(t.id).length, 0);
});

test('no text: the ? default question; a question on the whole card; a done card next step; bad targets', () => {
  const t = task();
  const a = ask(t.id);
  assert.equal(askOnCard(t.id, { cardId: a.id, index: 1 }, '', 'Ann')!.chat, defaultQuestion('option', 'SQLite'));
  const whole = askOnCard(t.id, { cardId: a.id }, 'What is this about?', 'Ann')!;
  assert.match(whole.note, /about the whole card/);
  assert.equal(store.getEvents(t.id).find((e) => e.id === a.id)?.kind === 'ask' && (store.getEvents(t.id).find((e) => e.id === a.id) as { qa?: { option?: number }[] }).qa?.[1].option, undefined);
  const d = store.addEvent(t.id, { kind: 'done', summary: 'Done.\nMore.', links: [], nextSteps: [{ label: 'Deploy', kind: 'here' }] });
  const ds = askOnCard(t.id, { cardId: d.id, index: 0 }, 'Where to?', 'Ann')!;
  assert.match(ds.note, /the next step "Deploy" of|about the next step "Deploy"/);
  assert.match(ds.note, /done card "Done\."/);
  assert.equal(askOnCard(t.id, { cardId: a.id, index: 7 }, 'x', 'Ann'), null);
  assert.equal(askOnCard(t.id, { cardId: 'nope' }, 'x', 'Ann'), null);
});

test('a question on a stack card: stored on the card, open in the summary, answered by card_answer', () => {
  const t = task();
  changeStack(t.id, { title: 'PRs', add: [{ id: 'pr-1', question: '#1 Logo', options: [{ label: 'Merge' }, { label: 'Close' }] }] });
  const st = store.getEvents(t.id).find((e) => e.kind === 'stack')!;
  const asked = askOnCard(t.id, { stack: st.id, card: 'pr-1', index: 0 }, 'Does it change the app icon?', 'Ann')!;
  assert.deepEqual(asked.ref, { card: st.id, stackCard: 'pr-1', q: asked.question.id });
  assert.match(asked.note, /stack card "\[pr-1\] #1 Logo"/);
  const ev = store.getEvents(t.id).find((e) => e.id === st.id);
  const card = ev?.kind === 'stack' ? ev.cards[0] : undefined;
  assert.equal(card?.qa?.[0].q, 'Does it change the app icon?');
  assert.equal(card?.state, 'open', 'nothing picked');
  assert.match(stackSummary({ title: 'PRs', cards: ev?.kind === 'stack' ? ev.cards : [] }), /open question "q-[0-9a-f]+": Does it change the app icon\? \(answer with card_answer\)/);
  assert.ok(answerOnCard(t.id, asked.question.id, 'No, only the tour.').ok);
  const ev2 = store.getEvents(t.id).find((e) => e.id === st.id);
  assert.equal(ev2?.kind === 'stack' && ev2.cards[0].qa?.[0].a, 'No, only the tour.');
  // An update of the card (new question) keeps its questions.
  changeStack(t.id, { update: [{ id: 'pr-1', question: '#1 Logo v2' }] });
  const ev3 = store.getEvents(t.id).find((e) => e.id === st.id);
  assert.equal(ev3?.kind === 'stack' && ev3.cards[0].qa?.length, 1);
  const bad = answerOnCard(t.id, 'q-nope', 'x');
  assert.ok(!bad.ok);
  assert.equal(askOnCard(t.id, { stack: st.id, card: 'nope' }, 'x', 'Ann'), null);
});

test('card_answer on a stack card: says whether the card still fits, updates or withdraws it in the same call', async () => {
  const { dreamshiftTools } = await import('./tools.ts');
  const t = task();
  const ca = dreamshiftTools(t.id, () => ({ ask: null, done: null })).find((x) => x.name === 'card_answer')!;
  changeStack(t.id, { title: 'Inbox', add: [{ id: 'mail-1', question: 'Reply to Jo', context: 'Draft: old text', options: [{ label: 'Send draft' }, { label: 'Send + start bug chat' }] }] });
  const st = store.getEvents(t.id).find((e) => e.kind === 'stack')!;
  const card = () => {
    const ev = store.getEvents(t.id).find((e) => e.id === st.id);
    return ev?.kind === 'stack' ? ev.cards[0] : undefined;
  };
  const q1 = askOnCard(t.id, { stack: st.id, card: 'mail-1' }, 'Write: new text? And start a bug chat', 'Ann')!;
  assert.match(q1.note, /update/);
  assert.match(q1.note, /withdraw/);
  // Neither still_fits nor a change: refused, nothing answered.
  const none = await ca.handler({ question: q1.question.id, text: 'Done.' });
  assert.ok(none.isError);
  assert.match(none.content[0].text, /still_fits: true/);
  assert.equal(card()?.qa?.[0].a, undefined);
  // An update with the answer: the card shows what is true now and waits for the person again.
  const up = await ca.handler({ question: q1.question.id, text: 'Done: draft changed, bug chat started.', update: { context: 'Draft: new text', options: [{ label: 'Send draft' }], why: 'Draft is your text; the bug chat runs' } });
  assert.ok(!up.isError, up.content[0].text);
  assert.match(up.content[0].text, /updated/);
  assert.equal(card()?.context, 'Draft: new text');
  assert.deepEqual(card()?.options.map((o) => o.label), ['Send draft']);
  assert.equal(card()?.changed?.why, 'Draft is your text; the bug chat runs');
  assert.equal(card()?.qa?.[0].a, 'Done: draft changed, bug chat started.');
  // A plain answer: still_fits.
  const q2 = askOnCard(t.id, { stack: st.id, card: 'mail-1' }, 'Who is Jo?', 'Ann')!;
  assert.ok(!(await ca.handler({ question: q2.question.id, text: 'A tester.', still_fits: true })).isError);
  // Withdraw: nothing left to decide.
  const q3 = askOnCard(t.id, { stack: st.id, card: 'mail-1' }, 'Send it yourself and archive', 'Ann')!;
  const w = await ca.handler({ question: q3.question.id, text: 'Sent.', withdraw: 'Sent and archived' });
  assert.ok(!w.isError);
  assert.equal(card()?.state, 'withdrawn');
  // A question card needs none of it.
  const a = ask(t.id);
  const q4 = askOnCard(t.id, { cardId: a.id, index: 0 }, 'Why Postgres?', 'Ann')!;
  assert.doesNotMatch(q4.note, /still_fits/);
  assert.ok(!(await ca.handler({ question: q4.question.id, text: 'Managed.' })).isError);
});

test('stack media and captions: kept, replaced and removed without voiding a decision', () => {
  const base = { title: 'T', cards: [] };
  const r = applyChange(base, { add: [{ id: 'a', question: 'Q', options: [{ label: 'Merge' }], media: ['/x/before.png', '/x/after.png'], captions: ['Before', 'After'] }] });
  assert.ok(!r.error);
  const c = r.stack!.cards[0];
  assert.deepEqual(c.media, ['/x/before.png', '/x/after.png']);
  assert.deepEqual(c.captions, ['Before', 'After']);
  const noCap = applyChange(base, { add: [{ id: 'a', question: 'Q', options: [{ label: 'Merge' }], media: ['/x/a.png'], captions: [''] }] });
  assert.equal(noCap.stack!.cards[0].captions, undefined, 'no caption at all: none stored');
  const picked = { ...r.stack!, cards: [{ ...c, state: 'decided' as const, decision: { option: 0, label: 'Merge', reply: 'Merge', at: 1 } }] };
  const later = applyChange(picked, { update: [{ id: 'a', media: ['/x/new.png'] }] });
  assert.deepEqual(later.stack!.cards[0].media, ['/x/new.png']);
  assert.equal(later.stack!.cards[0].captions, undefined, 'new media without captions drop the old ones');
  assert.equal(later.stack!.cards[0].state, 'decided', 'media never void a decision');
  assert.equal(later.stack!.cards[0].rev, c.rev);
  const gone = applyChange(later.stack!, { update: [{ id: 'a', media: [] }] });
  assert.equal(gone.stack!.cards[0].media, undefined);
});

test('turn end: an answer written in the chat goes into the card; text before the question or after the next message does not', () => {
  const t = task();
  const a = ask(t.id);
  store.addEvent(t.id, { kind: 'assistant', text: 'Earlier text.' });
  const asked = askOnCard(t.id, { cardId: a.id, index: 0 }, 'Hosted?', 'Ann')!;
  store.addEvent(t.id, { kind: 'user', text: asked.chat, by: 'person', mode: 'wait', explain: true, cardQ: asked.ref });
  fillFromChat(t.id);
  assert.equal(openQuestionsOf(t.id).length, 1, 'nothing written yet: still open');
  store.addEvent(t.id, { kind: 'assistant', text: 'Yes, hosted.' });
  store.addEvent(t.id, { kind: 'user', text: 'Thanks, and another thing', by: 'person', mode: 'continue' });
  store.addEvent(t.id, { kind: 'assistant', text: 'About the other thing.' });
  fillFromChat(t.id);
  const ev = store.getEvents(t.id).find((e) => e.id === a.id);
  assert.equal(ev?.kind === 'ask' && ev.qa?.[0].a, 'Yes, hosted.');
  assert.equal(ev?.kind === 'ask' && ev.qa?.[0].fromChat, true);
});

test('turn end: queued questions wait and do not block an earlier question', () => {
  const t = task();
  const a = ask(t.id);
  const q1 = askOnCard(t.id, { cardId: a.id, index: 0 }, 'Postgres hosted?', 'Ann')!;
  store.addEvent(t.id, { kind: 'user', text: q1.chat, by: 'person', mode: 'wait', explain: true, cardQ: q1.ref });
  const q2 = askOnCard(t.id, { cardId: a.id, index: 1 }, 'SQLite synced?', 'Ann')!;
  store.addEvent(t.id, { kind: 'user', text: q2.chat, by: 'person', mode: 'wait', explain: true, cardQ: q2.ref, queued: true });
  store.addEvent(t.id, { kind: 'assistant', text: 'Postgres is managed.' });
  fillFromChat(t.id);
  const ev = store.getEvents(t.id).find((e) => e.id === a.id);
  assert.equal(ev?.kind === 'ask' && ev.qa?.[0].a, 'Postgres is managed.');
  assert.equal(ev?.kind === 'ask' && ev.qa?.[1].a, undefined);

  const q3 = askOnCard(t.id, { cardId: a.id, index: 1 }, 'Redis persisted?', 'Ann')!;
  const u3 = store.addEvent(t.id, { kind: 'user', text: q3.chat, by: 'person', mode: 'wait', explain: true, cardQ: q3.ref, queued: true });
  store.patchEvent(t.id, u3.id, { queued: false });
  store.addEvent(t.id, { kind: 'assistant', text: 'Snapshots every minute.' });
  fillFromChat(t.id);
  const ev2 = store.getEvents(t.id).find((e) => e.id === a.id);
  assert.equal(ev2?.kind === 'ask' && ev2.qa?.[2].a, 'Snapshots every minute.');
});

test('deduplication: an identical open question on the same card and option is reused, not duplicated', () => {
  const first = addQuestion(undefined, { q: '  Explain this card before I decide.  ' }, 10);
  assert.equal(first.existing, undefined);
  const dup = addQuestion(first.list, { q: 'Explain this card before I decide.' }, 20);
  assert.equal(dup.existing, true);
  assert.equal(dup.question.id, first.question.id);
  assert.equal(dup.list.length, 1);

  // Different option is not a duplicate.
  const onOpt = addQuestion(dup.list, { q: 'Explain this card before I decide.', option: 0 }, 25);
  assert.equal(onOpt.existing, undefined);
  assert.equal(onOpt.list.length, 2);

  // Once answered, asking the same question again creates a new one.
  const answered = answerQuestion(onOpt.list, first.question.id, { text: 'Here is why.' }, 30)!;
  const again = addQuestion(answered, { q: 'Explain this card before I decide.' }, 40);
  assert.equal(again.existing, undefined);
  assert.notEqual(again.question.id, first.question.id);
  assert.equal(again.list.length, 3);

  // Stack card: repeated taps reuse the open question instead of creating stuck duplicates.
  const t = task();
  changeStack(t.id, { title: 'PRs', add: [{ id: 'pr-2', question: '#2 Fix', options: [{ label: 'Merge' }] }] });
  const st = store.getEvents(t.id).find((e) => e.kind === 'stack')!;
  const s1 = askOnCard(t.id, { stack: st.id, card: 'pr-2' }, '', 'Ann')!;
  const s2 = askOnCard(t.id, { stack: st.id, card: 'pr-2' }, 'Explain this card before I decide.', 'Ann')!;
  assert.equal(s1.existing, undefined);
  assert.equal(s2.existing, true);
  assert.equal(s2.question.id, s1.question.id);
  assert.equal(openQuestionsOf(t.id).length, 1);

  // Regular ask card: same deduplication.
  const a = ask(t.id);
  const a1 = askOnCard(t.id, { cardId: a.id, index: 0 }, '', 'Ann')!;
  const a2 = askOnCard(t.id, { cardId: a.id, index: 0 }, '', 'Ann')!;
  assert.equal(a1.existing, undefined);
  assert.equal(a2.existing, true);
  assert.equal(a2.question.id, a1.question.id);
  assert.equal(openQuestionsOf(t.id).length, 2);

  // Answering the stack question allows asking it again later.
  assert.ok(answerOnCard(t.id, s1.question.id, 'Looks good.').ok);
  const s3 = askOnCard(t.id, { stack: st.id, card: 'pr-2' }, '', 'Ann')!;
  assert.equal(s3.existing, undefined);
  assert.notEqual(s3.question.id, s1.question.id);
});

test('the tools and the prompt: card_answer, stack media, before and after', async () => {
  const { dreamshiftTools } = await import('./tools.ts');
  const tools = dreamshiftTools('t1', () => ({ ask: null, done: null }));
  const ca = tools.find((x) => x.name === 'card_answer');
  assert.ok(ca, 'card_answer is a tool');
  assert.match(ca!.description, /shows inside the card/);
  const dec = tools.find((x) => x.name === 'decisions')!;
  assert.match(dec.description, /card_answer/);
  const p = agentAppend('Ann');
  assert.match(p, /before and an after screenshot/);
  assert.match(p, /card_answer/);
});

test('askOnCard and answerOnCard keep emoji whole at done title and open question preview limits', () => {
  const t = task();
  const d = store.addEvent(t.id, { kind: 'done', summary: `${'s'.repeat(119)}😀rest`, links: [], nextSteps: [] });
  const asked = askOnCard(t.id, { cardId: d.id }, `${'q'.repeat(79)}😀more`, 'Ann')!;
  assert.ok(asked.note.includes(`"${'s'.repeat(119)}"`));
  assert.ok(!asked.note.includes('\ud83d'));
  const miss = answerOnCard(t.id, 'q-missing', 'ok');
  assert.equal(miss.ok, false);
  if (!miss.ok) {
    assert.ok(miss.error.includes(`(${'q'.repeat(79)})`));
    assert.ok(!miss.error.includes('\ud83d'));
  }
});

test('text on a whole stack card: the small model reads question or decision in any language, also with a "?"', async () => {
  const card = { question: 'Replace the question word list?', options: [{ label: 'With a model' }, { label: 'Later' }] };
  const asked: string[] = [];
  const says = (word: string) => async (_system: string, prompt: string) => (asked.push(prompt), word);
  assert.equal(await stackTextAsks(card, 'Ja, dann mach bitte ohne Wortliste. Mit Model', says('DECISION')), false);
  assert.match(asked[0], /Replace the question word list\?[\s\S]*With a model \| Later[\s\S]*ohne Wortliste/);
  assert.equal(await stackTextAsks(card, 'Explícame primero qué cambia', says('QUESTION')), true);
  // A "?" no longer decides alone (seen 2026-12-21: a quoted reply to send plus an instruction stayed a question).
  assert.equal(await stackTextAsks(card, 'Write: Speziell auf irgendeinem Gerät oder generell? And also spawn a new session', says('DECISION')), false);
  assert.equal(await stackTextAsks(card, 'Why not now?', says('QUESTION')), true);
  assert.equal(asked.length, 4);
  // No reading for a "?" text: the word rule still asks.
  assert.equal(await stackTextAsks(card, 'Why not now?', async () => { throw new Error('no model'); }), true);
  // No reading (an error, too late, an unclear word): the server's word rule decides.
  assert.equal(await stackTextAsks(card, 'Ja, folg deiner Empfehlung', async () => { throw new Error('no model'); }), false);
  assert.equal(await stackTextAsks(card, 'Ich verstehe es nicht, warum', async () => 'maybe'), true);
  assert.equal(await stackTextAsks(card, 'Go ahead', () => new Promise(() => {}), 10), false);
});

test('turn end: a question the agent never read takes no reply to a later message (a decided stack card)', () => {
  const t = task();
  const a = ask(t.id);
  const asked = askOnCard(t.id, { cardId: a.id, index: 0 }, 'Do we miss security reports?', 'Ann')!;
  store.addEvent(t.id, { kind: 'user', text: asked.chat, by: 'person', mode: 'wait', explain: true, cardQ: asked.ref });
  store.addEvent(t.id, { kind: 'user', text: 'Decisions: card-1 Send', by: 'system', mode: 'continue' });
  store.addEvent(t.id, { kind: 'assistant', text: 'Both replies are sent.' });
  fillFromChat(t.id);
  assert.equal(openQuestionsOf(t.id).length, 1, 'still open: that reply answers the decision');
  // A retry after a crash ("Continue where you stopped") carries the same turn on.
  const b = ask(t.id);
  const q2 = askOnCard(t.id, { cardId: b.id, index: 0 }, 'Hosted?', 'Ann')!;
  store.addEvent(t.id, { kind: 'user', text: q2.chat, by: 'person', mode: 'wait', explain: true, cardQ: q2.ref });
  store.addEvent(t.id, { kind: 'user', text: 'Continue where you stopped.', by: 'system', mode: 'continue', resume: true });
  store.addEvent(t.id, { kind: 'assistant', text: 'Yes, hosted.' });
  fillFromChat(t.id);
  const ev = store.getEvents(t.id).find((e) => e.id === b.id);
  assert.equal(ev?.kind === 'ask' && ev.qa?.[0].a, 'Yes, hosted.');
});
