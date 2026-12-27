// Spoken punctuation in code and snippets (dictformat.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AMBIGUOUS_MARKS, applySnippets, spokenMarks } from './dictformat.ts';

// A person who dictates in German and English: both lists of names.
const marks = (text: string) => spokenMarks(text, ['de', 'en']);

test('spokenMarks: new lines and paragraphs, with a capital after them', () => {
  assert.equal(marks('Hallo Alex neuer Absatz danke für die Mail'), 'Hallo Alex\n\nDanke für die Mail');
  assert.equal(marks('erste Zeile, neue Zeile. zweite Zeile'), 'erste Zeile\nZweite Zeile');
  assert.equal(marks('Dear Sam new paragraph thanks'), 'Dear Sam\n\nThanks');
});

test('spokenMarks: marks that cannot mean anything else', () => {
  assert.equal(marks('Kommst du morgen Fragezeichen'), 'Kommst du morgen?');
  assert.equal(marks('Kommst du morgen Fragezeichen ich hoffe es Ausrufezeichen'), 'Kommst du morgen? Ich hoffe es!');
  assert.equal(marks('Wichtig Doppelpunkt alles fertig'), 'Wichtig: alles fertig');
  assert.equal(marks('das Projekt Klammer auf Dreamshift Klammer zu läuft'), 'das Projekt (Dreamshift) läuft');
  assert.equal(marks('er sagte Anführungszeichen unten ja Anführungszeichen oben'), 'er sagte „ja“');
});

test('spokenMarks: leaves ordinary text and ambiguous words alone', () => {
  assert.equal(marks('Das ist ein wichtiger Punkt, Komma inklusive.'), 'Das ist ein wichtiger Punkt, Komma inklusive.');
  assert.equal(marks('Die Zeilen sind neu'), 'Die Zeilen sind neu');
  assert.ok(AMBIGUOUS_MARKS.test('ich komme Komma aber spät'));
  assert.ok(!AMBIGUOUS_MARKS.test('ich komme aber spät'));
});

test('spokenMarks: after an article the words name the thing and stay words', () => {
  assert.equal(marks('add a new line after the import'), 'add a new line after the import');
  assert.equal(marks('the next line is wrong'), 'the next line is wrong');
  assert.equal(marks('start a new paragraph about pricing'), 'start a new paragraph about pricing');
  assert.equal(marks('it needs an open bracket at the end'), 'it needs an open bracket at the end');
  assert.equal(marks('there is a question mark over the budget'), 'there is a question mark over the budget');
  assert.equal(marks('die nächste Zeile ist falsch'), 'die nächste Zeile ist falsch');
  assert.equal(marks('füg eine neue Zeile nach dem Import ein'), 'füg eine neue Zeile nach dem Import ein');
  assert.equal(marks('schreib einen neuen Absatz über Preise'), 'schreib einen neuen Absatz über Preise');
});

test('spokenMarks: "my new line manager" stays words, as after your, our, their and its', () => {
  for (const s of ['My new line manager starts on Monday', 'your next line should be a comment', 'read our new paragraph about pricing']) assert.equal(marks(s), s);
  assert.equal(marks('oh my new line thanks for the flowers'), 'oh my\nThanks for the flowers');
});

test('spokenMarks: a mark after a word that only looks like an article is still a mark', () => {
  // A German one-word mark: "das" and "ein" end questions.
  assert.equal(marks('Was kostet das Fragezeichen'), 'Was kostet das?');
  assert.equal(marks('Steigst du ein Fragezeichen'), 'Steigst du ein?');
  // "an" is a German particle, not the English article.
  assert.equal(marks('Ruf mich an neue Zeile danke'), 'Ruf mich an\nDanke');
  // A comma or period between them ends the phrase.
  assert.equal(marks('Ich will die. Neue Zeile. Danke'), 'Ich will die\nDanke');
  assert.equal(marks('I need a, new line, thanks'), 'I need a\nThanks');
  assert.equal(marks('new line hello'), 'Hello');
});

test('spokenMarks: a number after a mark keeps its space', () => {
  assert.equal(marks('Are you coming question mark 5 people are in'), 'Are you coming? 5 people are in');
  assert.equal(marks('Kommst du Fragezeichen 5 Leute sind da'), 'Kommst du? 5 Leute sind da');
  assert.equal(marks('Great exclamation mark 3 more to go'), 'Great! 3 more to go');
  assert.equal(marks('first semicolon 2 more'), 'first; 2 more');
  assert.equal(marks('open bracket draft close bracket 2 pages'), '(draft) 2 pages');
  assert.equal(marks('Anführungszeichen unten ja Anführungszeichen oben 2 Stimmen'), '„ja“ 2 Stimmen');
  // Its sign or currency belongs to the number.
  assert.equal(marks('Is that all question mark $20 is fine'), 'Is that all? $20 is fine');
  // A colon can be part of what follows: a time, a port, a line number.
  assert.equal(marks('Wir treffen uns um 9 Doppelpunkt 30'), 'Wir treffen uns um 9:30');
  assert.equal(marks('localhost Doppelpunkt 3000'), 'localhost:3000');
  // Not after an opening bracket, nor in what the transcription already has.
  assert.equal(marks('open bracket 2 pages close bracket'), '(2 pages)');
  assert.equal(marks('Open example.com/?1=a at 9:30'), 'Open example.com/?1=a at 9:30');
});

test('applySnippets: a dictation that is only the cue becomes the text', () => {
  const s = [{ cue: 'mein Kalenderlink', text: 'https://cal.example/me' }];
  assert.deepEqual(applySnippets('Mein Kalenderlink.', s), { text: 'https://cal.example/me', used: ['mein Kalenderlink'] });
  assert.deepEqual(applySnippets('mein-Kalenderlink', s).text, 'https://cal.example/me');
});

test('applySnippets: a vowel sign or joiner after the cue is still the same word', () => {
  const s = [{ cue: 'मेरा घर', text: '12 Main St' }, { cue: 'రాజ్', text: 'RAJ' }];
  assert.deepEqual(applySnippets('मेरा घरेलू काम', s), { text: 'मेरा घरेलू काम', used: [] });
  assert.equal(applySnippets('రాజ్\u200cకుమార్ వచ్చాడు', s).text, 'రాజ్\u200cకుమార్ వచ్చాడు');
  assert.equal(applySnippets('मेरा घर यहाँ है', s).text, '12 Main St यहाँ है');
});

test('applySnippets: a cue inside a sentence, longest first, whole words only', () => {
  const s = [
    { cue: 'meine Adresse', text: 'Musterstr. 1' },
    { cue: 'meine Adresse lang', text: 'Musterstr. 1, 10115 Berlin' },
  ];
  assert.deepEqual(applySnippets('Schick es an meine Adresse lang bitte', s), { text: 'Schick es an Musterstr. 1, 10115 Berlin bitte', used: ['meine Adresse lang'] });
  assert.equal(applySnippets('Schick es an meine Adressen', s).text, 'Schick es an meine Adressen');
  assert.deepEqual(applySnippets('nichts davon', s), { text: 'nichts davon', used: [] });
});

test('applySnippets: the full stop after a cue stays when the text goes on', () => {
  const s = [{ cue: 'my link', text: 'https://cal.example/me' }, { cue: 'my sign-off', text: 'Best, Ada.' }];
  assert.equal(applySnippets('Here is my link. Talk soon.', s).text, 'Here is https://cal.example/me. Talk soon.');
  assert.equal(applySnippets('Here is my link.', s).text, 'Here is https://cal.example/me');
  assert.equal(applySnippets('Add my sign-off. Then send it.', s).text, 'Add Best, Ada. Then send it.');
});

test('applySnippets: a cue inside another snippet\'s text is left alone; several cues in one text all go', () => {
  const s = [
    { cue: 'my email', text: 'alice@example.com' },
    { cue: 'example', text: 'Example Inc' },
  ];
  assert.deepEqual(applySnippets('send to my email', s), { text: 'send to alice@example.com', used: ['my email'] });
  assert.deepEqual(applySnippets('example wants my email', s), { text: 'Example Inc wants alice@example.com', used: ['my email', 'example'] });
  assert.deepEqual(applySnippets('example and example', s), { text: 'Example Inc and Example Inc', used: ['example'] });
  // Snippet text with $-patterns is inserted as written.
  assert.equal(applySnippets('price my price', [{ cue: 'my price', text: '$& $1' }]).text, 'price $& $1');
});

test('spokenMarks: a bracket or quote keeps the sentence end the person said around it', () => {
  assert.equal(marks('We meet tomorrow open bracket maybe close bracket. Then we eat.'), 'We meet tomorrow (maybe). Then we eat.');
  assert.equal(marks('Er sagte Anführungszeichen unten ja Anführungszeichen oben. Dann ging er.'), 'Er sagte „ja“. Dann ging er.');
  assert.equal(marks('It was good. Open bracket really close bracket'), 'It was good. (really)');
  // A comma whisper put around the marks still goes; one after the closing bracket is the person's.
  assert.equal(marks('We meet tomorrow, open bracket, maybe, close bracket, then we eat.'), 'We meet tomorrow (maybe), then we eat.');
  assert.equal(marks('Klammer auf. siehe oben. Klammer zu'), '(siehe oben)');
  assert.equal(marks('Is it done question mark. Yes.'), 'Is it done? Yes.');
});

test('spokenMarks: an opening quote leaves no space inside after a comma or period', () => {
  assert.equal(marks('Er sagte, Anführungszeichen unten, ja, Anführungszeichen oben, dann ging er.'), 'Er sagte „ja“, dann ging er.');
  assert.equal(marks('Er sagte. Anführungszeichen unten, ja Anführungszeichen oben.'), 'Er sagte. „ja“.');
  assert.equal(marks('Er sagte Anführungszeichen unten. Ja Anführungszeichen oben.'), 'Er sagte „Ja“.');
  assert.equal(marks('Er sagte Anführungszeichen auf, bitte Anführungszeichen zu'), 'Er sagte „bitte“');
  assert.equal(marks('Er sagte Anführungszeichen unten, 5 Euro Anführungszeichen oben'), 'Er sagte „5 Euro“');
  assert.equal(marks('Anführungszeichen unten, Hallo Anführungszeichen oben'), '„Hallo“');
  // A literal opening quote already in the text is left alone.
  assert.equal(marks('Er sagte „ hallo“'), 'Er sagte „ hallo“');
  // A named English phrase with a comma stays words.
  assert.equal(marks('it needs an open bracket, at the end'), 'it needs an open bracket, at the end');
});

test('spokenMarks: only the names in the person\'s languages', () => {
  assert.equal(spokenMarks('Are you coming question mark', ['en-US']), 'Are you coming?');
  assert.equal(spokenMarks('Kommst du Fragezeichen', ['en']), 'Kommst du Fragezeichen');
  assert.equal(spokenMarks('Kommst du Fragezeichen', ['de']), 'Kommst du?');
  assert.equal(spokenMarks('Ich sage question mark', ['de']), 'Ich sage question mark');
  assert.equal(spokenMarks('Tu viens Fragezeichen question mark', ['fr']), 'Tu viens Fragezeichen question mark');
});
