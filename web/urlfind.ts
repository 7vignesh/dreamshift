// Where a web address in plain text ends, for every finder of links in running text: mail (mailview.ts linkify), the
// calendar's meeting links (inboxcalendar.ts urlsIn), the terminal (termlinks.ts), the chat's link list (panellinks.ts
// URL_RE, the Outputs list in Artifacts.tsx), invite links (joinpaste.ts), Slack
// replies (slackview.ts), the messenger channels (server/channels.ts asideUrls), a card's links (server/asks.ts), a
// webhook's links (server/store.ts linksIn) and Microsoft's sign-in page (server/msdevice.ts). Outside ASCII the rule is one:
// punctuation ends an address, letters do not (urlChar). Its last ASCII signs are one rule too (urlEnd). Each finder
// keeps only the signs it never takes into an address at all (quotes in the terminal, brackets of a Markdown link).

/** One character of a web address in running text, for a regex with the u flag: an ASCII sign other than a space, or
 *  any other character that is neither a space nor punctuation (`\p{P}`). So an address ends with no space after it at
 *  the punctuation of every script (Chinese and Japanese `，。「」`, guillemets, Amharic `።`, Arabic `،`, Hindi `।`,
 *  Tibetan `།`, Armenian `։`, …), while letters, digits and symbols of every script stay in it. `not` lists the ASCII
 *  signs the finder keeps out on top, as written inside a character class (`<>()`). */
export const urlChar = (not = '') => String.raw`(?:(?![\s${not}])(?:[!-~]|\P{P}))`;

/** An address found in running text without the signs after it that are not part of it, for every finder above: the
 *  `.` `,` `;` `:` `!` `?` that end a sentence, a quote (`'` `"`), the `*` of plain-text bold and the backtick of code
 *  around it, a `)` or `]` without its opening one (`…/wiki/Mercury_(planet)` and `…?ids[2]=3` keep theirs), and an
 *  apostrophe right after the host with all after it (`https://example.com's page`; a path keeps one,
 *  `…/Schindler's_List`). `md` (the chat's Markdown and the messenger texts) also drops `_` and `~`, as marked's GFM
 *  autolinks do; plain text keeps them, a sign-in or meeting link's token may end in `_`. */
export function urlEnd(url: string, md = false): string {
  url = url.replace(/^([a-z][\w+.-]*:\/\/[^/?#']*)'.*$/is, '$1');
  const end = md ? /[.,;:!?'"*`_~]$/ : /[.,;:!?'"*`]$/;
  const open = (close: string) => (close === ')' ? '(' : '[');
  for (;;) {
    const last = url.slice(-1);
    if (end.test(last)) url = url.slice(0, -1);
    else if ((last === ')' || last === ']') && url.split(open(last)).length < url.split(last).length) url = url.slice(0, -1);
    else return url;
  }
}
