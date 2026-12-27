---
paths:
  - "web/InboxPage.tsx"
  - "web/mailcompose.ts"
  - "web/mailview.ts"
  - "web/public/channels/**"
  - "server/inboxsync.ts"
  - "kit/lib/inboxsync.mjs"
  - "server/inbox.ts"
  - "server/inboxsend.ts"
  - "server/inboxsend.test.ts"
  - "server/routes/inbox.ts"
  - "web/inbox-rules.ts"
  - "server/inbox.test.ts"
  - "web/inbox-rules.test.ts"
  - "kit/test/inboxsync.test.mjs"
---

Experimental beta — not ready to use: Inbox is off by default for new users and hidden across the UI (sidebar, command palette, keybindings, Bots, Personal Assistant note) until explicitly enabled in Settings › App › Advanced (`features.inbox`). Direct navigation to `#/inbox` or `#/inbox/snippets` shows a turned-off gate and does not auto-enable it. Existing users who already have Inbox threads or channels keep working unless they switch it off.

Cancelling a scheduled reply preserves a newer draft and restores a still-future snooze if the conversation is still in Done and has no new snooze. See `server/inboxsend.test.ts`.

A Gmail forward leaves the conversation's reply draft alone. In `sendHeld` (`server/routes/inbox.ts`), use the forward's own status for the outbox. A failed reply draft can still be there after Gmail accepts the forward. Test in `server/inboxsend.test.ts`.

For a Gmail forward, `sendInput` keeps the selected message id even after it falls out of the local history. `pickMessage` checks the full Gmail thread before fetching attachments or building the forward. If that message is gone, fail the send. The file numbers belong only to the selected message. Tests in `server/inboxsend.test.ts` and `kit/test/inboxsync.test.mjs`.

The Inbox (docs/inbox.md): every message other people send the person, in one list like Superhuman (`#/inbox`, G M; `web/InboxPage.tsx`, channel logos in `web/public/channels/`): a conversation opens with its whole thread (mail thread, Slack sub-threads nested, plain chats as far back as known) and the chat of its own agent beside it. Dreamshift reads Gmail and Slack itself in code every 2 minutes with the person's own connector sign-ins, no agent or model call (`server/inboxsync.ts`, `kit/lib/inboxsync.mjs` run as the person, a cursor per channel in `source.sync`, `POST /api/inbox/sync`, `GET /api/inbox/connectors` for one-click channels; `TASKDESK_INBOX_SYNC=off`); other channels can be filled through `POST /api/inbox/threads` (`server/inbox.ts`, `server/routes/inbox.ts`, rules in `web/inbox-rules.ts`). Send on Gmail and Slack sends the approved text in code too (`sendInCode`, Gmail reply-all in the same thread, Slack always as a thread reply); other channels through the conversation's agent. Each conversation's agent sorts it (Needs you, Draft ready, Handled, FYI, Done) by the person's sorting rules (`rules`, `POST /api/inbox/rules`, person only) and its memory; The Inbox mirrors the mailbox both ways: Done, snooze, read and unread go to Gmail in code (Slack: read), and the Gmail inbox (archived, back, read) comes back with every sync (`mirrorActions`, `mirrorInCode`, `applyMirror`). The list is one thin line per conversation, a thread is a Superhuman-style stack (`foldThread`). A row whose session the person wrote to (`listed`) shows that session's own row mark (`RowMark`, `markOf` from App's `inboxMark`): the wave while it works, "?" when it is their turn, the same as in the task lists; untouched sessions show none. Each conversation has its own session (`thread.task`, `channel: 'inbox'`, hidden from the lists, no push or orchestrator): a new incoming message starts it at once on a cheaper model (`draftModel`, Sonnet on Claude, the fast model of Codex or Antigravity, a mini/flash-class model elsewhere, else the provider's own default, never a Claude name on another provider; `auto` in inbox.json, Channels and style › Drafts on their own), it researches and writes the draft or says what it needs (`waits`), and its reasoning is its chat; Send goes to it and it sends only the exact text (`sendNote`, then `/sent`). Each channel has its own writing-style profile, studied in a session of its own when the channel is added (`styleStudyPrompt`, fixed `STYLE_SECTIONS`) and given to each conversation's agent (`inboxThreadNote` in `prompts.ts`, `inboxAppend` in `runner.ts`). Tests `server/inbox.test.ts`, `web/inbox-rules.test.ts`, `kit/test/inboxsync.test.mjs`.

New mail uses the same recipient separators for address parsing, contact suggestions and validation (`splitAddressList` in `web/mailview.ts`), and the send path splits on the same ones (`splitAddresses` in `kit/lib/inboxsync.mjs`, for New mail and a reply's or forward's typed To and Cc): a comma, or a semicolon as Outlook copies a list ("a@x; b@x", #3037). A comma or semicolon inside a quoted display name stays part of that recipient, including while the name is still being typed. Both synced messages (`gmailThread`) and the thread view (`readMail`) split an address header before decoding it and quote a decoded name with a comma (`addressHeader`), so recipients, contact suggestions and compose keep one person.

A mail header's encoded words (`decodeWords` in `kit/lib/inboxsync.mjs`) strip any RFC 2231 language tag (`charset*lang`) before decoding and grouping, and read as one run of bytes when they stand next to each other in the same charset: mailers split a long subject or name inside a letter, which word by word would read as "Gr��ße". Test `decodeWords` in `kit/test/inboxsync.test.mjs`.

Inbox search's from:/to: (`personHas` in `web/inboxsearch.ts`): a bare domain matches only an address's own domain or a subdomain of it (#3169), and a value shaped like a domain also matches an address's whole local part when the person's name there has its words (`namedLocalPart`: from:jane.doe finds "Jane Doe" <jane.doe@example.com>; github.com@evil.example is not from:github.com). A space after an operator's colon does not count (`from: jane`). Tests in `web/inboxsearch.test.ts`.

A synced mail keeps its Cc header next to To (`cc` on the message: `gmailThread` in `kit/lib/inboxsync.mjs`, `cleanMessage` in `server/inbox.ts`, `InboxMessage` in `web/inbox-rules.ts`). The search's to:/cc: (`searchParticipants`) and New mail's suggestions (`contactsOf` in `web/mailcompose.ts`) read both; read only `to` again and nobody in Cc is found or suggested (#5398). Mail synced before this has no `cc` until the sync reads its conversation again. Tests in `web/inboxsearch.test.ts`, `web/mailcompose.test.ts` and `kit/test/inboxsync.test.mjs`.

Slack's text search does not know Dreamshift's Inbox or Archive state. After the provider returns results, the search route uses the known thread's current folder for `in:inbox` and `in:archive`; unknown hits remain available in unscoped searches. `-in:inbox` and `-in:archive` leave out only that folder, so Later conversations stay (`excludeInbox`, `excludeDone`). Gmail's folder operators still run at Gmail. Tests in `server/inboxsearch.test.ts`.

Gmail gives each mail part's own bytes: a text part reads in the charset its Content-Type names (`partText` in `kit/lib/inboxsync.mjs`), UTF-8 when it names none or one the runtime does not know.

Mail text comes from anyone who can write to the person, and on a computer with one person the sync reads it inside the service: `htmlToText` in `kit/lib/inboxsync.mjs` takes time in step with the mail's size (no regex that searches the rest of the mail again for each opener that is never closed) and reads at most the first 2 MB of a mail's HTML (`MAX_HTML_READ`). The head, style, script and title checks match the whole opening tag name, so visible elements such as header survive. HTML comments are stripped before `display:none` blocks and self-closing tags do not count as open blocks, so commented or self-closing tags inside a hidden preheader cannot shift its close onto the outer wrapper. A hidden (display:none) tag ends at the matching close of its own whole name; without one it stays. Tests `bodyOf: a crafted HTML mail takes time in step with its size` and `bodyOf: a hidden tag ends at its own close` in `kit/test/inboxsync.test.mjs`.

A conversation's subject and the names of its people are one line (`line` in `server/inbox.ts`): a mail header's encoded word can decode to a line break, and the agents read both inside Dreamshift's own text (the manager's round, a conversation's instructions), where another line would look like Dreamshift's. Test in `server/inbox.test.ts`.

Slack follow-ups: `slackHits` accepts replies from either side in a thread already in this source's `known` keys. The other person's reply can reopen an answered thread without another mention. Match the whole thread key, never the channel alone (`server/inbox.test.ts`).

A mail without text (often only a subject) is a message like any other when it has the channel's id (`cleanMessage` in `server/inbox.ts`). Dropped, it would leave the person's own mail as the newest, and `answeredToDone` would archive the conversation unseen.

Answered conversations brought back on purpose (a due reminder in `wakeSnoozed`, the person's Back to Inbox in `updateThread`, or moved back into the Gmail inbox in `applyMirror`) record `backAt`: `answeredToDone` leaves them in the Inbox until the person writes a newer message or archives them (`server/inbox.test.ts`).

On a shared server an Inbox conversation's session is its owner's alone, listed or not (`ownerOnlyTask` in `store.ts`, used by `tasksFor` and the WebSocket in `index.ts`, as `can` in `authz.ts` says for reading it; test in `server/authz.test.ts`).

See also (notes that name the same files; read them before you change shared rules): `cards-web`.

Send timing (`server/inboxsend.ts`): the clock reads the cached outbox. Replies share a conversation draft, so a second due reply waits for a later tick while the first sends. Other conversations can send in parallel. Creating or restoring a waiting send publishes it to that cache only after the atomic write succeeds. A rejected request must never send later. Tests in `server/inboxsend.test.ts`.

The Inbox keeps at most 800 conversations (`keptThreads` in `web/inbox-rules.ts`, every `save` in `server/inbox.ts`): open ones and those a waiting send or reminder of the outbox needs go first, so a Send later or "Remind me if no reply" never loses its archived conversation (#5812). Test in `server/inboxsend.test.ts`.

Who a reply goes to is fixed at Send, in the page (`sendIt` in `web/InboxPage.tsx`): the body (mail: `mailReplyFields`) and the Undo snapshot hold the id of the message To (mail, `answeredMessage`) or the named thread (Slack, `slackDmTarget`) came from. Without an id the send takes the newest message from someone else at the time it goes out. Never choose it on the server: it can have a newer mail the page has not shown yet (#3908). Tests in `web/inbox-rules.test.ts` and `server/inboxslack.test.ts`.
Instant actions: Send (reply, forward, new mail, send later), Archive, Later, Trash, Star and Read/Unread act on the first frame and do the work in the background. A star or label that changes back later (Z, a failed call) changes only the conversation it was set on: after J/K the conversation on screen keeps its own (`toggleLabel` in `web/InboxPage.tsx`). Send clears the compose, hides the thread and opens the next one; the toast (`SendingToast`, `web/SendTiming.tsx`) shows the undo window at once, and Undo (Z) brings back the thread with its draft and cancels the held send (also while the first `POST /api/inbox/outbox` is still in flight). A reply with an undo window moves the thread to `done` locally at once and mirrors the archive to the mailbox only when the send goes out (`server/inboxsend.ts`), so Undo never touches the mailbox. With undo off, `POST /api/inbox/outbox` starts the send in the background and returns `sending`. A send's text that comes back to a reply box (Undo, Edit of a send later, a failure) waits for the conversation to load and goes above what the box holds (a newer draft, or text typed since), never over it (`givenBackText` in `web/sendlater.ts`), as the service keeps a newer draft; pass the text as sent (`b.text`) too, so a Slack reply's encoded draft from the service is not kept as a newer draft. Tests `server/inboxsend.test.ts`, `web/sendlater.test.ts`.

Calendar day boundaries (web/inboxcalendar.ts) use the first occurrence when local midnight repeats. The repeated hour belongs to the new day, as covered by web/inboxcalendar.test.ts.

Snippet name variables use the same recipient separators and quoted display names as the Inbox recipient parser.

Only supplied snippet variables are expanded. Custom fields such as {constructor} stay available to fill (web/snippets.test.ts).

Gmail's HTML mail can reference an inline image by Content-ID even when the image part has no filename. The thread view resolves it under the usual inline-image limits. Covered by kit/test/inboxsync.test.mjs.

Gmail body selection skips attached message parts and their descendants, even when they appear before the outer message body. The attachment still appears in the file list when Gmail gives it a filename; its own attachments and inline images do not (`mailParts`).

Calendar (`web/inboxcalendar.ts`): when two accounts contain the same provider event and occurrence, the agenda prefers a copy the person has not declined. The row opens that copy in its own account, and a Join link either copy has is kept. Test `web/inboxcalendar.test.ts`.

A sign-off with the name on the same line (`SIGNOFF_WORD` in `web/mailview.ts`) also folds for "Warm regards, Jane", "Best wishes, Jane", "All the best, Jane" and "Sincerely, Jane" (these four only with their comma), for "Mit freundlichen Grüßen, Jakob" and the other "Mit … Grüßen" forms, and for "Schöne Grüße, Jakob" and "Sonnige Grüße, Jakob": the words `SIGNOFF` already knows on a line of their own. Test in `web/mailview.test.ts`.

A German sign-off written with "ue" for "ü", as a keyboard or system without umlauts writes it ("Viele Gruesse", "Mit freundlichen Gruessen"), folds the same way (`SIGNOFF` and `SIGNOFF_WORD` in `web/mailview.ts`). Test in `web/mailview.test.ts`.

The sign-off words are one list, `SIGNOFF` in `web/mailview.ts`, in the app's languages ("Saludos", "Cordialement" too): the Email channel reads it through `isSignoff` (`commandOf` in `server/email.ts`), so a new word goes only there. Test in `web/mailview.test.ts`.

A plain-text mail folds its tail after a sign-off (`trimText` and `SIGNOFF` in `web/mailview.ts`); a German one is also known in Swiss spelling, "ss" for "ß" ("Freundliche Grüsse", "Mit freundlichen Grüssen", "Gruss"). The "Mit … Grüßen" forms it knows ("Mit lieben Grüßen", "Mit vielen Grüßen", "Mit sonnigen Grüßen") fold too. Test in `web/mailview.test.ts`.

English business mail's sign-offs "Thanks & Regards" and "Thanks and Regards" (also with "best", "kind" or "warm" before "regards"), "Yours faithfully" and "Respectfully" fold the tail too (`SIGNOFF` in `web/mailview.ts`), and "Thanks & Regards, Jane" with the name on the same line (`SIGNOFF_WORD`, only with its comma); the Email channel's "stop" above them stays a command. Tests in `web/mailview.test.ts` and `server/email.test.ts`.

Outlook `@mention` labels in plain-text mail (`linkify` in `web/mailview.ts`): the backwards `@` lookup runs only for `mailto:` links and stops at the nearest `@`, so an earlier `@Alice` does not swallow a later `<https://…>` link or another `@Bob Smith<mailto:…>` mention. A bare mail address takes accented Latin letters (`MAIL_CHAR`: `jürgen@…`), never other scripts: Chinese or Hindi text may stand right before it without a space. Test in `web/mailview.test.ts`.

Slack reply mentions (`toSlackText` in `web/slackview.ts`) convert `@Name`, `@here`, `@channel` and `@everyone` outside code only: inline code spans and closed fenced blocks stay as typed (their `&`, `<` and `>` escaped), so `npm install @alex/tool` in backticks is no mention; an unclosed fence is plain text, as in `parseMrkdwn`. `fromSlackText` turns a Slack reply the service gives back (a failed send, a cancelled send later, or Edit after a reload) back into typed text in the reply box, keeping `<@ID>` when the name would mention someone else. Test in `web/slackview.test.ts`.
