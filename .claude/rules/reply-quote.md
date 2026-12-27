---
paths:
  - "web/quote.ts"
  - "ios/Dreamshift/Quote.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/Quote.kt"
  - "web/quote.cases.json"
---

Reply to one message (like WhatsApp): the ↩ button on a message (hover), A (the agent's last message) or ⌘K "Reply to a message" puts a quote of it above the reply box (⌥↑ ⌥↓ another message, esc or × drops it; kept per task like the draft, `quote:<id>`). The quote travels inside the message text (`[Replying to the agent's message]` + `> ` lines, `withQuote`/`splitQuote` in `web/quote.ts`), so the agent reads it on every engine and the queue, rewind, fork and the WhatsApp log keep it without a field; the chat shows it as a quote block that jumps to that message (`QuoteBlock`, `data-ev` on rows); the jump goes to the newest message with that excerpt before the reply (`sourceOf`'s `reply`), never to a later message with the same words or to the reply itself, and the quote's preview and editing a queued reply use the same boundary (the `source` cases in `web/quote.cases.json`, run by all three apps). The phone apps do the same: a long press on a message › Reply puts the quote above the reply box, a sent reply shows it as a quote block that jumps to that message (iPhone `ios/Dreamshift/Quote.swift`, Android `Quote.kt`); both run `web/quote.cases.json` (`QuoteTests`, `QuoteTest`): change them together. Shots: `SHOTS_ONLY=quote scripts/ios-shots.sh`.

The messages ⌥↑ ⌥↓, A and the ↩ button can quote are the ones the chat shows (`isQuotable` in `web/quote.ts`, the same rule as Android `Quotes.quotable` and the iPhone's `quotable` in `ChatModel.swift`): never the orchestrator's message to the agent, which the chat does not draw (`web/chatitems.ts`), and no question on a card (`cardQ`) unless it is still queued (the card shows it, not the chat), so a quote never shows a message the person did not see or calls it "my message". The card clause sits in the chat rows on both phones (the iPhone's chat rows, Android's `shownEvents` in `ui/ChatScreen.kt`), so `Quotes.quotable` never sees such a question. Test in `web/quote.test.ts`.
