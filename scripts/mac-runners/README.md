# Team Macs as iOS runners

The organization has 5 macOS runners on GitHub for all its repositories, and an iOS run takes one for about
40 min. A team Mac that is plugged in builds iOS runs on master instead, at no cost.

## How it works

- **The Mac**: a self-hosted runner with the labels `td-mac` and `td-mac-<name>`. `mac-setup.sh` registers it;
  `mac-root-setup.sh` (once, with the person's password) makes it safe to run:
  - Jobs run as `tdci`, a hidden standard user with no access to the person's home, Keychain or tokens.
  - The runner lives in `/usr/local/td-ci`, owned by root: a job cannot change the guard, the gate or the runner's
    settings. Only `_work` and `_diag` belong to `tdci`. The runner does not update itself (`disableUpdate`); a new
    version comes by running the two scripts again.
  - `job-guard.sh` (the runner's job-started hook) lets only `ios.yml` from master run (`push`,
    `workflow_dispatch`, `schedule`). The repository is public: a job from a pull request (a fork's code) never
    runs on a person's Mac. `job-done.sh` shuts the simulators down after each job.
  - `gate.sh` (root LaunchDaemon, every 2 min) runs the runner only on AC power, with at least 15% free memory and
    an iOS simulator. It never stops the runner while a job runs.
- **The server** (`status.sh`, a systemd user timer from `setup.sh`, every 2 min) sets the label
  `mac-runner:ready` on the merge queue's status issue (#975) while a `td-mac` runner is online and idle. When it
  cannot read the runners (the token is missing or has expired, GitHub does not answer), it takes the label off and
  the run fails: builds go to the cloud runner until a read works again, and
  `systemctl --user status taskdesk-mac-runners.service` shows why.
- **ios.yml**: a short `pick` job reads that label (no secret) and runs the build on `td-mac`, else on GitHub's
  `macos-26`. The label can be up to 2 min old: a run can then wait for the Mac to finish its job. Only a
  `push`, `workflow_dispatch` or `schedule` run of master reads the label; every other run (a branch, a pull
  request) goes straight to the cloud runner, as the job guard would refuse it on the Mac.

Unlike a cloud runner, a team Mac keeps its simulators between jobs (only shut down, not erased): the app's saved
state (its pairing, its language, its UserDefaults) is still there in the next run. Tests must not depend on a fresh
simulator; the app starts in English under XCTest (`ios/Dreamshift/I18n.swift`), since the German screenshots save
`de` there. A failing test step prints each failure's message from its result bundle into the log and the run's
summary (`scripts/ios-test-failures.mjs`): the bundle is gone after the job.

Only iOS builds use the Macs. mac-update, Cua Driver and the signed releases install into `/Applications` or need
the signing keys: they stay on GitHub's runners.

## Set up

- Server (once, as the user whose gh login runs the merge queue): a fine-grained token for this repository only,
  Administration read and write, in the key store as `GH_RUNNER_ADMIN_TOKEN`; then `scripts/mac-runners/setup.sh`.
- Each Mac:
  1. Xcode 26.6 (the version GitHub's macos-26 image and Depot use) as `/Applications/Xcode-26.6.app`, from the
     Apple Developer downloads (the App Store has only the newest, which may need a newer macOS).
  2. `scripts/mac-runners/mac-setup.sh <name>` as the person, with a registration token on stdin
     (`gh api -X POST repos/dreamshiftdev/dreamshift/actions/runners/registration-token --jq .token` with
     `GH_RUNNER_ADMIN_TOKEN`; valid for one hour).
  3. `sudo bash scripts/mac-runners/mac-root-setup.sh`: Xcode license and first launch, the iOS simulator, the user
     `tdci`, the runner and gate as root-owned LaunchDaemons.
- Remove a Mac: `sudo launchctl bootout system/dev.taskdesk.ci-runner-gate`, `sudo launchctl bootout
  system/dev.taskdesk.ci-runner`, delete both plists in `/Library/LaunchDaemons`, remove the runner in the repository's
  settings (Actions › Runners), then `sudo rm -rf /usr/local/td-ci` and `sudo sysadminctl -deleteUser tdci`.
