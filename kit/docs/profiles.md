[← README](../README.md)

# Profiles

A profile bundles a team's skills and default connectors: `profiles/<name>/profile.json` plus `profiles/<name>/skills/`.

```bash
taskdesk profiles
```

```bash
taskdesk setup --profile myteam
```

To add a team skill, put its folder under `profiles/<team>/skills/` and merge it to master. Every Mac picks it up within about 10 minutes ([Same setup on every Mac](same-setup.md)).

Global rules the whole team should share (what would otherwise go into each person's `~/.claude/CLAUDE.md`) go into `profiles/<team>/CLAUDE.md`. Setup adds one import line per profile to `~/.claude/CLAUDE.md`, inside a block marked `taskdesk:start` / `taskdesk:end`, in the order of `--profile`; the rest of that file stays yours. Claude Code asks once whether to allow the import. Rules of one project belong in that project's own `CLAUDE.md`, not here.

## Layers: team, company, personal

Profiles stack. `--profile team,acme,alice` links the skills of all three and imports their `CLAUDE.md` files in that order:

| Layer | Where | What goes in |
|---|---|---|
| Team | `profiles/team` | Working rules everyone shares: git and PR habits, merge rounds, no AI mentions, tools (taskdesk for connectors and keys, Colima, `cf`), the coordinator's limits. English, short, imperative. Also the `no-ai-attribution`, `no-docker-desktop`, `merge-needs-green`, `status-reminder`, `leftovers-reminder` and `pre-compact` hooks and earlier auto-compaction (55% of a 400k window). |
| Company | `profiles/<company>` (usually in a private profile folder) | That company's skills and connectors (`account` suffix). |
| Personal | `profiles/<you>` in a private profile folder, or your own `~/.claude/CLAUDE.md` outside the kit's block | Your writing style for Slack and email, the language you want answers in, an "about me", your agent host settings, your folders, accounts and people. Anything private (addresses, contacts, server addresses, account numbers) stays in your local `~/.claude/CLAUDE.md` or memory, never in this repo. |
| Project | each repo's own `CLAUDE.md` | Branch and release flow, i18n, Linear, task files. The team rules only point there. |

The session's instructions win over the project's `CLAUDE.md`, the project's over the team rules.

## Promote a rule

A correction that keeps coming back usually starts as a memory note of one person. Once it proves useful for everyone on the team and is neither personal nor project-specific:

1. Open a short PR to taskdesk that adds the rule to `profiles/team/CLAUDE.md` (one line, imperative, plus one line on why in the PR).
2. Another person on the team reviews and merges it.
3. Dreamshift's update brings it to every Mac within minutes ([Same setup on every Mac](same-setup.md)).
4. Delete the memory note, so the two do not drift apart.

A project rule goes the same way, into that repo's `CLAUDE.md` instead.

## MCP allowlist and auto-compact

Two more optional keys in `profile.json` ([Token budget](token-budget.md)):

```json
{ "mcp": { "only": ["github-*", "linear"] }, "autoCompact": { "pct": 55, "window": 400000 }, "rotate": true }
```

- `mcp.only`: every MCP server registered in `~/.claude.json` that no pattern matches (`*` is a wildcard) is denied by name in `~/.claude/settings.json`; leave the profile and they come back. Example: a coordinator preset that keeps only `github-*`, `linear` and `slack-*`.
- `autoCompact`: `pct` writes `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` into the settings `env` block, `window` the `autoCompactWindow` key. Own values in settings.json stay. The team profile sets 55% of 400k.
- `rotate`: `true` lets the coordinator start a fresh session by itself at a natural boundary ([Token budget](token-budget.md)). Off by default; meant for a personal profile. `taskdesk setup --rotate` / `--no-rotate` on a Mac wins over the profiles.
- `partner`: whose Slack messages your coordinator checks every 30 minutes (`name`, `slackUser`, `slackDm`, `everyMinutes`). Personal ([Coordinator › Partner check](coordinator.md#partner-check)).
- `mcp.only` is never applied implicitly: only a profile you list in `setup --profile` brings it (such a preset is a separate opt-in).

## Hooks

A profile can turn on hooks that ship with the kit:

```json
{ "hooks": ["no-ai-attribution"] }
```

Setup registers them in `~/.claude/settings.json` and takes them out again when no active profile lists them; hand-made hooks stay as they are.

| Hook | What it does |
|---|---|
| `no-ai-attribution` | Before a Bash or MCP call that publishes text (`git commit`/`push`/branch commands, `gh pr`/`issue`/`release`/`api`, GitHub and Slack tools) it looks for a `Co-Authored-By` line for an AI, "Generated with Claude Code" and similar notes, or a `claude/…` branch. A hit stops the call and tells Claude what to remove. Script: [`hooks/no-ai-attribution.mjs`](../hooks/no-ai-attribution.mjs). |
| `private-scan` | Before a Bash call that publishes text (`git commit -m/-F`, `gh pr create/edit` title and body, new branch names, `git push <remote> <branch>`) it checks the text for private data: the team's own IPs, host and tailnet names, emails, phone numbers, Slack IDs and the names in the private denylist. Only in repos with a `.private-scan.json` at the top (Dreamshift has one). A hit stops the call and says what to fix. The diff itself is checked by the repo's git pre-commit hook. Rules: [`lib/privatescan.mjs`](../lib/privatescan.mjs); script: [`hooks/private-scan.mjs`](../hooks/private-scan.mjs). |
| `cua-background` | Before a Cua Driver call (`mcp__cua-driver__*`, `mcp__cua_mac__*`) it stops what would take the person's real pointer, keyboard focus or windows (foreground delivery, desktop-wide pointer or keyboard actions, `bring_to_front`, `set_window_frame`) and tells the agent how to stay in the background. The same rule runs in Dreamshift's `cua_mac` proxy ([`lib/cuabackground.mjs`](../lib/cuabackground.mjs)). Script: [`hooks/cua-background.mjs`](../hooks/cua-background.mjs). |
| `pinned-installs` | Before a Bash call that installs a package from outside a lockfile (`npx -y`, `npx -p`, a bare `npx PKG` that is not installed (without a terminal npx fetches it unasked), `npm i -g`, `pnpm add -g`, `uvx` (with its `--from` and `--with` packages), `pipx`, `pip install`, `curl … \| sh`) it requires an exact version that has been out for 3 days, and refuses a piped download: download, read, then run. Installs from a lockfile are not checked. A security fix can name its CVE in the command. Script: [`hooks/pinned-installs.mjs`](../hooks/pinned-installs.mjs). |
| `no-docker-desktop` | Before a Bash call it stops commands that start Docker Desktop (`open -a Docker`, `open /Applications/Docker.app`, `docker desktop start`, `docker context use desktop-linux`) and `brew services start colima`, and tells Claude to run `colima status \|\| colima start` instead and `colima stop` when done. Only commands count, not the same words inside `grep` or `echo`. Docker Desktop otherwise grows its own VM disk (`Docker.raw`, tens of GB) next to Colima's. Script: [`hooks/no-docker-desktop.mjs`](../hooks/no-docker-desktop.mjs). |
| `merge-needs-green` | Before `gh pr merge` (and the GitHub MCP `merge_pull_request`, of a GitHub server of its own, the GitHub plugin or the claude.ai connector) it asks `gh pr checks` and stops the merge while a check failed or still runs: only the required checks when the branch has any (`--required`), else all of them. The free stand-in for branch protection, which private repos on GitHub's free plan cannot use (for private repos). No checks, or `gh` cannot answer: the merge runs. A slow macOS CI check that still runs does not block when the agent built and tested the PR's head commit on the person's Mac and set the commit status `mac-build/<check name>` to success on it (a failed check always blocks; a new push needs a new Mac build). In a repository with a merge queue (it has a `queue` label; `gh label list`, a `gh` error counts as none) a direct merge of a same-repo PR into the default branch is refused (forks, stacked PRs and an emergency command as below may still merge): label the PR `queue` and wait for the queue (dreamshiftdev/dreamshift: `scripts/merge-queue`). It also refuses cancelling a workflow run (`gh run cancel`, `gh api`/`curl` on `…/actions/runs/<id>/cancel` or `force-cancel`, the GitHub MCP `cancel_workflow_run`), everywhere: builds and deploys run to the end. Only in an emergency: a command that starts with `TASKDESK_EMERGENCY=1` and names its reason in a `# comment`. And it refuses `gh run watch` and `gh pr checks --watch` below `--interval 60` (their defaults poll every 3 and 10 s; every session of a `gh` login shares one REST quota of 5000 calls an hour). Script: [`hooks/merge-needs-green.mjs`](../hooks/merge-needs-green.mjs). |
| `squash-on-base` | Before a Bash call with a soft or mixed `git reset <ref>` (the usual squash: `git reset --soft origin/master && git commit`) it checks that `<ref>` is below HEAD. When it is not (origin/master moved on since the branch began, for example because another worktree fetched), the next commit would hold the branch's old files on top of the new `<ref>` and quietly undo everything that landed there; the hook stops the call and names the safe squash, `git reset --soft "$(git merge-base HEAD origin/master)"` then `git rebase origin/master`. It also stops a reset to a remote-tracking ref after a fetch or pull in the same command. `--hard`, resets of paths, `HEAD~N` and refs it cannot work out go through. Script: [`hooks/squash-on-base.mjs`](../hooks/squash-on-base.mjs). |
| `status-reminder` | For coordinator sessions (STATUS.json changed today, and the session used `taskdesk status` or `/subagents`). On Stop and on each prompt it checks the status page: changed more than 10 minutes ago while items are "In progress", or an "In progress" item names a PR (`--pr` or `#123` in the title) that `gh` reports as merged or closed (3 seconds at most, skipped without `gh`). On Stop the reminder goes to Claude, which takes one more turn to update the page (never twice in a row); on a prompt it is added to Claude's context. It also checks the session's context size: from 50% of the auto-compact window, with rotation on (opt-in, `rotate`), it tells the coordinator to rotate to a fresh session at a natural boundary, or to wait while work it started still runs; with rotation off (the default) it only adds a short note on the next prompt that a fresh session would be cheaper ([Token budget](token-budget.md)). Script: [`hooks/status-reminder.mjs`](../hooks/status-reminder.mjs). |
| `leftovers-reminder` | For coordinator sessions. On Stop, at most every 5 minutes, an offline `taskdesk leftovers` scan; when it finds orphaned dev servers, containers or worktrees, one line for you (at most every 30 minutes) that the next prompt also gives to Claude. Never blocks, never cleans ([Leftovers](leftovers.md)). Script: [`hooks/leftovers-reminder.mjs`](../hooks/leftovers-reminder.mjs). |
| `pre-compact` | Before each compaction of a coordinator session: a timestamped snapshot of STATUS.json in the local coordinator folder (`<state>/snapshots`, never inside a git work tree, never committed: it holds session ids; the last 10 stay) and compact instructions for the summary (running agents and tasks, open PRs, today's decisions, open questions, the handoff file). Script: [`hooks/pre-compact.mjs`](../hooks/pre-compact.mjs). |


A `profile.json` looks like this:

```json
{
  "description": "What this profile is for",
  "connectors": ["linear", "github", "google", "vercel"],
  "hooks": ["no-ai-attribution"]
}
```

`hooks` is optional (see Hooks above). So is `leftovers`, the config of `taskdesk leftovers` (repos, container patterns, protected ports, containers and paths; [Leftovers](leftovers.md)). `connectors` takes recipe ids and directory names. Setup saves them for everyone who uses the profile; each one connects as soon as that person has set its key.

With `"account": "acme"` the connectors are saved as `<service>-acme` (`slack-acme`, `hubspot-acme` …), so a second company's logins can sit next to them later. Their own keys get the same suffix (`SLACK_USER_TOKEN_ACME`); `taskdesk list` shows the exact names. `"noAccount": ["linear"]` keeps a connector plain. Google needs your address as well, so setup tells you to add it yourself: `taskdesk add google --account acme --email you@acme.example`.

## Private profile folders

The kit ships only the `team` profile. A company's or a person's own profiles (skills, connectors, Slack ids, repo paths) belong in a folder of their own, for example a private Git repository cloned to `~/Source/my-profiles` with the same layout (`profiles/<name>/profile.json`, `skills/`, `CLAUDE.md`). Tell the kit where it is:

```bash
taskdesk setup --profile-dir ~/Source/my-profiles/profiles --profile team,acme,alice
```

`--profile-dir` (comma list) is kept in `~/.config/taskdesk/config.json` as `"profileDirs"`; the environment variable `TASKDESK_PROFILE_DIRS` (folders separated by `:`) adds more. The kit's own `profiles/` is searched first, then these, in order; the first folder that has the profile wins. `taskdesk profiles` shows where each one comes from. A configured profile whose folder is missing (not cloned on this machine) is skipped with a note in `setup`, `profiles` and `doctor`; nothing else breaks. Skills are linked from that folder, so a `git pull` there updates them.
