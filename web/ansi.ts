// One way to take terminal control codes out of text, for the server and the app.

const CODES = new RegExp(
  [
    '\\x1b\\[[0-?]*[ -/]*[@-~]', // CSI: colours, cursor moves (parameters 0-9 : ; < = > ?)
    '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)', // OSC: window titles, hyperlinks, each up to its own end (BEL or ESC \)
    '\\x1b[()][A-Za-z0-9]', // character sets (`tput sgr0`'s ESC ( B)
    '\\x1b[=>78]', // keypad modes, cursor save and restore
    '\\x1b[@-Z\\\\-_]', // the other two-character codes (after CSI and OSC, which start the same way)
  ].join('|'),
  'g',
);

/** The opening code of a terminal hyperlink (OSC 8) with its target. */
const LINK = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]+)(?:\x07|\x1b\\)/g;

/** Text without terminal control codes. Carriage returns and line ends stay: each caller treats them its own way.
 *  `links`: a hyperlink's target stays as text, between spaces, in front of the words it is on (a sign-in link
 *  shown as "Sign in"). */
export const stripAnsi = (s: string, o: { links?: boolean } = {}) => (o.links ? s.replace(LINK, ' $1 ') : s).replace(CODES, '');
