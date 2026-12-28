---
paths:
  - "kit/lib/memstore.mjs"
  - "kit/test/memstore.test.mjs"
  - "server/memory.ts"
  - "server/memory.test.ts"
  - "server/routes/memory.ts"
  - "server/memoryday.ts"
  - "web/Memory.tsx"
  - "server/retro.ts"
  - "kit/lib/memsync.mjs"
  - "kit/lib/meshlive.mjs"
---

Memory (docs/memory.md is the spec): one memory per person that every engine shares, a folder of notes in their home (`~/.taskdesk/memory`, the format of Claude Code's own auto memory). `kit/lib/memstore.mjs` the store and its rules (save checks type, sizes, secrets, near duplicates; a `name` that is an existing note's file name updates that note as it is named (Claude Code's own `feedback_testing.md`, the import's `<name>--<project>`, which can be far longer than a slug: `memory_save` and `/api/memory/notes/<name>` take names up to 200 characters), only a new note's name is a slug (`slugOf`: the kit's `slug` from `lib/util.mjs` cut to 60); a name with letters of another script gets a sha1 prefix (`office-<hash>`, `note-<hash>` when nothing Latin is left), so two notes never share a name and the second never replaces the first; near duplicates compare words of every script; forget to `.trash/` with a tombstone; every file the store writes goes through `writeFileAtomic` in `kit/lib/util.mjs` (temp file and rename, a note's own time kept on import, a MEMORY.md linked into a dotfiles repo stays a link; the kit's other whole-file writes such as the GitHub token, usage, mesh known_hosts and the sealed Microsoft cache use it too, only `memory-io.mjs` keeps its own because it runs alone on the server); MEMORY.md lines change only through `Store.indexEdit()` (a save and both imports: the note's line replaced where it stands or added at the end, the file written once); the import of Claude Code's own memory folders and pointing Claude Code at the store, `adoptClaude`; `taskdesk memory <op> --json`; search folds words like every search, `kit/lib/fold.mjs`, and its excerpt starts at an original character and is cut with `cutText`; tests `kit/test/memstore.test.mjs`); `server/memory.ts` the mode (Settings › Memory, ⇧J, `settings.memory`: taskdesk by default, native, off; `TASKDESK_MEMORY`), Claude Code sessions get the store as `autoMemoryDirectory`, Codex, Antigravity and Claude Code on other places get the index each turn (`memoryNote` in `prompts.ts`) and the taskdesk tools `memory_search`, `memory_read`, `memory_save`, `memory_forget` (`tools.ts`); on a shared server every operation runs as the person through the kit (`kitJson`); the import every 6 h (tests `server/memory.test.ts`). `routes/memory.ts` `/api/memory` (also `day`, the person's messages of the day, `memoryday.ts`), `web/Memory.tsx` (the notes list: search, type filters with counts once there are more than 12 notes, the first 12 then "Show 12 more" / "Show all", `NOTES_PAGE`; a note that is open stays shown). The nightly retro's step 5 keeps it right (captures the day's facts, merges, removes stale notes, index under 4 KB; `promptFix` in `retro.ts` gives existing retro jobs the new prompt). `memsync.mjs` syncs the stores of the computer and the server and passes a forget across (tombstones).

The nightly curator reads up to 400 of the person's newest messages across all eligible tasks, grouped by task with each message's preceding agent text (`dayMessages`, tested in `server/memory.test.ts`).

On the Dreamshift network the sync host is the server's network name and ssh goes through the desktop app's loopback forward (`kit/lib/meshlive.mjs`, read at every run and only while the app that wrote it runs, server host keys pinned, the person's own ssh config for that name wins; skipped quietly while the app is closed).

See also (notes that name the same files; read them before you change shared rules): `nightly-care-retro`, `taskdesk-network-mesh`.

The Settings › Memory list shows a note's `updated` day (YYYY-MM-DD) as that calendar day in the person's own time zone (`parseDay` in `web/calendar.ts`), never as midnight UTC, which showed the day before west of UTC (tested in `web/calendar.test.ts`). The day is written the same way: a save or an import of a Claude Code note without one writes the day where the person is (their Settings `timeZone`, passed by `memoryOp`; else this computer's own day), never the UTC day, which was tomorrow every evening west of UTC (tested in `server/memory.test.ts`).

An import that updates a note (`importClaude` or `importOthers`) also updates its index line in `MEMORY.md`, keeping the line's title and taking the note's new description (leaving hand-written lines without `[title](file.md)` as they are, like `Store.save`).

A Codex group's folder (`applies_to: cwd=…`, `codexItems`) goes up to the `;` (or the next `key=`, or the line's end), so a name with spaces stays whole.
