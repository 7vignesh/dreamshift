import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foundInArchive, taskMatches } from './tasksearch.ts';

test('the search box finds a task by every word in any order, as the archive search does', () => {
  const t = { title: 'Fix the deploy script', cwd: '/home/ana/shop', prompt: 'The deploy script fails on main' };
  for (const q of ['deploy script', 'fix deploy', 'deploy fix', 'script main', 'shop deploy', '  FIX   Deploy ']) assert.ok(taskMatches(t, q), q);
  assert.ok(taskMatches({ title: 'İstanbul trip', cwd: '', prompt: 'book hotel' }, 'hotel istanbul'));
  assert.ok(taskMatches(t, 'shop “deploy script”'));
  assert.equal(taskMatches(t, 'shop “script deploy”'), false);
  assert.equal(taskMatches(t, 'deploy staging'), false, 'every word must be there');
});

test('the title a row shows, pasted into the search, finds its chat (#6395)', () => {
  // A Bot's row shows the Bot's name, not the title of its latest wake-up.
  const bot = { title: 'Wake-up 14: check the inbox', cwd: '/home/ana', prompt: 'check', bot: { name: 'Morning digest' } };
  assert.ok(taskMatches(bot, 'Morning digest'));
  assert.ok(taskMatches(bot, 'check the inbox'), 'the stored title still counts');
  // A title Dreamshift wrote itself shows translated (serverText): the row's text is passed as `shown`.
  const setup = { title: 'Set up Dreamshift', cwd: '', prompt: '' };
  assert.ok(taskMatches(setup, 'Dreamshift einrichten', 'Dreamshift einrichten'));
  assert.equal(taskMatches(setup, 'Dreamshift einrichten'), false, 'without the shown title it is not there');
});

test('an archived task shows for the search the service found it for, and only for that one', () => {
  const found = { q: 'zebra', ids: new Set(['a1']) };
  assert.equal(foundInArchive({ id: 'a1', status: 'archived' }, 'zebra ', found), true);
  assert.equal(foundInArchive({ id: 'a1', status: 'archived' }, 'payment', found), false);
  assert.equal(foundInArchive({ id: 'a1', status: 'input' }, 'zebra', found), false);
});
