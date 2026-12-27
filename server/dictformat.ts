// What happens to dictated text after speech to text, in code (no model, no wait), like Wispr Flow:
// spoken punctuation that cannot mean anything else ("neue Zeile", "Fragezeichen", "new paragraph", …) and snippets
// (a spoken cue becomes the person's saved text). Words that also have another meaning ("Komma", "Punkt", "period")
// are left to the clean-up model (DEFAULT_CLEANUP_PROMPT in speech/prefs.ts), which sees the sentence. Pure, tested.

// `named`: words that, right before the name, make it a thing in the sentence rather than a mark to type ("add a new
// line after the import", "die nächste Zeile ist falsch", "a question mark over the budget"); the words then stay and
// the clean-up model still sees them. Per language, as "an" is also a German particle ("Ruf mich an neue Zeile").
type Mark = { lang: 'de' | 'en'; re: RegExp; to: string; named?: RegExp };

// German and English names of marks (`lang`: spokenMarks uses only the person's). Each takes the space and a comma or period whisper put before and after it, except
// what is the person's own: an opening bracket or quote keeps a period before it ("It was good. (Really)"), a closing one
// keeps a period or comma after it ("tomorrow (maybe). Then").
const word = (names: string, eat: { before: string; after: string } = { before: '[,.]?', after: '[,.]?' }) =>
  new RegExp(`[ \\t]*${eat.before}[ \\t]*\\b(?:${names})\\b[ \\t]*${eat.after}`, 'giu');
const OPENING = { before: ',?', after: '[,.]?[ \\t]*' };
const CLOSING = { before: '[,.]?', after: '' };
const after = (words: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${words})[ \\t]*$`, 'iu');
// "My new line manager", but "Oh my" can stand alone. Not "his" and "her", which can end a sentence ("I told her"), as
// the German ones can ("das ist deine").
const EN_PHRASE = after('a|an|the|this|that|each|every|another|any|(?<!\\boh )my|your|our|their|its');
// Before a one-word mark only articles that never end a sentence: "this", "that", and the German "das" and "ein" do
// ("Who did that question mark", "Was kostet das Fragezeichen", "Steigst du ein Fragezeichen"), so a German one-word
// mark has no `named`.
const EN_ONE = after('a|an|the');
const MARKS: Mark[] = [
  { lang: 'de', re: word('neuer Absatz'), to: '\n\n', named: after('ein|kein') },
  { lang: 'de', re: word('neuen Absatz'), to: '\n\n', named: after('den|einen|diesen|jeden|keinen|dem|einem|diesem|jedem|keinem') },
  { lang: 'en', re: word('new paragraph'), to: '\n\n', named: EN_PHRASE },
  { lang: 'de', re: word('neue Zeile|nächste Zeile'), to: '\n', named: after('die|eine|diese|jede|keine') },
  { lang: 'en', re: word('new line|next line'), to: '\n', named: EN_PHRASE },
  { lang: 'de', re: word('Fragezeichen'), to: '?' },
  { lang: 'en', re: word('question mark'), to: '?', named: EN_ONE },
  { lang: 'de', re: word('Ausrufezeichen'), to: '!' },
  { lang: 'en', re: word('exclamation mark|exclamation point'), to: '!', named: EN_ONE },
  { lang: 'de', re: word('Doppelpunkt'), to: ':' },
  { lang: 'de', re: word('Semikolon'), to: ';' },
  { lang: 'en', re: word('semicolon'), to: ';', named: EN_ONE },
  { lang: 'de', re: word('Klammer auf', OPENING), to: ' (' },
  { lang: 'en', re: word('open bracket|open parenthesis', OPENING), to: ' (', named: EN_ONE },
  { lang: 'de', re: word('Klammer zu', CLOSING), to: ')' },
  { lang: 'en', re: word('close bracket|close parenthesis', CLOSING), to: ')', named: EN_ONE },
  { lang: 'de', re: word('Anführungszeichen unten|Anführungszeichen auf', OPENING), to: ' „' },
  { lang: 'de', re: word('Anführungszeichen oben|Anführungszeichen zu', CLOSING), to: '“' },
];

/** Whether the text names a mark only the clean-up model can tell from a normal word. */
export const AMBIGUOUS_MARKS = /\b(komma|punkt|comma|period|full stop|bindestrich|dash|hyphen)\b/i;

/** Spoken marks that cannot mean anything else become the mark itself, only the names in the person's languages
 *  (Settings › Voice, else the app's language: `languagesOf`), so an English "question mark" stays words in a German-only
 *  dictation and a French one gets neither; the letter after a sentence end or a new line becomes a capital. */
export function spokenMarks(text: string, languages: readonly string[]): string {
  let out = text;
  const mine = (lang: string) => languages.some((l) => l.toLowerCase().split('-')[0] === lang);
  // A comma or period whisper put between the article and the name ends the phrase: "Ich will die. Neue Zeile."
  const keep = (m: Mark, hit: string, before: string) => !!m.named && !/^[ \t]*[,.]/.test(hit) && m.named.test(before);
  // The name took the space after it. Before a number it goes back here, not in the tidy-up below: a mark already in the
  // text may belong to the number (a URL's "?1="). Not after a colon, which can be part of it ("9 Doppelpunkt 30").
  const gap = (m: Mark, rest: string) => (/[?!;)“]/.test(m.to) && /^[\p{Sc}+-]?\p{N}/u.test(rest) ? ' ' : '');
  for (const m of MARKS.filter((x) => mine(x.lang)))
    out = out.replace(m.re, (hit: string, at: number, all: string) =>
      keep(m, hit, all.slice(0, at)) ? hit : m.to + gap(m, all.slice(at + hit.length)),
    );
  return (
    out
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\(\s+/g, '(')
      .replace(/([?!:;)“])(?=\p{L})/gu, '$1 ')
      .replace(/ {2,}/g, ' ')
      // A capital after a new line and after ? and !. Not at the start: the text may go on a sentence at the cursor.
      .replace(/(\n|[?!] )(\p{Ll})/gu, (_, a: string, c: string) => a + c.toUpperCase())
      .trim()
  );
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cueBody = (cue: string) => cue.trim().split(/[\s-]+/).filter(Boolean).map(esc).join('[\\s-]*');
/** A cue as a pattern: case and the space or hyphen between its words do not matter, nor marks around it. */
function cuePattern(cue: string) {
  return new RegExp(`^[\\s,.!?:;"„“]*${cueBody(cue)}[\\s,.!?:;"„“]*$`, 'iu');
}

/** Snippets: a dictation that is only a cue becomes its text; a cue inside a sentence is replaced where it stands.
 *  Longer cues first, so "mein Kalenderlink lang" wins over "mein Kalenderlink". All cues are replaced in one pass over
 *  the dictated text: a cue that shows up inside another snippet's text is left alone. */
export function applySnippets(text: string, snippets: { cue: string; text: string }[]): { text: string; used: string[] } {
  const list = [...snippets].filter((s) => s.cue.trim().length >= 2).sort((a, b) => b.cue.length - a.cue.length);
  for (const s of list) if (cuePattern(s.cue).test(text)) return { text: s.text, used: [s.cue] };
  if (!list.length) return { text, used: [] };
  // Part of a word: a letter, a digit, a vowel sign or accent (\p{M}) and the invisible joiners.
  const inWord = '[\\p{L}\\p{M}\\p{N}\\u200c\\u200d]';
  const any = new RegExp(`(?<!${inWord})(?:${list.map((s) => `(${cueBody(s.cue)})`).join('|')})(?!${inWord})([.!]?)`, 'giu');
  const used = new Set<string>();
  const out = text.replace(any, (...m: unknown[]) => {
    const i = list.findIndex((_, k) => m[k + 1] !== undefined);
    used.add(list[i].cue);
    // The mark after the cue ends a sentence only when the text goes on and the snippet does not end one itself.
    const [hit, mark, at] = [m[0], m[list.length + 1], m[list.length + 2]] as [string, string, number];
    const goesOn = text.slice(at + hit.length).trim() && !/[.!?\s]$/.test(list[i].text);
    return list[i].text + (goesOn ? mark : '');
  });
  return { text: out, used: list.map((s) => s.cue).filter((c) => used.has(c)) };
}
