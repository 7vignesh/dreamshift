---
paths:
  - "web/sendorder.ts"
  - "web/unsent.ts"
  - "web/unsent.test.ts"
  - "web/optimistic.ts"
  - "web/connection.ts"
  - "web/connection.test.ts"
  - "server/strays.ts"
  - "server/strays.test.ts"
  - "server/uploadorder.test.ts"
---

`web/sendorder.ts`: one task's sends go out one after the other, like WhatsApp (a text typed while a voice message or files still upload reaches the service after them; a send waits at most 2 min for the one before it); the phone apps do the same (iPhone `SendOrder`, Android `Store.inOrder`). The reply route answers before the message is in the session, so the service keeps the order too: `deliver` (`server/runner.ts`, map `delivering`) lets a task's next message wait until the one before it is in the session or has started its turn; a message with files is in the session only after its files are copied to the owner (shared server) or the person's computer (`uploadsForSession`). Tests `server/uploadorder.test.ts`. `server/strays.ts` (Linux): processes a command leaves behind in a session of their own (`op daemon`, a `dbus-daemon`) are found by a unique entry in their environment (a run's temp folder) and ended with the command; without `/proc` (macOS) it reads `ps -E`. Tests `server/strays.test.ts`.

A sent message shows at once as `local` (`web/optimistic.ts`; while its call runs a quiet "Sending…" fades in after 0.6 s in the place of the message's toolbar, the same height: no flash for a send that gets through at once and no jump when it settles) and settles against the service (`web/unsent.ts`, tested), also across a restart of the service or a reconnect: its event (matched by text, trimmed) replaces it in any state; only an event at least as new as the newest one the chat had when it was sent counts (event times are the service's clock): an older page of the chat (scrolling up, Show earlier items, ⌘F, a quote) brings earlier messages that were never in `seen`, and an earlier message with the same text, or any earlier voice message, never settles a "Not sent" one (#3724); after an OK from the service the local bubble goes after the next full load of the chat (`loaded`, called by `loadEvents` in `App.tsx`, which tries again after a reconnect) or 15 s online; a call that did not get through within the request rule of every app (`web/connection.ts`, the cases of `web/connection.cases.json` that the iPhone and Android run too: a keyed send goes out again in tries of at most 10 s for 30 s with the same Idempotency-Key; the network, a timeout, a proxy's 502/503/504 or the Dreamshift network's own 502 count as no answer, the service's own error answer never) keeps the bubble as "Not sent" with Retry (the same call again) and Edit (text back into the reply box), and no draft copy (`KeptUnsent`); a refusal of the service takes it back into the reply box as before. In a team task the copy must come from the same person (`person`): another person's voice message or identical text never settles mine, so a send that failed stays "Not sent" with Retry; the same holds for dictated text sent before it was ready (`web/unsent.test.ts`). Text still "Not sent" when the page goes is put into the reply box's draft.
