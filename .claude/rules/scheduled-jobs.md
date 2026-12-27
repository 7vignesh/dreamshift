---
paths:
  - "server/addjob.ts"
  - "server/cronzone.ts"
  - "server/routes/settings.ts"
  - "server/straycron.ts"
  - "web/repeat.ts"
  - "web/newdraft.ts"
  - "web/Repeat.tsx"
  - "web/TaskPages.tsx"
  - "web/scheduledselection.ts"
  - "web/cron.ts"
  - "web/css/new-session.css"
---

The schedule pill, Details and work list use `cronText` in `web/cron.ts`. An hour range shows the first and last run, including the minutes in the final hour. Uneven intervals keep the cron expression, including steps that start over before a full interval has passed. All seven weekdays (`0-6`, `1-7`, `0-7`) read as every day, and a monthly, every-few-months or yearly date that one of its months does not have (the 31st every month, the 31st every 3 months, 31 April; February counts 29 days) keeps the cron expression (#4914) instead of a date rolled into the next month.

A chat's next run in the sidebar (the line "Next run …" under its title, the clock on its row in the Scheduled section, that section's order) is `nextRunOf` in `web/rowstatus.ts`: the soonest job that is not paused, none when every job is paused (the row then says "Scheduled"), as the phone apps' `nextRunAt` (`RowStatus.swift`) and `nextRun` (`RowStatus.kt`). A paused job keeps its old `nextRunAt` until Resume. Test in `web/rowstatus.test.ts`.

The phone apps also report their system time zone through `POST /api/settings/time-zone` (#1200). The foreground task-list refresh sends it after connecting and when the zone changes. The dedicated phone route changes only the authenticated person's time zone and replans their jobs that have no zone of their own.

Whitespace between cron fields and at either end does not change which job is scheduled, edited, moved or removed. Replacing a job keeps its id, state file and time zone (including none, so a job without one still follows the person). Calling the `schedule` tool again with the same cron keeps the fields not given (gate, connectors, model, fresh, time zone); an empty `gate` removes the gate.

Scheduled jobs without an agent (`server/addjob.ts`, tested): `addJob`/`checkCron` add a job for the agent's `schedule` tool and for New task's Repeat chip alike (`POST /api/tasks` with `repeat: {cron, about?}`: the task starts now as usual and gets a fresh job with the person's prompt and every connector; no gate, so at most once an hour, never one date only; a note tells the first turn not to schedule it again). The pure parts (a choice → cron, cron → "Every weekday 9:00", the custom-cron check) are `web/repeat.ts` (tested); the picker is `web/Repeat.tsx` (⇧⌘E on New task, also from anywhere: New scheduled task). Its popover is shadcn's Popover (`PickPopover` in `web/Repeat.tsx`, since #1514), which closes on a press outside; the old `.pick-scrim` and its stylesheet test (#1172) are gone. The page people see as Scheduled (`#/scheduled`; the old `#/workflows` still opens it; the view id stays `workflows`) is `ScheduledPage` in `web/TaskPages.tsx`: one row per job with its schedule in words, next and last run and how it ended, and Run now (R), Pause/Resume (P), Edit schedule (S, `cronJob` → `name-job` with `cron`) and Delete (⌫ twice); J/K pick a row, ↵ opens its task, ⌘K has the same actions for the picked row (`SCHEDULED_ACT`). Resume puts a next run that passed while paused on the cron's next time. Time zone (#1170, like reminders' #949): a cron runs on the person's wall clock, not the server's (`nextCron(cron, from, tz)` in `server/cronzone.ts`, with daylight saving time: a skipped time runs when the clock skipped to, a doubled one once). The app sends `tz` with Repeat (`POST /api/tasks`) and Edit schedule (`name-job` with `cron`); the job keeps it (`WorkflowJob.tz`). A job without one (older jobs, the nightly retro) follows the person's current zone, Settings `timeZone`, which the web app reports on start (`POST /api/settings {timeZone}`, never an agent; a change re-plans those jobs' next run, `replanJobs`); an agent's `schedule` keeps that zone too; without any, the server's zone as before. Repeat's first run counts as the job's last run. Tests `server/cronzone.test.ts`. A job without a title gets one from a small model (`nameJobs` in `runner.ts`), cleaned with `cleanTitle` like a chat's title, else from its prompt (`jobNameFromPrompt`); the web shows a job's name everywhere (chat row, panel, work list, Bot pages) through `jobLabel` in `shared/items/originsummary.ts` (title tidied, else `jobNameFromPrompt`), no copies of its own; tests `server/jobname.test.ts`.

A job made by New task's Repeat is the person's own (`repeat`, set by `addJob` with `ranNow`; the same cron again from the `schedule` tool keeps it). The safeguard for monitors an agent forgot (`server/straycron.ts`, #1572) leaves it out, as it does the nightly care job: the first run's `report_done` is not turned back, and the chat's turns and `ask_user` answers are not told to `unschedule` it. A job the agent adds with `schedule` still counts. Test `server/addjob.test.ts`.

A job that ran in the task's own session has no connector list. Made fresh by the `schedule` tool with the same cron, it starts with none, like a new job (#3728); a fresh job without a list (Repeat's, jobs from before) keeps every connector, and the tool's answer says so. Test `server/addjob.test.ts`.

New task keeps its Repeat choice with its draft (`web/newdraft.ts`): a refused or interrupted start brings the schedule back with the text, even if the cron itself was refused. A different draft or a new blank composer does not inherit it; an incognito start has no repeat. On Android a turned phone keeps it too: `RepeatSchedule.Saver` saves the choice and `newTaskRepeat` (`MainActivity.kt`) how the form was opened, so New chat in the list beside it still starts without one.

A chat that repeats starts from written words, never from a voice message (the server refuses the pair). New chat says so on every app, in the same words, writes the recording down into the box and keeps the Repeat choice: Start on the web (`submit` in `web/NewSession.tsx`) and the iPhone (`start` in `NewTaskView.swift`), Send voice message on Android (`NewTaskScreen.kt`; Start waits until the words are there). The phones' rule is `RepeatSchedule.needsWords`; tests `ComposerExtrasTests` (iPhone) and `NewTaskVoiceTest` (Android).

Repeat and the server share the one-date check in `web/repeat.ts`. A fixed day and month with a weekday restriction can repeat several times in the month: `0 9 1 12 1` runs on December 1 and every Monday in December.

Jobs due together run one at a time (`tick` in `server/runner.ts`): the others wait up to 2 h while their task's gate, repair or scheduled run goes on, counted from the wake or service start for jobs due before it (`wokeAt`), so routines a sleeping computer missed get their turn; busy for another reason, due jobs are skipped (tests `server/schedgate.test.ts`, `server/carerepair.test.ts`).

Editing a cron or gate (`name-job`) checks the resulting pair with `checkCron`. A job that runs more than once an hour still needs a gate. Omitting the gate keeps it, an empty string removes it, and a gate-only edit keeps the time zone and next run. Which zone a job gets is one rule for a new job (`addJob`) and a new time (`name-job`): `zoneForEdit` in `server/cronzone.ts` (the app's zone wins, `null` follows the person and keeps none, nothing keeps the job's own, a new job gets the person's current one; only Edit schedule can send `null`). Tests in `server/addjob.test.ts`, `server/cronzone.test.ts`.

Scheduled keeps the selected task and job IDs when its rows reorder (`web/scheduledselection.ts`). Keyboard navigation moves from that job's position in the new order. If the job disappears, the nearest remaining row at its last displayed position takes over. A removed job's editor no longer captures shortcuts. Tests in `web/scheduledselection.test.ts`.

State files of fresh runs live in `~/.taskdesk/workflow-state/<task>-<job>.md` (`statePath` in `schedgate.ts`). A job whose file is still in the old `~/.claude/workflow-state/` keeps using it (`statePathOf` / `stateFileOf` in `runner.ts`, `legacyStatePath`; remove after 2027-06-30). Test: `runner.test.ts`.

Gate results (`server/schedgate.ts`, tested): one `skipped` check decides for both `gateDecision` (run or not) and `gateFailure` (care log): exit 1 without a timeout, or a `TASKDESK_SKIP` line even after a timeout. When the output passes 64 KB, `gateResult` keeps only the end and remembers a skip line it cut off as `skipLine`; it never writes a made-up line into the output.

Daylight saving time in `nextCron` (`server/cronzone.ts`, tested in `cronzone.test.ts`): one rule, no special cases. Walk the wall clock and turn the first match into its first instant (`instantOf`): a skipped 2:30 runs at 3:30 when it was planned before the jump, the next day when planned after it; a time shown twice runs once, so an interval job does not run again in the repeated hour. Several times inside one skipped window (a 30-minute zone like Lord Howe) may lose one run that night: accepted, two nights a year. No further DST special cases.
