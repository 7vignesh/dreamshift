---
paths:
  - "web/care.ts"
  - "ios/Dreamshift/CareView.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/ui/CarePage.kt"
  - "web/care.cases.json"
  - "server/care.ts"
  - "server/bugreport.ts"
  - "web/bugreport.ts"
  - "server/routes/care.ts"
  - "server/care.test.ts"
  - "server/carewrite.test.ts"
  - "server/schedgate.test.ts"
  - "server/retro.test.ts"
  - "web/care.test.ts"
---

Care (docs/care.md is the spec): every install keeps itself healthy, one process per person, Settings › Maintenance (`web/care.ts` + the `care` section in `App.tsx`, ⌘K "Care"; the phone apps have the same page, `ios/Dreamshift/CareView.swift` and Android's `ui/CarePage.kt`, with bug reports in it as on the web; all three run `web/care.cases.json`: change them together; the nightly line's age has the words of every "how long ago", `agoText` in `web/ago.ts`). `server/care.ts`: the person's failure log `<data>/care/<person>.json` (failed scheduled runs, gate errors and timeouts (`gateFailure` in schedgate.ts), jobs Dreamshift paused, stuck Bots (`careSweep`, hourly), turn errors; the same one within 6 h counts up; a good run of the job marks it fixed) and its pure rules; `careFailure`/`startRepairs` in `runner.ts`: the first failure of a scheduled job per day starts a repair turn in that task (`careRepairPrompt`, no card, ends like a scheduled run; waits while the task is busy, dropped after 2 h; `careRepair`, on by default, `TASKDESK_CARE_REPAIR=off`; a care log that cannot be written never throws out of `tick()`, `carewrite.test.ts`); the nightly retro job is the nightly care run (`careNightlyNote` added in `startRun`: updates through the existing update paths, the failure log, upstream reports); upstream reports of failures whose cause is in Dreamshift: a GitHub issue in `reportRepo()` without a click (`careReports`: `issue` default or `off`, with old `issue+pr` treated as `issue`), the private endpoint without a GitHub login; the masked report of `bugreport.ts`. docs/care.md "Report upstream" has the one summary of these reports (default, what needs no click, public or private, who changes it, Off); docs/bug-reports.md and docs/security-model.md say the same in short and link it (`server/care.test.ts` checks). API `server/routes/care.ts` (`GET /api/care` the one status, `POST /api/care/settings` for the person or their own sessions, failures, nightly). Tests `server/care.test.ts`, `server/schedgate.test.ts`, `server/retro.test.ts`, `web/care.test.ts`.

A queued repair waits while its chat is held (`heldNow` in `server/runner.ts`, the same check a scheduled run waits on in `freeForRun`: a running or busy turn, a reminder, a placement, a run that is just starting, its computer), its gate runs or it waits at a limit. It runs only while its chat still belongs to the person whose failure log holds it (`startRepairs`): a chat taken over since (handover.ts) drops it ("the chat has a new owner"), so the old owner's job and gate never start a turn as the new owner, who resumes the paused jobs after a look. Test `server/carerepairowner.test.ts`.

See also (notes that name the same files; read them before you change shared rules): `nightly-care-retro`, `bug-reports`.
