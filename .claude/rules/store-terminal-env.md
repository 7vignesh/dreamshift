---
paths:
  - "server/store.ts"
  - "server/terminal.ts"
  - "server/linear.ts"
  - "server/env.ts"
  - "server/kitcmd.ts"
  - "server/taskfile.ts"
  - "web/i18n/de/settings.ts"
---

Each task appends to its own event file. A failed append waits for retry in order while other chats can still save their events. The shared task snapshot waits until the pending events are on disk (`server/storeevents.test.ts`).

`server/store.ts`, `terminal.ts`, `linear.ts`, `env.ts`: tasks and events (tasks.json is written at most once a second, without indent, from one kept JSON text per task so a write stringifies only the tasks that changed (`TaskFileCache`; every public path of store.ts marks its task, `storesave.test.ts` checks the file equals a full write; each write also checks a sixtieth of the tasks again as a net); each session's slash-command list is kept once, in memory shared and on disk in `task-commands.json` by hash, `server/taskfile.ts`, tested; the WebSocket's `task` messages carry `commands` only when they changed, `liveTask` in `index.ts`), the embedded terminal, Linear issue status, the session environment. Every session gets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (`compactEnv` in `env.ts`, 400k, Claude Code's own default from 2.1.334; older versions compacted only near 1M; `TASKDESK_COMPACT_WINDOW` changes it, `off` = Claude Code's default; each person picks 400k or 1M for all their tasks in Settings › AI providers › Advanced (`fullContext` in `settings.ts`), and one task can differ with ⇧K or the `context` action, `Task.contextWindow`, `taskCompactEnv`); the details panel's Context section only shows the size the session uses (`Task.contextUsed`).

The session environment's PATH (`cleanEnv` in `env.ts`): on a server it puts `~/.local/bin` first, then the folder of the Node that runs the service when that is not `/usr/local/bin`, `/usr/bin` or `/bin` (`serviceNodeDir`), then those three. Dreamshift's own `#!/usr/bin/env node` launchers (`codexas.ts`, `codexlocal.ts`) thus run on the service's Node, not on an older `/usr/bin/node` or one without TypeScript support, which failed every Codex turn with `ERR_UNKNOWN_FILE_EXTENSION` (#3429). A server set up with `install-server.sh` runs `/usr/bin/node`, so its PATH is unchanged. Tests: `env.test.ts`, `mode.test.ts`. `cleanEnv` also drops the service's `NODE_ENV` (a server's systemd unit sets `production`) and every `npm_*` variable of a start through pnpm or npm (#6209): an agent's `npm ci` skipped devDependencies and a leaked `npm_config_prefix` broke nvm; a session that needs one gets it through `extra` (devservers.ts sets a dev server's `NODE_ENV`), and the service keeps its own.

An event file of 4 MB or more that is mostly patch lines (each change of a card stack writes all its cards again) is written again as its events alone when it is read, with every patch in them (`compactEvents`: tmp file, fsync, rename; only when patch lines are at least half the file, the result is under half the size and no lines of the task wait to be written; a failed try removes its tmp file and is not repeated until a restart). It reads the same afterwards (`server/storeevents.test.ts`).

When an event file ends without a newline after a restart, the next event or patch starts on its own line. A complete last record survives, and the reader skips a partial one (`server/storeevents.test.ts`).

Windows (`server/terminal.ts`, `server/env.ts`, `server/kitcmd.ts`): a terminal runs cmd.exe (`terminalShell`, `ComSpec`, no `/bin/zsh`) with one command line instead of shell arguments (`shellArgs`, `/d /s /c`; node-pty passes a string through verbatim and escapes an array, which would break cmd.exe's inner quotes — and `/s` strips the first and last quote of what follows, so a command that starts quoted is wrapped once more). `cleanEnv` keeps the machine's own `;`-separated PATH, one entry under the name the code reads (`PATH`, the `Path` Windows hands out renamed), with Dreamshift's own tools in front of it. What a terminal runs of Dreamshift's own kit goes through `kitCommandLine`/`kitDir` (kitcmd.ts): the script itself on POSIX, `node <kit>/bin/taskdesk` on Windows, which has no shebang. node-pty stops a ConPTY's worker thread only when the pty is killed, never when its process ended by itself, so `releasePty` disposes it on exit — without it every finished sign-in or shell leaves a thread behind and the service (or `node --test`) never exits.

See also (notes that name the same files; read them before you change shared rules): `http-server-routes`, `merge-split-proposals`, `github-star`, `whatsapp`, `first-start-tour`, `settings`, `model-routing`.
