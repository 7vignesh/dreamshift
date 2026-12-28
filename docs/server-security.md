# Server Security

Server Security keeps a Dreamshift server up to date and watches what the internet can reach. It is optional and recommended. You turn it on in the server's setup ("Server security": Dreamshift's card with the three choices) or in Settings › Maintenance › Server security, which shows the same on the phones' Server page.

A server set up before Server Security existed (0.5.x) has its setup's security step done already, so the setup never asks. After the update, its first admin (or the person on a single-user server) gets the same card once: in their setup chat while it is still there, else in a chat "Keep this server safe" (Needs you). Any answer, "Not now" too, ends it; Settings stays the place to change it later.

> **No guarantee.** Server Security lowers the risk; it does not make a server secure. You stay responsible for your server and should check that what it does fits you. It never looks at your own projects, your keys or your cloud accounts.

## What it does

Two layers, both on the server itself:

1. **The base layer** (no AI, no tokens, works without a model account): the firewall and SSH rules of the hardening (`scripts/server/harden.sh`), updates with a safety delay (below), reboots only in a quiet window, and an hourly scan.
2. **The Server Security bot** (optional): woken only when the scan finds something new. It judges what really matters on this server and fixes it through a fixed list of allowed actions. It never gets root.

The three choices in the setup:

| Choice | Base layer | Bot |
| --- | --- | --- |
| Dreamshift takes care of it (recommended) | on | on |
| Base layer only | on | off |
| I'll take care of it myself | off | off |

## The scan

`scripts/server/scan.sh`, run as root every hour by `taskdesk-security-scan.timer` (a random minute per server). It changes nothing and does nothing while Server Security is off. It looks at:

- Ubuntu's pending updates (security ones marked), the running kernel and whether a reboot is pending.
- Trivy (pinned in `scripts/server/trivy.sh`, checksum checked, installed on first use) on the host's packages and binaries, and on the images of every running container (system Docker and each person's rootless Docker).
- Which program listens on a port the internet reaches (the same check as the port table of the hardening, `scripts/server/secure.mjs`), and which package it belongs to.
- The CISA list of known exploited vulnerabilities (KEV), once a day.

`scripts/server/scan.mjs` turns this into `/var/lib/taskdesk-security/scan.json` (readable by the service; it names packages and ports, never a secret). `sudo scripts/server/scan.sh --show` prints a summary.

### What a finding means here

One finding is one package at one version in one place (the host, one image, the running kernel) with all its CVEs. An image finding names every tag the image runs under (`images`, the scanned one first): the apps and the bot show them all, and the emergency stop finds the container by any of them. Its `level`:

| Level | When |
| --- | --- |
| `act` | in KEV (known exploited); or a fix exists and the internet reaches it (HIGH or CRITICAL); or a CRITICAL host package with a fix; or the running kernel has a CRITICAL issue that a reboot into the installed newer kernel fixes |
| `watch` | a fix exists but nothing reaches it from the internet; or CRITICAL without a fix yet |
| `info` | the rest, and whatever an ignore entry covers |

`exposed` is a fact, not a guess: a host package owns a program that listens on a port the internet reaches, or a container publishes a port on a public address (Docker's published ports bypass ufw). Most findings on a typical server are `watch` or `info`: libraries in images whose containers only listen on 127.0.0.1, tools that never listen. That is the point of the levels: only `act` is worth anyone's time now.

Ignore entries: `/etc/taskdesk/security-ignore` (one line `<target regex> <package regex>  # why`, for an admin) and the bot's own entries (30 days, with a reason). A KEV finding is never ignored.

## Updates

Who signs and curates an update decides how long it waits:

| Source | Delay | Why |
| --- | --- | --- |
| Ubuntu's security pocket (`noble-security`) | none: unattended-upgrades installs it at once | Canonical builds and signs it; waiting is the bigger risk |
| Everything else unattended-upgrades installs: Ubuntu's `-updates`, Docker, Tailscale, GitHub CLI, Node, Chrome | 3 days after the version first showed up (1 or 7 in Settings) | the window in which hijacked releases are usually found and pulled |
| What Dreamshift itself installs from npm, PyPI or GitHub (Claude Code, connectors, Trivy) | pinned in this repository, at least 3 days old (CLAUDE.md, "Supply chain"; Trivy 7 days) | goes through review here |
| Your own projects, containers and images | never touched | they are yours: the scan only reports them |

The server installer applies npm's `--before` cutoff to the pinned pnpm bootstrap. The app, Codex and shared Claude Code use the pnpm lockfile and repository release-age policy.

How: each hourly run asks apt what a full upgrade would install without Dreamshift's pins, remembers when it first saw each new version (`/var/lib/taskdesk-security/first-seen.json`) and writes `/etc/apt/preferences.d/90-taskdesk-security-delay`: one pin per update that must still wait, holding the package at its installed version. The `apt-daily-upgrade.service` hook recalculates the pins immediately before unattended-upgrades. If that calculation fails, systemd skips the install and retries at the next scheduled run. Nothing new is ever added as a package source. What waits and what may go in: `/var/lib/taskdesk-security/updates.json`. With Server Security off, the pin file is removed and updates go in as before.

**Reboots** happen only inside the reboot window (Settings, 03:00–05:00 by default), only when no chat works and nobody is logged in (`scripts/server/auto-reboot.sh`, set up by the first run). None while Server Security is paused.

**Emergency:** a fix for a vulnerability in the CISA KEV list that the internet reaches does not wait ([the broker](#the-broker)).

## Settings

`<data>/security/settings.json`, written by the app (an admin); the root side checks and clamps every value (`scripts/server/securitysettings.mjs`) and reads anything odd as the safe default (off):

| Key | Values | Default |
| --- | --- | --- |
| `mode` | `off`, `basic` (base layer only), `full` (with the bot) | `off` |
| `delayDays` | 1, 3, 7 | 3 |
| `rebootWindow` | `HH:MM-HH:MM`, server time, may wrap past midnight | `03:00-05:00` |
| `emergency` | act at once on a known exploited vulnerability the internet reaches | `true` |
| `pausedUntil` | ms; no reboots and no actions until then, at most 7 days | none |

## The broker

The only way the Server Security bot, or the app, changes anything. The service leaves one request per file in `<data>/security/requests/`. `taskdesk-security-broker.path` then starts `scripts/server/broker.mjs` as root, which checks each request against a fixed list, the settings and **its own** fresh scan, never against what the request claims. Every request, done or refused, goes into `/var/lib/taskdesk-security/actions.jsonl` with who asked, the reason and how to undo it.

| Action | The bot may | The person may | Root checks |
| --- | --- | --- | --- |
| `upgrade` a package | yes | yes | installed, offered by the server's own sources, past the delay; within the delay only in an emergency |
| `rescan` | yes | yes | none |
| `restart-service` | yes | yes | only Dreamshift's own units |
| `ignore` a finding (30 days) | yes | yes | in the last scan, a reason, never a KEV finding |
| `reboot` | only for a known exploited kernel (in 10 min) | when a reboot is pending (in 1 min) | a reboot is pending; else the window does it |
| `close-port` | only in an emergency | yes | open to the internet; never SSH (22) or the Dreamshift network's ports |
| `stop-container` | only in an emergency | yes | running; system or rootless Docker |
| `open-port`, `start-container`, `unignore` | no (except `unignore`) | yes | undo the broker's own steps |

**Emergency** means: root finds, in a successful scan of the last 3 hours, a finding in the CISA KEV list that the internet reaches, and the action fixes exactly that (an upgrade of that package, the port it listens on, the container of that image). Emergency on/off is a setting (on by default). Off, paused or base layer only: the bot can do nothing but ask for a new scan.

Never, from anyone through the broker: opening the firewall beyond undoing its own block, anything about SSH (that stays in the hardening's own flow with its lock-out guard), removing software, adding a package source.

Who asked (`by`) is set by the service from the caller. On a server with several people the agents run as their own Linux users and cannot write requests themselves. On a single-user server they share the service's user ([security-model.md](security-model.md)): the broker applies the agent's policy to every queued request. Actions that need a separate admin identity require an admin with shell access on that server.

## Closing public SSH

The hardening's own flow (`scripts/server/secure.sh`, setup item "Server security") can close public SSH so SSH works only over the Dreamshift network, open it again (`undo`), and keep it closed before the 10-minute lock-out guard opens it again (`confirm`). These three are the person's own; an agent that asks only puts a card up.

The app leaves its request in `<data>/security/request`, and root runs it from there (`taskdesk-security.path`). On a single-user server the agents run as the service's own Linux user and could write that file too, so root takes only `check` and `apply` from it, like the broker above (`TASKDESK_SECURITY_TRUST_PERSON=0` in `taskdesk-security.service`, set by `install-server.sh`). The card then shows the command instead of a button, and you run it as root in an SSH session of your own:

```
sudo /opt/taskdesk-deploy/scripts/server/secure.sh apply-close-ssh   # or undo, or confirm
```

On a server with several people (each person's agents run as their own `td-*` user and cannot write the data folder) the card's button does it.

## The bot

With "Dreamshift takes care of it" (mode `full`) Dreamshift makes one Bot, **Server Security**, owned by the admin who chose it. It runs on a cheap model and is never on a schedule: every few minutes the service compares the last scan with what the bot already saw, and wakes it only when there is something new that matters: a new `act` finding, a port newly open to the internet, new scan errors, or a scan older than 3 hours (once). Nothing new, no model call. Its instructions are `bot.md` in its folder; you can change them like any Bot's.

It works only through the API, as any admin's agent could:

| Call | What |
| --- | --- |
| `GET /api/server-security` | the hardening, and `guard`: settings, the last scan in short (act and watch findings), updates that wait, the last actions, the bot |
| `GET /api/server-security/findings` | every finding |
| `POST /api/server-security/action` `{action, args, reason}` | a request for the broker; from an agent it counts as the bot's (its narrower rules) |
| `GET /api/server-security/action/<id>` | root's answer: done or refused, why, how to undo |
| `POST /api/server-security/settings` `{mode, delayDays, rebootWindow, emergency, pauseHours}` | the person's own click only; from an agent it puts up Dreamshift's card with the three choices (the setup does this) |

`open-port` and `start-container` asked by an agent put a card up instead; the person's click sends them as the person's.

## Shadow runs

`sudo env TASKDESK_TRIVY=/path/to/trivy ./scripts/server/scan.sh --shadow` runs the scan and simulates the update plan. It uses the apt indexes already on disk and writes the report and the proposed pins under `/var/lib/taskdesk-security-shadow`. Its scan cache lives under `/var/cache/taskdesk-security-shadow`. The command does not apply the proposed pins or reboot settings, install the scanner, queue broker requests or wake the built-in bot. Use a scanner whose version and checksum match `scripts/server/trivy.sh`.

## What leaves the server

The scanner downloads Trivy's vulnerability database (mirror.gcr.io, once a day), the KEV list (cisa.gov, once a day; when cisa.gov refuses the server, as it does for some hosting networks, CISA's own copy on GitHub, `cisagov/kev-data`) and the pinned Trivy binary (github.com). It also refreshes the configured apt mirrors during regular scans. Host and container scan results are evaluated locally. If you enable the bot, the selected model provider receives the findings and API results used in its chat. These can include package names and versions, container image names, listener ports and scan errors. See [security-model.md](security-model.md).
