import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from './imagerefs.ts';
import { clip, clipEnd, dropSpot, fileLine, goneRefs, parseFileLine, plainRefs, promptFirstLine, snapSelection, stripRefs } from './imagerefs.ts';

// The reply box writes labels with a no-break space (imageRef); the cases below read them with a plain one.
const norm = <T>(v: T): T =>
  (typeof v === 'string' ? v.replaceAll('\u00A0', ' ') : Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)])) : v) as T;
const insertRef = (...a: Parameters<typeof R.insertRef>) => norm(R.insertRef(...a));
const dropRef = (...a: Parameters<typeof R.dropRef>) => norm(R.dropRef(...a));
const moveRef = (...a: Parameters<typeof R.moveRef>) => norm(R.moveRef(...a));
const refParts = (t: string) => R.refParts(t).map((p) => (typeof p === 'string' ? p : { n: p.n }));

test('insertRef puts the label at the cursor with spaces around it', () => {
  assert.deepEqual(insertRef('', 0, 1), { text: '[image #1] ', caret: 11 });
  assert.deepEqual(insertRef('see', 3, 2), { text: 'see [image #2] ', caret: 15 });
  assert.deepEqual(insertRef('see  here', 4, 1), { text: 'see [image #1] here', caret: 14 });
  assert.equal(insertRef('ab', 99, 1).text, 'ab [image #1] ');
});

test('dropRef removes the label and moves later ones down', () => {
  assert.equal(dropRef('a [image #1] b [image #2] c [image #3] d', 2), 'a [image #1] b c [image #2] d');
  assert.equal(dropRef('[image #1] only', 1), 'only');
  assert.equal(dropRef('no labels', 1), 'no labels');
});

test('fileLine and parseFileLine round-trip, plain lines stay plain', () => {
  assert.equal(fileLine('/u/x.png', 2), '- /u/x.png (image #2)');
  assert.equal(fileLine('/u/x.pdf'), '- /u/x.pdf');
  assert.deepEqual(parseFileLine('- /u/x.png (image #2)'), { path: '/u/x.png', n: 2 });
  assert.deepEqual(parseFileLine('- /u/x.pdf'), { path: '/u/x.pdf' });
  assert.deepEqual(parseFileLine('  - /u/my file (1).png  '), { path: '/u/my file (1).png' });
});

test('a fork puts the message into the new chat\'s reply box: text as draft, files as tiles', () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = { setItem: (k: string, v: string) => store.set(k, v) };
  R.keepMessage('f', `Build it like [image #1]\n\n${R.ATTACHED}\n${fileLine('/up/plan.png', 1)}\n${fileLine('/up/notes.pdf')}`);
  assert.equal(store.get('draft:f'), 'Build it like [image\u00A0#1]');
  assert.deepEqual(JSON.parse(store.get('files:f')!).map((f: { image: boolean; upload: { path: string } }) => [f.upload.path, f.image]), [['/up/plan.png', true], ['/up/notes.pdf', false]]);
});

test('a queued message matches the typed text though uploads added picked elements and files after Send', () => {
  const typed = 'Make it blue [image #1]';
  const withFiles = `${typed}\n\n${R.ATTACHED}\n${fileLine('/up/blue.png', 1)}`;
  assert.equal(R.sentQueuedText(withFiles, typed), true);
  assert.equal(R.sentQueuedText(withFiles, 'Make it green [image #1]'), false);
  const withPicks = `${typed}\n\nElements picked in the local browser (each one's screenshot is the image named):\n- [image #1]: button\n\n${R.ATTACHED}\n${fileLine('/up/blue.png', 1)}`;
  assert.equal(R.sentQueuedText(withPicks, typed), true);
});

test('Undo of a sent message puts its text into the box and its files back as tiles', () => {
  const store = new Map<string, string>([['draft:u', 'typed since']]);
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
  R.takeBackSent('u', `what color is this? [image #1]\n\n${R.ATTACHED}\n${fileLine('/up/red.png', 1)}`);
  assert.equal(store.get('draft:u'), 'what color is this? [image\u00A0#1]\n\ntyped since');
  assert.deepEqual(JSON.parse(store.get('files:u')!).map((f: { upload: { path: string } }) => f.upload.path), ['/up/red.png']);
});

test('refParts splits text around labels', () => {
  assert.deepEqual(refParts('see [image #1] and [image #12].'), ['see ', { n: 1 }, ' and ', { n: 12 }, '.']);
  assert.deepEqual(refParts('plain'), ['plain']);
});

test('refNextTo finds the whole label next to the cursor, else leaves the key alone', () => {
  assert.deepEqual(R.refNextTo('see [image #1] x', 14, true), [4, 14]);
  assert.deepEqual(R.refNextTo('see [image\u00A0#12]', 4, false), [4, 15]);
  assert.equal(R.refNextTo('see [image #1] x', 15, true), null);
  assert.equal(R.refNextTo('see [image #1] x', 14, false), null);
  assert.equal(R.refNextTo('plain', 5, true), null);
});

test('dropSpot lands on a word edge, never inside a word or a label', () => {
  const t = 'see this [image #1] here';
  assert.equal(dropSpot(t, 0), 0);
  assert.equal(dropSpot(t, t.length), t.length);
  assert.equal(dropSpot(t, 99), t.length);
  assert.equal(dropSpot(t, -5), 0);
  assert.equal(dropSpot(t, 3), 3); // right after "see"
  assert.equal(dropSpot(t, 4), 4); // start of "this"
  assert.equal(dropSpot(t, 5), 4); // "t|his": the nearer edge is before it
  assert.equal(dropSpot(t, 7), 8); // "thi|s": after it
  assert.equal(dropSpot(t, 11), 9); // inside the label: its start
  assert.equal(dropSpot(t, 17), 19); // inside the label: its end
  assert.equal(dropSpot('a\nbc', 3), 2); // a line break is an edge too
  // The nearer word edge can itself lie inside a label (the label's own space ended the scan): step out of it.
  assert.equal(dropSpot('x[image #1]yyyy', 11), 11);
});

test('moveRef moves a label to another place and keeps the spaces tidy', () => {
  const t = 'Look at [image #1] and fix the button';
  // To the end.
  assert.deepEqual(moveRef(t, 8, t.length), { text: 'Look at and fix the button [image #1] ', caret: 38 });
  // To the start.
  assert.deepEqual(moveRef(t, 8, 0), { text: '[image #1] Look at and fix the button', caret: 11 });
  // Into the middle of a word: it lands on the nearer word edge.
  assert.equal(moveRef(t, 8, t.indexOf('button') + 2)?.text, 'Look at and fix the [image #1] button');
  // After a word in the middle.
  assert.equal(moveRef(t, 8, t.indexOf(' the'))?.text, 'Look at and fix [image #1] the button');
  // Before it in the text.
  assert.equal(moveRef(t, 8, 4)?.text, 'Look [image #1] at and fix the button');
  // Into a word that runs between two labels: it never lands inside one of them.
  assert.equal(moveRef('wordé[image #2]éé[image #1]😀\n', 17, 16)?.text, 'wordé[image #2] [image #1] éé😀\n');
});

test('moveRef: no change for a drop onto itself or right next to it, or without a label', () => {
  const t = 'Look at [image #1] and fix';
  assert.equal(moveRef(t, 8, 8), null);
  assert.equal(moveRef(t, 8, 12), null);
  assert.equal(moveRef(t, 8, 18), null);
  assert.equal(moveRef(t, 8, 19), null); // after the space that follows it
  assert.equal(moveRef(t, 8, 7), null); // before the space in front of it
  assert.equal(moveRef(t, 0, 20), null); // no label at 0
  assert.equal(moveRef('[image #1]', 0, 10), null);
  assert.equal(moveRef('[image #1]', 0, 0), null);
});

test('moveRef with several labels, line breaks and a label at the very end', () => {
  const t = '[image #1] first\nsecond [image #2]';
  // #2 to the start, before #1 (lands on the edge of #1, not inside it).
  assert.equal(moveRef(t, 24, 3)?.text, '[image #2] [image #1] first\nsecond');
  // #1 to after #2 at the end.
  assert.equal(moveRef(t, 0, t.length)?.text, 'first\nsecond [image #2] [image #1] ');
  // #1 onto the line break: after "first", before the newline.
  assert.equal(moveRef(t, 0, 16)?.text, 'first [image #1] \nsecond [image #2]');
  // Moving keeps the numbers: the label of a moved image does not change.
  assert.match(moveRef(t, 0, t.length)!.text, /\[image #2\] \[image #1\]/);
});

test('goneRefs: the labels deleted from the text, highest first', () => {
  assert.deepEqual(goneRefs('a [image #1] b [image #2] c', 'a  b  c'), [2, 1]);
  assert.deepEqual(goneRefs('[image #1] [image #2]', '[image #2]'), [1]);
  assert.deepEqual(goneRefs('[image #1] [image #2]', 'x [image #2] [image #1]'), []);
  assert.deepEqual(goneRefs('', '[image #1]'), []);
});

test('snapSelection: the cursor jumps over a label as one unit', () => {
  const t = 'ab [image #1] cd'; // label 3..13
  assert.deepEqual(snapSelection(t, 5, 5, false, 4), { start: 13, end: 13 });
  assert.deepEqual(snapSelection(t, 12, 12, false, 13), { start: 3, end: 3 }); // ArrowLeft from after the chip
  assert.deepEqual(snapSelection(t, 4, 4, false, 3), { start: 13, end: 13 }); // ArrowRight from before it
  assert.deepEqual(snapSelection(t, 11, 11, false, null), { start: 13, end: 13 }); // click: nearer edge
  assert.deepEqual(snapSelection(t, 4, 4, false, null), { start: 3, end: 3 });
  assert.equal(snapSelection(t, 3, 3, false, 2), null); // at an edge: nothing changes
  assert.equal(snapSelection(t, 13, 13, false, 14), null);
  assert.equal(snapSelection(t, 1, 1, false, 2), null);
});

test('snapSelection: selections take the whole label', () => {
  const t = 'ab [image #1] cd [image #2]'; // labels 3..13, 17..27
  assert.deepEqual(snapSelection(t, 12, 16, true, 13), { start: 3, end: 16 }); // Shift+ArrowLeft into the chip
  assert.deepEqual(snapSelection(t, 0, 4, false, 3), { start: 0, end: 13 }); // Shift+ArrowRight into it
  assert.deepEqual(snapSelection(t, 0, 12, false, 13), { start: 0, end: 3 }); // Shift+ArrowLeft shrinking back over it
  assert.deepEqual(snapSelection(t, 5, 20, false, null), { start: 3, end: 27 }); // a mouse drag grows over both
  assert.equal(snapSelection(t, 0, t.length, false, null), null); // select all
  assert.equal(snapSelection('[image #1][image #2]', 10, 10, false, 0), null); // between two chips: an edge, stays
});

test('labels in the box never wrap: a no-break space there, a plain one when sent', () => {
  const { text } = R.insertRef('see', 3, 2);
  assert.equal(text, 'see [image\u00A0#2] ');
  assert.equal(plainRefs(text), 'see [image #2] ');
  // Both spellings are labels, and the chip covers the label exactly as written.
  assert.deepEqual(R.refParts('a [image #1] b [image\u00A0#2]'), ['a ', { n: 1, raw: '[image #1]' }, ' b ', { n: 2, raw: '[image\u00A0#2]' }]);
  assert.equal(R.dropRef('a [image #1] b [image\u00A0#2]', 1), 'a b [image\u00A0#1]');
  assert.deepEqual(R.refNextTo('x [image\u00A0#3]', 12, true), [2, 12]);
});

test('promptFirstLine strips [image #n] chips and skips image-only lines', () => {
  assert.equal(promptFirstLine('[image #1] [image #2] Fix the bug'), 'Fix the bug');
  assert.equal(promptFirstLine('[image\u00A0#1]\n\nFix the bug'), 'Fix the bug');
  assert.equal(promptFirstLine('Check [image #1] here'), 'Check here');
  assert.equal(promptFirstLine('[image #1]'), '');
});

test('clip never cuts an emoji in half', () => {
  assert.equal(clip('ab\u{1F600}c', 3), 'ab');
  assert.equal(clip('ab\u{1F600}c', 4), 'ab\u{1F600}');
});

test('stripRefs takes the image labels out of a text and tidies it', () => {
  assert.equal(stripRefs('The gap in [image #1] is too wide.'), 'The gap in is too wide.');
  assert.equal(stripRefs('Look here:\n[image #2]\nMake it like this [image #3].'), 'Look here:\nMake it like this.');
  assert.equal(stripRefs('[image #1] [image #2]'), '');
  assert.equal(stripRefs('No images here.'), 'No images here.');
});

test('clipEnd keeps whole emojis at the cut', () => {
  const out = `${'x'.repeat(10)}🚀${'y'.repeat(1499)}`;
  assert.equal(clipEnd(out, 1500), 'y'.repeat(1499));
  assert.equal(clipEnd(`x🚀${'y'.repeat(1498)}`, 1500), `🚀${'y'.repeat(1498)}`);
  assert.equal(clipEnd('done 🚀', 1500), 'done 🚀');
  assert.equal(clipEnd('', 1500), '');
});
