---
paths:
  - "web/InboxPage.tsx"
  - "web/mailcompose.ts"
  - "web/mailview.ts"
  - "web/public/channels/**"
  - "server/inboxsync.ts"
  - "kit/lib/inboxsync.mjs"
  - "kit/lib/mailtext.mjs"
  - "server/inbox.ts"
  - "server/inboxsend.ts"
  - "server/inboxsend.test.ts"
  - "server/routes/inbox.ts"
  - "web/inbox-rules.ts"
  - "server/inbox.test.ts"
  - "web/inbox-rules.test.ts"
  - "kit/test/inboxsync.test.mjs"
  - "web/inboxsearch.ts"
  - "web/inboxcalendar.ts"
  - "web/snippets.ts"
  - "web/sendlater.ts"
  - "web/slackview.ts"
  - "web/MailBody.tsx"
  - "shared/links/contenthref.ts"
---

The Inbox (docs/inbox.md): every message other people send the person, in one list like Superhuman (`#/inbox`, G M; `web/InboxPage.tsx`, channel logos in `web/public/channels/`): a conversation opens with its whole thread (mail thread, Slack sub-threads nested, plain chats as far back as known) and the chat of its own agent beside it. Dreamshift reads Gmail and Slack itself in code every 2 minutes with the person's own connector sign-ins, no agent or model call (`server/inboxsync.ts`, `kit/lib/inboxsync.mjs` run as the person, a cursor per channel in `source.sync`, `POST /api/inbox/sync`, `GET /api/inbox/connectors` for one-click channels; `TASKDESK_INBOX_SYNC=off`); other channels can be filled through `POST /api/inbox/threads` (`server/inbox.ts`, `server/routes/inbox.ts`, rules in `web/inbox-rules.ts`). Send on Gmail and Slack sends the approved text in code too (`sendInCode`, Gmail reply-all in the same thread, Slack always as a thread reply); other channels through the conversation's agent. Each conversation's agent sorts it (Needs you, Draft ready, Handled, FYI, Done) by the person's sorting rules (`rules`, `POST /api/inbox/rules`, person only) and its memory; The Inbox mirrors the mailbox both ways: Done, snooze, read and unread go to Gmail in code (Slack: read), and the Gmail inbox (archived, back, read) comes back with every sync (`mirrorActions`, `mirrorInCode`, `applyMirror`). The list is one thin line per conversation, a thread is a Superhuman-style stack (`foldThread`). A row whose session the person wrote to (`listed`) shows that session's own row mark (`RowMark`, `markOf` from App's `inboxMark`): the wave while it works, "?" when it is their turn, the same as in the task lists; untouched sessions show none. Each conversation has its own session (`thread.task`, `channel: 'inbox'`, hidden from the lists, no push or orchestrator): a new incoming message starts it at once on a cheaper model (`draftModel`, Sonnet on Claude, the fast model of Codex or Antigravity, a mini/flash-class model elsewhere, else the provider's own default, never a Claude name on another provider; `auto` in inbox.json, Channels and style › Drafts on their own), it researches and writes the draft or says what it needs (`waits`), and its reasoning is its chat; Send goes to it and it sends only the exact text (`sendNote`, then `/sent`). Each channel has its own writing-style profile, studied in a session of its own when the channel is added (`styleStudyPrompt`, fixed `STYLE_SECTIONS`) and given to each conversation's agent (`inboxThreadNote` in `prompts.ts`, `inboxAppend` in `runner.ts`). Tests `server/inbox.test.ts`, `web/inbox-rules.test.ts`, `kit/test/inboxsync.test.mjs`.

Experimental beta — not ready to use: Inbox is off by default for new users and hidden across the UI (sidebar, command palette, keybindings, Bots, Personal Assistant note) until explicitly enabled in Settings › App › Advanced (`features.inbox`). Direct navigation to `#/inbox` or `#/inbox/snippets` shows a turned-off gate and does not auto-enable it. Existing users who already have Inbox threads or channels keep working unless they switch it off.

New mail uses the same recipient separators for address parsing, contact suggestions and validation (`splitAddressList` in `web/mailview.ts`), and the send path splits on the same ones (`splitAddresses` in `kit/lib/inboxsync.mjs`, for New mail and a reply's or forward's typed To and Cc): a comma, or a semicolon as Outlook copies a list. A comma or semicolon inside a quoted display name stays part of that recipient, including while the name is still being typed. Both synced messages (`gmailThread`) and the thread view (`readMail`) split an address header before decoding it and quote a decoded name with a comma (`addressHeader`), so recipients, contact suggestions and compose keep one person. Snippet name variables (`varsFor` in `web/snippets.ts`) use the same split; only supplied variables are expanded (`fillSnippet`), others stay as fields to fill.

A mail header's encoded words (`decodeWords` in `kit/lib/inboxsync.mjs`) read as one run of bytes when they stand next to each other in the same charset: mailers split a long subject or name inside a letter. Test `decodeWords` in `kit/test/inboxsync.test.mjs`.

Inbox search's from:/to: (`personHas` in `web/inboxsearch.ts`): a bare domain matches only an address's own domain or a subdomain of it, and a value shaped like a domain also matches an address's whole local part when the person's name there has its words (`namedLocalPart`: from:jane.doe finds "Jane Doe" <jane.doe@example.com>; github.com@evil.example is not from:github.com). A space after an operator's colon does not count (`from: jane`). Tests in `web/inboxsearch.test.ts`.

A synced mail keeps its Cc header next to To (`cc` on the message: `gmailThread` in `kit/lib/inboxsync.mjs`, `cleanMessage` in `server/inbox.ts`, `InboxMessage` in `web/inbox-rules.ts`). The search's to:/cc: (`searchParticipants`) and New mail's suggestions (`contactsOf` in `web/mailcompose.ts`) read both; read only `to` again and nobody in Cc is found or suggested. Tests in `web/inboxsearch.test.ts`, `web/mailcompose.test.ts` and `kit/test/inboxsync.test.mjs`.

Slack's text search does not know Dreamshift's Inbox or Archive state. After the provider returns results, the search route uses the known thread's current folder for `in:inbox` and `in:archive`; unknown hits remain available in unscoped searches. `-in:inbox` and `-in:archive` leave out only that folder, so Later conversations stay (`excludeInbox`, `excludeDone`). Gmail's folder operators still run at Gmail. Tests in `server/inboxsearch.test.ts`.

Gmail gives each mail part's own bytes: a text part reads in the charset its Content-Type names (`partText` in `kit/lib/inboxsync.mjs`), UTF-8 when it names none or one the runtime does not know. `mailParts` picks the body (attached messages are never the body) and the thread view resolves inline images by Content-ID; cases in `kit/test/inboxsync.test.mjs`.

Mail text comes from anyone who can write to the person, and on a computer with one person the sync reads it inside the service: `htmlToText` in `kit/lib/inboxsync.mjs` takes time in step with the mail's size (no regex that searches the rest of the mail again for each opener that is never closed) and reads at most the first 2 MB of a mail's HTML (`MAX_HTML_READ`). Tests `bodyOf` in `kit/test/inboxsync.test.mjs`.

A conversation's subject and the names of its people are one line (`line` in `server/inbox.ts`): a mail header's encoded word can decode to a line break, and the agents read both inside Dreamshift's own text (the manager's round, a conversation's instructions), where another line would look like Dreamshift's. Test in `server/inbox.test.ts`.

Slack follow-ups: `slackHits` accepts replies from either side in a thread already in this source's `known` keys. The other person's reply can reopen an answered thread without another mention. Match the whole thread key, never the channel alone (`server/inbox.test.ts`).

Slack threads: every read of a thread (the sync's thread and DM sub-threads, the thread view's) goes through `threadReplies` in `kit/lib/inboxsync.mjs`: its first message and the newest replies, pages capped. Never a single `conversations.replies` page: Slack sends oldest first (`kit/test/inboxsync.test.mjs`).

A mail without text (often only a subject) is a message like any other when it has the channel's id (`cleanMessage` in `server/inbox.ts`). Dropped, it would leave the person's own mail as the newest, and `answeredToDone` would archive the conversation unseen.

Answered conversations brought back on purpose (a due reminder in `wakeSnoozed`, the person's Back to Inbox in `updateThread`, or moved back into the Gmail inbox in `applyMirror`) record `backAt`: `answeredToDone` leaves them in the Inbox until the person writes a newer message or archives them (`server/inbox.test.ts`).

A conversation's session follows the conversation in one place, `server/inboxsync.ts`: `archiveSession` puts it away with a Done (the person's Done in the Inbox stops it first; a Done in Gmail leaves a working or asking one alone), `unarchiveSession` brings it back (back from Done, a message to it), and the mirror of a Done the sync made is `mirrorActions` from open to done. `doneInInbox` in `web/inbox.ts` stays: a conversation done by the agent or because the person answered last keeps its session, which must not open as the next task.

On a shared server an Inbox conversation's session is its owner's alone, listed or not (`ownerOnlyTask` in `store.ts`, used by `tasksFor` and the WebSocket in `index.ts`, as `can` in `authz.ts` says for reading it; test in `server/authz.test.ts`).

Instant actions: Send (reply, forward, new mail, send later), Archive, Later, Trash, Star and Read/Unread act on the first frame and do the work in the background. A star or label that changes back later (Z, a failed call) changes only the conversation it was set on: after J/K the conversation on screen keeps its own (`toggleLabel` in `web/InboxPage.tsx`). Send clears the compose, hides the thread and opens the next one; the toast (`SendingToast`, `web/SendTiming.tsx`) shows the undo window at once, and Undo (Z) brings back the thread with its draft and cancels the held send (also while the first `POST /api/inbox/outbox` is still in flight). A reply with an undo window moves the thread to `done` locally at once and mirrors the archive to the mailbox only when the send goes out (`server/inboxsend.ts`), so Undo never touches the mailbox. With undo off, `POST /api/inbox/outbox` starts the send in the background and returns `sending`. A send's text that comes back to a reply box (Undo, Edit of a send later, a failure) waits for the conversation to load and goes above what the box holds (a newer draft, or text typed since), never over it (`givenBackText` in `web/sendlater.ts`), as the service keeps a newer draft; pass the text as sent (`b.text`) too, so a Slack reply's encoded draft from the service is not kept as a newer draft. Tests `server/inboxsend.test.ts`, `web/sendlater.test.ts`.

Cancelling a scheduled reply preserves a newer draft and restores a still-future snooze if the conversation is still in Done and has no new snooze. See `server/inboxsend.test.ts`.

A Gmail forward leaves the conversation's reply draft alone. In `sendHeld` (`server/routes/inbox.ts`), use the forward's own status for the outbox. A failed reply draft can still be there after Gmail accepts the forward. Test in `server/inboxsend.test.ts`.

For a Gmail forward, `sendInput` keeps the selected message id even after it falls out of the local history. `pickMessage` checks the full Gmail thread before fetching attachments or building the forward. If that message is gone, fail the send. The file numbers belong only to the selected message. Tests in `server/inboxsend.test.ts` and `kit/test/inboxsync.test.mjs`.

Send timing (`server/inboxsend.ts`): the clock reads the cached outbox. Replies share a conversation draft, so a second due reply waits for a later tick while the first sends. Other conversations can send in parallel. Creating or restoring a waiting send publishes it to that cache only after the atomic write succeeds. A rejected request must never send later. Tests in `server/inboxsend.test.ts`.

The Inbox keeps at most 800 conversations (`keptThreads` in `web/inbox-rules.ts`, every `save` in `server/inbox.ts`): open ones and those a waiting send or reminder of the outbox needs go first, so a Send later or "Remind me if no reply" never loses its archived conversation. Test in `server/inboxsend.test.ts`.

Who a reply goes to is fixed at Send, in the page (`sendIt` in `web/InboxPage.tsx`): the body (mail: `mailReplyFields`) and the Undo snapshot hold the id of the message To (mail, `answeredMessage`) or the named thread (Slack, `slackDmTarget`) came from. Without an id the send takes the newest message from someone else at the time it goes out. Never choose it on the server: it can have a newer mail the page has not shown yet. Tests in `web/inbox-rules.test.ts` and `server/inboxslack.test.ts`.

The titles a snippet's `{first_name}` skips before a name (`TITLES`, `ARABIC_TITLES`, `DIPLOMA`, `ACADEMIC` and the degrees after it, `SUFFIX`, in `web/snippets.ts`) are frozen: a new title or a new language is a feature, not a bug fix; open an issue first and change the lists as one planned step, never one title per pull request.

Calendar (`web/inboxcalendar.ts`): when two accounts contain the same provider event and occurrence, the agenda prefers a copy the person has not declined. The row opens that copy in its own account, and a Join link either copy has is kept. Test `web/inboxcalendar.test.ts`.

Sign-offs are one list, `SIGNOFF` and `SIGNOFF_WORD` (the name on the same line) in `web/mailview.ts`, in the app's languages: a plain-text mail folds its tail after one (`trimText`), and the Email channel reads the same list through `isSignoff` (`commandOf` in `server/email.ts`), so a new word goes only there, with a case in `web/mailview.test.ts`. The lists are frozen: a new sign-off, a new spelling of one or a new language is a feature, not a bug fix; open an issue first and add the words as one planned step, never one sign-off per pull request (eight PRs grew `SIGNOFF` and `SIGNOFF_WORD` a word at a time).

Plain-text mail links (`linkify` in `web/mailview.ts`): Outlook's `@mention` labels link only their own `mailto:` and never swallow an earlier or later link, and a bare mail address takes accented Latin letters (`MAIL_CHAR`), never other scripts. Where a web address ends is one rule for every finder of links in plain text (mail, calendar Join links, terminal, chat links, invite links, Slack replies, messenger texts): `urlChar` and `urlEnd` in `web/urlfind.ts` (a sentence's mark, a quote, `*`, a backtick, a `)` or `]` without its opening one and an apostrophe right after the host stay text; tests in `web/urlfind.test.ts`). Test in `web/mailview.test.ts`.

Slack reply mentions (`toSlackText` in `web/slackview.ts`) convert `@Name`, `@here`, `@channel` and `@everyone` outside code only: inline code spans and closed fenced blocks stay as typed (their `&`, `<` and `>` escaped), so `npm install @alex/tool` in backticks is no mention; an unclosed fence is plain text, as in `parseMrkdwn`. `fromSlackText` turns a Slack reply the service gives back (a failed send, a cancelled send later, or Edit after a reload) back into typed text in the reply box, keeping `<@ID>` when the name would mention someone else. Test in `web/slackview.test.ts`.

Reviews: a fix to the mail, Slack or HTML parsing here (`kit/lib/inboxsync.mjs`, `web/mailview.ts`, `web/slackview.ts`) for one more cut boundary, a rare MIME or encoding shape or a rare markup is taken only with a real person's report and a test of a few lines (CONTRIBUTING.md, "Edge cases in text handling"); without one it is closed. Add new rules here as rules, not as one more case.

See also (notes that name the same files; read them before you change shared rules): `cards-web`.

Links in outside content (Office previews in `server/docview.ts`, mail in `web/MailBody.tsx`, Slack messages in `web/slackview.ts`) stay links only by one rule, `contentHref` in `shared/links/contenthref.ts`: web pages, mail, phone and anchors in the page; anything else (taskdesk:, file:, javascript:, an app's own scheme) becomes plain text. Links an agent sends go by `safeHref` in `web/links.ts` instead. Test `shared/links/contenthref.test.ts`.
