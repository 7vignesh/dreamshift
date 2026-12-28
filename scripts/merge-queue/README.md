# Merge queue

Agents and people do not merge into `master` themselves. They label a ready PR `queue`, and one bot merges the labelled PRs one after another. Without it, many sessions merged, rebased and cancelled each other's runs at the same time. With it, builds and deploys always run to the end: nobody cancels a run, and the trunk is never merged into while it is red.

## How a PR gets in

1. The core checks are green and the review is done (and the independent review where the team rules ask for one). Then: `gh pr edit <n> --add-label queue`. A fix that must go first, also while `master` is red: `queue:hotfix`.
2. Wait for it with `node scripts/merge-queue/merge-queue.mjs wait <n>`. Exit 0: merged. Exit 1: the queue took it out (`queue:blocked`) and printed the reason; fix the branch, push, add `queue` again. Exit 2: not labelled. Exit 3: GitHub did not answer for 5 minutes. It asks GraphQL every 30 s; never wait with `gh run watch` or `gh pr checks --watch` at their default intervals (every session shares one REST quota; the hook wants `--interval 60` or more).
3. After the merge, put it live as usual (servers also update themselves from `master`).

The team profile's `merge-needs-green` hook refuses a direct `gh pr merge` (and the GitHub MCP merge) of a same-repo PR into `master` in a repository that has the `queue` label (stacked PRs, and forks when the queue cannot take them, may still be merged by hand), and refuses `gh run cancel` and the REST cancel calls unless the command starts with `TASKDESK_EMERGENCY=1` (kit/docs/profiles.md).

## Native mode (GitHub's merge queue)

When the trunk has GitHub's merge queue (branch protection "Require merge queue" or a ruleset's `merge_queue` rule;
the bot asks GraphQL `mergeQueue(branch)` every pass, so switching it on or off in the settings switches the bot), the label `queue`
keeps working the same for people and agents, but the bot no longer merges itself. A PR waits on the label until its own
core checks are green, no conflict, and (fork) its review is done. Only then the bot hands it to GitHub's queue
(`enqueuePullRequest`; `queue:hotfix` jumps ahead). GitHub builds the combined state (trunk + the PRs ahead + the PR),
runs the core checks on it (`merge_group` runs of `ci.yml` and `private-scan.yml`) and merges. So there is no branch
update, no overlap rule, no trunk-health hold and no unchecked-commit limit: a PR on the waiting list starts no build,
what lands was tested as it lands, and the push run on `master` skips the core checks that `merge_group` already passed
on that exact commit (only post-merge macOS checks run there). A PR GitHub takes out of its queue (the combined state failed or conflicts) is taken out here too
(`queue:blocked` with the reason). A PR that changes `.github/workflows/` cannot be handed over by a login without the `workflow` scope (GitHub refuses it); the bot says so once on the PR and waits, and a person or agent whose login has the scope runs `node scripts/merge-queue/merge-queue.mjs enqueue <pr>`. `MERGE_QUEUE_NATIVE=on|off` forces the mode. The rest below describes the bot's own
merging (rules without the queue rule).

### Batches

GitHub's queue runs the whole CI once per PR. Before the bot hands PRs over, it tests several of them together:

1. A PR that is ready waits for others: until the first of them has waited 10 minutes, or 10 are ready. A PR alone goes to GitHub's queue as before.
2. The bot puts them on top of `master` in its clone, one commit per PR, and pushes that as `queue-batch/<time>-<n>`. `ci.yml` runs every test on it once. A PR that conflicts with one ahead of it stays out until the next batch.
3. Green: the bot hands the PRs to GitHub's queue in the same order. `ci.yml` skips the core jobs of a `merge_group` whose files (the git tree) are exactly those of a state in a batch that passed (`batch-covers.sh`). GitHub still does every merge and needs both required checks. When anything differs, for example because a hotfix landed in between, that run is a full one.
4. Red: up to 4 PRs go to GitHub's queue one by one, where each gets its own full run and the bad one is taken out. A bigger batch is tested in halves first.

Between two PRs of a green batch `master` has, for a moment, a state that was not tested on its own; the state with the whole batch was. When it stops there (a later PR was taken out on the way), the bot runs every test on that state (`queue-batch/verify-<commit>`) and holds normal PRs until it is green. Red is re-run once, then it holds until a hotfix lands. No release is made of a commit between two PRs of a batch: `ci.yml` marks it with the check `Tested only with the PRs behind it`.

`queue:hotfix` never waits for a batch, and a PR that changes `.github/workflows/` goes alone. When the bot cannot build a batch three times in a row, `master` moves under it three times in a row, or no CI run starts for it within 10 minutes, those PRs go one by one. A green batch waits at most 10 minutes for a PR that is not ready any more. `MERGE_QUEUE_BATCHES=off` in the service's environment switches batches off.

GitHub's build concurrency for the queue is 4: with 20 runners for the whole organization, 15 full builds side by side only made each other wait.

## What the bot does (every 30 s)

- **Order**: `queue:hotfix` first, then by the time the label was added.
- **Checks that decide**: the required checks, `CI passed` (ci.yml's aggregate of the type check, tests, build, server mode and secret scan) and `Private data scan`. All must be there and green on the PR's head commit. Everything else (iOS, Android, the design audit, the desktop builds, mesh, native, Mac Cua Driver) never blocks. A pull request runs only the tests its change can affect (`scripts/affected-tests.mjs`, from the import graph, in both the default and server-mode jobs; a fork's pull request skips the server-mode tests and the chat e2e); the merge queue runs every test on the combined state. `CI passed` (ci.yml) collects every blocking job of ci.yml in one check, so a new blocking job needs no branch protection edit.
- **Merge as is when it is safe**: checks green and GitHub sees no conflict. When the PR is behind `master`, it is merged without an update as long as `master` changed none of the files it changes (`CHANGELOG.md` excepted: each PR adds its own lines there). It is a squash merge with `--match-head-commit`, so a push in between is never merged unseen. At most 5 merges per pass, within the remaining capacity for unchecked commits.
- **Update first when files overlap**: the bot merges `master` into the branch in its own clone and pushes (a normal push, so CI runs again), and a later pass merges it. A conflict only in `CHANGELOG.md` is resolved by keeping both sides.
- **Refused by the branch rules**: when GitHub refuses the merge by its base branch policy (a long-behind branch can miss a check that became required), the queue merges `master` into the branch once per commit for fresh checks.
- **Take it out** (`queue` off, `queue:blocked` on, one comment with the reason): any other conflict, or red checks.
- **Trunk health**: the newest push run of `ci.yml` on `master` whose `CI passed` job gives a result. The desktop jobs never hold the queue. The bot walks back through two hours of runs across GitHub pages, reading jobs in batches and checking attempt numbers. At the GitHub limit of 1,000 results it reports a hold and looks again on the next pass. On a quiet branch, an older green result still applies if it tested the current tip. Red, a pending re-run or no current result holds normal merges. Only `queue:hotfix` goes in while they wait. A red run is re-run once after it finishes. If GitHub cannot verify the result, the status shows the lookup error and the next pass tries again.
- **CI capacity**: the bot counts commits on `master` since the last green core check, including pushes outside the queue and commits GitHub Actions has yet to list. It counts each squash merge in the current pass immediately. At 12 unchecked commits, normal merges and queue-triggered updates and approvals wait. PRs keep their place. As soon as a newer core check goes green the bot calculates the freed capacity and resumes automatically. `queue:hotfix` can still go first to repair the trunk.
- **PRs from forks**: the same rules, plus two. The newest commit needs an approving review by someone with write access (an approval of an older commit, or one from an account outside the repository, is not enough; the queue's own update of an approved commit counts, by the commit it recorded in its state, never by a commit's message). And the queue pushes an update (a conflict, shared files) to the fork only when the author allows edits by maintainers; otherwise it takes the PR out with a comment asking for a rebase, and a maintainer puts it back after the push. GitHub holds a fork's CI runs until a maintainer approves them: the queue approves them for reviewed code (at most one look per PR and commit every 10 minutes).
- **Not handled**: PRs whose head is this repository's `master`; merge those by hand.
- **Status**: one GitHub issue labelled `merge-queue-status` ("Merge queue") shows what the bot holds and why, and each queued PR's step. `node scripts/merge-queue/merge-queue.mjs status` (read-only) and `inspect <n>` show the same from any checkout with a `gh` login.

## Runs on master

Every run that started finishes. The core CI (`ci.yml`'s core jobs, the scans) runs once per commit. The macOS and
long jobs (iOS, Android, the design audit, the desktop app jobs, the Swift helpers) keep at most one running and one
waiting run per branch: a waiting run of an older commit drops out when a newer one queues, since the newer run checks
its code too. GitHub gives the whole organization 5 macOS runners at a time; one per commit piled up for hours. The
Linux runners are shared too (about 20 jobs at a time): one Android build and one design audit per merge kept the
core checks of PRs waiting, so the design audit runs every 3 hours instead (and skips itself when the web UI did not
change), and by hand when someone needs it.
The Android build (`android.yml`) works the same way: every 2 hours, skipped when the app and what it shares with
the server did not change since the last run that passed.
The desktop app (`desktop-release.yml`), TestFlight (`testflight.yml`) and the iOS simulator workflow with every
screenshot (`ios.yml`) build the newest `master` once a night and skip a night without changes. Each has a start time
every hour from 00 to 06 UTC, because GitHub starts scheduled runs late and drops most of them: the first that starts
does the night's build (`scripts/ran-tonight.sh`). The Mac app's update check (`mac-update.yml`, 05:17) and the CodeQL
scan (`codeql.yml`, 04:41) run once a day. Run any of them by hand when a change cannot wait for the night.
Android releases (`android-release.yml`) check master once an hour. TestFlight and Android releases can also be
started by hand and serialize uploads without replacing waiting requests. The TestFlight decision also retries the next
night when GitHub drops a run that never got a macOS runner (`scripts/testflight-decide.sh`).

On a branch, a manual iOS or Android build checks for a newer manual request as soon as its runner starts. If one
is already queued for the same branch and build scope, the older job returns the runner before checkout and
build setup. iOS requests with different screenshot selections have separate concurrency groups. A build that
already passed this check keeps running.

## Emergency

Only in an emergency (a broken `master` that blocks everyone, a run that would ship something harmful) may an agent cancel running runs: label the fix `queue:hotfix` and cancel with `TASKDESK_EMERGENCY=1 gh run cancel <id>  # <the reason>`. Otherwise every run finishes.

## Control

The repository variable `MERGE_QUEUE` steers it from anywhere (`gh` or GitHub's settings page; the bot reads it once its login may):

| Value | Effect |
| --- | --- |
| (unset) | normal |
| `pause <reason>` | merges nothing, no hotfix either |
| `force` | overrides the trunk verdict (for a known unrelated failure), subject to the capacity limit when a green result is available |

A `gh` login that may not read repository variables (a GitHub App's user token) steers it with labels on the status issue instead: `merge-queue:pause` and `merge-queue:force` (a pause, from either, wins). `node scripts/merge-queue/merge-queue.mjs pause <reason>` / `resume` / `force` set both, as far as the login may.

## Where it runs

On an always-on Linux server of a maintainer, as a systemd user service (`taskdesk-merge-queue`) with that user's `gh` login (merges, labels and comments show as that account; a squash commit keeps the PR's author). It runs from the copy `setup.sh` installed, not from a checkout:

```sh
scripts/merge-queue/setup.sh          # from a clean checkout of master: install or update, restart
scripts/merge-queue/setup.sh --off    # stop
journalctl --user -u taskdesk-merge-queue -f
```

The user needs lingering (`loginctl enable-linger <user>`) so the service runs without a login. Repository and trunk: `MERGE_QUEUE_REPO` (default `dreamshiftdev/dreamshift`) and `MERGE_QUEUE_TRUNK` (`master`), in the environment of `setup.sh`; it writes them into the service. The status issue and the queue's PR comments are public. Run `setup.sh` again after a change to the bot.

State (its clone, runs already re-run, blocked PRs, the status issue) is in `~/.local/state/taskdesk-merge-queue/state.json`. Deleting it is safe. Only one merging process runs at a time (a lock file there).

Limits: a PR that is behind but shares no files with `master` is merged without CI on the merged result (the trade-off for speed); a clash between the two turns `master` red, which holds the queue until a `queue:hotfix` fixes it. An error on one PR (a refused merge, a failed fetch or push; a PR whose `refs/pull/N/head` GitHub never made is fetched from its branch instead) is shown in its row and, after 3 passes on the same commit, takes it out with the error; a push that carries workflow changes from `master` needs a `gh` login that may write workflows. The queue is a rule, not a lock: an admin who merges by hand outside an agent session goes around it.
