---
paths:
  - "server/issues.ts"
  - "server/routes/issues.ts"
  - "server/issueimport.ts"
  - "web/csvtext.ts"
  - "ios/Dreamshift/CsvText.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/CsvText.kt"
  - "server/issuetidy.ts"
  - "web/issues.ts"
  - "web/Issues.tsx"
  - "server/issues.test.ts"
  - "web/issues.test.ts"
  - "server/todos.ts"
  - "server/routes/todos.ts"
  - "web/todos.ts"
  - "web/Todos.tsx"
  - "server/todos.test.ts"
  - "server/issueblockers.test.ts"
  - "web/IssueBlockers.tsx"
---

To-dos (docs/todos.md): one system. `server/issues.ts` is the one store (`<data>/issues.json`: issues with keys, status, priority, labels, groups shared or private (Bots' companies are groups; an issue's maker and the person who does it always see it, also in someone else's private group), who does it (a person, `agent`, nobody); a task a person starts gets its own issue and it follows the task (`issueForTask`, `watchTasks`); the old to-dos move in once; done-card to-dos become issues assigned to the person, `card` links them, ticked both ways (a teammate's too), `syncCardTodos`/`pushToCard`; `GET /api/todos` leaves them out for the older phone apps unless `?cards=1`; `GET /api/todos` and `GET /api/issues` answer through `jsonCached`, so the phones' poll gets a 304 while nothing changed), `server/routes/issues.ts`, `server/issueimport.ts` (Import from Linear), `server/issuetidy.ts` (a small model names and files a quick-added issue), the rules in `web/issues.ts`, the page `web/Issues.tsx` (`#/todos`, also `#/issues`; filter button Only mine (default) · Everyone, F, the chat list's own menu (`ShowWho` in `web/SideSort.tsx`, iPhone toolbar menu, Android `ShowWhoMenu`); Board default and List, details pane, drag into Agents starts an agent; Display options, D, like Linear's: List · Board, Grouping per layout (status, who, priority, label, group; on the board the columns, a drop takes the column's value, `dropFields`), Ordering with direction and tie-breakers (`orderSorter`), Display properties; kept on this device; Done: how long done ones stay (a day, 7 days, 14 days default, all) is the person's own `doneWindow` setting on the service (`server/settings.ts`, `POST /api/settings {doneWindow}`, agents may change it; rules `DONE_WINDOWS`/`recentEnough` in `web/issues.ts`, #1465); the phone apps still have only Order and keep 14 days). What AI agents may do with a person's own to-dos (`agentTodos`: `auto`, `ask` [default], `off`; Settings › To-dos › AI agents, only the person changes it, never an agent) gates `server/prompts.ts`, `server/tools.ts` (`report_done`), and under `off` is also enforced on the server (`agentTodoRefusal` in `server/issues.ts`, `routes/issues.ts`, `routes/todos.ts`, `routes/tasks.ts`, `report_done`). Tests `server/issues.test.ts`, `web/issues.test.ts`. The page's simple sections (Overdue, Today, Next 7 days, Later) read a clock of their own that moves once a minute (`now` in `IssuesPage`, like `YourTodos` in `web/Todos.tsx`), so a to-do whose time or day passes while the page stays open moves with its label, not only at the next change of the list. To-dos are the issues I do myself: `server/todos.ts` (own to-dos, groups, the reminder timer with a push per due reminder; due times are the person’s wall clock, read in their Settings `timeZone`, `issueZone`), `server/routes/todos.ts`, the rules in `web/todos.ts`, the To-dos page and editor in `web/Todos.tsx` (`#/todos`, G T; the sidebar keeps one row with the counts; ⇧T new to-do); done-card to-dos take the same due/remind/group fields through the `todo` action. "Let an agent do it" (a row's ▷, the editor's ⌘⇧↵) hands a to-do to a new task: `POST /api/tasks` with `todo`, prompt `todoTaskPrompt`, the to-do marked `agentTask`. Tests `server/todos.test.ts`.


The phone apps port these rules (iPhone `ios/Dreamshift/Issues.swift`, Android `IssueRules.kt` + `ui/IssuesScreen.kt`): the board's lanes (`boardLaneIds`, `peopleLaneName`) and the Display rules are in `web/issues.cases.json`, which `web/issues.test.ts`, iOS `IssueRulesTests` and Android `IssueRulesTest` all run. A rule changed here changes there in the same PR, with a case in that file.

Waits for (docs/todos.md "Waits for"): `blockedBy` (ids) and `agentWhenReady` on an issue, set through `POST /api/issues/:key` (agents through `api`, also under `agentTodoRefusal`; `agentWhenReady: true` only from the to-do's own person, `remindsWhom`); `blockersFrom` in `server/issues.ts` resolves keys and refuses loops. Every `save` queues `checkWaiting`: a waiting to-do with `agentWhenReady` starts once all blockers are Done (`setWaitHooks` in `server/routes/tasks.ts`: `callApi` `POST /api/tasks` with `todo`, the person's scope; `starting` and then `agentTask` keep it to one chat). A blocker that is Won't do: it does not start, nothing else changes; a failed start clears `agentWhenReady` and logs why. The start must set `agentTask` (`startedByAgent`) before it returns, else the next save starts it again. The pure rules `blockState`, `waitsFor`, `canceledBlockers`, `makesLoop`, `blockerChoices` live in `web/issues.ts` with ports in `ios/Dreamshift/Issues.swift` and `IssueRules.kt`, all running `web/issues.cases.json` `blockers`. UI: `web/IssueBlockers.tsx` (`WaitChip`, `BlockedBy`); iPhone `WaitChip`/`waitsPart`, Android `WaitChip`/`WaitsFor`; on every app a ▷ on a waiting to-do toggles `agentWhenReady` instead of starting a chat. Tests `server/issueblockers.test.ts`.

If the store cannot read a chat's history, `syncCardTodos` keeps its linked issues until it can read the history again. Rewinding a card still reconciles its to-dos.

Linear reimport: prioritize the selected teams before capping the missing-ID lookups, or other teams can fill the 1,000-ID budget and leave the selected team's closures forever open. Use the last team key from Linear (the original issue URL for older imports), not Dreamshift's editable group or key. Spare capacity can still find issues that moved; the provider's team filter and the response check decide what may change. Tests in `server/issueimport.test.ts`.

GitHub import: GitHub ignores case in owner and repository names. Compare owner/repo#number without regard to case both when matching a to-do (`extKey` in `server/issues.ts`) and when checking for closures (`missingGithubIssues` in `server/issueimport.ts`). Keep the spelling stored on the to-do. Tests in `server/issueimport.test.ts`.

CSV import, slash dates: only valid calendar dates count when `dayFirstDates` infers the order for each due or created column. An impossible date like 31/13/2026 must not change how other rows are read. Mixed or ambiguous columns still default to month first. Test in `server/issueimport.test.ts`.

CSV import, ClickUp's dates (#4696): its date columns are Unix times, and ClickUp keeps a day without a time at 4:00 in the zone of the person who set it. `csvDate` reads such a time as the day in `tz`, the person's zone (`personZone`, Settings `timeZone`), which `importCsv` and `previewCsv` pass (the route gives the preview the person); without a known zone the service's own, as before. Test in `server/issueimport.test.ts` (the file runs in UTC, the person in India).

CSV import, zoned text timestamps: `csvDate` reads text timestamps that carry a time and zone (e.g. RFC 2822 or `"Dec 16, 2026 01:30 AM UTC"`) as the calendar day in `tz` via `wallOf`, while date-only text (`"Dec 16, 2026"`) keeps its written day. Test in `server/issueimport.test.ts`.

CSV import, ClickUp's lists (#4910): ClickUp writes Assignees and Tags as one bracketed list per cell (`[Ada Lovelace,Bob Marsh]`, `[bug,urgent]`, `[]` for none). `listCell` (`server/issueimport.ts`) takes off a pair of brackets around the whole cell before `fromCsv` splits the labels and hands the assignee cell to `personOf`; brackets inside a cell (`[WIP] docs`) stay. Without it the tags were `[bug` and `urgent]`, no name matched a person, and `[]` counted as an assignee (alone: "me", so the to-do missed the backlog).

See also (notes that name the same files; read them before you change shared rules): `http-server-routes`, `android-app`, `cards-iphone`.

CSV import, the file's encoding: each app reads the picked file's bytes itself and sends text, so the web (`web/csvtext.ts`), the iPhone (`CsvText.swift`) and Android (`CsvText.kt`) decode it by one rule with the cases of `web/csvtext.cases.json` (change the three together): a byte order mark decides (UTF-8, or UTF-16 as Excel's "Unicode Text" writes it), else valid UTF-8 is UTF-8 and anything else is Windows-1252, as Excel on Windows saves "CSV (Comma delimited)" (the CSV preview, `server/docview.ts`, does the same). Each app uses its platform's own decoders (`TextDecoder`, `String(data:encoding:)`, `Charset`), no tables of its own; Node 22 (`.nvmrc`) decodes "windows-1252" by the WHATWG table (€ for 0x80), newer Node versions may read it as Latin-1, so run the web test on Node 22. Tests `web/csvtext.test.ts`, `CsvTextTests`, `CsvTextTest`.
