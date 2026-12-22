---
paths:
  - "server/loadhistory.ts"
  - "server/routes/system.ts"
  - "web/Load.tsx"
  - "server/loadhistory.test.ts"
  - "web/css/load.css"
---

`server/loadhistory.ts`: is this machine big enough? One sample a minute (CPU busy over the last minute from `system.ts`, load average, memory, disk, Linux PSI for memory and CPU, tasks working) into `<data>/load/YYYY-MM-DD.jsonl`, kept 35 days (`TASKDESK_LOAD_HISTORY=off`). `GET /api/system/history?days=1..30` (`routes/system.ts`) gives chart buckets, stats and a verdict (`advise`: upgrade when the CPU was at its limit (90 % busy or a run queue of twice the cores) a quarter of the minutes, memory tight (90 % used or PSI full ≥ 5) a tenth of them or the disk 90 % full; watch from 10 % / 2 % / 80 %; collecting under 6 h of samples; a suggested next size so the busy hours (95th percentile) use about 70 % of the cores and 75 % of the memory, at most double per step even on a tiny machine (1 core, under 4 GB). Server mode also keeps each person's paired computer while it is online: the numbers its Dreamshift sends every minute over the computer channel (`stats`, macagent.ts `machine()`) go through `computerSample` (its own CPU number, else load per core; memory from what is free; no PSI; `tasks` = the person's tasks working there) into `<data>/load/computer/<person>/` (`computerDir`, `_` without people; index.ts sets the source with `setComputerSource`, pruned like the server's). Such a sample has `cpuOnly`: `cpuSaturated` and the suggested size count only its CPU, because macOS counts far more than runnable processes in its load average (70 on 11 cores at 75 % CPU). The route answers `computer: {name} | null` (the person's paired computer) and gives that computer's history with `?machine=computer` (404 without one). Web: Settings › Load (`web/Load.tsx`, G L, ⌘K, D steps 1 / 7 / 30 days; with a paired computer a switch "This server | <computer>" in its own row under the title (`.lmachine`), key M (also ⌘K "Load: this server or your computer", `LOAD_MACHINE`, and the ? help); the computer view shows "CPU at busy times" instead of the load average and "tasks working there"). Tests `server/loadhistory.test.ts`.

See also (notes that name the same files; read them before you change shared rules): `http-server-routes`, `system-dictation`.
