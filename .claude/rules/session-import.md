---
paths:
  - "server/sessionimport.ts"
  - "server/sessionimport.test.ts"
  - "server/routes/sessionimport.ts"
  - "kit/lib/sessions.mjs"
  - "kit/test/sessions.test.mjs"
  - "web/ImportSessions.tsx"
  - "web/sessionpick.ts"
  - "web/sessionpick.test.ts"
  - "web/css/import-sessions.css"
---

Bring in sessions (`server/sessionimport.ts`, `routes/sessionimport.ts`, `GET`/`POST /api/session-import`): the person's own Claude Code, Codex and Antigravity sessions from outside Dreamshift become tasks. The scanner is the kit's `taskdesk sessions list|show` (`kit/lib/sessions.mjs`: `~/.claude/projects` without Agent SDK sessions (`entrypoint: sdk-*`), `~/.codex/sessions` without `codex exec`/SDK runs, plain `.jsonl` and the `.jsonl.zst` Codex compresses older rollouts to (node:zlib zstd; the plain one wins while both are there), the agy CLI's `conversation_summaries.db` via node:sqlite without Dreamshift's own calls; the list reads only each file's head and tail, of a compressed rollout only the decompressed head with its mtime as the last entry's time; show streams a Codex rollout line by line, as one can outgrow a string; one Codex thread can span several rollouts, `rollout-…-<thread id>_<rollout id>`, after a resume past a page, a revert or a fork: one session per thread from its newest rollout (the one Codex writes on, as its state database says too), read back through each `history_base` up to its `end_ordinal_exclusive` (`codexLineage`, Codex's rollout lineage), titled from where the thread began), run in process on a single-user install, as the person through `kitJson` on a shared server, and on a paired Mac through the named actions `sessions.list`/`sessions.show` (`server/macactions.ts`, under the Mac guard like any job). Every session id a task ever had is in `<data>/own-sessions.json` (`ownSessionIds` in `store.ts`) and is never offered. A task gets the title, folder (`localFolder`: a computer's path mapped below the person's home here, else home), the last 80 messages as its chat, an `import` activity row and `imported`; a session of this machine whose engine is set up keeps `sessionId` + `sessionProvider` and resumes as it is, every other one keeps its id with a differing place or provider, so the runner's handover gives a new session the conversation. UI `web/ImportSessions.tsx` (rules `web/sessionpick.ts`, tested): first a choice of one-line `TourChoice` cards, Bring in all (A, default), Pick which (P), Skip (N, tour only); only Pick shows the list, grouped by day (`grouped`, `dayGroup`; a row's age is `agoText` of `web/ago.ts`, the words every place uses, with the date from two weeks on; its words, its date and the engine list follow the UI language; a date of another year names its year, `web/dayyear.ts`), Space/X ticks, A all or none, ↵ brings in, Esc back. Shown in the first-start tour after the model (`sessions`, this app's own screen like `import`, not a step of `server/onboarding.ts`; its keys pass through `bindKeys` first) and in Settings › Maintenance (⌘K "Bring in sessions"). Web chats (claude.ai, ChatGPT, Gemini) have no export API and are not offered. Tests `server/sessionimport.test.ts`, `kit/test/sessions.test.mjs`, `web/sessionpick.test.ts`.

Codex session titles and imported messages leave out Codex Apps page events that carry nothing; a message that also holds a request stays whole.

Batches: one POST brings in at most `MAX_PICKS` (100; picks past it come back in `failed`, never dropped unanswered), so the app sends the picks in batches of `PICKS_PER_REQUEST` (`batches` in `web/sessionpick.ts`) and adds up the answers; a batch that fails after others came in counts its picks and the rest as failed with that error.

Of several copies of a Claude Code session, the newest one that can be read is imported.

Of a Claude Code session only the person's own words count: command output (`<bash-input>`, `<bash-stdout>`, `<local-command-stderr>`, …) and notes on background tasks, side sessions and CI runs (`<task-notification>`, `<side-sessions-event>`, `<ci-monitor-event>`) are left out; a `<system-reminder>` in front of the person's words is cut off and the words stay. Cases: `kit/test/sessions.test.mjs`.

See also: `first-start-tour`, `computer-channel`, `providers-engines`.
