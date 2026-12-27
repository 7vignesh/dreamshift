# Versions, releases and the public repository

Dreamshift is developed here, in the public repository (`dreamshiftdev/dreamshift`): every change of the maintainers and of contributors is a pull request on this repository, and every commit is public the moment it is pushed. Until December 2026 the maintainers worked in a private repository and exported to this one; that repository is archived and read only (`taskdeskdev/taskdesk-archive`). This repository was called `taskdesk-oss` until then; GitHub sends the old name here. A release (a version tag) needs the owner's OK.

## Versions

- Semantic versions, tagged `vX.Y.Z` on `master` (`v0.3.0`, `v0.3.1`). No pre-release tags on the stable channel (`v0.4.0-rc1` is ignored by updates).
- Every stable raises the last number (`0.5.0` → `0.5.1` → `0.5.2`), features and fixes alike. A minor version (`0.5` → `0.6`) is set by hand, for a release that changes setup steps or data ("Versions" under the release train).
- `version` in `package.json` is the version, for every platform (below, "Version names").
- [CHANGELOG.md](../CHANGELOG.md): every release gets a section with what changed for the person who uses Dreamshift. Changes that are merged but not released go under "Unreleased".

## Version names

Every platform shows the same version name, `version` of `package.json` (`X.Y.Z`, e.g. `0.3.3`), so a person sees at a
glance that the server, the desktop app, the iPhone and Android run the same Dreamshift. Many builds per version are fine:
each platform has a build number that only counts up, and the apps show both, "0.3.3 (build 195)" (the server: "0.3.3 ·
<commit>"). Not date-based. After a stable release `promote.mjs changelog` sets `package.json` to the next patch
(after `0.5.0`: `0.5.1`; `versionAfterStable` in `release-lib.mjs`), so edge builds carry the upcoming version. A new
minor comes only from a pull request that sets `package.json`, `ios/project.yml` and `android/VERSION` to `X.(Y+1).0`
by hand; the bump after a stable never goes back below it ("Versions" under the release train).

**A tag and its builds never name different versions.** A beta `vX.Y.Z-beta.N` is always `package.json`'s version at
its commit, the version every build of that commit shows. While that version is already a stable release (the version
bump pull request of the last stable is not merged yet), the beta plan refuses with "merge the version bump first" and
names the pull request; `release-status.mjs` shows it as "version bump
missing". A stable `vX.Y.Z` is refused when its beta's commit says another version, and when the newest iPhone build on
it is another version (the App Store takes only a build of `X.Y.Z`): the plan fails before any tag is made, not the
iPhone job after the release. The machine-read line at the end of release notes stays `iPhone build: <n>. Android:
<X.Y.Z> (<versionCode>).` (`buildsLine`), so servers older than #1008 still read it; it never says `?`.

**Merge the version bump right after a stable.** The stable job pushes `changelog-vX.Y.Z` (CHANGELOG section,
`package.json`, `ios/project.yml` and `android/VERSION` at the next patch). Opening its pull request with the label
`queue:hotfix` and getting it merged at once is the release agent's duty, part of the stable promotion itself (the job's
summary has the command); the promotion is not done before it is merged. Until then no beta can be made (the beta plan
refuses), and Apple refuses every iPhone upload of `X.Y.Z` once an App Store version `X.Y.Z` is approved, so edge builds
of the iPhone fail. An App Store version made by hand follows the same rule: submit the build of `X.Y.Z`, and release it
on the App Store (after Apple's approval) only once `package.json` on `master` has moved to the next version, so no
upload of `X.Y.Z` is still to come. (Next: 0.4.0 is submitted by hand and released only after `package.json` is 0.5.0.)

| Platform | Version name (what a person sees) | Build (the counter) | Build tag |
| --- | --- | --- | --- |
| Service (Mac, server) | `package.json` (`GET /api/version` `version`, `server/serverversion.ts`) | the commit | `vX.Y.Z`, `vX.Y.Z-beta.N` |
| iPhone | `CFBundleShortVersionString` = `MARKETING_VERSION`, set from `package.json` by `testflight.yml` | `CFBundleVersion` = 2000 + run number | `ios-b<build>` |
| Android | `versionName` = `package.json` (`android-release.yml`) | `versionCode` = 100 + run number | `android-b<versionCode>` |
| Desktop app | `package.json`, written into the app's own `package.json` as `taskdesk.version` (`build-desktop.mjs`, `electron/appversion.cjs`): About, Settings › Maintenance › Version, the release title "Dreamshift desktop 0.3.3 (build 195)", the update menu and panel | the run number of `desktop-release.yml` | `desktop-v<major.minor>.<run>`: an annotated git tag, no release of its own (its files go onto the channel's `vX.Y.Z…` release) |
| Chrome extension | `version_name` = the release's version, `X.Y.Z` or `X.Y.Z-beta.N` (shown in chrome://extensions; `build-chrome-extension.mjs`) | the manifest's `version`, four numbers from it: `X.Y.Z.N` for a beta, `X.Y.Z.999` for a release | `chrome-<item>-v<version>` (per store item) |

**One version, one release.** Every platform shows the channel's version `X.Y.Z` (a beta's apps show `X.Y.Z` with
their build; the release is `vX.Y.Z-beta.N`). The only GitHub releases are the service's `vX.Y.Z-beta.N` and `vX.Y.Z`
from `promote.yml`, plus the rolling pre-release `desktop-edge` (the edge channel's desktop files, replaced on every
build) and the fixed-name download releases `desktop` and `desktop-beta`. Each beta and stable release carries the
desktop files (macOS dmg/zip and feeds, Windows installer, zip, RELEASES and .nupkg, Linux AppImages, .deb, .rpm,
`SHA256SUMS`) and the Chrome extension's zip. Build numbers stay internal: the phone stores, Squirrel and the package
managers need a counter that only grows. A promotion where only the version changed sends nothing new to the App
Store, Play or the Chrome Web Store: the phone builds go out only with their platforms selected, and the extension
only with a newer manifest version.

- **Copies that start the phone builds.** `ios/project.yml` `MARKETING_VERSION` and `android/VERSION` hold the same
  `X.Y.Z` as `package.json` (`release-lib.test.mjs` fails when they differ; `promote.mjs changelog` raises all three).
  A version change therefore touches `ios/` and `android/` and starts an iPhone and an Android build of the new version;
  the desktop app's fingerprint includes `package.json`, so it gets a new build too. The workflows still read the
  version from `package.json` itself.
- **iPhone and the App Store.** The App Store version string must be the build's own `CFBundleShortVersionString`, and
  App Store Connect refuses an upload whose version is not higher than the last approved App Store version. So the App
  Store version is named after `package.json` through the build: `appstore-release.mjs` (stable) gets `RELEASE_VERSION`
  and refuses a build of another version before it changes anything; the stable plan checks the same earlier, from the
  build's commit (`iosVersionAt`), before any tag. Once Apple has approved App Store version `X.Y.Z`, uploads of
  `X.Y.Z` are refused: merge the version bump right after the stable (above).
- **Android tags.** One `versionName` has many builds, so the tag is the build: `android-b<versionCode>` (the Play
  release is named "<versionName> (build <versionCode>)"). The tags before it, `android-v<versionName>` with
  `versionName` = `1.0.<versionCode>`, stay readable (`androidBuildOf` in `release-lib.mjs`); `release-gh.mjs` reads an
  `android-b` build's `versionName` from `package.json` at its commit.
- **Desktop: the technical version stays.** The updaters compare a version of their own, and it must only grow from
  build to build and above what is installed (`desktop-v0.3.94` when this started): Squirrel.Mac compares the running
  version with the feed's `currentRelease` by `NSNumericSearch` and does not go down (SQRLUpdater.m); Squirrel.Windows
  orders packages by NuGet's `SemanticVersion` (`ReleaseEntry.cs`); the AppImage and the update check of every
  platform order `desktop-vX.Y.Z` tags as numbers (`electron/updater.cjs`, `newer`); apt and dnf compare the package
  version (`dpkg --compare-versions`, `rpmvercmp`). Any version that starts with `0.3.3` sorts below `0.3.94` in all of
  them, and a build suffix after `0.3.3` would sort below `0.3.3` itself (SemVer pre-release) or past the next patch
  in some of them, so the technical version stays `major.minor.<run>` and the app shows `X.Y.Z (build <run>)`. The
  package's own number still shows where the system shows it: Finder's Get Info, Windows' installed apps, `apt`/`dnf`.

## Update channels

Every install updates itself (Mac: the launchd job `dev.taskdesk.update` every 5 minutes; server: `update-server.sh`). The channel decides to what. The same three names on every platform:

| Channel | Installs | For |
| --- | --- | --- |
| `stable` | the newest release tag `vX.Y.Z` on `master` or its hotfix branch `release/X.Y` | everyone; the default for new installs from the public repository |
| `beta` | the newest tag `vX.Y.Z-beta.N` on `master` (or `release/X.Y`), or the newest `vX.Y.Z` when that is newer: people on beta get every release too | a small group that tries builds a few days before stable, and anyone who opts in |
| `edge` | the newest commit of `master`: every merge within minutes | the people who build Dreamshift (their channel file says `edge`; a local, untracked `scripts/update-channel.default` with `edge` does the same for a new install) and every install made before channels existed |

`trunk` is the old name of `edge` and stays accepted everywhere (channel files, `TASKDESK_UPDATE_CHANNEL`, `update-channel.default`, the server's status and the app's requests; keep it until at least 2027-06-30). A file Dreamshift writes says `edge`. Versions compare as versions: `v0.10.0` is newer than `v0.9.0`, `v0.4.0-beta.10` newer than `v0.4.0-beta.2`, and a release `vX.Y.Z` newer than all of its `vX.Y.Z-beta.N`. Other pre-release tags (`-rc1`) are left out. The beta and release tags are made by the promotion workflow.

The channel is read from `TASKDESK_UPDATE_CHANNEL`, else the channel file (`~/.taskdesk/update-channel` on a Mac, `/etc/taskdesk/update-channel` on a server). The first update writes that file (also when the channel came from `TASKDESK_UPDATE_CHANNEL`, so `sudo env TASKDESK_UPDATE_CHANNEL=beta bash` with the installer starts a server on beta), so a later change of the repository does not switch an install. Switch it in Settings › Maintenance: Channel (a server: Server updates, admins only; it leaves a request the update timer applies; a Mac: the service writes its channel file, `POST /api/update-channel`), or write the word into the file. No channel goes back to an older commit: an install that moves from `edge` to `beta` or `stable`, or from `beta` to `stable`, stays on its commit until a tag of its new channel is newer. How far an install is behind (`server/serverversion.ts`) compares with the same target: the trunk on edge, the newest beta or release on beta, the newest release on stable. The logic is in `scripts/update-channel.sh`, tested in `scripts/update-channel.test.mjs`.

## One track

Server, desktop app and phone app belong on the same channel: SERVER = DESKTOP = MOBILE. The server's channel is the track.

- **Desktop app.** Settings › Maintenance (a server: Server updates) switches the server and this desktop app together, never one alone (`askSrvUpdate` in `web/App.tsx`, the app's `setUpdateChannel` in `electron/preload.cjs`). A desktop app on another channel than its server takes the server's by itself; if the two still differ (an older app, `TASKDESK_UPDATE_CHANNEL` set), Server updates shows a warning with a "Match the server" button (`trackWarning` in `web/care.ts`).
- **Phone apps.** The channel of a phone is the store it came from, so the phone only checks: it sends its platform and build to `GET /api/track` and the server (`server/track.ts`, tested) says whether that build can be on the server's channel. The builds of the channels come from the notes of the releases ("iPhone build: n. Android: X.Y.Z (n).", the versionName `package.json`'s since #1008, `1.0.<n>` before; `buildsLine` keeps that form so older servers read it too); a build up to the stable one is stable, above it up to the beta's is beta, above that edge. On a mismatch Settings › Maintenance › Versions shows a warning with: switch the server and the desktop app to the phone's channel (an admin), and the way to move the phone: the store (stable), the public TestFlight or Play opt-in page (beta), or asking us for an invitation to the internal test (edge: the Discussions, or a mail when `TASKDESK_INVITE_MAIL` names an address). While the Android app is not on Google Play for everyone (`PLAY_PUBLIC` in `web/phoneapp.ts`, false until `dev.dreamshift.mobile` passes Google's first review), Android gets that internal-test way for every channel, never a store or opt-in page that says the app does not exist. The iPhone reports `testflight` when it has a sandbox receipt, which rules out stable; the iPhone's App Store link is `APP_STORE` in `web/phoneapp.ts` (`TASKDESK_APP_STORE_URL` overrides it). Tests `server/track.test.ts`.

## Channels and promotion

Server, desktop and phones share one version line. Each stable or beta ships server and desktop. A manual beta
can also include iPhone, Android, or both, after the maintainer approves the selected platforms. The stable promotion
inherits the exact selection and phone builds from its source beta. Edge builds keep their usual cadence.

A phone stays on its current store version until a release includes it. For example, a server and desktop on
0.5.0 may work with iPhone 0.4.0. The next iPhone release takes the version of its selected commit, so gaps are
expected. The release agent proposes a phone release for a user-facing fix, a group of phone features, or a
server change that needs an updated phone app. Check the store review state before proposing it.

The server supports every phone build on a production store or public beta channel, even across minor versions.
Keep requests and responses compatible, and check for server capabilities before using a new one. Keep the
existing routes in the mobile listener's allowlist and test them. Remove an old route only after the replacement
phone app has reached every supported store track and one full stable cycle has passed.

### Coupled server and app changes

Servers on `edge` auto-update from `master` every 5 minutes, and `stable` servers update right after a release tag, while phone store reviews take a day or more. Therefore `master` must stay safe to deploy at all times:

- **Default (Expand → Switch → Contract):** keep the server compatible with both the old and the new protocol, gated per device capability (such as computer-channel `hello.caps` or `EXT_NEEDS` for Chrome), until the new apps are live on every active store track and one full stable cycle has passed; then remove the old path in a cleanup PR.
- **Hard security cutovers (no lasting fallback, e.g. device-minted connector tokens):**
  1. **On `master`:** new apps remain compatible with the previous server; the new server refuses outdated apps with a clear "Update the Dreamshift app on this device" message while keeping the request open, and migrates stored data lazily on first access by a capable device.
  2. **Before promoting the stable server tag:**
     - **iPhone TestFlight:** the build with the client side must be live on TestFlight **at least 24 hours before** the stable server tag.
     - **iPhone App Store:** submit, get approved, and release the App Store version **before** publishing the stable server tag, so no stable iPhone user is locked out waiting for Apple's review.
     - **Android Google Play:** once a public Play Store production version is live, apply the same rule (Play production live before the stable server tag). While no public Play Store production version exists yet, Play does not block the stable server tag.
     - **Desktop app:** ships on the same release (`promote.yml` requires the commit's desktop build).

The release notes list the included platforms and keep the last build of each unselected phone on that channel.
The server uses these build numbers to report the phone's channel.

| Channel | Service (Mac, server) | iPhone | Android | Desktop app (Mac, Windows, Linux) |
| --- | --- | --- | --- | --- |
| `edge` | every merge to `master` (iPhone and desktop: the newest merge, built once a night; Android: once an hour) | every build (`testflight.yml`, tag `ios-b<build>`) in the internal TestFlight group "Team" | every build (`android-release.yml`, tag `android-b<versionCode>`; `android-v<versionName>` before #1008) on Play internal testing | every build (`desktop-release.yml`, build tag `desktop-v<version>`; its files on the rolling pre-release `desktop-edge`) |
| `beta` | tag `vX.Y.Z-beta.N` | the external TestFlight group "Public Beta" (public link https://testflight.apple.com/join/5MjGPRa6), after Apple's beta review | Play open testing, track `beta` (opt in: https://play.google.com/apps/testing/dev.dreamshift.mobile), after Google's review | the files on the beta's release `vX.Y.Z-beta.N` (and the fixed "Beta" links on `desktop-beta`) |
| `stable` | tag `vX.Y.Z` | the App Store | Play production | the files on the release `vX.Y.Z`, the download links (release `desktop`) and the apt/dnf repositories |

Who is on which channel: `edge` is the maintainers (their installs follow every merge; the Apple team members are in "Team", the Play internal testers list holds the maintainers). `beta` is a small group of people who use Dreamshift every day plus anyone who opts in (the public TestFlight link, Play's opt-in page, an install set to the beta channel). `stable` is everyone else and every new install.

**What a channel has now:** `node scripts/release-status.mjs` (GitHub only, through `gh`; no Apple or Google key) prints JSON and a short text: per channel the commit, tag, date and the iPhone build and Android versionCode on it (read from the `ios-b*` and `android-b*` tags, `android-v*` before), the commits between edge → beta and beta → stable, the beta candidate and its CI state, the stable candidate (the beta the next train takes, or why none), the hours since the last beta and stable, and the open issues labelled `bug` opened since the last beta. A commit's CI state is its own required checks, or, when `master`'s run was cancelled by the next merge, the required checks of the pull request it came from.

**Who promotes.** `promote.yml` has no schedule; the release agent (the Bot that runs the public repository) runs it. It has a standing OK for every beta and every stable whose gates hold (the release train below): it promotes and reports afterwards (what went out, the candidate, its checks, the test round). It prepares each promotion the same way either way: the candidate, its checks, `release-status.mjs`, a dry run and the GitHub release notes (review below). It asks the maintainer on a card only for:

- the go of a hotfix (one per hotfix, "Hotfix lane" below);
- a new minor version (`X.(Y+1).0`, "Versions" below);
- a gate that fails while the agent thinks the release should still ship;
- a phone store release (iPhone or Android in a beta, below).

A beta takes the newest `master` commit with green checks and a desktop build of its own unless another commit is named. The desktop app is built once a night, so that is last night's commit; for a newer one run `desktop-release.yml` by hand first and promote its commit when the build is out (about 50 minutes).

A promotion ships server and desktop. A phone build goes out only when the maintainer's go for that phone release names it (`platforms=ios|android|all`). If Apple is still reviewing another build, retry that beta's iPhone job after review ends.

- **Hold Android (automatic):** a promotion never interrupts a Google review. Play's commit defaults to cancelling whatever is in review and sending everything again, so `scripts/play-promote.mjs` commits with `changesInReviewBehavior=ERROR_IF_IN_REVIEW`: while earlier changes are in review (the app's first review, a store listing, another release), Play refuses, the script deletes its edit, changes nothing and exits 3 ("Android held"). `promote.yml` runs the Android job before the tag, so a held promotion stops before anything is tagged; promote again once the review has ended, or without Android (server and desktop then go out alone). The hourly internal uploads (`play-upload.mjs`) use the same flag and skip instead. `PLAY_PROMOTE=off` stays as an extra manual stop: the planner then refuses every release that selects Android.
- **Play Console by hand only for what the API cannot do:** sending a new track or release to Google from the Console (or pausing and resuming a track there) restarts a running review just the same and leaves no trace in the repository. Releases go through `promote.yml`; when something must be done in the Console, write it into the release round (docs/release-round.md) with the time.
- **Live on Google Play** means `scripts/play-public.mjs` says so (the store page answers 200 for everyone, checked every 3 hours by `.github/workflows/play-public.yml`), never a Console status: the Console shows "Published" for a submission whose track can still be paused, and the opt-in page cannot be checked without a Google sign-in. The check turns red when the store page and `PLAY_PUBLIC` in `web/phoneapp.ts` disagree; flip `PLAY_PUBLIC` and the website's Google Play badges (`dreamshiftdev/website`: `site.js`, `mobile.html`, `download.html`) in the same round.
- **Try it:** `gh workflow run promote.yml -f to=beta -f dry_run=true` only prints the plan; it goes with the report (or the card, when one is needed).

**The release train.** The rules, decided by the maintainer on 14.12.2026:

- **Stable twice a week:** Monday and Thursday, 09:30 (Europe/Berlin). Never on a Friday or a weekend: a bad release then sits until Monday.
- **Betas on workdays** (Monday to Friday), whenever `master` has user-visible changes since the last beta, its checks are green, and the chat canary gate is green (a green run within the last 24 h and no open `chat-canary` issue). A beta needs no device test round.
- **Before every stable, an intensive test round on the candidate beta:** the test coordinator and one test run per device (a fresh server install, an upgrade from the last stable, Linux, Windows, Mac, Android as the client), as in [release-round.md](release-round.md) phases 3 and 4.
- **Stable only when** the test round is through, the chat canary gate is green (within the last 24 h, no open `chat-canary` issue), no issue labelled `regression` is open, and the candidate beta ran at least 24 hours without a new error group.
- **Standing OK:** the release agent cuts betas and stables whose gates hold without asking and reports afterwards ("Who promotes" above). Right after each stable it merges the version bump (`queue:hotfix`, "Version names").

- **Hold stable:** set the repository variable `STABLE_PROMOTE` to `off` (also `false` or `0`, any case; `gh variable set STABLE_PROMOTE --body off`) and every promotion to `stable`, by the train or by hand, ends red in its Gate step with the reason; betas go on. Use it while a store reviews a build that a new stable would replace. Delete the variable to go on. Holds live in repository variables that the workflow checks itself, never only in an agent's notes, so no session can forget one.

The gates of a stable. `promote.yml -f to=stable` without `commit` takes the newest beta that is 24 hours old (`pickStableBeta`; `release-status.mjs` shows it as the stable candidate); name the tested beta with `commit=<sha>` when a newer one came after the test round:

- on `beta` for at least 24 hours, and the error watch saw no new error group since it went out;
- the test round on it is through (its results and re-checks in files, release-round.md);
- no open issue labelled `regression` at all (also one opened earlier and labelled later: nobody knows which betas carry it);
- only for selected phones, the beta builds passed review: the iPhone build is approved for "Public Beta" and the Android build is live on open testing (a build still in review is not tested by anyone yet). GitHub cannot see this; the agent checks it before it promotes.

- **Newer betas of the same version.** Stable usually takes an older beta (`v0.4.0` from `v0.4.0-beta.4` while `-beta.5` … `-beta.7` came later), and the beta channel sorts a release after all of its betas, so a beta install gets the older stable code. The newest beta's commit is tagged again as the first beta of the next version (`v0.4.1-beta.1`) only when its `package.json` already says that version (`retagAfterStable`), which a beta of `0.4.0` never does: a tag never names another version than its builds. So the plan warns, and the beta channel gets the newest code again with the first beta after the version bump is merged. Another reason to merge the bump at once.

So a change reaches `beta` on the next workday and `stable` with the next train whose test round it was in.

- **Versions.** Every stable is a patch: `0.5.0`, `0.5.1`, `0.5.2`, …; the betas before it count up (`0.5.1-beta.1`, `-beta.2`), and right after the stable `master` moves to the next patch (the bump above). A new minor (`0.6.0`) is a pull request that sets `package.json`, `ios/project.yml` and `android/VERSION` to it by hand, with the maintainer's go on a card; it is for a release that changes setup or data (changed setup steps, a data migration that cannot go back, a removed feature people rely on). Such a minor also needs a full week on `beta` before its stable, and its CHANGELOG entry says what breaks and what to do. No four-part versions: Apple allows only three numbers.
- **A skipped train.** A failed gate skips only that train. The agent says why in its report and fixes forward: it opens or chases the fix, and the next train carries it. When `stable` would skip a second train in a row, it says so on its card.
- **Hotfix lane.** For a security fix or a regression on `stable` that cannot wait for the next train. One approval per hotfix (a card with the fix and its risk); then a beta at once, a focused test round on the fix and the main paths (not the whole device round), and the stable as soon as that round is through (`commit=<sha>` of that beta; the 24-hour age does not apply). Fixes for a `beta` are no hotfix: they merge to `master` and ship with the next beta.
  - **From `master`** (the usual way): `master` is only days ahead of `stable`, so the fix merges with `queue:hotfix`, the next beta carries it, and that beta becomes the stable after the focused round. When `master` holds a change that must not ship yet, revert it in the same way first.
  - **From a `release/X.Y` branch**, only when `master` is already on a newer minor than `stable` (after a minor set by hand) and cannot ship: the steps below. On the same minor a release branch would take the version `master` is working toward, so it is not used then.
  1. Fix it on `master` first (a normal pull request, `queue:hotfix`), so the next version has it too.
  2. Branch `release/X.Y` off the stable's tag (`git switch -c release/0.4 v0.4.0`; a later hotfix of the same stable reuses it), cherry-pick the fix, and raise `package.json`, `ios/project.yml` and `android/VERSION` to the next patch (`0.4.1`) with its CHANGELOG section, in a pull request into `release/0.4`.
  3. Builds of the branch's head run on push to `release/X.Y` (`ci.yml`, `desktop-release.yml`, `testflight.yml`, `android-release.yml`) without touching `edge`: `desktop-release.yml` tags the build (its tag message names the branch) but leaves `desktop-edge` alone, so desktop apps on `edge` never get it, while the hotfix's own `vX.Y.Z` release carries its files; `android-release.yml` uploads to the Play `alpha` track instead of `internal`; `testflight.yml` builds with the patch version (`0.4.1`), which stays below `master`'s minor (`0.5.0`) in TestFlight. (The GitHub environments `desktop-release`, `testflight` and `play` allow `release/*` alongside `master`.)
  4. Promote from the release branch (server and desktop by default; include a phone only with `-f platforms=ios|android|all` after separate approval for that platform, and stable inherits that exact selection):
     - Follow the release notes review below with `to=beta` and `branch=release/0.4` (and the approved phone selection, if any). This tags `v0.4.1-beta.1` on the branch's head, ignoring newer-minor betas on `master` and pre-stable `0.4.0` betas.
     - After the focused test round, at least 2 hours on beta without a new error group, follow the same review with `to=stable` and `branch=release/0.4`. This tags `v0.4.1` and promotes the same platforms selected on its source beta.
  5. The hotfix's betas (`v0.4.1-beta.N`, an older minor than `master`'s `package.json`) are not on `master`: the next beta from `master` never counts them as its last beta (`trunkTags` in `release-lib.mjs`), so it is not refused as "older than the last beta" and its notes start at the last stable on `master`'s line.
  6. `master` stays on its newer minor (`0.5.0`); `promote.yml`'s `changelog` job pushes `changelog-v0.4.1` with only the `0.4.1` section added to `master`'s CHANGELOG (without changing `package.json`, `ios/project.yml` or `android/VERSION`). Services on `stable` and `beta` accept tags on `origin/release/X.Y` (`scripts/update-channel.sh`) and move forward from `v0.4.1` to `v0.5.0` when the next minor ships, while installs on `edge` or a newer minor beta never go back to a hotfix. An install that already runs the newest tag's commit is up to date, also when its `release/X.Y` branch is gone or could not be fetched.
- **Regressions.** Anyone on `beta` or `edge` who finds something that worked before opens an issue with the label `regression` (or tells the agent, who does). It blocks the train until it is fixed or the owner says it may ship.

### Review the GitHub release notes before publishing

1. Run a dry run with the intended channel, branch, candidate and platform selection. For example,
   `gh workflow run promote.yml -f to=beta -f dry_run=true`. The summary gives the tag, full commit SHA,
   included builds and source notes. The artifact `plan` also contains the commit list and Stable CHANGELOG entries.
2. Write the public notes in English. Lead with what people can do or notice after updating. For a larger release,
   group concrete changes by area and keep a patch focused on its fixes. Put required upgrade steps and security fixes
   near the top. Check feature claims against the merged changes and credit verified reporters where relevant.
3. Dispatch **Promote** with the same selection, the full SHA in `commit`, the tag in `reviewed_tag` and the reviewed
   Markdown in `reviewed_notes`; the report afterwards quotes the text, tag, commit and platform selection. A promotion
   that needs a card ("Who promotes" above) shows all of these on it and is dispatched only after the maintainer
   approves. The workflow adds the comparison link, contributor thanks, compatibility metadata and the standard Beta
   download links. If the planned tag or commit has changed, run another dry run and review the notes again.

To pass multiline Markdown from a file with the GitHub CLI, use JSON on standard input. Set the example's channel,
tag, SHA and any branch or platform choices to those in the approved plan.

```bash
jq -n --rawfile notes approved-notes.md --arg tag "$reviewed_tag" --arg sha "$reviewed_sha" \
  '{to: "beta", commit: $sha, reviewed_tag: $tag, reviewed_notes: $notes}' |
  gh workflow run promote.yml --json
```

- `beta`: tags `v<version>-beta.<N>` (version: `package.json`'s at the commit; refused while that version is already released, above; N counts up per version) with a GitHub pre-release using the approved notes and Beta, Stable and Edge download instructions; with `platforms=ios` or `all`, puts the newest iPhone build whose `ios-b*` tag is on or before the commit into "Public Beta" and submits it to Apple's beta review (`scripts/testflight-public.mjs <build>`); with `platforms=android` or `all`, makes the newest Android build on or before it the Play `beta` track's release (`scripts/play-promote.mjs`, Play Developer API edits, the same keyless sign-in as `android-release.yml`; it runs before the tag and never cancels a running Google review, "Hold Android" above). Play keeps a build only while a track holds it: when a newer upload replaced that build on internal, the job fails and asks for a candidate with a build Play still holds. The desktop build of that commit (`desktop-v*`) goes on the desktop's beta channel (`desktop-channel.yml`, below); the plan refuses a desktop build older than the commit (the app carries the service, so an older build is an older app: v0.3.1 went out with the app from before its last fixes, tagged while its own build still ran) and one without its macOS files (a cancelled macOS job). `-f older_desktop=true` allows an older build when nothing after it changed the app.
- `stable`: only a commit that was a beta. Tags `vX.Y.Z` on the beta's commit with a GitHub release (Latest) using the approved notes. If the source beta selected iPhone: the App Store (`scripts/appstore-release.mjs`), which says "not on the App Store yet" and skips until the first App Store release was made by hand. Desktop app: its build goes on the stable channel, and the download links and the apt/dnf repositories get it (`desktop-channel.yml`, below). If the source beta selected Android: Play production; the Play service account may only release to testing tracks unless it was given "Release to production", and the step then says which right is missing. Last, the job pushes a branch `changelog-v<version>` that moves those entries into `## X.Y.Z (date)` and sets `package.json`, `ios/project.yml` and `android/VERSION` to the next patch (never back: a minor set by hand on `master`, or `master` after a hotfix of an older minor, stays); the agent opens its pull request with `queue:hotfix` (one opened by the workflow would get no CI) and gets it merged right away (no beta can be made until it is in, "Version names").
- The tag: the workflow's `GITHUB_TOKEN` may not make a tag on a commit whose `.github/workflows` differ from `master`'s (a commit behind `master` after a workflow change). A release token ("Release token" below: the release app's, else the secret `RELEASE_TOKEN`) is used instead; without one the step fails and prints the command that makes the tag with your own `gh` login (`node scripts/promote.mjs release --plan <the run's plan artifact>`). The step skips a tag that exists already, so a re-run is safe.
- The build tags (`ios-b<build>` from `testflight.yml`, `android-b<versionCode>` from `android-release.yml`; `android-v<versionName>` before #1008) hit the same rule when `master` gets a workflow change during the build. Both then make the tag with the release token. Android tries `GITHUB_TOKEN` first: unlike `GITHUB_TOKEN`, a release token (the app's as well as `RELEASE_TOKEN`) starts workflow runs, and a run of `android-release.yml` started from its tag must not upload again, so that tag is annotated with the marker "android-release: tag of an uploaded build" and the run it starts stops at "Anything new" instead of uploading the build again. A hand-made build tag needs the same marker (the step prints the command); a plain `android-v*` tag still builds and uploads that version.
- Each platform is a job of its own (service, iPhone in the environment `testflight`, Android in `play`, the Chrome extension in `chrome-web-store`): one failing does not stop the others, but the run ends red. Every job reports in the run's summary. Logic: `scripts/promote.mjs`, `scripts/release-gh.mjs`, the pure rules in `scripts/release-lib.mjs` (tested in `release-lib.test.mjs`).

### The Chrome extension

The Dreamshift extension (`chrome-extension/extension`) rides on the same promotions and carries Dreamshift's version.
People see it as is: the package's `version_name` is the release's version (`0.5.1-beta.2`, `0.5.1`). The store needs
four numbers that only grow, so its `version` comes from it (`chromeStoreVersion` in `release-lib.mjs`):
`X.Y.Z-beta.N` → `X.Y.Z.N`, `X.Y.Z` → `X.Y.Z.999`, so a release is above all its betas. Nobody raises a version by hand;
the repo's own `manifest.json` says `1000.0.0` / `dev` (a developer install has every feature).

Two store items, because the store has no beta track (ids in `server/chromestore.ts`): **Dreamshift**
(`CHROME_STORE_ID`, public) and **Dreamshift Beta** (`CHROME_BETA_ID`, unlisted;
`''` would make the train and the servers skip it). A beta or edge server points people to the beta item once it has a version live, every other
server to the stable one. The first item (`LEGACY_STORE_ID`, versions 1.x, before this scheme) is gone from the store:
a Chrome that still runs it keeps working, and Settings › Your computer asks to install the new one
(`legacyExtension` in `GET /api/chromebridge`).

| Channel | Chrome extension |
| --- | --- |
| `edge` | none: maintainers load `chrome-extension/extension` unpacked or use Settings › Agent browser › Your Chrome's developer install |
| `beta` | the beta item gets the package (`chrome-extension-beta-<version>.zip`), submitted to go live once approved |
| `stable` | the stable item gets it, and the beta item too when its package is older, so beta people are never below stable |

An item gets a package only when the extension's files changed since its last one (the tag `chrome-<item>-v<store
version>` on the commit it came from; `chromeItems` in `release-lib.mjs`); otherwise it keeps its version and the plan
says so. Every beta and stable release carries the file `chrome-extension-<version>.zip` (the stable item's package of
that version) for a developer install; without a store package the job "Chrome extension file" attaches it
(`chrome-store.mjs attach`, no store call).

The job (`chrome-store.yml`, called by `promote.yml` with the items; `scripts/chrome-store.mjs`, its rules in
`chromeStoreSteps`) uploads and submits each item's package (`DEFAULT_PUBLISH`: live once approved; an older review
still running is cancelled first). A re-run leaves a version in review or live alone. A rejected version fails the job
with the dashboard to look at; the next release sends a new version. `node scripts/chrome-store.mjs status --item
stable|beta` (with the same environment) prints what is live and what is in review.

**Only what the live store version understands.** People get the extension from the store, and the store's review
takes days, so the server never waits for it and never gets ahead of it: Dreamshift hands the store extension only what
the version live in the store understands. A server change that needs a newer extension (a new address, message,
code or protocol) names that version in `EXT_NEEDS` (`server/chromestore.ts`) and asks `extFeatureOn(feature,
installedVersion)` before it uses it: the feature turns on by itself once the store has that version live (the server
reads it from the store's public update check, every 6 hours), and at once for a person whose connected extension is
new enough already (a developer install). Until then the person reads why and what to do instead
(`notInStoreText`). Example: the desktop app's relay on the Dreamshift network (`relayV2`, now `0.5.0`, which every
package of the new items has): Connect refuses with "needs Dreamshift for Chrome …, the store still has …" instead of a
code the store extension rejects. Name a feature's version as the Dreamshift version that brings it (`0.6.0` is above
`0.5.x.999` and below `0.6.0.1`). A stable
may go out while the extension is still in review; nothing breaks, the feature only waits. The other way round, the
extension keeps working with every server still on `beta` and `stable` (below). `TASKDESK_CHROME_STORE_VERSION` sets
the version by hand and turns the check off (offline servers, forks). Rule note: `.claude/rules/chrome-extension-compat.md`.

**No separate beta listing.** A second store item (unlisted, or private for trusted testers) was weighed and left out:
it goes through the same review (so it is not earlier than the staged main item), has an extension id of its own (a
second id for Connect, the pairing origin and the docs), and both installed side by side would fight over the one
bridge connection per person. Maintainers try an unreleased extension with Settings › Agent browser › Your Chrome › Developer install
(or the zip on the beta's release); everyone else gets it from the store once approved, and the gate above keeps both
working meanwhile. A developer install replaces the store one only while testing: afterwards remove it, switch the
store one back on and turn Developer mode off (chrome://extensions).

Stores review: submit the extension with the beta it should ship with, and before a stable check in the developer
dashboard that the version is "Staged" (approved). If it was still in review at the stable, it goes live on its own once
approved; `gh workflow run chrome-store.yml -f channel=stable -f sha=<the stable's commit> -f version=<X.Y.Z>` runs
the step again by hand. Extensions update in people's Chrome within hours of going live, so keep the extension
compatible with the server versions still on `beta` and `stable` (it checks what the server offers, as the phone apps
do).

Sign-in, set once, no key: the GitHub environment `chrome-web-store` with the variables `CWS_WIF_PROVIDER` (a
Workload Identity provider that trusts this repository's OIDC tokens, the same kind as `PLAY_WIF_PROVIDER`),
`CWS_SERVICE_ACCOUNT` (a Google service account; the Chrome Web Store API enabled in its project) and
`CWS_PUBLISHER_ID` (developer dashboard › Publisher › Settings). The service account's email is added in the
developer dashboard under Account (one service account per publisher). Without these variables a beta still puts the
file on its release and warns; a stable fails.

### Release token

Tags on a commit whose workflow files differ from `master`'s need a token with the Workflows permission, which `GITHUB_TOKEN` never has. That token is the GitHub App **Dreamshift Release**: installed only on this repository, with the repository permissions Contents (read and write), Workflows (read and write) and Metadata (read), nothing else, no webhook. Releases, betas and build tags then show the app as their author, not a person. Every job that tags (`promote.yml` "Service", `testflight.yml`, `android-release.yml`, `desktop-release.yml` "Publish") makes a token for this repository only with `actions/create-github-app-token`, right before the step that tags (it is valid for an hour), and uses the first that exists:

1. the app's token, when the repository variable `RELEASE_APP_CLIENT_ID` is set. When it is set but no token could be made (a wrong ID or key, the app not installed), the tag still goes on with the next one below, and the step "Release app token failed" turns the run red, so a broken setup never goes on quietly with the fallback;
2. the secret `RELEASE_TOKEN` (a maintainer's personal token with Contents and Workflows write; the old way, kept as the fallback until the app works);
3. `GITHUB_TOKEN` (the step then fails on such a commit and prints the command to tag by hand; Android makes no second try with it).

Set it up (a repository admin, once):

1. GitHub › the organization's Settings › Developer settings › GitHub Apps › New GitHub App: name "Dreamshift Release", any homepage URL, Webhook off, the three permissions above, "Only on this account". Create it.
2. On its page: note the Client ID (`Iv23…`, not the numeric App ID; `actions/create-github-app-token` takes the Client ID), generate a private key (a `.pem` file is downloaded), then Install App › only select repositories › `taskdesk`.
3. In a checkout of this repository:

```bash
gh variable set RELEASE_APP_CLIENT_ID --body <the Client ID>
gh secret set RELEASE_APP_KEY < key.pem   # from the file, never pasted into a command line
rm key.pem                                # the key lives only in the secret; never in the repository, a log or a chat
```

4. Check it: the next tag-making run (or `gh workflow run promote.yml -f to=beta -f dry_run=true` for the plan) shows the step "Release app token" green, and the next release or build tag names the app as its author.
5. Once the app has made a tag, delete the secret `RELEASE_TOKEN` (`gh secret delete RELEASE_TOKEN`) and revoke that personal token in its owner's GitHub settings.

A new private key: generate one on the app's page, `gh secret set RELEASE_APP_KEY < key.pem`, then delete the old key there. Unset `RELEASE_APP_CLIENT_ID` (`gh variable delete RELEASE_APP_CLIENT_ID`) and the workflows go back to `RELEASE_TOKEN`, then `GITHUB_TOKEN`.

## A release

A stable release is made by promotion (above). How a release is driven from the cut-off through the betas and
tests to stable (roles, phases, lessons): [release-round.md](release-round.md). By hand, without the workflow:

1. On a branch: update `version` in `package.json` (and `ios/project.yml` if needed), move "Unreleased" in `CHANGELOG.md` to a new section `## X.Y.Z (date)`.
2. Squash-merge it, then tag the merge commit on `master`: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. Create the GitHub release from the tag with the CHANGELOG section as its notes.

## Release test strategy

Releases are verified in five layers so promoting a beta does not depend on one long manual pass:

1. **Fast (every PR):** `pnpm test`, `pnpm typecheck`, and the Web UI chat end-to-end suite (`scripts/chat-e2e.mjs` in `ci.yml`, running `scripts/chat-canary.scenarios.json` against engine fakes through a real Dreamshift instance and headless Chrome, saving card screenshots as the `chat-e2e-shots` artifact). Flaky tests are fixed or quarantined within a day; a red `master` blocks the merge queue.
2. **Server smoke on every beta (automated):** fresh install of the service on a clean Ubuntu environment (install script, setup chat, first start, API health, version name matches across platforms), and an upgrade from the last stable release keeping chats, cards, to-dos, Bots, and passwords.
3. **Desktop smoke on three OS (automated, `.github/workflows/desktop-smoke.yml`, `scripts/desktop-smoke.mjs`):** runs on macOS, Windows, and Linux runners after a promotion (`Promote` / `Desktop channel`) or by hand. Starts a real local Dreamshift server, launches the packaged app against it (`TASKDESK_SMOKE=1 TASKDESK_SMOKE_SERVICE=1`), checks that it reaches the server (service page, not the start page) and reports the expected version, checks that the release carries the Dreamshift-named download a person gets and that it is the same file the updaters use, and tests auto-update from the previous published build on all three platforms.
4. **Phone UI & connection tests (automated):** iOS UI tests (`ios/DreamshiftUITests`: `PhoneConnectionUITests` for pairing/reopen/notification tap and `ChatScenarioUITests` rendering `scripts/chat-canary.scenarios.json` against a real test server) and Android UI tests (`ChatScenarioUiTest` rendering the same catalog through Jetpack Compose + Robolectric in `testDebugUnitTest`).
5. **Manual release checklist (short, below):** only what cannot be automated — fresh Mac first start with macOS permissions, TestFlight and Google Play installs, store review notes, and screen recording.

**Chat canary (every night, real models; hard 24 h release gate):** `scripts/chat-canary.mjs` runs the chat scenarios (text, images and files in, every kind of card and click on a card, media on a card, a model switch in the middle of a chat) against the real models through a test instance of `master`, one chat per engine ([chat-canary.md](chat-canary.md)), and records each engine's native raw stream to flag unknown provider event types against `server/engines/fixtures`. It catches what the fakes of layer 1 cannot: a provider that changed its CLI, events, tool schemas or limits. A provider without capacity left is skipped, never red. `scripts/chat-canary-nightly.sh` publishes the verdict as a `chat-canary` GitHub commit status (`CANARY_PUBLISH_STATUS=1`) alongside `~/.taskdesk/chat-canary/latest/result.json`. Both `scripts/release-status.mjs` and `promote.yml` (`scripts/promote.mjs plan`) enforce a green canary within the last 24 h with no open `chat-canary` issue for beta and stable promotions (`-f skip_canary=true` overrides it only with explicit maintainer approval).

**Rules:**
- Every bug found in a beta gets a test before or with the fix; open issues with the `regression` label block promotion to stable.
- A beta is promoted to stable only when layers 1 to 4 are green and the manual checklist below is ticked.
- Copy the checklist below into the release issue for each release.

### Release test checklist (template)

```markdown
## Test matrix (on the X.Y.Z beta builds)

**Automated layers (must be green)**
- [ ] Layer 1: `ci.yml` green on the beta commit (`pnpm test`, `pnpm typecheck`)
- [ ] Layer 2: server fresh-install and upgrade-from-stable smoke green
- [ ] Layer 3: `Desktop smoke (Mac, Windows, Linux)` (`desktop-smoke.yml`) green on `desktop-beta`
- [ ] Layer 4: iOS and Android connection tests green
- [ ] Chat canary: the newest nightly report on the beta commit or later has no ❌ (skips are fine); link it

**Manual — fresh start / onboarding**
- [ ] Dreamshift Cloud path in the tour ("Create my server")
- [ ] Desktop app first start on a clean Mac (disk image, Install window, macOS permissions, connecting to a server)
- [ ] iPhone: fresh install from TestFlight Public Beta, "Try the demo", pairing by QR, push, notification tap, reopen while loading, Wi-Fi ↔ mobile switch
- [ ] Android: fresh install from Play open testing, same flow

**Manual — daily use (existing installs updating to X.Y.Z)**
- [ ] Phone apps on an updated server: Settings › Maintenance › Versions shows the same version X.Y.Z
- [ ] Chat with a card, reply, done report, archive; to-dos; inbox; dictation

**Store readiness**
- [ ] App Store: version X.Y.Z with the X.Y.Z build, review notes, screen recording on a physical iPhone in demo mode, reply in Resolution Center if needed
- [ ] Google Play: X.Y.Z to production + open testing in one submission, then hold changes until approved
```

### Server upgrade smoke test

Use a disposable Ubuntu 24.04 VM with systemd for the upgrade check in the release checklist. Install the previous stable service in single-user mode, with automatic updates off so the baseline stays pinned during the test. Use no real Dreamshift data or provider credentials.

```sh
sudo git clone https://github.com/dreamshiftdev/dreamshift.git /opt/taskdesk-deploy
sudo git -C /opt/taskdesk-deploy checkout --detach v0.3.2
sudo env TASKDESK_AUTO_UPDATE=0 SKIP_DOCKER=1 SKIP_MESH_ENGINE=1 SKIP_TAILSCALE=1 WITH_DICTATION=0 \
  /opt/taskdesk-deploy/scripts/install-server.sh
```

(`SKIP_MESH_ENGINE` is the newer name; releases before it read `SKIP_TAILSCALE`, which newer ones accept until 2027-03-31.)

From a separate checkout containing the smoke test, pass the installed tag and the candidate tag or commit. If the candidate has just been published, fetch it into `/opt/taskdesk-deploy` first. For subsequent releases, use the previous stable tag in place of `v0.3.2`.

```sh
candidate_ref=origin/master # Or use a specific candidate tag or commit.
sudo node scripts/smoke-server-upgrade.mjs --disposable-vm v0.3.2 "$candidate_ref"
```

The test seeds a chat and done card, a to-do, a Bot, and a free vault with a synthetic password. It checks the records over the running service's API before updating. After `update-server.sh` deploys the candidate, it checks the version and reads the same records again, including decrypting the synthetic password. The command exits nonzero if the update or a verification fails. The records stay on the VM for diagnosis.
## The desktop app (Mac, Windows, Linux)

The desktop app for macOS, Windows and Linux is built by CI without a person and moves through the same channels as
everything else. `.github/workflows/desktop-release.yml` builds once a night when the app changed on `master` (electron/, the
icons, the build and packaging scripts, the Electron version, the service the Mac and Linux apps carry; its first job
ends at once when the fingerprint did not change). By hand it builds at once, and so does a push to a hotfix branch. A build is
**not a release**: it is the annotated git tag `desktop-v<major.minor of package.json>.<run number>`, whose message
names the commit, the run, the fingerprint, whether the macOS files are there and the hotfix branch
(`scripts/desktop-files.mjs`, `tagMessage`/`parseInfo`), and its files are the run's artifact `desktop-build` (90
days). One build carries every platform: the macOS `Taskdesk-arm64.dmg` with its zip (`Taskdesk-darwin-arm64.zip`;
the Intel app comes with a promotion, below); the Windows installer, zip, RELEASES and .nupkg; the Linux AppImages (x86_64, aarch64), .deb and .rpm (amd64/x86_64,
arm64/aarch64); and `SHA256SUMS` of every file. The macOS update feeds (`RELEASES-darwin-<arch>.json`, `RELEASES.json`)
name their zip's address, so they are made for each release the files go to (`feedsFor`) and are not in `SHA256SUMS`.
A run by hand (Actions › Desktop release › Run workflow, `force`) builds even without a change; `intel` adds the Intel
app to that build.

**The Intel Mac app only on beta and stable** (since 2026-12-20). Edge builds carry the Apple silicon app only: the
Intel app needs GitHub's own `macos-15-intel` runner, where macOS minutes count ten times (about 125 a build), while
every other job runs on Depot. The tag says which Mac apps a build has (`Mac architectures: arm64`; a tag without the
line has both, the builds from before). When a promotion puts a build on beta or stable, `desktop-channel.yml` first
adds `Taskdesk-x64.dmg` and `Taskdesk-darwin-x64.zip` (and the logins helper's x64 zip): from a release that already
has them for that build (the beta a stable is promoted from, the build's bridge; `desktop-files.mjs holder`, checked
against that release's `SHA256SUMS`), else built, signed, notarized and checked at the build's commit with the build's
version (the job "Intel app", `.github/workflows/desktop-mac.yml` with `arch: x64`, about 15 minutes). Their lines join
`SHA256SUMS`, which is signed again, and the channel refuses a build that still lacks either Mac app. So every beta and
stable carries both dmgs and both update feeds (`RELEASES-darwin-arm64.json`, `RELEASES-darwin-x64.json`). The Intel
build runs the workflow of `master` against the scripts of the build's commit: keep `build-desktop.mjs --mac --mac-arch`
and `mac-sign.mjs --arch --version` working for the builds a promotion may still take. An Intel app on edge has no
edge build to update to, so it takes the newest beta (or release) instead (`macFallbackChannel` in
`electron/updater.cjs`).

**Channels.**

- `edge`: every build on `master` replaces the files of the one rolling pre-release `desktop-edge` (the big files
  first, four at a time, then `SHA256SUMS`, `RELEASES` and the macOS feeds one by one; stale files go, so edge has no
  Intel app), and its notes name the build
  (`<!-- desktop: desktop-v<version> -->`). Then the previous edge build, installed, updates itself to it on Windows
  and as an AppImage (the jobs "Update from the previous build").
- `beta` and `stable`: a promotion (`promote.yml`, above) takes the desktop build of the promoted commit itself (an
  older one only with `older_desktop`) and runs `.github/workflows/desktop-channel.yml`, which fetches its files
  (`desktop-files.mjs fetch`: the artifact, checked against `SHA256SUMS`), adds the Intel app (above) and puts them onto the service release
  itself, `vX.Y.Z-beta.N` or `vX.Y.Z`, with the line `<!-- desktop: desktop-v<version> -->` in its notes. The release
  people see is the one with the files: one version everywhere.
  Its release calls (the bridge, the pointers, `desktop-beta`, `desktop`) run with the release app's token, as the
  tag does: `GITHUB_TOKEN` may not make a release on a build whose `.github/workflows` differ from `master`'s (HTTP
  403, v0.6.0-beta.2); a fork without the app falls back to `GITHUB_TOKEN`.
- on `beta` also: the release `desktop-beta` gets the build's files under the same fixed names (Taskdesk-arm64.dmg,
  Taskdesk-x64.dmg, TaskdeskSetup.exe, the AppImages, .deb, .rpm, SHA256SUMS): the "Beta" download links of the
  website and README. Every release that gets a build's files (`put`, `desktop-beta`, `desktop`) also has each
  download under the name Dreamshift (Dreamshift-arm64.dmg, DreamshiftSetup.exe, Dreamshift-x86_64.AppImage,
  dreamshift_amd64.deb, dreamshift-x86_64.rpm, …; `DOWNLOAD_NAMES` in `scripts/desktop-files.mjs`, #5182), a hard
  link to the same file; the old names stay for the apps' updates, SHA256SUMS, apt/dnf and saved links. No package repository follows beta: apt and dnf stay on stable. The website (`download.js`,
  `app.sh`, `app.ps1` in dreamshiftdev/website) reads it live from GitHub's API, so its Beta links follow without a deploy;
- on `stable` also: the release `desktop` gets the build's files under fixed names (the download links of the website,
  README and SETUP.md 6b2/6b3), its apt index, and `rpm-repodata.tar.gz`, which the website's deploy puts on
  https://dreamshift.dev/rpm/ (asked for right away with the release app's token); both point into `vX.Y.Z`. Then
  "Package repositories (apt, dnf)" installs from both on clean Ubuntu and Fedora, updating the previous stable
  build's package. So new downloads and package managers get stable.

By hand: Actions › Desktop channel › Run workflow (`channel`, `tag`, `service`), e.g. to put the files of a build on a
release again. Installed apps never go back: an app takes only a build newer than its own. A build from before this
scheme (it has a `desktop-v…` release of its own) can still be promoted: its files come from that release.

**The installed app follows the person's channel** (`electron/updater.cjs`): the same channel the service uses,
`TASKDESK_UPDATE_CHANNEL`, else `~/.taskdesk/update-channel` (switched in Settings › Maintenance › Channel), else the channel of the
build it was installed from, written into the file on its first check (`firstChannel`), so Care shows and switches it:
a build not newer than stable's is `stable` (the Stable download), one not newer than beta's is `beta` (the Beta
download), a newer one `edge`. No answer from GitHub: `stable`, nothing written. `edge` takes the build of
`desktop-edge`; `beta` the newest `vX.Y.Z-beta.N` or `vX.Y.Z` release that names a build; `stable` the newest `vX.Y.Z`
that names one (`buildOf`: the `<!-- desktop: … -->` line, and a lower minor, a hotfix, never wins over a newer
build). It downloads the files from that release. On the Mac and Linux the app carries the service, so app and service
always move together. The shown version is `package.json`'s with the build, "0.5.0 (build 230)"; the technical one
stays `0.5.230`: Squirrel and the package managers need a number that only rises.

**Apps from before (until 2027-03-31).** Apps installed before this scheme look only at `desktop-v…` releases with a
`RELEASES` file and at the pointer releases `desktop-beta` / `desktop-stable`. They get a bridge: each build a promotion
puts on beta or stable also gets a release of its own, `desktop-v<version>`, titled "Dreamshift desktop bridge" and
marked `<!-- bridge -->` (made once per build, never "Latest"; never for an edge build no channel took), and that
channel's pointer names it. Such an app
updates to the bridge once and from then on reads the `v…` releases. `LEGACY_UNTIL` in `electron/updater.cjs` and
`scripts/desktop-files.mjs` (the same date, tested) ends it: after it, remove the bridge steps of both workflows and
the pointer reading of the updater. The old `desktop-v…` releases stay until a maintainer cleans them up by hand.

**The service inside the app (macOS, Linux).** The macOS and Linux apps carry the Dreamshift service and start it
themselves when no server is set, so the app is all a person installs (`electron/localservice.cjs`: on macOS the
launchd job `dev.taskdesk.service`, on Linux a child of the app). `scripts/desktop-service.mjs` stages it into the
app's `resources/service` (macOS: `Contents/Resources/service`): the repository's server, web modules, kit, scripts,
docs and skills, the built web UI (`dist/`), a flat `node_modules` (one `pnpm install --frozen-lockfile` with the
hoisted linker for the target's platforms, then only what the service imports; the Agent SDK's own Claude Code and the
Codex CLI stay out: Dreamshift runs the Claude Code installed in the person's home, which the welcome tour installs, and
the app does not offer Codex), a Node.js of its own (`runtime/`, the version and SHA-256 of each download in
`scripts/desktop-node.json`; a new Node: take the four lines from nodejs.org's `SHASUMS256.txt`), the kit's command
(`bin/taskdesk`) and `BUILD.json`. So the app's fingerprint covers the service too: every change to server/, web/ or
kit/ on `master` makes a new desktop release. The Windows app does not carry it yet. `build-desktop.mjs --mac` builds
`dist-desktop/Taskdesk-darwin-<arch>/Taskdesk.app` for one architecture (`--mac-arch arm64|x64`, default this Mac's own;
`universal` joins both file by file with lipo: only the bridge below), the main executable `Contents/MacOS/Taskdesk`,
ad hoc signed so it starts on the Mac that built it; `--installer` adds an unsigned `Taskdesk-<arch>.dmg` to try it). Nothing is written into the app at runtime. Signing it means
every Mach-O file inside, also those of the service: `runtime/bin/node`, node-pty's `pty.node` and `spawn-helper`,
sharp's `.node` and dylibs, `bin/taskdesk-guard` and `bin/taskdesk-logins` (Touch ID), and `taskdesk-net` and
`taskdesk-fn` in `Contents/Resources/app/electron`, each with `electron/entitlements.mac.plist`.

**The public docs.** https://dreamshift.dev/docs/ is part of every release, with nothing to run: the website's deploy
(repository `dreamshiftdev/website`, every 10 minutes) builds `/docs/` from the newest stable tag `vX.Y.Z` of this repository
and `/docs/beta/` from the newest beta tag `vX.Y.Z-beta.N` while it is newer than the stable one (`scripts/docs-release.sh`
there, from `docs/` and `kit/docs/` at the tag). So a doc change goes live with the next beta (beta docs) and the next
stable release (stable docs), not on merge. Which files are public is `docs-published.txt` in the website repository: a
page whose source is renamed or removed here must be changed there in the same week, or the docs build fails and the
site keeps its committed copy.

**Linux package repositories.** The publish job also signs: every .rpm (`rpmsign`), `SHA256SUMS` (`SHA256SUMS.asc`),
apt's index and dnf's `repomd.xml`, all with one GPG key (`scripts/linux-repo.mjs`). apt's flat repository index
(`InRelease`, `Release`, `Release.gpg`, `Packages`, `Packages.gz`) goes onto the release `desktop`, InRelease last;
its `Filename:` lines point into the stable release `vX.Y.Z`. dnf's repodata goes there as `rpm-repodata.tar.gz` (every
package's location has `vX.Y.Z` as its base); the website (repository `dreamshiftdev/website`, its deploy
checks every 10 minutes) puts it on https://dreamshift.dev under `/rpm/` next to the key and the repository files under `/linux/` (`deploy/linux`; the .deb
and .rpm carry the same files, so an installed package updates with `apt upgrade` / `dnf upgrade`). The job
"Package repositories (apt, dnf)" then waits for the website and installs from both on clean Ubuntu and Fedora containers,
updating the previous release's package (`scripts/linux-repo-check.sh live`). GitHub runs the website's 10-minute schedule
late or skips it for hours, so that job asks the website for its deploy right away and every 10 minutes while it waits,
with the release app's token (the app is installed on every repository of the organization, so it reaches `website`);
a fork without the app can set the repository secret `WEBSITE_DISPATCH_TOKEN` (a fine-grained token: Contents read and
write on its website repository only). Without either it only waits. When it gave up after 45 minutes: run the website's Deploy workflow by hand,
then re-run the failed job.

The key: the armored private key without passphrase is the secret `LINUX_SIGNING_KEY` of the environment
`desktop-release` (deployments from master only); its public half is `deploy/linux/taskdesk.asc`, its fingerprint
`REPO_KEY` in `scripts/desktop-linux.mjs`, and the job refuses to sign when the secret is another key. Keep a copy of
the private key outside GitHub (a secret can be replaced, never read). A new key: make it (`gpg --quick-gen-key
"Dreamshift desktop packages" rsa4096 sign never`), replace `deploy/linux/taskdesk.asc` and `REPO_KEY` in one pull
request, set the secret, and publish. Installed packages know only the old key, so apt and dnf refuse the new index
until people fetch the new `taskdesk.asc` (the key lines of SETUP.md 6b3): change the key only when it is lost or
leaked, and say so in the release notes.

**Code signing** with Azure Artifact Signing (Microsoft's signing service, about $10 a month, Basic tier). Once:

1. Azure portal: a subscription, the resource provider `Microsoft.CodeSigning` registered, then an Artifact Signing
   account (Basic; a region that takes new accounts, e.g. North Europe: West Europe refused new ones in 2026).
2. On the account, give yourself the role "Artifact Signing Identity Verifier", then Identity validation › New ›
   Public, Organization: the company's legal name and address exactly as in the register. Microsoft checks it (from a
   few hours to some days; the person may get a Face Check in Microsoft Authenticator).
3. When the validation is Completed: Certificate profiles › Create › Public Trust, with that validation. Note the
   account name, the profile name and the region's endpoint (`https://neu.codesigning.azure.net` for North Europe, `https://weu.codesigning.azure.net` for West Europe).
4. Microsoft Entra ID › App registrations › New (e.g. `taskdesk-desktop-release`), then its Certificates & secrets ›
   Federated credentials › GitHub Actions: organization and repository of this repo, entity type Environment,
   environment `desktop-release`. No client secret. The subject names the repository by its current name
   (`repo:dreamshiftdev/dreamshift:environment:desktop-release`): after a rename add a credential for the new name.
5. On the certificate profile (Access control): role "Artifact Signing Certificate Profile Signer" for that app.
6. GitHub › Settings › Environments › `desktop-release` › variables (not secrets; none of them is a key):
   `AZURE_CLIENT_ID` (the app's Application ID), `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_SIGNING_ENDPOINT`,
   `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`.

From then on every release signs in to Azure with OIDC (`azure/login`), fetches the signing client at a pinned version
(checked to be signed by Microsoft), signs (`scripts/windows-sign.mjs`), checks that Taskdesk.exe and
TaskdeskSetup.exe carry a valid, timestamped signature, and says "signed" in its notes. To publish a signed release at
once: `gh workflow run desktop-release.yml -f force=true`. Without `AZURE_CLIENT_ID` the workflow falls back to a .pfx
(secrets `WINDOWS_CERT_PFX_B64`, `WINDOWS_CERT_PASSWORD`); with neither the release fails, nothing goes out unsigned. CI ("Desktop app (Windows)")
signs every build's second version with a throwaway self-signed certificate, so the signing path is tested on each
change.

**Code signing on macOS** (Developer ID, notarized; `.github/workflows/desktop-mac.yml`, "Build, sign and notarize
macOS" per architecture: arm64 on Depot's macOS 26 runner for every build, x64 on GitHub's `macos-15-intel` when a
promotion needs it, so each smoke test runs the very binary people get; it also checks that the app's
`CFBundleVersion` is the build's). `scripts/mac-sign.mjs` (tested: `scripts/mac-sign.test.mjs`) takes the unsigned `Taskdesk.app` of
`build-desktop.mjs --mac --mac-arch <arch>` (`--arch` says which), imports the certificate into a temporary keychain (deleted at the end), signs every piece of
code deepest first with the hardened runtime, `electron/entitlements.mac.plist` and a secure timestamp, notarizes the
app with `xcrun notarytool` and staples it, makes `Taskdesk-<arch>.dmg` around it (hdiutil, a link to /Applications), signs,
notarizes and staples that too, and zips the stapled app for the updates (`Taskdesk-darwin-<arch>.zip`, with
`RELEASES-darwin-<arch>.json`: Squirrel.Mac's JSON feed, `serverType: 'json'`, whose `url` points at that zip in the same release).
It fails when any Mach-O file lacks a Developer ID signature, the hardened runtime or a timestamp, when Apple does not
accept a submission (it prints Apple's log), or when `codesign --verify --deep --strict`, `spctl -a -t exec`/`-t open`
or `xcrun stapler validate` disagree. The job then opens the dmg the way a download is opened (quarantined, mounted,
assessed by Gatekeeper, and `lipo -archs` says exactly that architecture, with no Mach-O file of the other one left
inside). No unsigned or unnotarized Mac release goes out.

**One build per architecture** (since 2026-12-09). The universal app was 956 MB installed (390 MB as dmg): Electron and
Node twice. Each architecture now has its own dmg (about 220 MB, installed about 530 MB) and its own update feed; the
website and README link both (Apple silicon, Intel). The app picks its feed by `process.arch` (`macAssets` in
`electron/updater.cjs`). **The bridge** (ended): apps installed from the earlier universal releases looked for exactly
`Taskdesk-darwin-universal.zip` and `RELEASES.json` in the newest release, so `desktop-release.yml` built a universal
app (zip and feed only, no dmg) until **2026-12-20** (`LEGACY_UNIVERSAL_UNTIL` in `scripts/mac-sign.mjs`, tested); that
app already updates into its own architecture's zip. The workflows no longer build it (`scripts/mac-sign.test.mjs`);
`MAC_ZIP`/`MAC_FEED` in `electron/updater.cjs` and `universal` in `mac-sign.mjs` can go too. The old fixed link `Taskdesk.dmg` keeps working until
2027-03-31: the channel workflow puts a copy of `Taskdesk-arm64.dmg` under that name on `desktop` and `desktop-beta`
(the website, `app.sh` and saved links still use it). After that date, and once the website links the two new names,
remove that copy step.

Secrets of the environment `desktop-release` (never in the repository):

- `MAC_CSC_P12_B64` and `MAC_CSC_PASSWORD`: base64 of a .p12 with the Developer ID Application key and certificate
  plus Apple's Developer ID G2 intermediate (https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer), and its
  password. Made from the key and certificate files with legacy algorithms, which every macOS `security` reads:
  `openssl pkcs12 -export -inkey devid.key -in devid.pem -certfile DeveloperIDG2CA.pem -keypbe PBE-SHA1-3DES
  -certpbe PBE-SHA1-3DES -macalg sha1 -passout file:pw -out ci.p12`, then
  `base64 < ci.p12 | gh secret set MAC_CSC_P12_B64 --env desktop-release` and
  `gh secret set MAC_CSC_PASSWORD --env desktop-release < pw`. The certificate has an end date (`openssl x509 -in devid.pem -noout -enddate`);
  a new one (Apple Developer › Certificates › Developer ID Application, from a CSR of a new key) replaces both secrets.
  Keep the key outside GitHub; the .p12 can always be made again from it.
- `MAC_LOGINS_PROFILE_B64` (a repository secret; optional): base64 of the Developer ID provisioning profile of the
  App ID `dev.taskdesk.app.logins` of the same team (Apple Developer › Profiles › Developer ID, or the App Store
  Connect API: `bundleIds` + `profiles` with `MAC_APP_DIRECT` and the Developer ID certificate). It grants the
  website logins helper its keychain group (docs/logins.md, "Bound to the signed helper"). A new Developer ID
  certificate needs a new profile too. Without it the helper ships without the group.
- `ASC_KEY_P8_B64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`: an App Store Connect API key of the same Apple team (the same kind
  as the TestFlight environment's; notarization needs the Developer role or higher). No team ID is needed: the key
  names its team.

The contract for the installed app's update (`electron/updater.cjs`): find the channel's release as on Windows
(`desktop-edge`, the newest beta or the newest stable that names a newer build), then point Electron's autoUpdater at
`https://github.com/<repo>/releases/download/<that release>/RELEASES-darwin-<arch>.json` with
`serverType: 'json'`; Squirrel.Mac downloads the zip, checks it is signed by the same Developer ID, and swaps it in.

## Keeping private data out

Everything pushed here is public at once, also branch names, commit messages and pull request texts, and a public history cannot be taken back. So private material never goes into git: the maintainers' own settings, hosts, keys and notes stay on their machines (the server's env file, `~/.config/taskdesk/`, the kit's key store). The guards, from the first to the last:

1. **The maintainer's checkout:** `pnpm install` sets the git hooks (`.githooks/`): the private-data scanner (`kit/lib/privatescan.mjs`: generic rules plus the hashed denylist in `~/.config/taskdesk/private-denylist.txt`) checks every staged diff, commit message and pushed branch name, and `pre-push` refuses history that is not this repository's (a branch from another clone would publish its whole history). Agents get the same checks as Claude hooks (team profile: `private-scan`, `block-ai-attribution`).
2. **GitHub:** secret scanning with push protection refuses a pushed key.
3. **CI on every pull request:** "Secret scan" (gitleaks over the history of the pull request) and "Private data scan" (the whole tree with `"tree": "block"`, plus the hashed denylist from the `PRIVATE_DENYLIST` secret; forks run without it). Both are required checks, together with "Typecheck, test, build" and "Server mode (Linux)".
4. **`master`:** no direct push, also not for admins (branch protection); changes come only through pull requests whose required checks passed.

Something private got pushed anyway: rotate the secret first (it is compromised from the moment it was public), then remove it from the tree with a pull request, and ask GitHub support to purge cached views when it was personal data.

Secrets the workflows need live in the environment `testflight` (deployments from `master` only), never in plain repository variables: workflow logs are public.

## Pull requests

- From the maintainers: a branch of this repository, squash-merged when the required checks pass (`kit/hooks/merge-needs-green.mjs` guards agents' merges). Deploy right after (CLAUDE.md, "Develop").
- From contributors (forks): review the diff, then squash-merge. Fork pull requests run CI on GitHub's runners without any secret.
- iPhone app: the nightly run of `.github/workflows/testflight.yml` uploads the newest merged change to `ios/` to TestFlight (the `edge` channel; by hand it builds at once). Android: the hourly run of `.github/workflows/android-release.yml` releases a change to `android/` or `mesh/` to Play internal testing (also by hand at once).

## Licenses

`pnpm licenses:check` (also in CI) fails on dependencies with a copyleft or unknown license that are not a reviewed exception in `scripts/licenses-check.mjs`. Today's exceptions:

- `@anthropic-ai/claude-agent-sdk`: proprietary (Anthropic's Commercial Terms); each user installs it from npm.
- `@img/sharp-libvips-*`: LGPL-3.0, a dynamically loaded prebuilt binary (through Baileys).
- `libsignal`: **GPL-3.0**, through Baileys (the WhatsApp chat). Each user installs it from npm and Dreamshift ships no binary that contains it, and the owner decided to keep it; the README says so under License.

Data the service downloads at run time (never in the repository): the connector catalog's domain ranks come from the [Majestic Million](https://majestic.com/reports/majestic-million) (Majestic-12 Ltd, CC BY 3.0); the attribution is in the README under License and in [connectors-catalog.md](connectors-catalog.md#popularity). Keep it there while the catalog uses the list.

Baileys is an unofficial WhatsApp client. Using it breaks WhatsApp's terms and a linked number can be banned; [security-model.md](security-model.md) tells users so. The Geist fonts are under the SIL Open Font License (OFL-1.1), which allows bundling them.

## Public release checklist

1. The tree is clean (the scans above), including a review of `kit/` for people's names, company material and hosts.
2. README, SETUP.md and CONTRIBUTING.md work for a stranger: a fresh clone on a Mac without the maintainers' setup installs and runs, and installs on the `stable` channel.
3. The license decision on `libsignal` (above): done, kept and named in the README.
4. `SECURITY.md`'s "Report a vulnerability" button shows on the public repository's Security tab.
