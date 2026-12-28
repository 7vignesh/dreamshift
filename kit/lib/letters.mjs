// Latin letters that normalize('NFKD') does not split into a base letter and a mark, so the step that keeps a to z
// would drop them ("Akıncı" → "ak-nc", "Søren" → "s-ren"). Spelled in ASCII before that step. Every name → id or slug
// rule folds through asciiFold here (server/addperson.ts, server/folderpick.ts, slug in lib/util.mjs, web/botdir.ts,
// web/issues.ts, web/widget.ts, memstore.mjs, accountName): one place to change. Pure, no dependencies.

const SPELL = {
  ı: 'i', // Turkish, Azerbaijani dotless i (İ already splits into I and a dot)
  ə: 'a', Ə: 'A', // Azerbaijani schwa, as its passports spell it (Əliyev is Aliyev)
  ø: 'o', Ø: 'O', // Danish, Norwegian, Faroese
  æ: 'ae', Æ: 'AE',
  œ: 'oe', Œ: 'OE',
  ł: 'l', Ł: 'L', // Polish
  đ: 'd', Đ: 'D', // Croatian, Serbian, Bosnian, Vietnamese
  ð: 'd', Ð: 'D', // Icelandic, Faroese
  þ: 'th', Þ: 'TH', // Icelandic
  ß: 'ss', ẞ: 'SS', // German
  ħ: 'h', Ħ: 'H', // Maltese
  ŧ: 't', Ŧ: 'T', // Sami
}
const LETTERS = new RegExp(`[${Object.keys(SPELL).join('')}]`, 'g')

/** The text with those letters spelled in ASCII; every other character as it was. */
export const spellLetters = s => s.replace(LETTERS, c => SPELL[c])

/** The text with accents dropped ("Büro" → "Buro") and those letters spelled in ASCII ("Søren" → "Soren"); case and
 *  every other character stay, so each caller lowercases and keeps what its id allows. */
// Decomposed first, so a letter like ǿ or ǽ (ø or æ with an accent) is spelled too.
export const asciiFold = s => spellLetters(s.normalize('NFKD').replace(/\p{M}/gu, ''))

/** A typed connector account name as the kit takes it ("Work Büro" → work-buro): folded, lower case, other characters
 *  as dashes, at most 40. Empty when nothing is left. The web's form and the server's connect route both use it. */
export const accountName = s =>
  asciiFold(s.trim())
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
