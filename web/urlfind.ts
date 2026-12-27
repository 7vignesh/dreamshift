// Where a web address in plain text ends, for every finder of links in running text: mail (mailview.ts linkify), the
// calendar's meeting links (inboxcalendar.ts urlsIn), the terminal (termlinks.ts), the chat's link list (panellinks.ts
// URL_RE, the Outputs list in Artifacts.tsx, also iPhone and Android ChatLinks), invite links (joinpaste.ts), Slack
// replies (slackview.ts) and the messenger channels (server/channels.ts asideUrls). Each keeps its own ASCII rules
// (quotes, brackets, Markdown marks); outside ASCII the rule is one: punctuation ends an address, letters do not.

/** One character of a web address in running text, for a regex with the u flag: an ASCII sign other than a space, or
 *  any other character that is neither a space nor punctuation (`\p{P}`). So an address ends with no space after it at
 *  the punctuation of every script (Chinese and Japanese `，。「」`, guillemets, Amharic `።`, Arabic `،`, Hindi `।`,
 *  Tibetan `།`, Armenian `։`, …), while letters, digits and symbols of every script stay in it. `not` lists the ASCII
 *  signs the finder keeps out on top, as written inside a character class (`<>()`). */
export const urlChar = (not = '') => String.raw`(?:(?![\s${not}])(?:[!-~]|\P{P}))`;
