---
paths:
  - "server/cleanup.ts"
  - "server/cleanup.test.ts"
---

`server/cleanup.ts` (Mac mode): what a task starts ends with the task, as with the server's systemd unit per task. Every process of a task carries `TASKDESK_TASK=<id>` (set in `runner.ts`, forwarded by `macplace.ts`/`macagent.ts`, inherited across setsid and daemons). A sweep every 30 s (`ps -E`): a session left from an earlier run of the service (PPID 1) ends at once, before `recover()` at startup; a task's other processes end 10 min after its session stopped (Codex, Antigravity, ACP agents and the own loop have no session process: a task is also live while a turn of it runs, `Task.busy`); a simulator that booted while tasks were live is shut down 10 min after the last of them (never while Simulator.app is in front; simulators the person booted are never touched). `env -u TASKDESK_TASK` opts a process out; state in `<data>/cleanup.json`; `TASKDESK_CLEANUP=off`. Tests `server/cleanup.test.ts`.
