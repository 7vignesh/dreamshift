# Contributing to Dreamshift

Thanks for your interest. Bug reports, ideas and pull requests are welcome.

You do not need to write code to help: **an issue is enough.** The Dreamshift team reads every issue and fixes the bugs and builds the ideas we agree on. A pull request is welcome when you (or your agent) can make the change, but never required.

- **Questions and setup help:** [Discussions](https://github.com/dreamshiftdev/dreamshift/discussions) or the [Discord server](https://discord.gg/2MFMbFEd).
- **Bugs and ideas:** open an issue with the templates.
- **Security issues:** do not open a public issue. See [SECURITY.md](SECURITY.md).
- **Bigger changes:** open an issue first, so we can agree on the approach before you spend time on it.

## Report with your agent (the preferred way)

Dreamshift is built with coding agents, and the easiest way to report a bug or an idea is to let one do it. In Dreamshift, Report a bug (⇧Q) › Take it to GitHub, or Report it on an error card, starts a chat that does the steps below with your GitHub login. Any other agent can follow them too:

1. Search open and closed issues and pull requests first. Already there: add what is new as a comment instead of a new issue.
2. Open the issue with the matching template (bug report or feature request), with steps to reproduce, expected and actual behavior, versions and relevant error details.
3. Post nothing private: issues are public. No names, emails, hosts, IP addresses, home paths, tokens, chat text or customer data.
4. Review the text and post the report.

If you decide to contribute a fix separately, see [Pull requests](#pull-requests).

Dreamshift can also send a report privately to the team (Send privately); use that for anything you do not want in public.

## First run (Linux or macOS, about 5 minutes)

You need Node 22.18 or newer and pnpm. With nvm, run `nvm install` inside the clone, before `corepack enable pnpm` (as below): it reads `.nvmrc`, which selects major version 22 and comes with the clone, and corepack adds pnpm only to the Node version in use. `nvm use` on its own can pick an older installed 22.x that is below 22.18. Check `node -v` reports 22.18 or higher. On Windows use WSL: [docs/windows-wsl.md](docs/windows-wsl.md) walks you through it.

```bash
git clone https://github.com/dreamshiftdev/dreamshift && cd dreamshift
nvm install                     # only with nvm: the Node version in .nvmrc
corepack enable pnpm            # pnpm in the version package.json names
pnpm install
pnpm build                      # the web UI into dist/
env -u TASKDESK_SOCKET -u TASKDESK_ADMIN_SOCKET TASKDESK_REPORT_URL=off TASKDESK_DATA=/tmp/td-dev TASKDESK_PORT=5271 TASKDESK_MOBILE=0 node server/index.ts
```

If `corepack` is missing (Node 25 and newer no longer ship it) or fails with `Cannot find matching keyid` (a `corepack` older than 0.31.0 ahead on `PATH`), run `npm install -g corepack@latest` and then `corepack enable pnpm` (or install pnpm directly with `npm install -g pnpm`).

On Linux, `pnpm install` builds `node-pty` from source (it ships no Linux build), so it needs Python 3, make and a C++ compiler: `sudo apt install build-essential python3` on Debian and Ubuntu, `sudo dnf install make gcc-c++ python3` on Fedora. It also needs `node-gyp`, which corepack's pnpm brings; with another pnpm, `npm i -g node-gyp` first (otherwise the build stops with `node-gyp: command not found`).

Open http://127.0.0.1:5271. The UI, settings and most pages work at once; agents need a model account (a Claude Code login, or another provider in Settings). `/tmp/td-dev` holds all data of this instance: delete it to start fresh. `TASKDESK_REPORT_URL=off` keeps its bug reports on this computer, so a dev instance never sends one to the Dreamshift team (without a GitHub login, the nightly check-up sends failure reports there by itself: [docs/care.md](docs/care.md#4-report-upstream)). `pnpm typecheck` and `pnpm test` (about a minute) need no Mac and no model login. Some tests call `jq`, `openssl`, `sqlite3`, `cmp`, `ps` and `unzip`, which a minimal install or a container may lack: `sudo apt install jq openssl sqlite3 diffutils procps unzip` or `sudo dnf install jq openssl sqlite diffutils procps-ng unzip`. Run the tests as a normal user, not root: a few check file ownership and fail as root.

Looking for something to start with? Issues labelled [good first issue](https://github.com/dreamshiftdev/dreamshift/labels/good%20first%20issue) are small and name the files to look at. Claim one as described under [Pull requests](#pull-requests), and ask in the issue when you are stuck.

## Develop

You need Node 22.18 or newer and pnpm (`pnpm install`, then `pnpm typecheck` and `pnpm test` work on Linux and macOS alike). For the full app with live reload you need macOS and Claude Code with a login. Set up once with `./scripts/install.sh` (see [SETUP.md](SETUP.md)). Dreamshift itself then runs its own copy of the trunk (`~/.taskdesk/app`, updated within minutes of a merge), so your checkout never changes what runs. To develop with live reload, run your checkout instead with `TASKDESK_INSTALL_HERE=1 ./scripts/install.sh` (back to the copy: `./scripts/update-mac.sh`), then:

| You changed | Do this |
| --- | --- |
| `web/` | keep `pnpm watch` running: every save rebuilds `dist/` and the open app reloads |
| `server/` | `pnpm restart` (working chats resume by themselves) |
| `electron/` or the app icon | `./scripts/install.sh` |

Try things without touching your real chats on a second instance:

```bash
env -u TASKDESK_SOCKET -u TASKDESK_ADMIN_SOCKET TASKDESK_REPORT_URL=off TASKDESK_DATA=/tmp/td-test TASKDESK_PORT=5271 node server/index.ts   # then open http://127.0.0.1:5271
```

`env -u TASKDESK_SOCKET -u TASKDESK_ADMIN_SOCKET` keeps a second instance off the running service's unix sockets (on a server they are in the service's environment). A test instance must never use them; give it socket paths of its own under a fresh tmp dir when you test the sockets. A test instance still runs as you and sees your own Claude Code setup (`~/.claude`, your memory); it never changes your `~/.claude/settings.json`, but only a separate `HOME` (`HOME=/tmp/td-home`) isolates it fully.

[CLAUDE.md](CLAUDE.md) explains how the code base runs and its rules; [.claude/rules/](.claude/rules/) has one note per feature (Claude Code loads a note when an agent touches its files). Both are written for coding agents, but they are the best map for people too. A note holds a feature's rules, not the cases of one fix: the case goes into your test (see "Feature notes" in CLAUDE.md).

## What we merge from outside

- **Bug fixes:** welcome without asking first. A fix needs one short test that fails on `master` and passes with the fix, and it should be a problem a person really runs into (not only after editing a file by hand).
- **Edge cases in text handling** (one more cut that could split an emoji, a rare MIME or encoding shape, a rare Slack or Markdown markup): only with a report of a person who really ran into it (link the issue or report), and with a test of a few lines. A fix found only by reading the code or by trying unusual input is closed, even when it is correct.
- **Document previews** (Excel number formats, CSV separators, chart axes and labels in `server/docview.ts` and `server/pptxchart.ts`): the fix needs a file that Excel, Google Sheets, LibreOffice or PowerPoint really writes that way. Say in the pull request which app and which steps made it; the test builds the same XML. A case only a hand-edited file has is not merged.
- **Everything else** (features, new settings, UI changes, refactors, hardening against rare edge cases): open an issue first and wait for a "yes" from a maintainer before you build it. Pull requests of this kind without that yes are closed.
- **At most 2 open pull requests per person.** When two of yours are open, wait until one is merged or closed before you open the next one. A pull request above that limit is closed by a bot with a short comment; open it again once one of your others is merged or closed.
- **Say if you used AI.** Using AI tools is fine, we build Dreamshift with them too. Fill in the "AI use" part of the pull request template, and only open a pull request once you have read every changed line yourself and tried it. A pull request that hides heavy AI use, or that its author cannot explain when asked, is closed.

## Pull requests

- Before starting on an issue, check its comments and open pull requests first, and leave a short comment saying you take it so nobody else duplicates the work. A claim with no PR after ~3 days is free again.
- Fork the repository on GitHub, then create a branch, add your fork as a second remote, and push your branch there:

  ```bash
  git switch -c my-fix
  git remote add fork https://github.com/<your-name>/dreamshift
  # Commit your change, then:
  git push -u fork my-fix
  ```

- One topic per pull request. Describe what changes for the person who uses Dreamshift, and how you checked it.
- Before you push: `pnpm typecheck` and `pnpm test`. `pnpm test` gives every test file a data folder of its own under the tmp folder, never your real `~/.taskdesk`; to run one file by hand: `node --import ./server/testenv.ts --test server/x.test.ts`. CI runs both and a build, plus `pnpm licenses:check` (run it when you change dependencies) and `shellcheck -S warning` on every shell script (when you change one: `shellcheck -S warning <file>`; CI finds the scripts itself, every `*.sh` and every file with a sh or bash shebang).
- UI changes: add a screenshot or a short video. Build with the shared parts and tokens ([docs/design-system.md](docs/design-system.md), the gallery at `#/design`); `pnpm design:check` runs in CI, and the "Design audit" workflow checks every page in a browser.
- Keyboard first: every new action gets a key, shows it in its tooltip and is listed in the `?` help and the ⌘K palette.
- No keys, tokens or personal data in code, tests or fixtures.
- Pull requests are squash-merged.

## License of contributions

Dreamshift is MIT-licensed. By opening a pull request you agree that your contribution is licensed under the same [MIT license](LICENSE), as GitHub's terms already say ([section D.6](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#6-contributions-under-repository-license)). You keep the copyright to your work, and you only submit code you have the right to submit. We ask for no contributor license agreement and no sign-off.

## Conduct

Be kind and assume good intent. The [Code of Conduct](CODE_OF_CONDUCT.md) applies everywhere in the project.

## Thank you

Thank you to everyone who reports a bug, answers a question or sends a pull request: Dreamshift gets better with each one. If Dreamshift is useful to you, a star helps other people find it.
