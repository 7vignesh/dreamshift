---
paths:
  - "web/exportmd.ts"
  - "web/exportmd.test.ts"
  - "server/routes/tasks.ts"
  - "server/mobile.ts"
  - "ios/Dreamshift/TaskDetailView.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/ui/ChatScreen.kt"
---

Export as Markdown: a task's chat as a `.md` file, on every client. The server renders it: `GET /api/tasks/:id/export.md` (`routes/tasks.ts`, the `read` permission like the chat; `text/markdown`, `Content-Disposition` with `exportDisposition` of the title) with `eventsToMarkdown` of `web/exportmd.ts` (pure, tested in `web/exportmd.test.ts`). The phone listener allows the route (`allowed` in `server/mobile.ts`).

- What goes in: what the chat shows. Title (`#`), folder (`Folder:`, not for incognito tasks), the person's messages (quotes, attachments as paths, picked elements; a message that only picked a card's option or a next step is left out, the card shows it), the agent's replies (citations cleaned, replies around tool runs joined), question and decision cards with the pick and note (a card with several questions, `more`: every question with its options, the answers stay in the message that follows), done cards with to-dos and picked steps, errors. Never tool calls, commands, status, orchestrator, activity, compaction or slash rows, and no hidden (`rewound`, `cancelled`, `replaced`) events.
- An unfinished top-level Markdown fence in a chat message, a question card's question or context, or a done summary is closed at that block’s boundary so the following checklist or chat turns stay visible. A decision card is one list item: its further lines are indented, after a question of several lines the pick goes on a line of its own and a note of several lines goes under it as a quote, so a code block in either stays in its card (a fence with the pick behind it closes nothing).
- Web and desktop app: M, the chat's ⋯ menu and ⌘K "Export as Markdown" (`exportMarkdown` in `web/App.tsx`, `api.exportMarkdown` saves the file; the desktop app puts it straight into Downloads, no Save dialog, `electron/downloads.cjs`), in the `?` help under "This chat".
- iPhone: the task's ⋯ menu › Export as Markdown fetches the route and opens the share sheet with the file (`exportMarkdown`, `ExportedFile` in `TaskDetailView.swift`).
- Android: the chat menu › Export as Markdown (`TaskActions.exportMarkdown`, `Store.exportMarkdown`): the file in `cache/export` through the FileProvider and an `ACTION_SEND` chooser.
- The file name: the title's letters, marks and digits of every script (not only a-z), lower case, NFC, each other run one `-`, at most 60 code points, `task` when nothing is left. `exportFileName` (web), `ExportName.of` (Android) and `ExportedFile.name` (iPhone) follow the same rule (the letter classes of `safeFileName` in `server/filenames.ts`, #1983). The header is `filename="<ASCII or task.md>"` plus `filename*=UTF-8''<percent-encoded>` (`exportDisposition`: Node refuses a non-Latin-1 header value); `api.exportMarkdown` reads `filename*` first.
