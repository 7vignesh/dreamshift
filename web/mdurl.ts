import { Tokenizer, type MarkedExtension } from 'marked';
import { urlChar, urlEnd as linkEnd } from './urlfind.ts';

const ADDRESS = new RegExp(`^${urlChar()}+`, 'u');

/** A bare address in a message ("https://…", "www.…") ends where every other link finder ends it (web/urlfind.ts): at
 *  any punctuation outside ASCII, with no space after it. marked's GFM autolink runs to the next space, so
 *  "https://example.com，然后" linked the Chinese comma and the words after it. marked's own rule then reads the shorter
 *  address (its `.,:;!?` at the end, its brackets). The signs after it follow the same rule as every finder (`urlEnd`):
 *  an apostrophe right after the host and a backtick end it too. */
export const urlEnd: MarkedExtension = {
  tokenizer: {
    url(src) {
      const own = Tokenizer.prototype.url;
      const found = own.call(this, src);
      if (!found) return false;
      const cut = linkEnd(ADDRESS.exec(found.raw)?.[0] ?? '', true);
      if (cut.length >= found.raw.length) return found;
      return (cut && own.call(this, cut)) || false;
    },
  },
};
