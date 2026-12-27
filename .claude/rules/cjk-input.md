---
paths:
  - "web/textin.ts"
  - "web/textin.test.ts"
  - "web/textin.cases.json"
  - "ios/Dreamshift/TextIn.swift"
  - "ios/DreamshiftTests/TextInTests.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/TextIn.kt"
  - "android/app/src/test/java/dev/taskdesk/mobile/TextInTest.kt"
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

Tests: `web/textin.cases.json` runs in `web/textin.test.ts`, the iPhone's `TextInTests` and Android's `TextInTest`
(change all three together). Each parse input has its own CJK case in its own test (channels, slash, when,
paircode, codexcontext, issueimport).
