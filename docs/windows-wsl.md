# Develop Dreamshift on Windows with WSL

Dreamshift's server runs on Linux and macOS. On Windows you develop it in WSL, an Ubuntu that runs inside Windows. These steps take you from a fresh Ubuntu to the server open in your Windows browser and the checks passing.

## 1. Install Ubuntu in WSL

In PowerShell as administrator:

```powershell
wsl --install -d Ubuntu-24.04
```

Restart Windows if it asks, then open Ubuntu from the Start menu and create your Linux user.

Keep the code in Ubuntu's own folders (`~/…`), not under `/mnt/c/…`: there, `pnpm install` and the tests are much slower ([Microsoft's advice](https://learn.microsoft.com/windows/wsl/filesystems)), and the Unix sockets the tests use do not work on a Windows-mounted drive, so many unrelated tests fail with "service did not start".

## 2. Install the tools

```bash
sudo apt update
sudo apt install -y git jq build-essential sqlite3 unzip
```

`build-essential` is needed because `pnpm install` builds `node-pty` from source (it has no ready-made build for Linux). One of the tests needs `jq`, the backup test needs `sqlite3`, and the Chrome extension build test needs `unzip`.

Install nvm as [its README](https://github.com/nvm-sh/nvm#installing-and-updating) says, then close and open the terminal again.

## 3. Get the code

Clone the repository itself; no fork needed to run or try Dreamshift. Only to send a pull request, fork it later and add
your fork as a second remote (CONTRIBUTING.md).

```bash
git clone https://github.com/dreamshiftdev/dreamshift && cd dreamshift
nvm install        # the Node version in .nvmrc
node -v            # must be 22.18 or newer
corepack enable pnpm   # pnpm, in the version package.json names
pnpm install
pnpm build         # the web UI into dist/
```

If corepack asks to download pnpm, answer `Y`.

If `corepack` is missing or `pnpm install` stops (for example with `node-gyp: command not found`), the fixes are under "First run" in [CONTRIBUTING.md](../CONTRIBUTING.md#first-run-linux-or-macos-about-5-minutes); they apply to WSL too.

To edit from Windows, run `code .` in the folder: VS Code opens it through its WSL extension.

## 4. Start the server and open it in Windows

```bash
env -u TASKDESK_SOCKET -u TASKDESK_ADMIN_SOCKET TASKDESK_REPORT_URL=off TASKDESK_DATA=/tmp/td-dev TASKDESK_PORT=5271 TASKDESK_MOBILE=0 node server/index.ts
```

Open http://127.0.0.1:5271 in your browser on Windows: WSL passes 127.0.0.1 through to Windows. Ctrl+C stops the server. `/tmp/td-dev` holds all data of this instance; delete it to start fresh. `TASKDESK_REPORT_URL=off` keeps its bug reports on this computer, so a dev instance never sends one to the Dreamshift team (without a GitHub login, the nightly check-up sends failure reports there by itself: [care.md](care.md#4-report-upstream)).

The `[push] no Apple push key` and `[push] no Firebase key` lines are normal here.

### Actions only the person may do

Some actions are only for the person, never for an agent: Settings › Webhooks, pairing a computer, allowlists, join codes, bug reports and a few more ([local-callers.md](local-callers.md)). Dreamshift tells the person from an agent by the process that holds the connection. A request from the Windows browser comes in through WSL's localhost relay, which belongs to root, so Dreamshift cannot see that process and treats the browser as an agent: these actions answer 403, and the service log says `the connection belongs to root, not to this user (on WSL: its localhost relay from Windows …)`.

This is on purpose. A Windows program an agent starts (WSL can run Windows programs from Linux, `curl.exe` for example) comes in through the same relay and looks exactly the same, so trusting the relay would let agents act as you.

To try these actions on a throwaway dev instance, start it with the check off:

```bash
env -u TASKDESK_SOCKET -u TASKDESK_ADMIN_SOCKET TASKDESK_REPORT_URL=off TASKDESK_LOCAL_CALLERS=off TASKDESK_DATA=/tmp/td-dev TASKDESK_PORT=5271 TASKDESK_MOBILE=0 node server/index.ts
```

Then every local caller is the person, agents too. Use it only on an instance whose agents you don't run on anything that matters.

## 5. What you can skip

- **The welcome tour.** It installs Claude Code only when you pick Claude on "Connect your AI account", and the GitHub CLI only on "Connect GitHub"; only agents need them. Pick another AI account or Connect later (S), or press Esc to skip the whole tour. The UI, settings and most pages work without them.
- **The Windows desktop app.** It sets up a Dreamshift server for you or connects to one you have (see the README). To develop, the browser is enough.

## 6. Try a change

- `web/`: keep `pnpm watch` running in a second terminal. Every save rebuilds `dist/`; reload the page to see it.
- `server/`: stop the server with Ctrl+C and start it again.

## 7. Run the checks

```bash
pnpm typecheck
pnpm test          # a minute or two
```

CI runs both on every pull request. A test that fails before you changed anything is a setup problem, not your change: search the issues for its name.
