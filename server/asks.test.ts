import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatEvent } from './store.ts';
import { afterCardCommand, answerNote, asksQuestion, cardBeforeAnswer, cardWithoutText, closedNote, commandNotShown, commandsLeft, leftNote, leftOutOfCard, leftOutText, replacedUnseen, sudoCardError, usesSudo, writeTextNow } from './asks.ts';

const ask = (over: Partial<Extract<ChatEvent, { kind: 'ask' }>> = {}): ChatEvent => ({
  id: 'a1',
  at: 1,
  kind: 'ask',
  question: 'Set the keys',
  options: [],
  links: [],
  commands: [
    { label: 'Show', command: 'cat .env' },
    { label: 'Key A', command: 'taskdesk secret set A', secret: true },
    { label: 'Key B', command: 'taskdesk secret set B', secret: true },
  ],
  ...over,
});
const run = (index: number, exitCode: number, output = 'out'): ChatEvent => ({
  id: `c${index}-${exitCode}-${Math.random()}`,
  at: 2,
  kind: 'command',
  label: '',
  command: '',
  exitCode,
  askId: 'a1',
  index,
  ...(index === 0 ? { output } : { secret: true }),
});

test('one of three commands ran: nothing for the agent, the card stays', () => {
  const evs = [ask(), run(0, 0)];
  assert.deepEqual(afterCardCommand(evs, 'a1', 0, 'Alex'), { action: 'none' });
  assert.equal(commandsLeft(evs, evs[0] as never).length, 2);
  assert.match(leftNote(evs, evs[0] as never), /1 of 3 commands ran/);
});

test('once every command ran, the agent goes on, also when one failed', () => {
  const evs = [ask(), run(0, 0), run(1, 1)];
  assert.equal(afterCardCommand(evs, 'a1', 1, 'Alex').action, 'none', 'one command has not run yet');
  evs.push(run(2, 0));
  const r = afterCardCommand(evs, 'a1', 0, 'Alex');
  assert.equal(r.action, 'answer');
  assert.ok('text' in r && r.text.includes('all 3 commands'));
  assert.ok('text' in r && r.text.includes('secret set A`: Alex ran it, exit code 1'));
  assert.ok('text' in r && /1 of them failed/.test(r.text) && /Continue\.$/.test(r.text));
});

test('a single failed command answers the card with the error', () => {
  const evs = [ask({ commands: [{ label: 'Build', command: 'make' }] }), run(0, 2, 'error: no rule')];
  const r = afterCardCommand(evs, 'a1', 2, 'Alex');
  assert.equal(r.action, 'answer');
  assert.ok('text' in r && r.text.includes('exit code 2') && r.text.includes('error: no rule') && r.text.includes('It failed'));
});

test('all commands succeeded: no failure note', () => {
  const r = afterCardCommand([ask(), run(0, 0), run(1, 0), run(2, 0)], 'a1', 0, 'Alex');
  assert.ok(r.action === 'answer' && !r.text.includes('failed'));
});

test('secret output never goes to the agent', () => {
  const evs = [ask(), run(0, 0, 'visible'), { ...run(1, 0), output: 'SECRET' } as ChatEvent, run(2, 0)];
  const r = afterCardCommand(evs, 'a1', 0, 'Alex');
  assert.ok(r.action === 'answer');
  assert.ok(r.text.includes('visible'));
  assert.ok(!r.text.includes('SECRET'));
});

test('with options the card stays open; the agent is only informed', () => {
  const evs = [ask({ options: [{ label: 'Done' }] }), run(0, 0), run(1, 0), run(2, 0)];
  assert.equal(afterCardCommand(evs, 'a1', 0, 'Alex').action, 'inform');
});

test('an answered card gets no more messages', () => {
  const evs = [ask({ answered: true }), run(0, 0), run(1, 0), run(2, 0)];
  assert.equal(afterCardCommand(evs, 'a1', 0, 'Alex').action, 'none');
});

test('an answer to a half-run card tells the agent what ran', () => {
  const evs = [ask(), run(0, 0)];
  const note = answerNote(evs, evs[0] as never, 'Alex');
  assert.match(note, /cat .env`: Alex ran it, exit code 0/);
  assert.match(note, /secret set A`: not run yet/);
  assert.equal(answerNote([ask()], ask() as never, 'Alex'), '');
});

test('the agent learns that the person closed its card: a pick in one line, a written message with the way back', () => {
  const card = { question: 'Send it?', options: [{ label: 'Send (Recommended)', reply: 'Send it' }, { label: 'Later', kind: 'remind' as const, at: '+2h' }] };
  assert.match(closedNote(card, 'Send it', 'Alex'), /Alex answered your card "Send it\?" with this pick; that card is closed now/);
  assert.match(closedNote(card, 'Send it\n\nbut without the PS', 'Alex'), /with this pick/, 'option + note is a pick');
  const written = closedNote(card, 'Why not tomorrow?', 'Alex');
  assert.match(written, /The card is closed now and off the screen; nothing is open for Alex to click/);
  assert.match(written, /only if you still need the card's answer, put the card up again with ask_user/);
  assert.match(written, /Never write that the card is still open/);
  assert.match(closedNote(card, 'Later', 'Alex'), /wrote this/, 'a reminder chip is no answer pick');
});

test('usesSudo: sudo at the start, on a later line or after ;, &&, ||, | and inside $(…), not inside a word', () => {
  for (const c of ['sudo systemctl enable --now x', '  sudo -n true', 'cd /tmp && sudo make install', 'true; sudo ls', 'false || sudo ls', 'echo x | sudo tee /etc/x', 'echo $(sudo cat /etc/x)', 'cd /tmp\nsudo make install', 'set -e\n  sudo -n true\necho done'])
    assert.equal(usesSudo(c), true, c);
  for (const c of ['systemctl --user restart x', 'sudoedit /etc/x', 'echo pseudo', 'apt-get install sudoku', 'grep sudo /etc/group', 'cd /tmp\nmake install\necho sudo'])
    assert.equal(usesSudo(c), false, c);
});

test('usesSudo: sudo by its full path counts, as an argument or after a word it does not', () => {
  for (const c of ['/usr/bin/sudo apt update', 'cd /tmp && /usr/bin/sudo make install', '~/bin/sudo true', './sudo -n true', 'echo $(/usr/sbin/sudo cat /etc/x)'])
    assert.equal(usesSudo(c), true, c);
  for (const c of [
    'ls -la /usr/bin/sudo', // sudo named, not run
    'which sudo',
    'x/y sudo apt update', // a program called x/y, sudo only an argument
    'env -u sudo apt update', // unsets a variable named sudo; apt runs
    'bash -c "sudo apt update"', // out of scope, like backticks
  ])
    assert.equal(usesSudo(c), false, c);
});

test('sudoCardError: names the sudo commands for the terminal and the way out; Mac commands and plain ones pass', () => {
  const err = sudoCardError([{ command: 'ls' }, { command: 'sudo systemctl enable --now example-gateway' }], 'Alex');
  assert.ok(err);
  assert.match(err, /sudo does not work in this server's terminal/);
  assert.match(err, /`sudo systemctl enable --now example-gateway`/);
  assert.doesNotMatch(err, /`ls`/);
  assert.match(err, /No card was shown/);
  assert.match(err, /for Alex to run as root in an SSH session/);
  assert.ok(sudoCardError([{ command: '/usr/bin/sudo apt update' }], 'Alex'));
  assert.equal(sudoCardError([{ command: 'sudo true', where: 'mac' }], 'Alex'), null);
  assert.equal(sudoCardError([{ command: 'systemctl --user start x' }, { command: 'ls', where: 'server' }], 'Alex'), null);
  assert.equal(sudoCardError([], 'Alex'), null);
});

test('cardBeforeAnswer: a card right after the person’s question, without an answer in the chat', () => {
  const user = { id: 'u1', at: 1, kind: 'user', text: 'What is in the CLAUDE.md?', by: 'person', mode: 'continue' } as ChatEvent;
  const tool = { id: 't1', at: 2, kind: 'tool', name: 'Bash', summary: 'awk', input: '{}' } as ChatEvent;
  const said = (text: string, id = 's1') => ({ id, at: 3, kind: 'assistant', text }) as ChatEvent;
  // Only a tool call, then the card: refused (the 2026-12-10 case).
  assert.equal(cardBeforeAnswer([user, tool], ['u1']), true);
  // Nothing at all after the question.
  assert.equal(cardBeforeAnswer([user], ['u1']), true);
  // Narration, then work, then the card: still no answer.
  assert.equal(cardBeforeAnswer([user, said('Looking.'), tool], ['u1']), true);
  // The answer right before the card: fine.
  assert.equal(cardBeforeAnswer([user, tool, said('It holds the Files section …')], ['u1']), false);
  // A rewound answer does not count.
  assert.equal(cardBeforeAnswer([user, tool, { ...said('x'), hidden: 'rewound' } as ChatEvent], ['u1']), true);
  // Message not found: no rule.
  assert.equal(cardBeforeAnswer([tool], ['u1']), false);
});

test('cardBeforeAnswer: a later message of the person in the same turn closes the window for the answer', () => {
  const user = (text: string, id: string, by = 'person') => ({ id, at: 1, kind: 'user', text, by, mode: 'continue' }) as ChatEvent;
  const tool = (id: string) => ({ id, at: 2, kind: 'tool', name: 'Bash', summary: 'uptime', input: '{}' }) as ChatEvent;
  const said = (text: string, id: string) => ({ id, at: 3, kind: 'assistant', text }) as ChatEvent;
  const q = user('What did you send Alex?', 'u1');
  // Seen 2026-12-16: answered, then "something is broken" (no question), work on it, then the card: no refusal.
  assert.equal(cardBeforeAnswer([q, said('I sent Alex three messages …', 's1'), user('Something looks broken right now.', 'u2'), tool('t1'), tool('t2')], ['u1']), false);
  // The follow-up came before any answer: the question is still open.
  assert.equal(cardBeforeAnswer([q, tool('t1'), user('And quickly please.', 'u2'), tool('t2')], ['u1']), true);
  // The follow-up asks something itself: that one needs its answer now.
  assert.equal(cardBeforeAnswer([q, said('Three messages …', 's1'), user('And why to Alex?', 'u2'), tool('t1')], ['u1']), true);
  assert.equal(cardBeforeAnswer([q, said('Three messages …', 's1'), user('And why to Alex?', 'u2'), tool('t1'), said('Because …', 's2')], ['u1']), false);
  // Answered, then a non-question message, later work and then a new question: that later question is still unanswered.
  assert.equal(
    cardBeforeAnswer([q, said('Three messages …', 's1'), user('Something looks broken right now.', 'u2'), tool('t1'), user('And why to Alex?', 'u3'), tool('t2')], ['u1']),
    true,
  );
  assert.equal(
    cardBeforeAnswer([q, said('Three messages …', 's1'), user('Something looks broken right now.', 'u2'), tool('t1'), user('And why to Alex?', 'u3'), tool('t2'), said('Because …', 's2')], ['u1']),
    false,
  );
  // A message Dreamshift sends (a decision stack's picks) neither answers nor closes the window.
  assert.equal(cardBeforeAnswer([q, user('[Decision stack "Mail"] Alice decided a card: …', 'm1', 'system'), tool('t1')], ['u1']), true);
  assert.equal(cardBeforeAnswer([q, tool('t1'), said('The answer …', 's1'), user('[Decision stack "Mail"] Alice decided a card: …', 'm1', 'system')], ['u1']), false);
});

test('asksQuestion: a "?" or a question word without one', () => {
  assert.equal(asksQuestion('Ich sehe den Befehl nicht, warum'), true, 'the 2026-12-10 case');
  assert.equal(asksQuestion('Why not tomorrow?'), true);
  assert.equal(asksQuestion('why is the card empty'), true);
  assert.equal(asksQuestion('Done. Wo ist der Link'), true);
  assert.equal(asksQuestion('Erledigt, bitte prüfen'), false);
  assert.equal(asksQuestion('Go with EU'), false);
  assert.equal(asksQuestion('Run `what` first'), false, 'code is not a question');
});

test('closedNote: a written question tells the agent to answer that question first', () => {
  const card = { question: 'Did you run the command?', options: [{ label: 'Done' }, { label: 'Did not work' }] };
  assert.match(closedNote(card, 'Ich sehe den Befehl nicht, warum', 'Alex'), /asks you something: answer exactly that first/);
  assert.doesNotMatch(closedNote(card, 'It worked after a restart.', 'Alex'), /asks you something/);
});

test('commandNotShown: a card that asks to run a command it never shows', () => {
  const ev = (kind: 'assistant' | 'user', text: string, id: string): ChatEvent => ({ id, at: 1, kind, text, ...(kind === 'user' ? { by: 'person' } : {}) }) as ChatEvent;
  const base = [ev('user', 'Fix the channel', 'u1'), ev('assistant', 'Run the command above on your computer.', 'a1')];
  const card = { question: 'Hast du den Befehl am Mac ausgeführt?' };
  assert.match(commandNotShown(base, card, 'Alex') ?? '', /shows none/, 'the 2026-12-10 case');
  assert.equal(commandNotShown(base, { ...card, commands: [{ label: 'Restart', command: 'taskdesk restart' }] }, 'Alex'), null, 'on the card');
  assert.equal(commandNotShown(base, { ...card, context: 'Paste `taskdesk restart` into Terminal.' }, 'Alex'), null, 'in the context');
  assert.equal(commandNotShown([...base, ev('assistant', 'Run:\n```bash\ntaskdesk restart\n```', 'a2')], card, 'Alex'), null, 'in the chat');
  const older = [ev('assistant', '```bash\ntaskdesk restart\n```', 'a0'), ev('user', 'ok', 'u2')];
  assert.match(commandNotShown(older, card, 'Alex') ?? '', /shows none/, 'only text since the last message counts');
  assert.equal(commandNotShown(base, { question: 'Merge the PR?' }, 'Alex'), null, 'no command named');
});

test('replacedUnseen: a card the agent replaces before the person wrote anything after it leaves the chat', () => {
  const ask = (id: string, at: number) => ({ id, at, kind: 'ask', question: 'Connect your mail and calendar?', options: [], links: [], commands: [] }) as unknown as ChatEvent;
  const user = (id: string, at: number, by = 'person') => ({ id, at, kind: 'user', text: 'Later', by, mode: 'continue' }) as unknown as ChatEvent;
  const tool = (id: string, at: number) => ({ id, at, kind: 'tool', name: 'Bash', summary: '', input: '' }) as unknown as ChatEvent;
  // Three drafts in one turn: the first two go.
  const turn = [user('u1', 1), ask('a1', 2), tool('t1', 3), ask('a2', 4)];
  assert.equal(replacedUnseen(turn, { id: 'a1' }), true);
  // Dreamshift's own notes and the orchestrator's answers are not the person.
  assert.equal(replacedUnseen([...turn, user('s1', 5, 'system'), user('o1', 6, 'orchestrator')], { id: 'a1' }), true);
  // The person wrote after it: it stays folded in the chat.
  assert.equal(replacedUnseen([ask('a1', 2), user('u2', 3), ask('a2', 4)], { id: 'a1' }), false);
  // A message the person took back does not count.
  assert.equal(replacedUnseen([ask('a1', 2), { ...user('u2', 3), hidden: 'cancelled' } as ChatEvent, ask('a2', 4)], { id: 'a1' }), true);
  assert.equal(replacedUnseen(turn, { id: 'gone' }), false);
});

test('leftOutOfCard: links and codes the chat above names but the card leaves out', () => {
  const ev = (kind: string, text: string, by?: string) => ({ id: Math.random().toString(), at: 1, kind, text, ...(by ? { by, mode: 'continue' } : {}) }) as never;
  const events = [
    ev('assistant', 'old turn: https://old.example/x `OLD-CODE-1234`'),
    ev('user', 'go on', 'person'),
    ev('assistant', 'Open https://dashboard.stripe.com/confirm?t=abc and check `TNRK-RPHG`. I changed `web/App.tsx` with `pnpm test` in `queue`.'),
  ];
  assert.deepEqual(leftOutOfCard(events, { question: 'Approve it', context: 'Open the link' }), ['https://dashboard.stripe.com/confirm?t=abc', 'TNRK-RPHG']);
  assert.deepEqual(leftOutOfCard(events, { question: 'Approve it', context: 'https://dashboard.stripe.com/confirm?t=abc\n\n`TNRK-RPHG`' }), []);
  assert.deepEqual(leftOutOfCard(events, { question: 'Approve it', links: [{ url: 'https://dashboard.stripe.com/confirm?t=abc' }], context: 'Code: `TNRK-RPHG`' }), []);
  assert.match(leftOutText(['TNRK-RPHG'], 'Tim'), /"TNRK-RPHG".*call ask_user again unchanged/s);

  const wiki = 'https://en.wikipedia.org/wiki/Mercury_(planet)';
  const wikiEvents = [ev('user', 'find it', 'person'), ev('assistant', `See ${wiki}. Also check HTTPS://example.com/docs.`)];
  assert.deepEqual(leftOutOfCard(wikiEvents, { question: 'Read it' }), [wiki, 'HTTPS://example.com/docs']);
  assert.deepEqual(leftOutOfCard(wikiEvents, { question: 'Read it', links: [{ url: wiki }, { url: 'HTTPS://example.com/docs' }] }), []);
});

test('cardWithoutText: a card in a turn where no agent text reached the person (the 2026-12-13 lost table)', () => {
  const user = { id: 'u1', at: 1, kind: 'user', text: 'Show me the wording for all versions', by: 'person', mode: 'continue' } as ChatEvent;
  const bash = (id: string) => ({ id, at: 2, kind: 'tool', name: 'Bash', summary: 'node ct.mjs', input: '{}' }) as ChatEvent;
  const said = (text: string, id = 's1') => ({ id, at: 3, kind: 'assistant', text }) as ChatEvent;
  const earlier = said('An earlier turn’s answer.', 's0');
  // The real case: two commands, then ask_user; the table was only in the agent's thinking.
  assert.equal(cardWithoutText([earlier, user, bash('t1'), bash('t2')]), true);
  // Text before the work counts: the person saw something of this turn.
  assert.equal(cardWithoutText([user, said('Running the samples now.'), bash('t1')]), false);
  // The table as text before the card: fine.
  assert.equal(cardWithoutText([user, bash('t1'), said('| Schedule | Now |\n|---|---|\n| */5 | Every 5 min |')]), false);
  // Blank or rewound text does not count.
  assert.equal(cardWithoutText([user, said('  \n')]), true);
  assert.equal(cardWithoutText([user, { ...said('x'), hidden: 'rewound' } as ChatEvent]), true);
  // An orchestrator or system message does not start a new turn: the text before it is still in the chat.
  const orch = { id: 'o1', at: 4, kind: 'user', text: 'Go on.', by: 'orchestrator', mode: 'continue' } as ChatEvent;
  assert.equal(cardWithoutText([user, said('Here is the table …'), orch, bash('t3')]), false);
  // No person message at all (a started task's brief comes as one): no rule.
  assert.equal(cardWithoutText([bash('t1')]), false);
  // The tool's answer says thinking never shows, asks only for what the card does not hold, never a repeat.
  assert.match(writeTextNow('Tim'), /thinking.*never show.*write that part now as a chat text, in full/s);
  assert.match(writeTextNow('Tim'), /Do not repeat what the card already says; when the card holds it all, write nothing more/);
});
