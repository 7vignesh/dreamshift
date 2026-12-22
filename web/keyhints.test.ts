import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HINTS, LIMITS, OFF_KEY, isHintId, onKey, onMouse, readState } from './keyhints.ts';

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};
const key = (k: string, more: Partial<{ code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
  key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...more,
});

test('first mouse use shows the hint, a second one right after does not', () => {
  const s = mem();
  assert.equal(onMouse(s, 'archive', 1000), true);
  assert.equal(onMouse(s, 'archive', 2000), false);
  assert.equal(onMouse(s, 'later', 3000), false, 'one hint at most every few minutes');
  assert.equal(onMouse(s, 'later', 1000 + LIMITS.gap), true);
});

test('the same hint at most once a day and five times in all', () => {
  const s = mem();
  let t = 0;
  const shown = [];
  for (let i = 0; i < 8; i++) {
    shown.push(onMouse(s, 'archive', t));
    t += LIMITS.same;
  }
  assert.deepEqual(shown, [true, true, true, true, true, false, false, false]);
  assert.equal(onMouse(s, 'archive', t + LIMITS.same / 2), false);
});

test('a learned key is never hinted again', () => {
  const s = mem();
  for (let i = 0; i < LIMITS.learned; i++) onKey(s, key('e'));
  assert.equal(onMouse(s, 'archive', 0), false);
  assert.equal(onMouse(s, 'later', 0), true);
  assert.equal(readState(s).per.archive?.used, LIMITS.learned);
});

test('keys with a modifier do not count for a plain-key hint', () => {
  const s = mem();
  onKey(s, key('e', { metaKey: true }));
  const st = readState(s);
  assert.equal(st.per.archive, undefined);
});

test('a shifted letter is another action, not the hint key', () => {
  const s = mem();
  for (let i = 0; i < LIMITS.learned; i++) {
    onKey(s, key('A', { shiftKey: true }));
    onKey(s, key('E', { shiftKey: true }));
    onKey(s, key('X', { shiftKey: true }));
  }
  const st = readState(s);
  assert.equal(st.per.quote, undefined);
  assert.equal(st.per.archive, undefined);
  assert.equal(st.per.stop, undefined);
  assert.equal(onMouse(s, 'quote', 0), true);
});

test('a shifted arrow or a modified ? is another action, not the hint key', () => {
  const s = mem();
  for (let i = 0; i < LIMITS.learned; i++) {
    onKey(s, key('ArrowRight', { shiftKey: true }));
    onKey(s, key('?', { metaKey: true }));
  }
  const st = readState(s);
  assert.equal(st.per.next, undefined);
  assert.equal(st.per.help, undefined);
  assert.equal(onMouse(s, 'next', 0), true);
});

test('off on this device: no hints', () => {
  const s = mem();
  s.setItem(OFF_KEY, '0');
  assert.equal(onMouse(s, 'archive', 0), false);
});

test('broken storage never throws', () => {
  const bad = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  assert.equal(onMouse(bad, 'archive', 0), false);
  onKey(bad, key('e'));
  assert.equal(isHintId('archive'), true);
  assert.equal(isHintId('toString'), false);
});

// The pill only shows for buttons that carry `data-hint`: every hint has at least one button, and the ones that are
// easy to lose (both Stop buttons, Archive in the header, the card and the chat) keep theirs.
test('every hint has its buttons in the UI', async () => {
  const fs = await import('node:fs');
  const read = (f: string) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
  const all = ['App.tsx', 'SideChrome.tsx', 'AccountRow.tsx', 'Chat.tsx', 'Dock.tsx', 'Toast.tsx', 'Voice.tsx'].map(read).join('\n');
  const used = [...all.matchAll(/data-hint=(?:"(\w+)"|\{[^}]*"(\w+)"[^}]*\})/g)].map((m) => m[1] ?? m[2]);
  for (const id of Object.keys(HINTS)) assert.ok(used.includes(id), `no button with data-hint="${id}"`);
  for (const id of used) assert.ok(isHintId(id), `unknown data-hint "${id}"`);
  const count = (src: string, id: string) => src.split(`data-hint="${id}"`).length - 1;
  assert.ok(count(read('Chat.tsx'), 'stop') >= 2, 'both Stop buttons: the working line and the reply box');
  assert.match(read('Chat.tsx'), /data-hint=\{task\.status === "archived" \? undefined : "archive"\}/, 'Archive in the header');
  assert.ok(count(read('Chat.tsx'), 'archive') >= 1 && count(read('Dock.tsx'), 'archive') >= 1, 'Archive in the chat and the card');
});

test('first-time hints: once each, never after the key was used', async () => {
  const { onFirst } = await import('./keyhints.ts');
  const m = new Map<string, string>();
  const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  assert.equal(onFirst(s, 'option', 1), true);
  assert.equal(onFirst(s, 'option', 2), false);
  onKey(s, { key: 'e', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
  assert.equal(onFirst(s, 'archive', 3), false);
  m.set('keyHints', '0');
  assert.equal(onFirst({ getItem: (k: string) => (k === 'keyHints' ? '0' : null), setItem: () => {} }, 'archive', 4), false);
});
