import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyChange, decisionsText, flushAt, GRACE_MS, BUNDLE_MAX_MS, openCards, pick, SKIP, stackSummary, undo, unfinished, type Stack } from './stack.ts';

const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, question: `Merge ${id}?`, options: [{ label: 'Merge' }, { label: 'Later' }, { label: 'Decline', reply: 'Decline it with a thank-you' }], ...extra });
const empty: Stack = { title: 'PR round 2', cards: [] };
const made = (ids: string[]) => {
  const r = applyChange(empty, { add: ids.map((id) => card(id)) });
  assert.ok(r.stack);
  return r.stack;
};

test('add checks ids, options and the size, and keeps the order', () => {
  const s = made(['pr-1', 'pr-2']);
  assert.deepEqual(s.cards.map((c) => [c.id, c.state, c.rev]), [['pr-1', 'open', 1], ['pr-2', 'open', 1]]);
  assert.match(applyChange(s, { add: [card('pr-1')] }).error ?? '', /already/);
  assert.match(applyChange(empty, { add: [card('a b')] }).error ?? '', /id/);
  assert.match(applyChange(empty, { add: [{ id: 'x', question: 'Q', options: [] }] }).error ?? '', /option/);
  assert.match(applyChange(empty, { add: [{ id: 'x', question: 'Q', options: Array.from({ length: 10 }, (_, i) => ({ label: `o${i}` })) }] }).error ?? '', /at most 9/);
  assert.match(applyChange(empty, { add: Array.from({ length: 51 }, (_, i) => card(`c${i}`)) }).error ?? '', /At most 50/);
  assert.match(applyChange(empty, { add: [card('a', { after: ['nope'] })] }).error ?? '', /waits for "nope"/);
  // all or nothing: one bad card changes nothing
  assert.ok(applyChange(s, { add: [card('pr-3')], withdraw: [{ id: 'nope', why: 'x' }] }).error);
});

test('a pick for the version the person saw goes through; a changed card or a second person is refused', () => {
  let s = made(['pr-1', 'pr-2']);
  const r = pick(s, { card: 'pr-1', option: 2, rev: 1, note: 'thank them', by: 'janik' }, 1000);
  assert.ok('stack' in r);
  s = r.stack;
  assert.equal(s.cards[0].state, 'decided');
  assert.deepEqual(s.cards[0].decision, { option: 2, label: 'Decline', reply: 'Decline it with a thank-you', note: 'thank them', by: 'janik', at: 1000 });
  const again = pick(s, { card: 'pr-1', option: 0, rev: 1, by: 'tim' }, 1001, (p) => (p === 'janik' ? 'Janik' : p));
  assert.ok('error' in again && again.status === 409 && /by Janik: Decline/.test(again.error));
  // the agent changes pr-2's options: the person's old view is refused
  s = applyChange(s, { update: [{ id: 'pr-2', options: [{ label: 'Build' }, { label: 'Later' }], why: 'master moved' }] }, 2000).stack!;
  assert.equal(s.cards[1].rev, 2);
  const stale = pick(s, { card: 'pr-2', option: 0, rev: 1 });
  assert.ok('error' in stale && stale.status === 409 && /changed/.test(stale.error));
  assert.ok('stack' in pick(s, { card: 'pr-2', option: 0, rev: 2 }));
  assert.ok('error' in pick(s, { card: 'pr-2', option: 7, rev: 2 }));
});

test('a new explain keeps the rev; a new question voids a decision not started yet', () => {
  let s = made(['pr-1']);
  s = applyChange(s, { update: [{ id: 'pr-1', explain: 'Plain words' }] }).stack!;
  assert.equal(s.cards[0].rev, 1);
  assert.equal(s.cards[0].changed, undefined);
  s = (pick(s, { card: 'pr-1', option: 0, rev: 1 }) as { stack: Stack }).stack;
  const r = applyChange(s, { update: [{ id: 'pr-1', question: 'Merge pr-1 now that #2 landed?' }] }, 5000);
  assert.equal(r.stack!.cards[0].state, 'open');
  assert.equal(r.stack!.cards[0].decision, undefined);
  assert.deepEqual(r.stack!.cards[0].changed, { at: 5000 });
  assert.match(r.notes!.join(), /voided/);
});

test('an update with an empty list or text clears that field', () => {
  let s = made(['pr-1']);
  s = applyChange(s, { add: [card('pr-2', { after: ['pr-1'], risks: ['Breaks CI'], explain: 'Plain words', context: 'Rebased on master', items: [{ label: 'a' }, { label: 'b' }] })] }).stack!;
  s = applyChange(s, { update: [{ id: 'pr-2', after: [], risks: [], explain: '', context: '', items: [] }] }).stack!;
  const c = s.cards[1];
  assert.deepEqual([c.after, c.risks, c.explain, c.context, c.items], [undefined, undefined, undefined, undefined, undefined]);
  // a field the update leaves out stays
  s = applyChange(s, { update: [{ id: 'pr-2', risks: ['Slow build'] }] }).stack!;
  s = applyChange(s, { update: [{ id: 'pr-2', explain: 'New words' }] }).stack!;
  assert.deepEqual(s.cards[1].risks, ['Slow build']);
});

test('withdraw, status and back', () => {
  let s = made(['pr-1', 'pr-2', 'pr-3']);
  s = applyChange(s, { withdraw: [{ id: 'pr-3', why: 'covered by #2010' }] }).stack!;
  assert.equal(s.cards[2].state, 'withdrawn');
  const w = pick(s, { card: 'pr-3', option: 0, rev: s.cards[2].rev });
  assert.ok('error' in w && /withdrew/.test(w.error));
  assert.match(applyChange(s, { status: [{ id: 'pr-1', state: 'running' }] }).error ?? '', /not decided/);
  s = (pick(s, { card: 'pr-1', option: 0, rev: 1 }) as { stack: Stack }).stack;
  s = applyChange(s, { status: [{ id: 'pr-1', state: 'running' }] }).stack!;
  assert.equal(s.cards[0].state, 'running');
  assert.match(applyChange(s, { status: [{ id: 'pr-1', state: 'back' }] }).error ?? '', /why/);
  s = applyChange(s, { status: [{ id: 'pr-1', state: 'back', note: 'master moved, rebased, tests green' }] }).stack!;
  assert.equal(s.cards[0].state, 'back');
  assert.equal(s.cards[0].decision, undefined);
  assert.equal(s.cards[0].rev, 2);
  assert.deepEqual(openCards(s).map((c) => c.id), ['pr-1', 'pr-2']);
});

test('order puts the named cards first', () => {
  const s = applyChange(made(['a', 'b', 'c']), { order: ['c', 'a'] }).stack!;
  assert.deepEqual(s.cards.map((c) => c.id), ['c', 'a', 'b']);
  assert.ok(applyChange(s, { order: ['x'] }).error);
});

test('undo: silent before it is sent, reopened after, a question once it runs', () => {
  let s = made(['a']);
  s = (pick(s, { card: 'a', option: 0, rev: 1 }) as { stack: Stack }).stack;
  const u1 = undo(s, 'a');
  assert.ok('kind' in u1 && u1.kind === 'silent' && u1.stack.cards[0].state === 'open' && u1.stack.cards[0].rev === 2);
  s.cards[0].decision!.sent = true;
  const u2 = undo(s, 'a');
  assert.ok('kind' in u2 && u2.kind === 'reopened' && u2.stack.cards[0].state === 'open' && u2.stack.cards[0].rev === 2);
  s.cards[0].state = 'running';
  const u3 = undo(s, 'a');
  assert.ok('kind' in u3 && u3.kind === 'ask' && u3.stack.cards[0].state === 'running');
  assert.ok('error' in undo(made(['b']), 'b'));
  // closed stack and withdrawn cards refuse undo; closed stack has no unsent flush
  const closed = { ...s, closed: 'Closed by Janik' };
  assert.ok('error' in undo(closed, 'a'));
  assert.equal(flushAt(closed), null);
  const w = applyChange(s, { withdraw: [{ id: 'a', why: 'gone' }] }).stack!;
  assert.ok('error' in undo(w, 'a'));
});

test('picks go to the agent after the grace time, bundled, but never later than the bundle limit', () => {
  let s = made(['a', 'b', 'c']);
  assert.equal(flushAt(s), null);
  s = (pick(s, { card: 'a', option: 0, rev: 1 }, 1000) as { stack: Stack }).stack;
  assert.equal(flushAt(s), 1000 + GRACE_MS);
  s = (pick(s, { card: 'b', option: 1, rev: 1 }, 4000) as { stack: Stack }).stack;
  assert.equal(flushAt(s), 4000 + GRACE_MS);
  s = (pick(s, { card: 'c', option: 1, rev: 1 }, 14_000) as { stack: Stack }).stack;
  assert.equal(flushAt(s), 1000 + BUNDLE_MAX_MS);
});

test('the agent reads each decision with its note and what was left out', () => {
  let s = applyChange(empty, { add: [card('ci', { items: [{ label: '#2047' }, { label: '#2037' }] }), card('b')] }).stack!;
  s = (pick(s, { card: 'ci', option: 0, rev: 1, skip: [1, 9], note: 'not 2037' }) as { stack: Stack }).stack;
  assert.deepEqual(s.cards[0].decision?.skip, [1]);
  const t = decisionsText(s, [s.cards[0]], 'Janik');
  assert.match(t, /\[ci\] Merge ci\?\n {2}→ Merge/);
  assert.match(t, /Left out: #2037/);
  assert.match(t, /Janik's note: not 2037/);
  assert.match(t, /1 card still waits for Janik/);
  assert.match(stackSummary(s), /\[ci\] decided → Merge \(not sent yet\)/);
});

test('the chosen option\'s description and reply reach the agent word for word, in the message and when it reads the stack', () => {
  const draft = 'Hey Alex,\ngo ahead and remove it :)';
  const opts = [{ label: 'Send draft', description: draft, reply: 'Send the draft to Alex in the thread' }, { label: 'Skip' }];
  let s = applyChange(empty, { add: [{ id: 'slack-1', question: 'Reply to Alex?', options: opts }, { id: 'slack-2', question: 'Reply to Bob?', options: opts }, { id: 'plain', question: 'Merge?', options: [{ label: 'Merge' }] }] }).stack!;
  s = (pick(s, { card: 'slack-1', option: 0, rev: 1 }) as { stack: Stack }).stack;
  s = (pick(s, { card: 'slack-2', option: 0, rev: 1 }) as { stack: Stack }).stack;
  s = (pick(s, { card: 'plain', option: 0, rev: 1 }) as { stack: Stack }).stack;
  assert.equal(s.cards[0].decision?.description, draft);
  const t = decisionsText(s, s.cards, 'Alice');
  assert.match(t, /\[slack-1\] Reply to Alex\?\n {2}→ Send draft\n {2}Option text: Hey Alex,\n {4}go ahead and remove it :\)\n {2}Reply: Send the draft to Alex in the thread/);
  // An option with only a label adds nothing.
  assert.match(t, /\[plain\] Merge\?\n {2}→ Merge\n\n/);
  // Read back: in full while the agent still has to act on it, one line once it is done.
  const r = applyChange(s, { status: [{ id: 'slack-1', state: 'running' }, { id: 'slack-2', state: 'done', note: 'sent' }] }).stack!;
  const sum = stackSummary(r);
  assert.match(sum, /\[slack-1\] running → Send draft \(not sent yet\) · Reply to Alex\?\n {4}Option text: Hey Alex,\n {6}go ahead and remove it :\)\n {4}Reply: Send the draft to Alex in the thread/);
  assert.match(sum, /\[slack-2\] done → Send draft \(not sent yet\) · sent · Reply to Bob\?\n- \[plain\]/);
  assert.doesNotMatch(sum.split('[slack-2]')[1], /Option text/);
  // A decision stored before the description was kept reads it from the card's option.
  const old = { ...s, cards: s.cards.map((c) => (c.id === 'slack-1' ? { ...c, decision: { option: 0, label: 'Send draft', reply: 'Send the draft to Alex in the thread', at: 1 } } : c)) };
  assert.match(decisionsText(old, [old.cards[0]], 'Alice'), /Option text: Hey Alex,/);
});

test('unfinished: waiting, running and unsent picks keep the task from done', () => {
  let s = made(['a', 'b']);
  assert.equal(unfinished(s).length, 2);
  s = (pick(s, { card: 'a', option: 0, rev: 1 }) as { stack: Stack }).stack;
  s.cards[0].decision!.sent = true;
  s = applyChange(s, { withdraw: [{ id: 'b', why: 'gone' }] }).stack!;
  assert.equal(unfinished(s).length, 0);
  assert.equal(unfinished({ ...made(['x']), closed: 'Archived' }).length, 0);
});

test('a card text cut at its limit never ends in half an emoji (the iPhone cannot read a lone surrogate)', () => {
  const label = `${'a'.repeat(59)}🚀 now`;
  const r = applyChange(empty, { add: [card('e', { question: `${'q'.repeat(399)}🚀?`, options: [{ label }, { label: 'Later' }] })] });
  assert.ok(r.stack, r.error);
  const c = r.stack.cards[0];
  assert.equal(c.options[0].label, 'a'.repeat(59));
  assert.equal(c.question, 'q'.repeat(399));
});

test('skip decides a card without an option; instructions alone are the answer; undo opens it again', () => {
  let s = made(['a', 'b']);
  const r = pick(s, { card: 'a', option: SKIP, rev: 1 }, 1000);
  assert.ok('stack' in r);
  assert.equal(r.card.state, 'decided');
  assert.equal(r.card.decision?.label, 'Skipped');
  assert.match(decisionsText(r.stack, [r.card], 'Tim'), /Skipped: the person wants nothing done/);
  s = r.stack;
  const n = pick(s, { card: 'b', option: SKIP, rev: 1, note: 'Open a new task for this' }, 1000);
  assert.ok('stack' in n);
  assert.equal(n.card.decision?.label, 'Instructions only');
  assert.match(decisionsText(n.stack, [n.card], 'Tim'), /follow the note[\s\S]*Open a new task for this/);
  const u = undo(n.stack, 'a');
  assert.ok('stack' in u);
  assert.equal(u.stack.cards[0].state, 'open');
  assert.ok('error' in pick(s, { card: 'b', option: -2, rev: 1 }));
});

test('a pick note and an open question in the summary keep whole characters at their limits', () => {
  const s = made(['pr-1']);
  const note = `${'n'.repeat(1999)}\u{1F600}tail`;
  const r = pick(s, { card: 'pr-1', option: 0, rev: 1, note }, 1000);
  assert.ok('stack' in r);
  assert.equal(r.card.decision?.note, 'n'.repeat(1999));
  const q = `${'q'.repeat(119)}\u{1F600}tail`;
  const withQa = { ...r.stack, cards: [{ ...r.card, qa: [{ id: 'q1', q, at: 1 }] } as never] };
  const summary = stackSummary(withQa);
  assert.ok(summary.includes(`open question "q1": ${'q'.repeat(119)} (answer with card_answer)`), summary);
});
