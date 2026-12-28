---
paths:
  - "web/api.ts"
  - "web/optimistic.ts"
  - "web/tasksync.ts"
  - "web/Connectors.tsx"
  - "web/Places.tsx"
  - "web/Terminal.tsx"
  - "web/TerminalLazy.tsx"
  - "web/termlinks.ts"
  - "web/termlinks.test.ts"
  - "web/termkeys.ts"
  - "web/termsettings.ts"
  - "web/LinkPicker.tsx"
  - "web/panellinks.ts"
  - "web/panellinks.test.ts"
  - "web/Artifact.tsx"
  - "web/Attach.tsx"
  - "web/Team.tsx"
  - "web/team.ts"
  - "server/routes/notify.ts"
  - "web/notify.ts"
  - "server/mode.ts"
  - "web/mode.ts"
  - "web/icons.tsx"
  - "web/Logo.tsx"
---

More in `web/`: `api.ts` (calls to the service), `optimistic.ts` (instant UI), `tasksync.ts` (the task list's full loads: after a reconnect until one works, every minute, when the window shows again), `Connectors.tsx` (⇧M), `Places.tsx` (⇧P), `Terminal.tsx` (paste outside the Mac: Ctrl+V, Ctrl+Shift+V and Shift+Insert go to the browser's paste instead of xterm.js's ^V, `termkeys.ts`; right click copies the selection, else pastes; #1827; xterm.js is about 320 kB, so it loads in a chunk of its own the first time a terminal opens: import `TerminalPane` from `TerminalLazy.tsx`, never from `Terminal.tsx`, and take `TermSpec` with `import type`; a sign-in terminal started from a full-screen Settings page would open behind that page, so the page closes for the sheet and comes back when the terminal ends (`termsettings.ts` (`closePageForTerm`, `reopenPageForTerm`), `startTermFromSettings`/`endTermFromSettings`/`reopenSettings` in `web/App.tsx`; the account dialog's and the Models page's keys and sign-ins use the same one-shot `reopenSettings` with `"accounts"`, and a failed start brings their page back too), `keys.ts` (`altGrText`: on Windows AltGr arrives as Ctrl+Alt, so it is typing, never a Ctrl shortcut), `LinkPicker.tsx` (L), `Artifact.tsx` (V), `Attach.tsx` (the reply box's files; each file is read at once and sent by `uploadfile.ts`: two more tries after a network failure or a 5xx, too large and unreadable files fail at once with what to do; a failed file gets a red line below the tiles that says why, and the cause goes to the client errors), `Team.tsx` + `team.ts` (multiplayer), `notify.ts` (browser notifications), `mode.ts` (texts for Mac or server), `icons.tsx`, `Logo.tsx`.

Terminal links in both the sheet and the docked pane use `terminalLinks` in `web/termlinks.ts`. Only rows xterm marks as wrapped belong together. Each row of a URL opens the full address, with the click range measured in terminal cells. Brackets follow the pair rule of a chat's links (below), as in the Inbox (`PAIR` in `web/mailview.ts`). Tests in `web/termlinks.test.ts` use the xterm buffer.

A chat's links in lists (L, ⌘K "Open a link…": `taskLinks` in `web/LinkPicker.tsx`; the side panel's outputs, `collectOutputs` in `web/Artifacts.tsx`; a message's artifact links, `artifactsIn` in `web/Artifact.tsx`; the phone apps' `ChatLinks`) end a link the agent wrote where the chat's Markdown (marked, GFM autolinks) ends it: a `.`, `,`, `;`, `:`, `!` or `?` after it is not part of it, nor the `*`, `_` or `~` of bold, italics or strikethrough around it, so `**http://localhost:5173**` lists and opens `http://localhost:5173` (`trimLinkEnd` in `web/panellinks.ts`, which is `urlEnd` of `web/urlfind.ts` in its Markdown form, tested against marked in `panellinks.test.ts`; the chat's own autolinks use the same `urlEnd` in `web/mdurl.ts`, so an apostrophe right after the host or a backtick after an address is text there too; iPhone and Android `ChatLinks` strip the same signs with their own list, `trailingPunct` and `TRAILING_PUNCT`). A bracket is part of an address only in pairs, as in the chat: `https://en.wikipedia.org/wiki/Mercury_(planet)` is one link, and the `)` of `(see https://example.com/a)` is text (`URL_RE` in `web/panellinks.ts`, which `LinkPicker.tsx` and `Artifact.tsx` use; `Artifacts.tsx` and the phone apps' `ChatLinks` have the same pairs).

See also (notes that name the same files; read them before you change shared rules): `http-server-routes`, `web-push`, `server-mode-install`, `media-images`, `first-start-tour`, `setup-checklist`, `task-list-sync`, `bots`.

The local browser pane shows a centered loading shimmer over its content during navigation. It clears when the frame or desktop webview finishes, and the error or stopped-server state takes precedence.

Identical GETs at the same time share one request (`call` in `web/api.ts`, `inFlightGets`). A failed shared GET rejects only for its callers (never as an unhandled rejection that `web/errors.ts` would report), and any write empties the map when it starts and ends, so a reload after a save never gets the answer of a read started before it. Tests `web/api.test.ts`.

Shared text helpers: one entity decoder, `decodeEntities` in `kit/lib/mailtext.mjs` (every HTML name; mail and other HTML text, and XML text: Office parts, KeePass XML, KeePassXC output with `invalid: ''`), with `tidyText` for mail (the inbox sync and the app's `readable` in `web/inbox-rules.ts`), terminal control codes go with `stripAnsi` (`web/ansi.ts`; terminal tails, stderr, sign-in outputs, the terminal pane). A ZIP's end record is found by `findEocd` in `server/officezip.ts` (also used by the password import). No new copies of these.
