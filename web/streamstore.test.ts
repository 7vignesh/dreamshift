import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until } from '../server/testuntil.ts';
import { appendStream, replaceStreams, streamOf, subscribe } from './streamstore.ts';

// The service's `streams` message when the window connects (issue #6237): the text every chat's agent writes right now.
test('a snapshot replaces the old text, clears chats it does not name, and tells only the chats that changed', async () => {
  appendStream('a', 'before the drop');
  appendStream('b', 'a finished answer whose delta-clear was missed');
  appendStream('c', 'same');
  // Those appends tell their chats once a frame later: listen only after that.
  let settled = false;
  const stop = subscribe('c', () => (settled = true));
  await until('the appends are told', () => settled, 1000);
  stop();
  const heard: string[] = [];
  for (const id of ['a', 'b', 'c', 'd']) subscribe(id, () => heard.push(id));
  replaceStreams({ a: 'everything so far', c: 'same', d: 'new' });
  assert.deepEqual(['a', 'b', 'c', 'd'].map(streamOf), ['everything so far', '', 'same', 'new']);
  await until('the chats hear of it', () => heard.length >= 3, 1000);
  assert.deepEqual(heard.sort(), ['a', 'b', 'd'], 'c did not change');
});
