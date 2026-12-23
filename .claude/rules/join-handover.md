---
paths:
  - "server/joinhandover.ts"
  - "server/routes/joinhandover.ts"
  - "electron/joinhandover.cjs"
  - "server/movedsignin.ts"
  - "server/joinhandover.test.ts"
  - "server/joinhandover-mac.test.ts"
  - "electron/joinhandover.test.cjs"
---

The move at the join (`server/joinhandover.ts` the design and pure parts, `routes/joinhandover.ts`, `electron/joinhandover.cjs`): when the desktop app showed its own service and joins a server (`joinServer` in `main.cjs`), it writes a one-time key into the local service's data folder (`armHandover`, 0600; the service takes it once, only within 2 minutes, `takeHandoverKey`: any local program reaches the service, and the bundle carries every connector key), reads `GET /api/join-handover/bundle` with it and posts it through the join helper's proxy to `POST /api/join-handover` on the server, before the relaunch. The server takes the name (people.json), the person's own settings, the tour (counts as done: `onboardedAt`, so it never starts again), the checklist marks, connectors with keys, memory and CLAUDE.md through the kit (`_import-from-computer`), and starts the setup session again with its chat so far (`startMovedSetup` in `routes/setup.ts`) and a note (`movedNote`). The computer's setup-token Claude accounts (long-lived, no rotation) move too and become the person's own accounts, shared with nobody (`adoptMovedAccount` in `accounts.ts`; refused when Anthropic's profile names another account). Claude Code's own login and the GitHub login are never copied (rotating refresh tokens; a plain gh token is signed out by `onlyAppLogin`): `server/movedsignin.ts` starts both sign-ins right after the move and puts ONE card into the moved session (Claude: the `setup-token` link, the code pasted into the card goes to the flow via `claudeCodeReply` in the reply route, never to the agent; GitHub: the App's device code); the session resumes once an account is in. The same bundle twice is applied once; the person's own app only (403 for agents). Tests `server/joinhandover.test.ts`, `server/joinhandover-mac.test.ts`, `electron/joinhandover.test.cjs`.

After the join, a shared server shows the person a one-time notice that its chats are shared: teammates can read their chats and write in them, and what they send waits for the person's OK (`GET /api/me` `sharedChats` until `POST /api/me/shared-chats-seen`; docs/cards.md, "A teammate's message").
