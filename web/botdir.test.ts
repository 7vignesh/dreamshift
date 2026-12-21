import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chosenLine, slugOf } from './botdir.ts';

test('chosenLine omits settings when none were chosen', () => {
  assert.equal(chosenLine(), '');
  assert.equal(chosenLine({}), '');
});

test('chosenLine ignores whitespace-only names, companies and teams', () => {
  assert.equal(chosenLine({ name: '  ', company: ' \t ', unit: '\n' }), '');
});

test('chosenLine preserves level zero and explains its meaning', () => {
  assert.equal(chosenLine({ level: 0 }), 'I already set: level 0 (observe only). Use these exactly; draft only the rest.');
});

test('chosenLine preserves a zero monthly budget', () => {
  assert.equal(chosenLine({ budget: 0 }), 'I already set: $0 a month for company spend. Use these exactly; draft only the rest.');
});

test('chosenLine preserves the other supported trust levels', () => {
  assert.equal(chosenLine({ level: 1 }), 'I already set: level 1 (draft & ask). Use these exactly; draft only the rest.');
  assert.equal(chosenLine({ level: 2 }), 'I already set: level 2 (act safely). Use these exactly; draft only the rest.');
  assert.equal(chosenLine({ level: 3 }), 'I already set: level 3 (full autonomy). Use these exactly; draft only the rest.');
});

test('chosenLine trims text and joins chosen settings in a stable order', () => {
  assert.equal(
    chosenLine({ unit: ' Support ', budget: 0, level: 1, name: ' Inbox Bot ', face: '📬', wake: 'daily', company: ' Acme ' }),
    'I already set: name "Inbox Bot", face 📬, wakes up daily, level 1 (draft & ask), $0 a month for company spend, company "Acme", team "Support". Use these exactly; draft only the rest.',
  );
});

test('slugOf spells Latin letters NFKD does not split, matching folderpick', () => {
  assert.equal(slugOf('Müller Bot'), 'muller-bot');
  assert.equal(slugOf('Straße'), 'strasse');
  assert.equal(slugOf('Søren'), 'soren');
  assert.equal(slugOf('Łukasz'), 'lukasz');
  assert.equal(slugOf('Akıncı'), 'akinci');
  assert.equal(slugOf('Əliyev'), 'aliyev');
});
