// Mail text as a person reads it, pure and without imports: the inbox sync stores mail this way (inboxsync.mjs) and
// the app cleans what was stored before and what other sources post with the same rules (web/inbox-rules.ts readable).
// decodeEntities is also the server's XML decoder (server/officezip.ts, pwimport.ts, keepassxc.ts).

// The names of U+00A0 to U+00FF (HTML's Latin-1 set) in their order: the letters of Spanish, Portuguese, French, …
const LATIN1 = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
// The rest of HTML 4's names (arrows, spaces, maths signs, Greek, Š and Ÿ), and the check mark receipts use.
const SYMBOLS =
  'Scaron Š scaron š Yuml Ÿ fnof ƒ circ ˆ tilde ˜ Alpha Α Beta Β Gamma Γ Delta Δ Epsilon Ε Zeta Ζ Eta Η Theta Θ Iota Ι Kappa Κ Lambda Λ Mu Μ Nu Ν Xi Ξ Omicron Ο Pi Π Rho Ρ Sigma Σ Tau Τ Upsilon Υ Phi Φ Chi Χ Psi Ψ Omega Ω alpha α beta β gamma γ delta δ epsilon ε zeta ζ eta η theta θ iota ι kappa κ lambda λ mu μ nu ν xi ξ omicron ο pi π rho ρ sigmaf ς sigma σ tau τ upsilon υ phi φ chi χ psi ψ omega ω thetasym ϑ upsih ϒ piv ϖ dagger † Dagger ‡ permil ‰ prime ′ Prime ″ lsaquo ‹ rsaquo › oline ‾ frasl ⁄ image ℑ weierp ℘ real ℜ alefsym ℵ larr ← uarr ↑ rarr → darr ↓ harr ↔ crarr ↵ lArr ⇐ uArr ⇑ rArr ⇒ dArr ⇓ hArr ⇔ forall ∀ part ∂ exist ∃ empty ∅ nabla ∇ isin ∈ notin ∉ ni ∋ prod ∏ sum ∑ minus − lowast ∗ radic √ prop ∝ infin ∞ ang ∠ and ∧ or ∨ cap ∩ cup ∪ int ∫ there4 ∴ sim ∼ cong ≅ asymp ≈ ne ≠ equiv ≡ le ≤ ge ≥ sub ⊂ sup ⊃ nsub ⊄ sube ⊆ supe ⊇ oplus ⊕ otimes ⊗ perp ⊥ sdot ⋅ lceil ⌈ rceil ⌉ lfloor ⌊ rfloor ⌋ lang ⟨ rang ⟩ loz ◊ spades ♠ clubs ♣ hearts ♥ diams ♦ check ✓'
const NAMED = {
  ...Object.fromEntries(LATIN1.split(' ').map((n, i) => [n, String.fromCharCode(0xa0 + i)])),
  ...Object.fromEntries([...SYMBOLS.matchAll(/(\w+) (\S)/g)].map(m => [m[1], m[2]])),
  nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', lrm: '\u200e', rlm: '\u200f', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", zwnj: '\u200c', zwj: '\u200d', shy: '', ndash: '–', mdash: '—', hellip: '…', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', sbquo: '‚', euro: '€', trade: '™', bull: '•', OElig: 'Œ', oelig: 'œ',
}
/** Character references (named, decimal, hex) to their characters: the one decoder for HTML and XML text (mail, Office
 * parts, KeePass XML, KeePassXC output). An unknown name stays as it is; so does a code point that is no character (0, a
 * lone surrogate, past U+10FFFF) unless `invalid` replaces it. Names are case-sensitive (&Eacute; is É, &eacute; is é);
 * only an all-caps name (&AMP;, &LT;) reads as its lowercase one. Only own keys count (&constructor; stays). */
export function decodeEntities(t, { invalid } = {}) {
  const s = String(t)
  if (!s.includes('&')) return s
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : (invalid ?? m)
    }
    const lower = e.toLowerCase()
    return Object.hasOwn(NAMED, e) ? NAMED[e] : e === e.toUpperCase() && Object.hasOwn(NAMED, lower) ? NAMED[lower] : m
  })
}

/** Mail text as a person reads it: no invisible filler (preheader padding), no runs of blank lines,
 * no indentation left from the HTML layout. A ZWNJ/ZWJ between two real characters is part of the text
 * (emoji sequences, Persian words); between spaces, filler or the edges it is only padding, so it goes. */
export function tidyText(t) {
  const real = c => c !== undefined && !/\s/.test(c) && !/[\u200b-\u200f\u00ad\ufeff\u034f\u2060-\u2064\u180e]/.test(c)
  return String(t)
    .replace(/[\u200b-\u200f\u00ad\ufeff\u034f\u2060-\u2064\u180e]/g, (m, off, s) => ((m === '\u200c' || m === '\u200d') && real(s[off - 1]) && real(s[off + 1]) ? m : ''))
    .replace(/[\u00a0\t ]+/g, ' ')
    .split(/\r?\n/)
    .map(l => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
