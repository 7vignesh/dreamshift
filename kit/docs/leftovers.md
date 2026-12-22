[← README](../README.md)

# Leftovers: orphaned dev servers, containers and worktrees

Finished subagents sometimes leave things running: a vite or `tsx` server from a worktree whose PR is merged, a docker container named after that worktree, a small `python -m http.server` or a headless browser started from a session scratchpad, and the worktree itself. They hold ports and memory, and their background tasks show as "running" or "failed" in the app for hours.

Two layers stop that:

1. **Rules.** Every subagent records the PIDs, ports, containers, databases and worktrees it starts, stops them itself (by PID or exact name, never by pattern) and ends its report with `Left running: none` or a list with reasons. The coordinator checks that line and runs the check below after every agent. Rules: `profiles/team/CLAUDE.md` and the `subagents` skill.
2. **`taskdesk leftovers`.** The check that catches what the rules missed.

```console
$ taskdesk leftovers
taskdesk leftovers (dry run): 3 orphaned (2 processes, 1 container), 1 to check manually

Orphaned, safe to clean (3)
  process    pids 4410,4412 :5290  vite  ~/Source/app-wt-translate  (alice/translate: PR #812 merged)
  process    pid 5120 :8000  python3  <scratchpad 88fb529c>  (scratchpad process, running 6 h 2 min (over 4 h))
  container  app-translate-electric  Up 5 hours  (alice/translate: PR #812 merged)

Check manually (1)
  worktree   ~/Source/app-wt-old  (alice/old: PR #790 merged, but it has uncommitted changes)

In use: 4 worktree(s) with work in progress (--all lists them)

Protected, never touched: 6 item(s); ports 3240, 5240, 5250 (--all lists them)

Stop the orphaned items: taskdesk leftovers --clean
```

It is a dry run unless you pass `--clean`. `--all` also lists what is in use and what is protected, `--json` prints everything as JSON.

## What it looks at

| Kind | Candidates |
|---|---|
| Processes | Listening TCP ports of dev tools (`node`, `python`, `vite`, `tsx`, `esbuild`, `bun`, `deno`) whose cwd or command line is inside a git worktree. Also every process (headless browsers too) started from a Claude session scratchpad (`/tmp/claude-<uid>/…/scratchpad`). |
| Containers | Running docker containers whose compose folder is a worktree, or whose name matches a pattern from the config (`containers`, with a `slug` group that names the worktree). |
| Worktrees | The linked worktrees of the configured repos, and of the repos that the dev servers above run in. The main checkout is never a candidate. |

## Orphaned, check manually, in use

**Orphaned** (only these are stopped by `--clean`):
- the worktree folder is gone, or the process's folder is gone;
- the worktree's branch has a merged or closed PR (`gh`) that holds every commit of the worktree, or its remote branch was deleted (`[gone]` upstream);
- a container whose slug names no worktree any more;
- a scratchpad process older than `scratchpadHours` (default 4).

A worktree is only removed when it is clean and no other process still runs inside it.

**Check manually**: a merged worktree with uncommitted changes, one that still has a process running in it, a branch whose commits are all on the trunk but that has no merged PR (a fresh branch looks the same, so it is never cleaned), a container that matches a pattern without a slug.

**In use**: open PR or unmerged work (also commits after a merged or closed PR, or a PR of someone else's fork with the same branch name), the main checkout, a scratchpad process younger than `scratchpadHours`.

**Protected**, never touched: the ports, container names and paths from `protect`, every launchd job and its child processes, and the process tree of the command itself.

## What `--clean` does

1. Processes: by PID only. It checks first that the PID still runs the same command line (no reused PID), sends SIGTERM, and SIGKILL after `stopTimeoutSec` (default 5). A dev server's wrappers in the same worktree (`pnpm dev`, `tsx watch`) are stopped with it, parent first.
2. Containers: `docker stop <name>`. No `rm`; volumes stay.
3. Worktrees: `git worktree remove <path>` without `--force` (git refuses a dirty one; the branch stays) and `git worktree prune` for missing folders.

It never kills by name or pattern (`pkill`, `killall`).

## Config

`"leftovers"` in the `profile.json` of an active profile, or in `~/.config/taskdesk/config.json` for one Mac. Lists from all of them are merged; for numbers the last one wins. No `setup` needed: the command reads it every time.

```json
{
  "leftovers": {
    "repos": [{ "path": "~/Source/app", "defaultBranch": "main-dev" }, "~/Source/website"],
    "containers": ["^app-(?<slug>[a-z0-9-]+?)-(?:electric|postgres|redis)(?:-\\d+)?$"],
    "scratchpadHours": 4,
    "stopTimeoutSec": 5,
    "protect": {
      "ports": [3240, 5240, 5250],
      "containers": ["app-postgres-1", "app-review-electric", "app-livekit-*"],
      "paths": ["~/Source/app-review"]
    }
  }
}
```

- `repos`: where to look for worktrees. `defaultBranch` when `origin/HEAD` is not set (otherwise it asks the remote once and caches the answer).
- `containers`: regular expressions for container names; the `slug` group is compared with worktree folder names (`app-wt-<slug>`) and branch names (`…/<slug>`).
- `processes`, `wrappers`: other dev tools to look for, if the defaults miss one.
- `protect.containers` takes `*` as a wildcard.

## Reminder and doctor

The `leftovers-reminder` hook (team profile) runs on Stop in a coordinator session: an offline scan (no `gh`, PR states from the last online scan) at most every 5 minutes, and when it finds orphaned items, one line for you at most every 30 minutes, which the next prompt also gives to Claude. It never blocks and never cleans. `taskdesk doctor` shows the count in its `Leftovers` section.
