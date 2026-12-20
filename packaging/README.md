# Packaging

Package manager manifests for the Dreamshift desktop app, kept here so the release workflow can bump them from each
`desktop-v*` release (its `SHA256SUMS` lists every file). Nothing here is used by the build; submitting to an outside
repository is a separate step per target, listed below with its gate.

Current version in winget manifests: `0.4.130` (`desktop-v0.4.130`, matching the current `desktop` stable release; earlier `desktop-v0.3.51` was pruned). AUR and AppStream still point at `0.3.51` until the next `vX.Y.Z` bump. Since the release scheme with one
version (docs/RELEASING.md, "The desktop app") the files of a version are on the stable release `vX.Y.Z` itself and no
longer on a `desktop-v*` release: the next bump points the URLs at `releases/download/v<version>/` and uses the
`X.Y.Z` people see as the package version (the build number stays in the `<!-- desktop: … -->` line of the notes).

| Target | Files | Status | Gate |
|---|---|---|---|
| winget | `winget/manifests/t/Taskdesk/Taskdesk/<version>/` | ready | none known: signed Squirrel installer, user scope, versioned URL |
| AUR | `aur/taskdesk-bin/PKGBUILD`, `.SRCINFO` | ready | an AUR account with an SSH key (sign-up has a CAPTCHA, so a person makes it) |
| Homebrew | `homebrew/Casks/taskdesk.rb` | draft | repo under 30 days old; self-submission needs 225 stars, 90 forks or 90 watchers |
| Flathub | none, see below | not drafted | Flathub rules (written and submitted by a person, web wrappers, daily releases) |

## winget

`Taskdesk.Taskdesk`, installer type `exe` (Squirrel: `--silent`, per user, installs into `%LocalAppData%\taskdesk`,
product code `taskdesk`, the `taskdesk://` protocol). The app updates itself, so winget's upgrade only matters for people
who pin versions. Checked against the 1.28.0 JSON schemas.

Auto-bump: for a new version copy the folder, set `PackageVersion`, `ReleaseDate`, `DisplayVersion`, the installer URL
and `InstallerSha256` (upper case, from the `TaskdeskSetup.exe` line of `SHA256SUMS`), and the release notes URL.
`wingetcreate update Taskdesk.Taskdesk --version <v> --urls <url> --submit` (or komac) does the same against
microsoft/winget-pkgs once the first version is merged there. One version per PR there. Since releases come several
times a day, bump winget at most once a day (the newest release of the day).

## AUR

`taskdesk-bin` repackages the release's `.deb` (x86_64 and aarch64): the app goes to `/opt/Dreamshift`, the launcher is
`dreamshift-desktop` (never `dreamshift` or `taskdesk`, those are the kit's command; `taskdesk-desktop` stays a link to it
until 2027-03-31), plus the menu entry, icon and MIT license. The
`.deb`'s apt repository file and key are left out; pacman keeps the app current. Built and checked with `makepkg` and
`namcap` in an Arch container (only the usual `/opt` ELF note for binary packages).

Auto-bump: set `pkgver`, reset `pkgrel=1`, take the `taskdesk_amd64.deb` / `taskdesk_arm64.deb` sums from `SHA256SUMS`
and the LICENSE sum, run `makepkg --printsrcinfo > .SRCINFO`, push to the AUR git remote of `taskdesk-bin` (SSH).
A GitHub Action such as `KSXGitHub/github-actions-deploy-aur` does this with an `AUR_SSH_PRIVATE_KEY` secret. As with
winget, at most once a day.

The app treats this install as a `.deb` (`resources/package-type`), so it shows "a new version is out" with a link to
the release. An `aur` install kind that stays quiet (pacman updates it) would be a small follow-up in `electron/linux.cjs`.

## Homebrew

The cask is a draft. Since `desktop-v0.3.74` each `desktop-v*` release ships one Mac build per architecture:
`Taskdesk-arm64.dmg` and `Taskdesk-x64.dmg` with `Taskdesk-darwin-arm64.zip` and `Taskdesk-darwin-x64.zip` (signed with a
Developer ID, notarized and stapled, listed in SHA256SUMS), next to a `Taskdesk-darwin-universal.zip`. From
`desktop-v0.3.60` to `desktop-v0.3.72` releases had only `Taskdesk.dmg` and the universal zip; `desktop-v0.3.73` has no Mac
files. The moving `desktop` release keeps only the dmgs, at fixed links for the website. The cask points at the zip of
each architecture (`arch arm: "arm64", intel: "x64"`), so it needs `desktop-v0.3.74` or later. Still needed before it can go
to Homebrew/homebrew-cask:

- the repository 30 days old (from 2027-01-02);
- notability for a self-submission: 225 stars, 90 forks or 90 watchers. Until then a tap (`dreamshiftdev/homebrew-tap`)
  can carry the same cask.

Auto-bump: `livecheck` follows `desktop-v*` releases; `brew bump-cask-pr taskdesk --version <v>` updates version and
sums once it is in homebrew-cask.

## Flathub

No manifest here on purpose. Flathub's requirements (checked 2026-12-08) say a person writes the manifest and opens the
submission, open source apps must be built from source, simple web wrappers are rejected, and software that needs daily updates must not be published. The desktop app shows a Dreamshift
server in a window and is released several times a day, so a Flathub submission would need a person to write the
manifest (building Electron from source with the Flatpak Electron base app) and to argue its desktop integration.

`linux/dev.taskdesk.Taskdesk.metainfo.xml` is AppStream data that any Linux store (GNOME Software, KDE Discover, a
later Flatpak) can use; it passes `appstreamcli validate`. The desktop entry itself comes from `electron/linux.cjs`
(`desktopEntry`), not from here. The app id `dev.taskdesk.Taskdesk` would need Flathub's domain check on taskdesk.dev.
