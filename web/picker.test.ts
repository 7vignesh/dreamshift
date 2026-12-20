import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { PICKED_HEAD, pickBlock, pickLines, pickName, pickScript, sourceOf, splitPicks, type Picked } from './picker.ts';
import { excerptOf } from './quote.ts';

/** Whether the text holds half an emoji: an unpaired surrogate (not text, and strict APIs refuse it). */
const halfEmoji = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

const pick = (over: Partial<Picked> = {}): Picked => ({
  url: 'https://box.example.com:8443/versions.html',
  title: 'Hire a Bot: 4 versions',
  tag: 'a',
  classes: ['btn', 'primary'],
  selector: 'section.v-b > a.btn.primary',
  path: 'main > section.v-b > a.btn.primary',
  text: 'Open B live',
  html: '<a class="btn primary" href="/b">Open B live</a>',
  rect: { x: 1487, y: 668, width: 143, height: 44 },
  visible: { x: 1487, y: 668, width: 143, height: 44 },
  viewport: { width: 1100, height: 900 },
  dpr: 2,
  styles: { display: 'inline-flex', padding: '10px 18px', color: 'rgb(255, 255, 255)' },
  ...over,
});

test('one element: its image, the tag with text, page, selector, box, styles, html', () => {
  const lines = pickLines(pick(), 2);
  assert.equal(lines[0], '- [image #2]: <a class="btn primary"> "Open B live"');
  assert.equal(lines[1], '  page: Hire a Bot: 4 versions · https://box.example.com:8443/versions.html');
  assert.equal(lines[2], '  selector: section.v-b > a.btn.primary');
  assert.ok(lines.includes('  box: 143×44 px at 1487,668 in a 1100×900 viewport @2x'));
  assert.ok(lines.includes('  styles: display: inline-flex; padding: 10px 18px; color: rgb(255, 255, 255)'));
  assert.equal(lines[lines.length - 1], '  html: <a class="btn primary" href="/b">Open B live</a>');
});

test('the component and where it is written, when the page says it', () => {
  const c = { framework: 'react' as const, chain: ['VersionCard', 'HirePage'], file: 'web/Bots.tsx', line: 120, column: 7 };
  assert.equal(sourceOf(c), 'web/Bots.tsx:120:7');
  assert.equal(sourceOf({ framework: 'vue', chain: ['X'] }), '');
  const lines = pickLines(pick({ component: c }), 1);
  assert.ok(lines.includes('  react: <VersionCard> in <HirePage> · written at web/Bots.tsx:120:7'));
});

test('no screenshot: "element" instead of an image; out of view and frames say so', () => {
  const lines = pickLines(pick({ visible: null, frame: 'https://other.example/x' }), 0);
  assert.match(lines[0], /^- element: <a /);
  assert.ok(lines.some((l) => l.includes('(out of view)')));
  assert.ok(lines.some((l) => l.includes('inside a frame of another site (https://other.example/x)')));
});

test('no text: the label (aria-label, alt, title) names it', () => {
  const lines = pickLines(pick({ text: '', label: 'Close dialog', tag: 'button', classes: [] }), 1);
  assert.equal(lines[0], '- [image #1]: <button> "Close dialog"');
});

test('a long text and HTML are cut on one line', () => {
  const lines = pickLines(pick({ text: 'word '.repeat(100), html: `<div>${'x'.repeat(3000)}</div>` }), 1);
  assert.ok(lines[0].length < 200);
  assert.ok(lines[lines.length - 1].length < 1600);
  assert.ok(lines.every((l) => !l.slice(1).includes('\n')));
  // Never half an emoji at the cut (a lone surrogate is not text): the text cut lands right after a first half.
  const cut = pickLines(pick({ text: `${'a'.repeat(79)}😀b`, html: `<div>${'x'.repeat(1494)}😀</div>` }), 1);
  assert.ok(cut.every((l) => !halfEmoji(l)), cut.join('\n'));
});

test('the block reads back: the text stays the person\'s, each element a row', () => {
  const block = pickBlock([
    { pick: pick(), n: 1 },
    { pick: pick({ text: 'Back', selector: 'nav > a', component: { framework: 'react', chain: ['Nav'], file: 'src/Nav.tsx', line: 9 } }), n: 2 },
  ]);
  assert.ok(block.startsWith(PICKED_HEAD));
  const text = `Make [image #1] like [image #2]\n\n${block}\n\nAttached files (open them with the Read tool):\n- /tmp/a.png (image #1)\n- /tmp/b.png (image #2)`;
  const { body, picks } = splitPicks(text);
  assert.equal(body, 'Make [image #1] like [image #2]\n\nAttached files (open them with the Read tool):\n- /tmp/a.png (image #1)\n- /tmp/b.png (image #2)');
  assert.equal(picks.length, 2);
  assert.deepEqual(picks[0], { n: 1, what: '<a class="btn primary"> "Open B live"', source: '', selector: 'section.v-b > a.btn.primary', url: 'https://box.example.com:8443/versions.html' });
  assert.equal(picks[1].source, 'src/Nav.tsx:9');
  assert.equal(picks[1].selector, 'nav > a');
});

test('only elements, no text: the message is the block alone', () => {
  const text = pickBlock([{ pick: pick(), n: 1 }]);
  const { body, picks } = splitPicks(text);
  assert.equal(body, '');
  assert.equal(picks.length, 1);
});

test('a message without a block is left alone; an empty list makes no block', () => {
  assert.deepEqual(splitPicks('just text'), { body: 'just text', picks: [] });
  assert.equal(pickBlock([]), '');
});

test('a quote of a message never carries its block', () => {
  const text = `Bigger please\n\n${pickBlock([{ pick: pick(), n: 1 }])}`;
  assert.equal(excerptOf(text), 'Bigger please');
});

test('the page script is one expression that calls the function with its options', () => {
  const s = pickScript({ stop: true });
  assert.ok(s.startsWith('(function pickInPage(') || s.startsWith('(function'));
  assert.ok(s.endsWith('({"stop":true})'));
  // Self-contained: it parses on its own.
  assert.doesNotThrow(() => new Function(`return ${s.replace(/\(\{"stop":true\}\)$/, '')}`));
});

// The same cases the phone apps read back (ios/DreamshiftTests/PicksTests.swift): change them together.
test('the shared cases of web/picker.cases.json', () => {
  const { cases } = JSON.parse(fs.readFileSync(new URL('./picker.cases.json', import.meta.url), 'utf8')) as {
    cases: Array<{ name: string; text: string; body: string; picks: ReturnType<typeof splitPicks>['picks'] }>;
  };
  assert.ok(cases.length >= 5);
  for (const c of cases) assert.deepEqual(splitPicks(c.text), { body: c.body, picks: c.picks }, c.name);
});

test('pickName: the last step of the selector, short', () => {
  assert.equal(pickName('div.card'), 'div.card');
  assert.equal(pickName('main > section:nth-child(2) > button.btn.primary'), 'button.btn.primary');
  assert.equal(pickName('ul > li:nth-of-type(3)'), 'li');
  assert.equal(pickName('div.a-very-long-class-name-that-goes-on-and-on'), 'div.a-very-long-class-name-…');
  assert.equal(pickName(''), '');
  // Not half an emoji either.
  assert.ok(!halfEmoji(pickName(`div.${'😀'.repeat(20)}`)));
});

test('a marked area says so in the block, after the selector', () => {
  const p = pick({ area: { x: 10, y: 20, width: 300, height: 120 } });
  const lines = pickLines(p, 1);
  const i = lines.findIndex((l) => l.startsWith('  area: '));
  assert.ok(i > lines.findIndex((l) => l.startsWith('  selector: ')));
  assert.match(lines[i], /marked 300×120 px at 10,20/);
});

test('a comment on an element without a screenshot stays with it in the block', () => {
  const lines = pickLines(pick({ comment: 'Make it   bigger' }), 0);
  assert.ok(lines.includes('  comment: Make it bigger'));
});
