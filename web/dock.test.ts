import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatEvent } from './api.ts';
import fs from 'node:fs';
import { foldLine, proposalButtons, withNote, cardAnswers, cardFolded, NO_FOLD, sentAfterCard, doneAnswers, dockOf, doneSteps, readAnswer, replyArchiveOf, sideQuestion, wantsText, withNoteLabel, letGoOfBox, openCardOf, fieldTabTarget, type Dock } from './dock.ts';

let n = 0;
const ev = (e: Record<string, unknown>): ChatEvent => ({ id: `e${++n}`, at: n, ...e }) as ChatEvent;
const user = (text: string, extra: Record<string, unknown> = {}) => ev({ kind: 'user', text, by: 'person', mode: 'continue', ...extra });
const ask = (question: string, extra: Record<string, unknown> = {}) => ev({ kind: 'ask', question, options: [{ label: 'EU' }, { label: 'US' }], links: [], commands: [], ...extra });
const done = (extra: Record<string, unknown> = {}) => ev({ kind: 'done', summary: 'Done.', links: [], nextSteps: [{ label: 'Go on', kind: 'here' }], ...extra });

test('an archived chat has no open card, but a takeover offered to me (the live dock is in dock.cases.json "open")', () => {
  const q = ask('Region?');
  assert.deepEqual(dockOf([user('a'), q], false), { asks: [], proposal: null, done: null });
  // A takeover offered to me stays: its owner may archive the task after offering it, and the card is my only way in.
  const offer = ask('Take over X?', { proposal: { kind: 'takeover', to: 'ben', from: 'ana' } });
  assert.equal(dockOf([user('a'), q, offer], false, 'ben').proposal?.id, offer.id);
  assert.equal(dockOf([user('a'), q, offer], false, 'ana').proposal, null);
  assert.equal(dockOf([user('a'), q, offer], false).proposal, null);
});

test('Archive under the last text whenever the agent is idle and no card shows', () => {
  const d = done();
  const said = ev({ kind: 'assistant', text: 'Because.' });
  const events = [user('a'), d, user('Why X?'), said];
  const dock = dockOf(events, true);
  assert.equal(dock.done, null, 'an unstamped question moved on: no done card');
  const t = (pending: string, busy = false) => ({ status: 'input', pending, busy });
  assert.equal(replyArchiveOf(events, dock, t('reply'), 0), said.id);
  // The task waits for its done card but none shows (old data, before `asks`): Archive instead of a dead end.
  assert.equal(replyArchiveOf(events, dock, t('done'), 0), said.id);
  assert.equal(replyArchiveOf(events, dock, t('ask'), 0), said.id);
  // A card shows, the agent works, or the last word is the person's: no Archive under the text.
  const stamped = [user('a'), d, user('Why X?', { asks: true }), said];
  assert.equal(replyArchiveOf(stamped, dockOf(stamped, true), t('done'), 0), null);
  assert.equal(replyArchiveOf(events, dock, t('reply', true), 0), null);
  assert.equal(replyArchiveOf(events, dock, t('error'), 0), said.id, 'stopped on an error: the person may just end it');
  assert.equal(replyArchiveOf(events, dock, { status: 'working', pending: null }, 0), null);
  assert.equal(replyArchiveOf(events, dock, t('ask'), 1), null);
  assert.equal(replyArchiveOf([...events, user('more')], dock, t('reply'), 0), null, 'the last word is the person\'s');
  // A quiet scheduled run (system prompt + hidden quiet line) after an earlier reply keeps Archive / Back to Bots visible.
  const afterQuiet = [
    ...events,
    user('[scheduled run]', { by: 'system' }),
    ev({ kind: 'assistant', text: 'Quiet: nothing new', hidden: 'cancelled' }),
  ];
  assert.equal(replyArchiveOf(afterQuiet, dockOf(afterQuiet, true), t('reply'), 0), said.id);
  const afterOrch = [...events, user('Continue', { by: 'orchestrator' })];
  assert.equal(replyArchiveOf(afterOrch, dockOf(afterOrch, true), t('reply'), 0), said.id);
  // A reply that asks the person something ("Which demo do you mean?") still gets Archive: the person may just end it.
  const asking = [user('Try the demo'), ev({ kind: 'assistant', text: 'Which demo do you mean?' })];
  assert.equal(replyArchiveOf(asking, dockOf(asking, true), t('reply'), 0), asking[1].id);
  assert.equal(replyArchiveOf(asking, dockOf(asking, true), t('done'), 0), asking[1].id);
});

test('a new card lets go of the empty reply box, also after a send kept it open (#1140)', () => {
  const open = (events: ReturnType<typeof ev>[]) => openCardOf(dockOf(events as never, true));
  // Two text cards in a row: the first is answered by a typed reply (↵), the box stays open and focused after the send.
  const first = ask('First line?', { options: [], input: {} });
  const answer = user('Line one', { askId: first.id });
  const second = ask('Third line?', { options: [], input: { placeholder: 'Text der dritten Zeile' } });
  const sent = [first, answer];
  const next = [first, answer, second];
  assert.equal(letGoOfBox(open(sent), open(next), ''), true, 'the next card must not find the cursor in the box');
  assert.equal(letGoOfBox(open([first]), open(next), ''), true, 'a card that replaces the open one');
  // Text the person typed while the agent worked stays where it is.
  assert.equal(letGoOfBox(open(sent), open(next), 'half a sentence'), false);
  assert.equal(letGoOfBox(open(sent), open(next), '  \n'), true, 'blank text is no text');
  // A voice message being recorded (or still written down) holds the box like typed text: the card never takes it.
  assert.equal(letGoOfBox(open(sent), open(next), '', true), false, 'a card must never close the box of a recording');
  assert.equal(letGoOfBox(open([first]), open(next), '', true), false, 'nor a card that replaces the open one');
  // The same card staying open (an Explain, a question the agent only answers) or a card going away: nothing to do.
  assert.equal(letGoOfBox(open(next), open(next), ''), false);
  assert.equal(letGoOfBox(open(next), open(sent), ''), false);
  assert.equal(letGoOfBox(null, null, ''), false);
  // A choice card that opens after a send lets go too (1–9 pick, not text).
  assert.equal(letGoOfBox(open(sent), open([...sent, ask('EU or US?')]), ''), true);
  // A done card or a proposal only offers actions: the box stays focused, so a first "E" typed as it arrives is text,
  // never Archive.
  assert.equal(letGoOfBox(open(sent), open([...sent, done()]), ''), false, 'a done card after a send keeps the box');
  assert.equal(letGoOfBox(null, open([user('go'), done()]), ''), false);
  assert.equal(letGoOfBox(open(sent), open([...sent, ask('Merge into X?', { proposal: { kind: 'merge' } })]), ''), false, 'a proposal keeps the box');
});

test('a card wants text when it has input or nothing to click', () => {
  assert.equal(wantsText(ask('A', { input: {} }) as never), true);
  assert.equal(wantsText(ask('A', { options: [] }) as never), true);
  assert.equal(wantsText(ask('A', { options: [], commands: [{ label: 'x', command: 'ls' }] }) as never), false);
  assert.equal(wantsText(ask('A') as never), false);
});

test('done steps: first plain step on the main row, the rest under More steps, reminders as chips', () => {
  const s = doneSteps([
    { label: 'Later', kind: 'remind', at: '+1d' },
    { label: 'A', kind: 'here' },
    { label: 'B', kind: 'new', prompt: 'p' },
    { label: 'C', kind: 'here' },
  ]);
  assert.equal(s.primary, 1);
  assert.deepEqual(s.more, [2, 3]);
  assert.deepEqual(s.remind, [0]);
  assert.deepEqual(s.keys, [1, 2, 3]);
  assert.equal(doneSteps([]).primary, null);
  assert.equal(s.main, 'step');
  assert.equal(doneSteps([{ label: 'Later', kind: 'remind', at: '+1w' }]).main, 'remind');
  assert.equal(doneSteps([]).main, 'archive');
});

test('labels', () => {
  assert.equal(withNoteLabel('EU', ' but '), 'EU + note');
  assert.equal(withNoteLabel('EU', '  '), 'EU');
});

test('a pick with a note: the reply, then the note on its own paragraph', () => {
  assert.equal(withNote('Use the EU region', ' but keep backups in the US '), 'Use the EU region\n\nbut keep backups in the US');
  assert.equal(withNote('Use the EU region', ''), 'Use the EU region');
  assert.equal(withNote('Use the EU region', undefined), 'Use the EU region');
});

type FoldCases = { line: { name: string; card: unknown; answer: { picked: number[]; note: string } | null; line: unknown }[]; sent: { name: string; card: string; n: number; events: unknown[] }[]; folded: { name: string; card: string; sent: number; fold: string | null; opened: { id: string; n: number } | null; folded: boolean }[] };
const cases = JSON.parse(fs.readFileSync(new URL('./cardfold.cases.json', import.meta.url), 'utf8')) as FoldCases;

test('the open card folds to its line once the person sends something while it stays open (cardfold.cases.json)', () => {
  for (const c of cases.sent) assert.equal(sentAfterCard(c.events as ChatEvent[], c.card), c.n, c.name);
  for (const c of cases.folded) assert.equal(cardFolded(c.card, c.sent, { fold: c.fold, opened: c.opened }), c.folded, c.name);
  assert.deepEqual(NO_FOLD, { fold: null, opened: null });
});

test('a suggestion card: first choice main, last one quiet on the right, `more` ones in the ⋯ menu, keys kept', () => {
  const b = proposalButtons([{ label: 'Report it' }, { label: 'Send privately', more: true }, { label: 'See it first' }, { label: 'Not now' }, { label: 'Never ask', more: true }]);
  assert.deepEqual(b.main.map((x) => [x.o.label, x.key]), [['Report it', 1], ['See it first', 3]]);
  assert.deepEqual(b.decline && [b.decline.o.label, b.decline.key], ['Not now', 4]);
  assert.deepEqual(b.more.map((x) => [x.o.label, x.key]), [['Send privately', 2], ['Never ask', 5]]);
  const two = proposalButtons([{ label: 'Merge' }, { label: 'Keep separate' }]);
  assert.deepEqual([two.main.map((x) => x.o.label), two.decline?.o.label, two.more.length], [['Merge'], 'Keep separate', 0]);
  const one = proposalButtons([{ label: 'OK' }]);
  assert.deepEqual([one.main.length, one.decline, one.more.length], [1, null, 0]);
  assert.deepEqual(proposalButtons([]), { main: [], decline: null, more: [] });
});

test('done steps: a reminder that is already set is not offered again', () => {
  const steps = [{ label: 'Later', kind: 'remind' as const, at: '+1d' }, { label: 'Soon', kind: 'remind' as const, at: '+1h' }];
  assert.deepEqual(doneSteps(steps, [0]).remind, [1]);
  assert.equal(doneSteps(steps, [0, 1]).main, 'archive');
});

test('a folded card shows its icon, title and answer on one line (cardfold.cases.json "line")', () => {
  for (const c of cases.line) assert.deepEqual(foldLine(c.card as never, c.answer), c.line, c.name);
});

test('Tab in a card form field goes to the next field, Shift+Tab to the previous; at the ends the page goes on (#5733)', () => {
  assert.equal(fieldTabTarget(0, 3, false), 1);
  assert.equal(fieldTabTarget(1, 3, false), 2);
  assert.equal(fieldTabTarget(2, 3, false), null);
  assert.equal(fieldTabTarget(2, 3, true), 1);
  assert.equal(fieldTabTarget(0, 3, true), null);
  assert.equal(fieldTabTarget(0, 1, false), null);
});

// Every case of dock.cases.json, the same cases the iPhone (DockTests) and Android (DockTest) run.
type DockCases = {
  open: { name: string; me?: string; open: string | null; events: ChatEvent[] }[];
  readAnswer: { name: string; options: Parameters<typeof readAnswer>[0]; text: string; picked: number[]; note: string }[];
  sideQuestion: { name: string; card: ChatEvent; text: string; side: boolean }[];
  cardAnswers: { name: string; answers: Record<string, { evId: string; picked: number[]; note: string }>; events: ChatEvent[] }[];
  doneAnswers: { name: string; answers: Record<string, { evId: string; note: string }>; events: ChatEvent[] }[];
};
const dockCases = JSON.parse(fs.readFileSync(new URL('./dock.cases.json', import.meta.url), 'utf8')) as DockCases;
/** The one card the dock draws: a question, else a decision stack, else a proposal, else the done card. */
const drawn = (d: Dock) => d.asks[0]?.id ?? d.stack?.id ?? d.proposal?.id ?? d.done?.id ?? null;

test('the open card of a live chat (dock.cases.json "open")', () => {
  assert.ok(dockCases.open.length >= 30);
  for (const c of dockCases.open) assert.equal(drawn(dockOf(c.events, true, c.me ?? null)), c.open, c.name);
});

test('what a message after a card picked, and side questions (dock.cases.json "readAnswer", "sideQuestion")', () => {
  for (const c of dockCases.readAnswer) assert.deepEqual(readAnswer(c.options, c.text), { picked: c.picked, note: c.note }, c.name);
  for (const c of dockCases.sideQuestion) assert.equal(sideQuestion(c.card as never, c.text), c.side, c.name);
});

test('how past cards were answered (dock.cases.json "cardAnswers", "doneAnswers")', () => {
  for (const c of dockCases.cardAnswers) {
    const got = Object.fromEntries(Object.entries(cardAnswers(c.events)).map(([id, a]) => [id, { evId: a.evId, picked: a.picked, note: a.note }]));
    assert.deepEqual(got, c.answers, c.name);
  }
  for (const c of dockCases.doneAnswers) assert.deepEqual(doneAnswers(c.events), c.answers, c.name);
});
