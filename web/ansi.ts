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

/** Text without terminal control codes. Carriage returns and line ends stay: each caller treats them its own way. */
export const stripAnsi = (s: string) => s.replace(CODES, '');
