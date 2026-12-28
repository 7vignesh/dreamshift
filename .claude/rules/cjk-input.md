---
paths:
  - "web/textin.ts"
  - "web/textin.test.ts"
  - "web/textin.cases.json"
  - "scripts/textin-lint.mjs"
  - "ios/Dreamshift/TextIn.swift"
  - "ios/DreamshiftTests/TextInTests.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/TextIn.kt"
  - "android/app/src/test/java/dev/taskdesk/mobile/TextInTest.kt"
  - "web/folderrefs.ts"
  - "web/snippets.ts"
  - "web/slash.ts"
---

# Chinese, Japanese and Korean keyboards (typed text the app reads)

People in China, Japan and Korea use Dreamshift in English but type with their own keyboard (IME). It types full-width
signs (`１２３ ，；：／＠！？` and the ideographic space U+3000), its own list comma and full stop (`、。`) and, on the
Japanese one, the long vowel mark `ー` on the minus key.

**Rule: text is never rewritten.** What the person typed is stored, sent and shown as typed. Only a copy is made plain
where the app *understands* text, with `plainInput` (`web/textin.ts`; the server imports the same file; iPhone
`TextIn.plain`, Android `TextIn.plain`): Unicode NFKC, then `、`→`,`, `。`→`.` and `ー` between two ASCII signs →`-`.
Use Unicode classes and this one function, never a list of one script's signs in a regex.

Where it runs today (the parse inputs):

- Messenger picks (`picks` in `server/channels.ts`: `１、３。` picks 1 and 3), messenger commands (`deliver`'s
  `COMMANDS`, Slack's and Discord's `asCommand`: `／ｓｔｏｐ`, `ｓｔｏｐ`) and messenger link codes (`claimCode`).
- Reminders (`readReminder` in `web/reminder-phrase.ts`, web and server: `＋２ｈ`, `９：３０`, `１７．３０`).
- Typed slash commands (`parseSlash` in `web/slash.ts`: only the name is made plain, the arguments stay as typed).
  The copy that goes to Claude Code gets its name in ASCII (`commandText`: `Chat.tsx` send, `agentWords` in
  `server/runner.ts`, `compactRequest` in `server/codexcontext.ts`); the chat still shows what was typed.
- The phone code typed by hand (`normalizeCode` in `web/paircode.ts`, Android `PairCode.normalize`; cases in
  `web/paircode.cases.json`).
- CSV import dates and priorities (`csvDate`, `dayFirstDates`, `csvPriority` in `server/issueimport.ts`).
- Number fields: `parseNumber` (usage caps `web/CapForm.tsx`, a Bot's AI limit in `web/BotDetails.tsx`, chats at once
  in `web/Mac.tsx`). New number fields use it instead of `Number(value)`.

Menu triggers (`triggerAt`, `slashDraft`, `wordStart`, `UNSPACED` in `web/textin.ts`; iPhone and Android `TextIn`):

- `@` opens the folder picker and `;` a snippet also as `＠` and `；`, and at the start of a word, which is the start of the
  text, after a space, after any punctuation sign (`\p{P}`) or after a letter of a script without spaces (`UNSPACED`:
  Han, Hiragana, Katakana, Thai, Lao, Khmer, Myanmar; so `你好；anrede` opens the snippet `anrede`, `tim@x` stays an
  address). Korean writes spaces, so Hangul is not in the class. Android names `ー` and `々` itself (Java has scripts,
  not Script_Extensions).
- `/` opens the command menu at the start of the reply box also as `／`, and as `・` / `、` (the Japanese and Chinese
  keyboards' slash key) while only an ASCII name follows (`・項目`, a Japanese list item, opens nothing).
- The web checks the text before the cursor, not `InputEvent.data`: an `＠` the keyboard commits fires on
  `compositionend` (`ChatComposer`'s `onCompositionEnd` in the chat and New chat). A pick replaces the sign, so the
  text ends up with the ASCII one.

Words and sentences in every script (`UNSPACED_SCRIPTS`, `SENTENCE_END` and `fullStops` in `web/textin.ts`):

- Where words are counted or matched, a script written without spaces counts each letter (`UNSPACED`): the dictation's
  word count and its faithfulness check (`server/dictate.ts`), the dictionary's word tokens (`server/speech/words.ts`).
- Dictated text goes into a box without a space between two letters of such a script, or after their punctuation
  (`insertAt` in `web/voicetext.ts`); punctuation outside ASCII after the cursor (`。`, `」`, the danda `।`) follows
  without one, except an opening bracket or quote and `¿¡` (`\p{Po}`, `\p{Pe}`, `\p{Ps}`).
- A sentence ends at Unicode's `Sentence_Terminal` (`.!?` and `。！？`, `।`, `؟`, …) or a colon (`PIECE` in the
  dictation's faithfulness check); a title loses a final full stop in any script, not a `?` (`cleanTitle` in
  `server/firsttitle.ts`).

The guard: `scripts/textin-lint.mjs` (run by its test) fails on a CJK sign (U+3001–303F, U+FF00–FFEF, as a character or
an escape; the ideographic space U+3000 may stay in a list of spaces) in a regex's character class anywhere in web, server, scripts and the phone apps' sources outside
`web/textin.ts`, `TextIn.swift`, `TextIn.kt` and `web/urlfind.ts`. Match a Unicode class instead, or parse a copy made
plain. A real exception gets `textin-lint: allow <reason>` on its line or the one above (the half-width voicing marks
`search.ts` joins to their letter).

Tests: `web/textin.cases.json` runs in `web/textin.test.ts`, the iPhone's `TextInTests` and Android's `TextInTest`
(change all three together): `plain`, `number`, `trigger` and `slash`. Each parse input has its own CJK case in its own test (channels, slash, when,
paircode, codexcontext, issueimport).
