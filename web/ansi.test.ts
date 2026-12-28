import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripAnsi } from './ansi.ts';

test('stripAnsi: colours, cursor codes, titles, links and two-character codes go; text and line ends stay', () => {
  assert.equal(stripAnsi('\x1b[1;31mred\x1b[0m plain'), 'red plain');
  assert.equal(stripAnsi('\x1b[?25l\x1b[2K\x1b[<u\x1b[>1;2mkeys'), 'keys');
  assert.equal(stripAnsi('\x1b]0;title\x07a\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\'), 'alink');
  assert.equal(stripAnsi('\x1b(Bsgr0\x1b=\x1b>\x1b7\x1b8\x1bM\x1bD done'), 'sgr0 done');
  assert.equal(stripAnsi('one\r\ntwo\r'), 'one\r\ntwo\r');
});

test('stripAnsi with links: a hyperlink keeps its target as text', () => {
  assert.equal(stripAnsi('a\x1b]8;;https://example.com/x?y=1\x07Sign in\x1b]8;;\x07 b', { links: true }), 'a https://example.com/x?y=1 Sign in b');
  assert.equal(stripAnsi('\x1b]8;id=1;https://example.com\x1b\\go\x1b]8;;\x1b\\', { links: true }), ' https://example.com go');
});
