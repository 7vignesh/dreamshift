# Set up Dreamshift with your AI agent

This page is for an AI agent with a shell (Claude Code, Codex, or any other) on the person's own computer. The person
pastes the "Set up with my AI agent" prompt from dreamshift.dev; you follow this page from top to bottom. Your part is
short: install the Dreamshift desktop app, open it, and hand over. Dreamshift's own setup chat does the rest, inside the
app, with its own tools and checklist.

## The prompt

```text
Set up Dreamshift for me: follow https://github.com/dreamshiftdev/dreamshift/blob/master/docs/AGENTS-SETUP.md step by step.
Do every step you can yourself. Use saved logins or credentials when available. Ask me only for sign-ins or approvals that need me. Never ask me to put a key or password in this chat.
```

## Rules for you

- **Do it yourself.** Run every command yourself. Hand the person only what only they can do: an admin password for
  an install, a click in a system dialog, a sign-in in the app. One step at a time, with the exact click.
- **No secrets in the chat.** Never ask for a key, token or password; never print or log one. The model account is
  connected inside the app, where you never see it.
- **Stop at the hand-over** (step 5). Do not set up Dreamshift's items yourself; the setup chat in the app does that.

## 1. Which system?

```bash
uname -s; uname -m
```

`Darwin`: macOS (step 2a). `Linux`: step 2b (on Linux also read `/etc/os-release`). Windows (PowerShell
`$env:OS` is `Windows_NT`): step 2c.

## 2a. macOS

```bash
dir=$(mktemp -d)
# Apple silicon: arm64, Intel Macs: x64 (`uname -m` says arm64 or x86_64; under Rosetta use `sysctl -n hw.optional.arm64`)
[ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && arch=arm64 || arch=x64
curl -fL --retry 3 -o "$dir/Taskdesk.dmg" "https://github.com/dreamshiftdev/dreamshift/releases/download/desktop/Dreamshift-$arch.dmg"
mnt=$(hdiutil attach -nobrowse -readonly "$dir/Taskdesk.dmg" | awk -F'\t' '/\/Volumes\//{print $NF; exit}')
ditto "$mnt/Taskdesk.app" /Applications/Taskdesk.app   # when this is refused: ~/Applications instead
hdiutil detach "$mnt" -quiet; rm -rf "$dir"
open /Applications/Taskdesk.app
```

Check: `ls /Applications/Taskdesk.app` (or `~/Applications/Taskdesk.app`), and the Dreamshift window is open.

## 2b. Linux

The desktop app runs Dreamshift on this computer too. Pick by the system:

- **Debian, Ubuntu** (amd64, arm64), with the signed apt repository (it updates with the system):

  ```bash
  sudo curl -fsSLo /usr/share/keyrings/taskdesk-archive-keyring.asc https://dreamshift.dev/linux/taskdesk.asc
  sudo curl -fsSLo /etc/apt/sources.list.d/taskdesk.sources https://dreamshift.dev/linux/taskdesk.sources
  sudo apt update && sudo apt install -y dreamshift
  ```

- **Fedora, RHEL and the like** (x86_64, aarch64):

  ```bash
  sudo curl -fsSLo /etc/yum.repos.d/taskdesk.repo https://dreamshift.dev/linux/taskdesk.repo
  sudo curl -fsSLo /etc/pki/rpm-gpg/RPM-GPG-KEY-taskdesk https://dreamshift.dev/linux/taskdesk.asc
  sudo dnf install -y dreamshift
  ```

- **Anything else, or no sudo:** the AppImage (it updates itself; needs FUSE):

  ```bash
  mkdir -p ~/Applications
  curl -fL --retry 3 -o ~/Applications/Taskdesk.AppImage https://github.com/dreamshiftdev/dreamshift/releases/download/desktop/Dreamshift-$(uname -m).AppImage
  chmod +x ~/Applications/Taskdesk.AppImage
  ```

`sudo` asks the person for their password in the terminal: say so, and wait. Then start it: `dreamshift-desktop &`
(the packages; never `taskdesk`, that is the command line) or `~/Applications/Taskdesk.AppImage &`.
Details: [SETUP.md](../SETUP.md), "Linux desktop app".

## 2c. Windows

```powershell
$f = "$env:TEMP\DreamshiftSetup.exe"
Invoke-WebRequest https://github.com/dreamshiftdev/dreamshift/releases/download/desktop/DreamshiftSetup.exe -OutFile $f
Start-Process $f
```

The Windows app does not run Dreamshift on the computer yet: it connects to a Dreamshift server. Tell the person, then
follow "Install on a server instead" below; the app's start page takes the invite link.

## 3. Open the welcome tour

The app opens on its welcome tour, the AI setup only. Tell the person what comes, one screen at a time:

1. **Your agents need a computer that never sleeps** Set up a server for me (recommended), or under I already have a server: Dreamshift is not on it yet, or Dreamshift is
   already on it (paste its invite link; a pasted `taskdesk://join` link anywhere jumps there). Renting asks
   for the hosting company (Hetzner, DigitalOcean, Vultr, Akamai), an API key from its website and a size, then
   Dreamshift rents and sets up the server; "Another hosting company" shows a few steps with a setup text to paste, or a
   prompt for a coding agent. A server the person already has gets one command to run as root. Then the install runs
   live and **Connect to my server** connects to it. The steps of the whole flow: `docs/setup-flow.md`.
   There is no "only this computer": the agents need a server. When the person wants none now, **Finish later**
   (top right, Esc) pauses the setup: the window closes, and the next start opens this screen again (or the live
   install while a server is still being set up). Nothing is lost. A computer that already runs Dreamshift on its own
   (chats, no server) opens as before and never comes back here.
2. **Connect your AI account.** Claude is recommended; ChatGPT, Google Gemini, OpenRouter and a model on this
   computer work too. Pick one; its sign-in button (↵) starts the sign-in. Claude needs Claude Code on this computer:
   when it is missing, picking Claude installs it right there (Anthropic's installer, no admin rights; a list with a
   tick when it is done), and the sign-in opens once it is there. On a server its admin installs it. Dreamshift opens the provider's sign-in page and checks the
   connection when sign-in finishes. Use **Copy link** if the tab does not open; for Claude and Google Gemini, **Use a sign-in code
   instead** only if automatic sign-in does not complete. For a local model, start Ollama or LM Studio and load a
   model first. The model can also be connected later.
3. **Connect GitHub** (only for "Coding", optional). The sign-in hands its token to the GitHub CLI, so on this
   computer a missing `gh` is installed right there first (a pinned, checksum-checked release in `~/.taskdesk/bin`, no
   admin rights or Homebrew); on a Mac Apple's Command Line Tools (git for agents) are an optional line with its own
   Install (T), never required.
4. **On a Mac: computer use.** Whether agents may use apps on this computer (yes is recommended); a yes then asks for
   the two macOS permissions Cua Driver needs.

Wait until the person says the tour is done. Check that the service answers (macOS and Linux):

```bash
curl -s -H 'x-taskdesk: 1' http://127.0.0.1:5270/api/setup-items | head -c 300
```

### Drive the welcome tour as an agent

Every step of the tour can also be done or skipped over the service's API, by you from a terminal or by a Dreamshift
chat's agent with its `api` tool. The open tour follows: when you do or skip the step it shows, it moves on by itself,
and when you finish the tour, it closes. Every request needs the header `x-taskdesk: 1`; add `"by":"agent"` to a
POST so the tour shows the step as done by an agent (a chat's `api` tool is marked so by itself).

```bash
td() { curl -s -H 'x-taskdesk: 1' -H 'content-type: application/json' "http://127.0.0.1:5270/api/onboarding" "$@"; }
td                                                    # steps (open, done, skipped; by person or agent), current, finished, each step's "how"
curl -s -H 'x-taskdesk: 1' http://127.0.0.1:5270/api/install                  # what is installed (Claude Code, GitHub CLI, on a Mac Cua Driver and Apple's tools)
curl -s -H 'x-taskdesk: 1' -H 'content-type: application/json' -X POST http://127.0.0.1:5270/api/install -d '{"only":["claude"]}'   # Claude Code, before a Claude sign-in; poll GET
curl -s -H 'x-taskdesk: 1' -H 'content-type: application/json' -X POST http://127.0.0.1:5270/api/install -d '{"only":["gh"]}'       # the GitHub CLI, before the GitHub sign-in
td -d '{"step":"model","action":"done"}'      # only when a model is ready (GET /api/setup: models.ready), else 409
td -d '{"step":"computer","action":"done","value":"on"}'   # Mac only: computer use on, the recommended answer ("off" also skips "access")
td -d '{"step":"access","action":"done"}'     # Mac only: after the two macOS permissions for Cua Driver
td -d '{"step":"github","action":"done"}'     # server only: after the person signed in to GitHub, else 409
td -d '{"step":"intro","action":"done"}'      # the launch screen before the setup chat
td -d '{"action":"finish","then":"agent"}'    # ends the tour; with a ready model it starts the setup chat
```

There is no install step any more (each tool is installed on the step that needs it, above). An older agent that still
posts `{"step":"install",…}` gets `200` with the tour unchanged and a `note` saying so; an app or tour file that still
lists it reads without it.

The tour is the AI setup only. On a computer: model, GitHub (skippable), and on a Mac computer use. On a server (after the
desktop app connected to it): model, GitHub (skippable), computer use on the person's Mac, and `intro`, the launch screen. Before them the app shows the keyboard demo (no step here: only the person can do it).
The name, how the person uses Dreamshift, connectors and the phone are the setup agent's, after the tour. The older steps
(`hello`, `use`) still take a do or skip from older apps, but no new tour shows them.

Skip any step with `"action":"skip"` (model then stays on the setup checklist as Later; computer is the tour's "Not now": computer use off, no permissions asked), for example:

```bash
for s in model github; do td -d "{\"step\":\"$s\",\"action\":\"skip\"}" >/dev/null; done
td -d '{"action":"finish","then":"none"}'
```

`"action":"reopen"` opens a step again. The steps a computer has: `computer` and `access` only in the desktop app on a
Mac; the list in `GET /api/onboarding` is the one that counts. Connecting the model
stays the person's: you only mark it done once it works.

## 4. What happens next

With a model connected, the tour opens a setup chat. The setup agent asks what the person wants to do first and
walks them through the checklist one step at a time. It can help them set up GitHub, connect services they use, or
create a private server so agents can keep working when their computer sleeps. Every step can be skipped. If the
person connects a model later, they can start the setup chat from the checklist.

## 5. Hand over and stop

Tell the person: "Dreamshift is installed. The rest happens in Dreamshift's setup chat, in the app." Then stop. Do not
run any more setup steps from here.

## Install on a server instead

For a person who already has a server, wants one from the start, or is on Windows: Dreamshift on an Ubuntu 24.04
machine (4 vCPU and 8 GB RAM is a good start), reached through its own private network. Over root SSH:

```bash
ssh -t root@<server> 'curl -fsSL https://dreamshift.dev/install.sh | bash'
```

It takes 10 to 15 minutes and prints an invite link (`taskdesk://join?…`) at the end: the person pastes it into the
desktop app's start page (File › Server › Add Server… later). No server yet: the desktop app makes one (File › Set Up a New
Server…), or [deploy.md](deploy.md) per cloud provider, with the user data to paste. Then steps 3 to 5 as above, in
the app that shows the server.
