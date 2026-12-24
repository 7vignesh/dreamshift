// Text fixes after speech to text, without a model: filler words and the person's own words (dictionary).
// MIT License, Copyright (c) 2026 T3 Tools Inc.

export type SpeechWord = { term: string; aliases: string[]; learned?: boolean };

const UNIVERSAL_FILLER_WORDS = [
  "uh",
  "uhm",
  "umm",
  "uhh",
  "uhhh",
  "ehh",
  "ehm",
  "ahm",
  "hmm",
  "hm",
  "mmm",
  "хм",
  "ммм",
] as const;

const LANGUAGE_FILLER_WORDS: Readonly<Record<string, readonly string[]>> = {
  en: ["um", "ah", "eh"],
  de: ["äh", "ähm", "öhm", "ähem"],
  fr: ["euh"],
};

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function removeSpeechFillerWords(
  text: string,
  language?: string,
  correctionCue?: string,
): string {
  const baseLanguage = language?.split(/[-_]/, 1)[0]?.toLowerCase();
  const words = [
    ...UNIVERSAL_FILLER_WORDS,
    ...(baseLanguage ? (LANGUAGE_FILLER_WORDS[baseLanguage] ?? []) : []),
  ];
  const cuePattern = correctionCue?.trim().split(/\s+/).map(escapeRegex).join("\\s+");
  // A filler joined to a word by a hyphen is part of that word: "Uh-huh", "Mm-hmm" and "uh-oh" stay as they are.
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:(${cuePattern || "(?!)"})(?![\\p{L}\\p{N}_])|(?<![\\p{L}\\p{N}]-)(?:${words.map(escapeRegex).join("|")})(?![\\p{L}\\p{N}_]|-[\\p{L}\\p{N}]),?)`,
    "giu",
  );
  const filtered = text.replace(pattern, (match, cue: string | undefined, at: number) => {
    const word = match.replace(/,$/, "");
    const name = word === word.toUpperCase(); // HM Revenue, UM
    const unit = /^(?:hm|ah)$/i.test(word) && /\p{N}[^\S\r\n]$/u.test(text.slice(0, at)); // 800 hm, 100 Ah
    return cue ?? (name || unit ? match : "\u0000");
  });
  return filtered
    // A filler that is a sentence of its own ("Um. So we go.") goes with its mark.
    .replace(/(^|[\r\n("“„«]|[.!?…:;–—-]["')”]*\s)([^\S\r\n]*)(?:\u0000[^\S\r\n]*)+[.!?…]*/g, "$1$2")
    // One at the end of a sentence leaves the sentence its mark: "Let's go, um. Then" is "Let's go. Then".
    .replace(/,?[^\S\r\n]*(?:\u0000[^\S\r\n]*)+(?=[.!?…](?!\d))/g, "")
    .replace(/\u0000/g, "")
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, "$1")
    .trim();
}


// These scripts are written without spaces, so a neighbor in one of them still ends a word.
const UNSPACED_SCRIPTS = "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}";
const LETTER = `[[\\p{L}\\p{M}\\p{N}]--[${UNSPACED_SCRIPTS}]]`;
const WORD_CHARACTER = `[[\\p{L}\\p{M}\\p{N}\\p{Pc}]--[${UNSPACED_SCRIPTS}]]`;
const TOKEN = new RegExp(`${LETTER}(?:[^\\s${UNSPACED_SCRIPTS}]*${LETTER})?`, "gv");

/** Fuzzy-matches preferred terms and rewrites aliases to their preferred spelling. */
export function makeSpeechTextCorrector(
  words: readonly string[],
  dictionary: readonly SpeechWord[] = [],
) {
  const MATCH_THRESHOLD = 0.18;

  const matchKey = (value: string) =>
    [...value]
      .filter((character) => /[\p{L}\p{N}]/u.test(character))
      .join("")
      .toLocaleLowerCase();

  const digits = (value: string) => value.replace(/\D/g, "");

  const isAsciiKey = (value: string) => /^[a-z0-9]+$/i.test(value);

  const soundex = (value: string) => {
    const upper = value.toUpperCase();
    const first = upper[0] ?? "";
    const code = (character: string) => {
      if ("BFPV".includes(character)) return "1";
      if ("CGJKQSXZ".includes(character)) return "2";
      if ("DT".includes(character)) return "3";
      if (character === "L") return "4";
      if ("MN".includes(character)) return "5";
      if (character === "R") return "6";
      return "0";
    };
    let previous = code(first);
    let result = first;
    for (const character of upper.slice(1)) {
      const next = code(character);
      if (next !== "0" && next !== previous) result += next;
      previous = next;
    }
    return `${result}000`.slice(0, 4);
  };

  const editDistance = (left: string, right: string) => {
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
      const current = [leftIndex + 1];
      for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
        current.push(
          Math.min(
            current[rightIndex]! + 1,
            previous[rightIndex + 1]! + 1,
            previous[rightIndex]! + (left[leftIndex] === right[rightIndex] ? 0 : 1),
          ),
        );
      }
      previous = current;
    }
    return previous[right.length]!;
  };

  const preserveCase = (original: string, replacement: string) => {
    const letters = [...original].filter((character) => /\p{L}/u.test(character));
    if (letters.length > 0 && letters.every((character) => character === character.toUpperCase()))
      return replacement.toUpperCase();
    const firstLetter = [...original].find((character) => /\p{L}/u.test(character));
    // A term with its own capitals (iOS, macOS) keeps its spelling.
    if (
      firstLetter &&
      firstLetter === firstLetter.toUpperCase() &&
      replacement === replacement.toLowerCase()
    ) {
      const [first = "", ...rest] = [...replacement];
      return first.toUpperCase() + rest.join("");
    }
    return replacement;
  };

  type CustomWordKey = { readonly word: string; readonly key: string };

  const customWordKeys = (words: readonly string[]): CustomWordKey[] =>
    words.flatMap((word) => {
      const sources = [word];
      if (word.includes("&")) sources.push(word.replaceAll("&", " and "));
      const keys = sources.flatMap((source) => {
        const key = matchKey(source);
        // A term that loses its symbols to one letter (C# -> c) would claim every standalone letter.
        const lostSymbols = key !== source.replace(/\s+/gu, "").toLocaleLowerCase();
        return key.length < 2 && lostSymbols ? [] : [key];
      });
      return [...new Set(keys)].filter(isAsciiKey).map((key) => ({ word, key }));
    });

  const possessive = /['’]s$/iu;
  const innerPossessives = (value: string) => value.match(/['’]s(?=\s)/giu)?.length ?? 0;
  // Any other ending: "'ll", or the "to", "in" and "from" Turkish writes on a name ("Vercel'e": to Vercel).
  const otherEnding = /['’]\p{L}+$/u;
  type Match = { readonly word: string; readonly score: number; readonly suffix: string };
  const bestMatch = (phrase: string, keys: readonly CustomWordKey[]) => {
    const key = matchKey(phrase);
    const suffix = phrase.match(possessive)?.[0] ?? "";
    const stem = suffix ? key.slice(0, -1) : key;
    if (!isAsciiKey(stem) || stem.length > 50) return undefined;
    const inner = innerPossessives(phrase);
    const ending = suffix ? "" : (phrase.match(otherEnding)?.[0] ?? "");
    const bare = matchKey(phrase.slice(0, phrase.length - ending.length));
    let best: Match | undefined;
    for (const custom of keys) {
      if (inner > 0 && inner > innerPossessives(custom.word)) continue;
      // A different number is a different thing: "iPhone 15" stays when the term is "iPhone 16".
      if (digits(key) !== digits(custom.key)) continue;
      const keepSuffix = suffix !== "" && !possessive.test(custom.word);
      const candidate = keepSuffix ? stem : key;
      if (Math.min(candidate.length, custom.key.length) < 4 && candidate !== custom.key) continue;
      const longest = Math.max(candidate.length, custom.key.length);
      if (Math.abs(candidate.length - custom.key.length) > Math.max(longest * 0.25, 2)) continue;
      const distance = editDistance(candidate, custom.key) / longest;
      const phonetic = /^[a-z]+$/i.test(candidate) && /^[a-z]+$/i.test(custom.key);
      const score =
        phonetic && soundex(candidate) === soundex(custom.key) ? distance * 0.3 : distance;
      if (score < MATCH_THRESHOLD && (!best || score < best.score)) {
        // The ending stays when the word is closer to the name without it.
        // If not, its letters can be the name's own ("Kawa'i" for Kauai).
        const keepEnding =
          !/['’]/u.test(custom.word) &&
          editDistance(bare, custom.key) < editDistance(candidate, custom.key);
        best = { word: custom.word, score, suffix: keepSuffix ? suffix : keepEnding ? ending : "" };
      }
    }
    return best;
  };

  const apply = (text: string): string => {
    if (keys.length === 0) return text;
    // Leave surrounding punctuation in the source; only horizontal whitespace can join words.
    const tokens = [...text.matchAll(TOKEN)]
      .filter(([word]) => /^[\p{L}\p{M}\p{N}'’-]+$/u.test(word))
      .map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
      }));
    const output: string[] = [];
    let cursor = 0;
    for (let index = 0; index < tokens.length;) {
      let best: (Match & { readonly count: number }) | undefined;
      for (let count = Math.min(4, tokens.length - index); count >= 1; count -= 1) {
        const slice = tokens.slice(index, index + count);
        if (
          slice
            .slice(0, -1)
            .some(
              (token, offset) =>
                !/^[\t\p{Zs}]+$/u.test(text.slice(token.end, slice[offset + 1]!.start)),
            )
        )
          continue;
        const match = bestMatch(text.slice(slice[0]!.start, slice[count - 1]!.end), keys);
        if (
          match &&
          (!best || match.score < best.score || (match.score === best.score && count < best.count))
        )
          best = { count, ...match };
      }
      if (!best) {
        index += 1;
        continue;
      }
      const first = tokens[index]!;
      const last = tokens[index + best.count - 1]!;
      output.push(
        text.slice(cursor, first.start),
        preserveCase(text.slice(first.start, last.end - best.suffix.length), best.word),
        best.suffix,
      );
      cursor = last.end;
      index += best.count;
    }
    output.push(text.slice(cursor));
    return output.join("");
  };

  const keys = customWordKeys(words);
  const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const spellings = dictionary
    .flatMap(({ term, aliases }) => [term, ...aliases].map((spelling) => ({ spelling, term })))
    .sort((left, right) => right.spelling.length - left.spelling.length);
  if (spellings.length === 0) return apply;
  const lookup = new Map(
    spellings.map(({ spelling, term }) => [spelling.toLocaleLowerCase(), term]),
  );
  const pattern = new RegExp(
    `(?<!${WORD_CHARACTER})(?:${spellings.map(({ spelling }) => escapePattern(spelling)).join("|")})(?!${WORD_CHARACTER})`,
    "giv",
  );
  return (text: string) => {
    let output = "";
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
      output += apply(text.slice(cursor, match.index));
      output += lookup.get(match[0].toLocaleLowerCase()) ?? match[0];
      cursor = match.index + match[0].length;
    }
    return output + apply(text.slice(cursor));
  };
}

export function applySpeechAliases(text: string, words: readonly SpeechWord[]): string {
  return makeSpeechTextCorrector([], words)(text);
}

/** Hints first, so they survive the 100-term cap that cloud providers such as xAI enforce. */
export const speechRecognitionWords = (
  hints: readonly string[] | undefined,
  terms: readonly string[],
): string[] => [...(hints ?? []), ...terms].slice(0, 100);

const normalizeWord = (word: string) => word.replace(/\s+/g, " ").trim();

export function normalizeSpeechWords(words: readonly SpeechWord[]): SpeechWord[] {
  const seen = new Set<string>();
  return words
    .flatMap(({ term, aliases, learned }) => {
      const preferred = normalizeWord(term);
      const key = preferred.toLocaleLowerCase();
      if (!preferred || preferred.length > 50 || seen.has(key)) return [];
      seen.add(key);
      const normalizedAliases = aliases.flatMap((alias) => {
        const value = normalizeWord(alias);
        const aliasKey = value.toLocaleLowerCase();
        if (!value || value.length > 50 || seen.has(aliasKey)) return [];
        seen.add(aliasKey);
        return [value];
      });
      return [{ term: preferred, aliases: normalizedAliases.slice(0, 8), ...(learned ? { learned: true } : {}) }];
    })
    .slice(0, 100);
}
