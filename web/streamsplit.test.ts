import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitStreamed } from './streamsplit.ts';

const parts = (t: string) => {
  const s = splitStreamed(t);
  assert.equal(s.done + s.tail, t);
  return s;
};

test('splitStreamed: nothing finished while the first paragraph is written', () => {
  assert.deepEqual(parts('Hello wor'), { done: '', tail: 'Hello wor' });
  assert.deepEqual(parts(''), { done: '', tail: '' });
});

test('splitStreamed: a blank line ends the paragraphs before it', () => {
  assert.deepEqual(parts('One.\n\nTwo is be'), { done: 'One.\n\n', tail: 'Two is be' });
  assert.deepEqual(parts('One.\n\nTwo.\n\nThr'), { done: 'One.\n\nTwo.\n\n', tail: 'Thr' });
  assert.deepEqual(parts('One.\n\n'), { done: 'One.\n\n', tail: '' });
});

test('splitStreamed: never inside an open code fence', () => {
  const t = 'Intro.\n\n```bash\necho a\n\necho b';
  assert.deepEqual(parts(t), { done: 'Intro.\n\n', tail: '```bash\necho a\n\necho b' });
  const closed = 'Intro.\n\n```\na\n\nb\n```\n\nAfter';
  assert.deepEqual(parts(closed), { done: 'Intro.\n\n```\na\n\nb\n```\n\n', tail: 'After' });
  const tilde = '~~~\na\n\n```\nb\n\nc';
  assert.deepEqual(parts(tilde), { done: '', tail: tilde });
});

test('splitStreamed: a shorter fence does not close a longer one', () => {
  const t = '````md\n```\n\nx';
  assert.deepEqual(parts(t), { done: '', tail: t });
});

test('splitStreamed: leading and repeated blank lines', () => {
  assert.deepEqual(parts('\n\nA'), { done: '', tail: '\n\nA' });
  assert.deepEqual(parts('A\n\n\n\nB'), { done: 'A\n\n', tail: '\n\nB' });
});

test('splitStreamed: handles code fences indented inside nested lists', () => {
  const open = 'A\n\n    ```\n    code\n\n    more';
  assert.deepEqual(parts(open), { done: 'A\n\n', tail: '    ```\n    code\n\n    more' });
  const closed = 'A\n\n    ```\n    code\n\n    more\n    ```\n\nAfter';
  assert.deepEqual(parts(closed), { done: 'A\n\n    ```\n    code\n\n    more\n    ```\n\n', tail: 'After' });
  const tabbed = 'A\n\n\t~~~\n\tline1\n\n\tline2';
  assert.deepEqual(parts(tabbed), { done: 'A\n\n', tail: '\t~~~\n\tline1\n\n\tline2' });
});

test('splitStreamed: inline backtick spans starting a line do not open a fence', () => {
  assert.deepEqual(parts('```code```\n\nAfter'), { done: '```code```\n\n', tail: 'After' });
  assert.deepEqual(parts('```a``` and more\n\nAfter'), { done: '```a``` and more\n\n', tail: 'After' });
});
