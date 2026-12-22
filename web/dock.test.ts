import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatEvent } from './api.ts';
import fs from 'node:fs';
import { foldLine, proposalButtons, withNote, cardAnswers, cardFolded, foldLineText, NO_FOLD, sentAfterCard, doneAnswers, dockOf, doneSteps, openDoneOf, readAnswer, replyArchiveOf, sideQuestion, answeredBelow, wantsText, withNoteLabel, letGoOfBox, openCardOf, fieldTabTarget } from './dock.ts';

let n = 0;
const ev = (e: Record<string, unknown>): ChatEvent => ({ id: `e${++n}`, at: n, ...e }) as ChatEvent;
const user = (text: string, extra: Record<string, unknown> = {}) => ev({ kind: 'user', text, by: 'person', mode: 'continue', ...extra });
const ask = (question: string, extra: Record<string, unknown> = {}) => ev({ kind: 'ask', question, options: [{ label: 'EU' }, { label: 'US' }], links: [], commands: [], ...extra });
const done = (extra: Record<string, unknown> = {}) => ev({ kind: 'done', summary: 'Done.', links: [], nextSteps: [{ label: 'Go on', kind: 'here' }], ...extra });

test('an open question comes first, only one (the newest); answered, closed, deciding and rewound ones leave', () => {
  const a = ask('Region?');
  const b = ask('Name?', { input: { placeholder: 'A name' } });
  const gone = [ask('x', { answered: true }), ask('y', { closed: 'not needed' }), ask('z', { deciding: true }), ask('w', { hidden: 'rewound' })];
  const d = dockOf([user('Build'), done(), a, ...gone, b], true);
  assert.deepEqual(d.asks.map((x) => x.id), [b.id]);
  assert.deepEqual(dockOf([user('Build'), a], true).asks.map((x) => x.id), [a.id]);
  assert.equal(d.done, null);
  assert.equal(d.proposal, null);
});

test('a proposal shows only without open questions; an archived task has no dock', () => {
  const p = ask('Merge with X?', { proposal: { kind: 'merge' } });
  assert.equal(dockOf([user('a'), p], true).proposal?.id, p.id);
  const q = ask('Region?');
  const both = dockOf([user('a'), p, q], true);
  assert.equal(both.proposal, null);
  assert.equal(both.asks[0].id, q.id);
  assert.deepEqual(dockOf([user('a'), q], false), { asks: [], proposal: null, done: null });

  // A takeover offered to me stays: its owner may archive the task after offering it, and the card is my only way in.
  const offer = ask('Take over X?', { proposal: { kind: 'takeover', to: 'ben', from: 'ana' } });
  assert.equal(dockOf([user('a'), q, offer], false, 'ben').proposal?.id, offer.id);
  assert.equal(dockOf([user('a'), q, offer], false, 'ana').proposal, null);
  assert.equal(dockOf([user('a'), q, offer], false).proposal, null);
});

test('a done card closed by Back to Bots is no open card (its button must not stay)', () => {
  const d = done({ closed: 'Back to Bots' });
  assert.equal(openDoneOf([user('a'), d]), null);
  assert.equal(dockOf([user('a'), d], true).done, null);
});

test('the done card stays through side questions and Explain, and folds on a normal reply or a chosen step', () => {
  const d = done();
  assert.equal(openDoneOf([user('a'), d])?.id, d.id);
  assert.equal(openDoneOf([user('a'), d, user('why?', { mode: 'wait' }), ev({ kind: 'assistant', text: 'a' })])?.id, d.id);
  assert.equal(openDoneOf([user('a'), d, user('Explain', { explain: true })])?.id, d.id);
  assert.equal(openDoneOf([user('a'), d, user('Now do Y')]), null);
  assert.equal(openDoneOf([user('a'), done({ chosen: 0 })]), null);
  assert.equal(openDoneOf([user('a'), d, user('Now do Y', { hidden: 'rewound' })])?.id, d.id);
  // A system note (a restart) does not fold it.
  assert.equal(openDoneOf([user('a'), d, user('restarted', { by: 'system' })])?.id, d.id);
  // The person merged another task into this one: Dreamshift's handover note moves the work on like their message.
  assert.equal(openDoneOf([user('a'), d, user('[Dreamshift: the person merged …]', { by: 'system', handover: true })]), null);
  // A question in the reply box the agent only answered (the service stamps it `asks`): the done card stays.
  assert.equal(openDoneOf([user('a'), d, user('Why X?', { asks: true }), ev({ kind: 'assistant', text: 'Because.' })])?.id, d.id);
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
  assert.equal(foldLineText(done({ summary: '**Shipped** the fix.\n\nMore text.' }) as never), 'Done · Shipped the fix.');
  assert.equal(foldLineText(ask('Which `region`?') as never), 'Which region?');
  assert.equal(foldLineText(ask('Merge with X?', { proposal: { kind: 'merge' } }) as never), 'Dreamshift suggests · Merge with X?');
  assert.equal(foldLineText(ask('Sign in anyway?', { proposal: { kind: 'risky-login' } }) as never), 'Dreamshift warns · Sign in anyway?');
});

test("the open card's folded line keeps the underscores of names, and a # or > inside the text", () => {
  assert.equal(foldLineText(done({ summary: 'Fixed the `parse_date` helper in date_utils.ts.\n\n3 tests fixed.' }) as never), 'Done · Fixed the parse_date helper in date_utils.ts.');
  assert.equal(foldLineText(ask('Should I rename `user_id` to `account_id` in MAX_RETRIES?') as never), 'Should I rename user_id to account_id in MAX_RETRIES?');
  assert.equal(foldLineText(ask('#4512 is merged: close it if a > b?') as never), '#4512 is merged: close it if a > b?');
  // The marks still go: emphasis, and a heading's # or a quote's > at the start of a line.
  assert.equal(foldLineText(done({ summary: '## _Shipped_ the __fix__\n\nMore text.' }) as never), 'Done · Shipped the fix');
  assert.equal(foldLineText(ask('> **Sign in** again?') as never), 'Sign in again?');
});

test('an answered card shows what the person picked and their note, or what they wrote', () => {
  const opts = [{ label: 'Send (Recommended)', reply: 'Send' }, { label: 'Send and archive' }, { label: 'Later', kind: 'remind' as const, at: '+2h' }];
  assert.deepEqual(readAnswer(opts, 'Send'), { picked: [0], note: '' });
  assert.deepEqual(readAnswer(opts, 'Send and archive'), { picked: [1], note: '' }, 'the longer reply wins');
  assert.deepEqual(readAnswer(opts, withNote('Send', 'but without the PS')), { picked: [0], note: 'but without the PS' });
  assert.deepEqual(readAnswer(opts, 'I pick several of the options:\n- Send\n- Send and archive\n\nboth please'), { picked: [0, 1], note: 'both please' });
  assert.deepEqual(readAnswer(opts, 'Why not tomorrow?'), { picked: [], note: '' });
  assert.deepEqual(readAnswer(opts, 'Later'), { picked: [], note: '' }, 'a reminder is no answer');
  const evs = [
    { id: 'q', at: 1, kind: 'ask', question: 'Send it?', options: opts, links: [], commands: [], answered: true },
    { id: 'u', at: 2, kind: 'user', text: 'Send', by: 'person', mode: 'continue' },
    { id: 'q2', at: 3, kind: 'ask', question: 'Gone?', options: [], links: [], commands: [], answered: true, closed: 'Replaced by a newer card.' },
    { id: 'q3', at: 4, kind: 'ask', question: 'Explain first?', options: opts, links: [], commands: [], answered: true },
    { id: 'x', at: 5, kind: 'user', text: 'Explain this option', by: 'person', mode: 'wait', explain: true },
    { id: 'u3', at: 6, kind: 'user', text: 'Wait for Bob', by: 'person', mode: 'continue' },
  ] as ChatEvent[];
  const a = cardAnswers(evs);
  assert.deepEqual(a.q, { evId: 'u', text: 'Send', picked: [0], note: '' });
  assert.equal(a.q2, undefined, 'a closed card has no answer');
  assert.deepEqual(a.q3, { evId: 'u3', text: 'Wait for Bob', picked: [], note: '' }, 'an Explain click is no answer');
  const byTd = cardAnswers([
    { id: 'o', at: 1, kind: 'ask', question: 'Name it?', options: opts, links: [], commands: [], answered: true, byOrchestrator: true },
    { id: 'u', at: 2, kind: 'user', text: 'Send', by: 'person', mode: 'continue' },
  ] as ChatEvent[]);
  assert.equal(byTd.o, undefined, 'a card the orchestrator answered: no later message of the person is its answer');
});

test('a past done card knows the message that picked its step and the note with it', () => {
  const steps = [{ label: 'Check the archive', kind: 'here', reply: 'Check the archive' }, { label: 'Write the changelog', kind: 'here' }, { label: 'Docs page', kind: 'new', prompt: 'x' }];
  const evs = [
    { id: 'd1', at: 1, kind: 'done', summary: 'Removed the old demo tasks.', links: [], nextSteps: steps, chosen: 0 },
    { id: 'u1', at: 2, kind: 'user', text: 'Check the archive\n\nand the trash too', by: 'person', mode: 'continue' },
    { id: 'd2', at: 3, kind: 'done', summary: 'Done again.', links: [], nextSteps: steps, chosen: 0, chosenMany: [0, 1, 2] },
    { id: 'u2', at: 4, kind: 'user', text: 'Alice picked several next steps at once. Do all of them:\n1. Check the archive\n2. Write the changelog\n\n(Started as their own tasks: Docs page.)', by: 'person', mode: 'continue' },
    { id: 'd3', at: 5, kind: 'done', summary: 'Moved on.', links: [], nextSteps: steps },
    { id: 'u3', at: 6, kind: 'user', text: 'Also rename the folder', by: 'person', mode: 'continue' },
  ] as ChatEvent[];
  const a = doneAnswers(evs);
  assert.deepEqual(a.d1, { evId: 'u1', note: 'and the trash too' });
  assert.deepEqual(a.d2, { evId: 'u2', note: '' });
  assert.equal(a.d3, undefined, 'no step picked: the message stays a message');
});

test('a voice message on its way answers the card before it at once: it leaves the dock (the transcript comes later)', () => {
  const a = ask('Region?');
  const pending = user('', { voice: { id: 'v', seconds: 4, state: 'pending' } });
  assert.deepEqual([...answeredBelow([user('a'), a, pending])], [a.id]);
  assert.deepEqual(dockOf([user('a'), a, pending], true).asks, []);
  // Transcribed: the service marked the card (or nothing was said and it stays open).
  assert.equal(dockOf([user('a'), a, user('EU', { voice: { id: 'v', seconds: 4, state: 'empty' } })], true).asks[0].id, a.id);
  // A card after the voice message, a proposal and an Explain click are not answered by it.
  const later = ask('Name?');
  assert.equal(dockOf([user('a'), a, pending, later], true).asks[0].id, later.id);
  assert.deepEqual([...answeredBelow([ask('Merge?', { proposal: { kind: 'merge' } }), pending])], []);
  assert.deepEqual([...answeredBelow([a, user('', { explain: true, voice: { id: 'w', seconds: 1, state: 'pending' } })])], []);
});

test('a voice message in which nothing was said does not close the done card', () => {
  const d = done();
  assert.equal(dockOf([user('a'), d, user('', { voice: { id: 'v', seconds: 1, state: 'empty' } })], true).done?.id, d.id);
  // A voice message on its way moves on, as it answers a question card before it.
  assert.equal(dockOf([user('a'), d, user('', { voice: { id: 'v', seconds: 1, state: 'pending' } })], true).done, null);
  assert.equal(dockOf([user('a'), d, user('more')], true).done, null);
});

test('any message of the person below an open card takes the card off the screen at once (also Q and side questions)', () => {
  const a = ask('Hosting: what next?', { options: [{ label: 'Hetzner' }, { label: 'OVH' }] });
  // Sent without the card's id (a question the agent only answers, no focused card), the service has not marked it yet.
  for (const m of [user('What does OVH cost?', { mode: 'wait' }), user('Something else first'), user('typed', { local: true })]) {
    assert.deepEqual(dockOf([a, m], true).asks, [], m.id);
    assert.deepEqual([...answeredBelow([a, m])], [a.id]);
  }
  // Dreamshift's own messages (also another task's agent's note) and an Explain click keep it.
  for (const m of [user('run', { by: 'system' }), user('go on', { by: 'orchestrator' }), user('?', { explain: true })])
    assert.equal(dockOf([a, m], true).asks[0]?.id, a.id, m.id);
  // A card the agent puts up again after the message is open.
  const again = ask('Hosting: what next?');
  assert.equal(dockOf([a, user('Side question'), again], true).asks[0].id, again.id);
});

test('a side question while a choice card is open answers nothing; a pick, a plain reply or a text card does', () => {
  const card = ask('Region?', { options: [{ label: 'EU (Recommended)', reply: 'EU' }, { label: 'US' }, { label: 'Later', kind: 'remind', at: '+2h' }] }) as never;
  assert.equal(sideQuestion(card, 'What are the options again?'), true);
  assert.equal(sideQuestion(card, 'Explain option 2 first?'), true);
  assert.equal(sideQuestion(card, 'Go with US'), false, 'no question mark: a written answer');
  assert.equal(sideQuestion(card, 'EU'), false, 'a pick');
  assert.equal(sideQuestion(card, 'EU\n\nbut is it GDPR-safe?'), false, 'option + note is a pick');
  assert.equal(sideQuestion(card, 'Run `ls ?` first'), false, 'a "?" in code asks nothing');
  assert.equal(sideQuestion(ask('Name?', { input: {} }) as never, 'Maybe "Atlas"?'), false, 'a card that wants text takes the message as its answer');
  assert.equal(sideQuestion(ask('Merge?', { proposal: { kind: 'merge' } }) as never, 'Why?'), false);
});

test('a side question the card stayed open for is not read as its answer: the pick after it is', () => {
  const q = ask('Region?', { answered: true });
  const side = user('What do they cost?', { asks: true });
  const pick = user('US');
  const a = cardAnswers([q, side, ev({ kind: 'assistant', text: 'EU is cheaper.' }), pick]);
  assert.equal(a[q.id].evId, pick.id);
  assert.deepEqual(a[q.id].picked, [1]);
  // A written answer to a card that wants text still counts as its answer, also when the agent only answered.
  const t = ask('Name?', { answered: true, input: {} });
  const named = user('Atlas?', { asks: true });
  assert.equal(cardAnswers([t, named])[t.id].evId, named.id);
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

test('the answers of a card with several questions close it, though they repeat the questions with their "?"', () => {
  const card = ask('How should the cap work?', { options: [{ label: 'Build it' }, { label: 'Not now' }], more: [{ question: 'What happens when all are past it?', options: [{ label: 'Hold tasks' }] }] }) as never;
  const text = '1. How should the cap work?\n→ Build it\n\n2. What happens when all are past it?\n→ Hold tasks';
  assert.equal(sideQuestion(card, text), false);
  // A typed question on the same card still keeps it open.
  assert.equal(sideQuestion(card, 'What does the cap cost?'), true);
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

test('a message answers only the newest open question card; an older one stays open', () => {
  // A card whose Mac command waits for the computer stays open beside a newer ask_user card (server/tools.ts). The
  // reply to the newer card leaves the waiting card open for the next answer, as on the phone and server.
  const mac = ask('Run this on your computer?', { options: [], commands: [{ label: 'Deploy', command: 'deploy.sh', where: 'mac' }], macJob: true, mac: { 0: { state: 'queued', by: 'system' } } });
  const q = ask('Which region?');
  const before = [user('go'), mac, q, user('EU')];
  assert.equal(dockOf(before, true).asks[0]?.id, mac.id);
  const after = [user('go'), mac, { ...q, answered: true }, user('EU')];
  assert.deepEqual([...answeredBelow(after)], [q.id]);
  assert.equal(dockOf(after, true).asks[0]?.id, mac.id);
});

test('a bug-report offer card closes when superseded by a direct reply or a done report, but stays when a plain question took the reply', () => {
  const bug = ask('Report this error to the Dreamshift team?', { proposal: { kind: 'bug', report: 'br_1' } });
  assert.equal(dockOf([user('a'), bug], true).proposal?.id, bug.id);
  // Direct reply while the bug offer is on screen closes it, and does not bring it back after a later card is skipped.
  const q = ask('Which draft did you post?', { answered: true });
  assert.equal(dockOf([user('a'), bug, user('Fix that error directly'), q, user('(skipped)')], true).proposal, null);
  // A done report after the bug offer closes it too; a bug offer added after the done report stays open.
  const d = done();
  assert.equal(dockOf([user('a'), bug, d], true).proposal, null);
  assert.equal(dockOf([user('a'), bug, d], true).done?.id, d.id);
  const bugAfterDone = ask('Report this error to the Dreamshift team?', { proposal: { kind: 'bug', report: 'br_2' } });
  assert.equal(dockOf([user('a'), d, bugAfterDone], true).proposal?.id, bugAfterDone.id);
  // If a plain question card arrived after an unhandled bug offer and took the person's skip/pick, the bug offer stays.
  assert.equal(dockOf([user('a'), bug, q, user('(skipped)')], true).proposal?.id, bug.id);
  // Merge proposals keep waiting across plain messages.
  const merge = ask('Merge with X?', { proposal: { kind: 'merge' } });
  assert.equal(dockOf([user('a'), merge, user('More work')], true).proposal?.id, merge.id);
});
