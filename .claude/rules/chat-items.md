---
paths:
  - "shared/contracts/**"
  - "scripts/gen-contracts.ts"
  - "shared/items/chatitem.ts"
  - "shared/items/chatitem.test.ts"
  - "server/phoneitems.ts"
  - "server/phoneitems.test.ts"
  - "shared/items/itemonly.cases.json"
  - "ios/Dreamshift/ItemFields.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/api/ItemFields.kt"
  - "ios/Dreamshift/Gen/**"
  - "android/app/src/main/java/dev/taskdesk/mobile/gen/**"
---

# Chat items: one typed contract for every chat row

- **The contract** is `shared/contracts/chatitem.schema.json` (JSON Schema, the subset `scripts/gen-contracts.ts` reads). One union `ChatItem` by `type`; every item has `id`, `type`, `at`, `status` and the label fields (`labelKey`, `vars`, `subs`, `icon`, `act`). Change the schema, then run `node scripts/gen-contracts.ts`: it writes `shared/contracts/chatitem.gen.ts`, `ios/Dreamshift/Gen/ChatItem.swift` and `android/.../mobile/gen/ChatItem.kt`. Never edit those by hand; `shared/contracts/contracts.test.ts` fails when they are stale (or run `node scripts/gen-contracts.ts --check`).
- **Readers are lenient.** An unknown `type` reads as `UnknownItem` / `.unknown` and the app skips it; an unknown enum value reads as `UNKNOWN` (required) or missing (optional); a broken field reads as its default. A new item type or value never breaks an older app. Shared cases for all three: `shared/contracts/chatitem.cases.json`.
- **One converter.** `toItem(event)` in `shared/items/chatitem.ts` turns every stored `ChatEvent` kind (server/store.ts, also old shapes and the phone's slim events) into an item. Pure, never throws, null for a kind no app shows. A new event kind or field: add it there and a case in `chatitem.test.ts` (a test fails when a stored kind has no case; a fuzz run checks every item against the schema).
- **Dual-write on the wire, not on disk.** The server adds `item` next to the older fields when it serves an event: `GET /api/tasks/:id/events` (all forms), the phone's `slimEvents` (outputs cut to the phone's size) and the live `event` messages (server/index.ts). Stored events stay as they are. A served `status: running` means "no result yet": the apps still show a step of a turn that is over as stopped.
- **What the engines say** goes on the stored event where it is made (runner.ts, antigravity.ts): a tool's `status` and `exitCode` (Claude's tool result, Codex's item status and exit code, ACP's tool status), an agent text's `phase` (Claude: `commentary` when a tool call follows, `final_answer` at a good end of the turn; Codex says none), a message's `origin` (a scheduled run: `automation` with its job).
- **Who reads it.** The web reads `item` when present (ToolSteps: failed and running) and falls back to the older fields. The phone apps ask their events page with `item=1` (iOS `API.eventsPath`/`foldEvents`, Android `ChatPage.path`/`Api.foldEvents`; also `fold=` and `before=` pages) and render from the item: every decoded event is filled from its item (`filledFromItem` in iOS `ItemFields.swift`, `ItemFields.fill` on Android), field by field where the event leaves one out, so the views keep reading one set of fields; a few read the item directly (keep, a thought, an exit code, a file change, a notice's action, a message's origin). An older server's event keeps its own fields (a tool step is filled only when it has no label of its own).
- **The item-only page** (`server/phoneitems.ts`, after slimEvents and the fold, which reads the event's text, act and tone): a tool step goes as `id`, `at`, `kind`, `name`, `summary`, `isError`, `quiet`, `running`, `sub` plus its item, which then carries the phone's cut fields exactly as the older shape had them (label fields, `args` = the opened step's lines, `cmd` for a non-shell command argument, `command`, `output`, a thought's `text`, an edit's `added`/`removed`); any other event leaves out each field its item holds with the same value (`SAME`, per kind) and the fields no app decodes (`sessionId`, `parentUuid`, `freshSession`, `origin`). A new pair in `SAME` goes into both apps' fill and `shared/items/itemonly.cases.json` in the same change (`TASKDESK_WRITE_CASES=1 node --test server/phoneitems.test.ts` writes it; iOS `ItemFieldsTests`, Android `ItemFieldsTest`). An old stored activity or compaction row without a label of its own shows the item's label. A step list's input (`args` on the event) stays out (the apps show Task.plan and load the input on demand). Builds without the flag get the older shape unchanged; the flag is part of the route's ETag.
- **Cards stay on the older fields:** a card's content (options, links, commands, fields, next steps, a stack's cards) is a model of its own that the item has no place for; the item carries its kind, state, title and closing reason, and only the question/summary/title and `closed` go once.
- **Removing the older fields** happens only when no phone still needs them: no phone seen in the last 30 days (Settings › Versions, `seen-devices.json`, from `GET /api/track`) runs a build below the first one that sends `item=1` (track it as an issue). Until then the page without the flag keeps both.
