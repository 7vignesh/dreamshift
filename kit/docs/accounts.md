[← README](../README.md)

# Accounts

Switching is always a step you take; taskdesk makes it one click or one command.

## Terminal app (`claude`)

Log in to each account once and the login is saved in the Keychain. After that a switch needs no new login:

```bash
taskdesk account add
```

```bash
taskdesk accounts
```

```bash
taskdesk use 2
```

- **`account add`** saves the current login, then opens the browser login (`claude auth login`) for the next account and saves that too. Pass `--email you@example.com` to fill in the address.
- **`use`** takes the email, its start, or the number from `accounts`.
- Only the Claude login is swapped. MCP logins, settings, sessions and connectors stay as they are.
- Before a switch, the previous login item is kept in the Keychain (`taskdesk-login-backup`), and the result is checked.
- Running `claude` sessions keep their old login until you restart them. `claude --continue` resumes the conversation.
- Saved logins stay fresh: every 15 minutes the watcher renews each saved login whose access token ends within 2 hours, the same way Claude Code does (new access and refresh token). Only accounts you are not on are renewed; the active one is Claude Code's own to refresh, and it is saved fresh when you switch away. A switch saves it under the account Anthropic names for it, not simply the one you used last: a login made outside taskdesk (Claude Code's own `claude auth login --console` or `--sso`, which the app runs for Console and SSO, or `/login`) is saved as its own account. If its access token has run out (no Claude Code request for 8 hours), the switch first renews it, as Claude Code would. When Anthropic cannot be asked, it is saved only if it is the login already saved for that account; otherwise `use` says so, and it stays only in `taskdesk-login-backup` until the next switch. `taskdesk account renew` does it now. If a renewal is refused (for example after a password change), a notification says so once; add that account again.

## Desktop app

`taskdesk use <account>` switches the desktop app too: it merges everything, quits the app, puts in the login saved for that account and starts the app again. No new login. `--terminal` leaves the app alone.

- The app's login is its claude.ai cookies plus three entries in *App folder*/`config.json` (`oauth:tokenCache`, `oauth:tokenCacheV2`, `lastKnownAccountUuid`). On every switch the login of the account you leave is saved first (Keychain service `taskdesk-app`, one item per account), so it is always the freshest.
- An account never logged in to the app on this Mac opens at the sign-in page once. Log in there; from then on `use` switches it without a login. After that login, taskdesk copies your sessions into the new account and asks once whether to restart the app, since the app shows copied sessions only after a start (log: `~/.config/taskdesk/first-login.log`).
- Before each switch *App folder*/`Cookies` and `config.json` are copied to `~/.claude/backups/taskdesk-app-<time>/` (last 5 kept). If putting a login in fails, the previous one is put back.
- Run it from the terminal: the app restarts, so a desktop session that runs the command ends with it (it is still there afterwards). If the app asks before it quits ("Claude is still working"), click *Quit anyway*; `use` waits up to 10 minutes for that, then starts the app again (and tries again if the first start comes too early). From a Claude session, use `taskdesk use <account> --detached`: it opens a Terminal window that runs the switch about 8 seconds later, outside the app.

## Claude in Chrome

`taskdesk use <account>` switches the Claude in Chrome extension too: in every Chrome profile where it is signed in to one of your saved accounts, it quits Chrome, puts in the login saved for the target account and starts Chrome again with its windows and tabs. No new login. The desktop app and Claude Code only pair with an extension that is signed in to their own account, so without this the extension stays unusable after a switch. `--no-chrome` leaves Chrome alone; `taskdesk chrome use <account>` switches only Chrome.

- The extension keeps its tokens only in memory. What stays on disk is the account it belongs to (`accountUuid`, `tokenOrg` and a few more keys in the profile's `Local Extension Settings/fcoeoabgfenejglbffodgkkbkcdhcgfn`, a LevelDB). When Chrome starts, it signs in again by itself with the claude.ai login of that Chrome profile. So a switch swaps two things per profile: its claude.ai cookies and those account keys. The account you leave is saved first (Keychain service `taskdesk-chrome`, one item per profile and account). Nothing else in the extension changes (permissions, saved prompts, schedules).
- An account never used in a profile gets only its account id there and no claude.ai login: Chrome opens claude.ai logged out. Log in to claude.ai in that profile once; the extension then signs in by itself (or click Sign in in its panel). From then on `use` switches it without a login.
- Before each switch the profile's `Cookies` and the extension storage are copied to `~/.claude/backups/taskdesk-chrome-<time>/` (last 5 kept). If a step fails, they are put back and that profile stays as it was.
- Chrome must quit for it. If it does not (a "leave site?" or download dialog), nothing changes in Chrome and `use` says so: close Chrome and run `taskdesk chrome use <account>`.
- macOS may block the app that runs taskdesk (Terminal, or the Claude app's terminal) from reading Chrome's data. Then `use` leaves Chrome alone, says "Chrome: not switched" and still finishes the rest of the switch; `taskdesk chrome` says the same instead of listing profiles. Give that app Full Disk Access (System Settings › Privacy & Security › Full Disk Access) and run `taskdesk use <account>` again. If access ends in the middle of a switch, every profile changed so far is put back from the backup.
- Profiles signed out of the extension, or signed in to an account the kit does not know, are left alone. To limit the switch to some profiles: `taskdesk chrome profiles "acme.example"` (names or folders; `all` again for every one). `taskdesk chrome` shows each profile's account.
- Cookie and token values are never decrypted or printed; a saved claude.ai login only goes back into the profile it came from.
- The claude.ai login of a profile is saved for the account its extension is signed in to. Logged in to claude.ai there as another account by hand? Then the kit does not save it (it skips it when the extension's last sign-in failed), but it cannot see whose cookies they are: keep claude.ai and the extension on the same account in a profile, or let `use` do the switching.

Logged in to another account in the app by hand? Run `taskdesk switch`: it merges everything and restarts the app, so every session shows. The background job does the same merge every 10 minutes.

## When a limit is hit

The watcher (`taskdesk watch`, started by setup) notices when Claude hits a usage limit, also when it first comes as the grace notice ("Usage limit reached; a short grace allowance remains"). It then asks you what to do; nothing happens until you click.

- **Terminal:** the dialog offers the next saved account. One click switches the terminal.
- **Desktop app:** the dialog offers the next saved account too. One click opens a Terminal window that runs `taskdesk use <account>`: it switches the terminal and restarts the app on that account (sessions and connectors stay), and Claude in Chrome too. The window shows each step and the result; the output is also kept in `~/.config/taskdesk/last-switch.log`.
  - At the limit Claude is often still working (the grace notice and the 98% warning come in the middle of a turn), so the app asks before it quits: **"Claude is still working"**, *Quit anyway* / *Wait for Claude* / *Cancel*. Click *Quit anyway* (or *Wait for Claude*, then the switch goes on when the turn ends). The switch waits up to 10 minutes for that answer and then starts the app again by itself. *Cancel* leaves the app on the old account.
  - The window runs outside the watcher, so a restart of the watcher (an update) cannot end a switch halfway, and it quits the app with Terminal's Automation permission (the one `use --detached` already uses). If Terminal does not open, the switch runs in the background instead.

### Only free accounts are offered

The kit remembers each limit for the account it hit, until the reset time in Claude's message ("resets 7:30am (Europe/Berlin)"), in `~/.config/taskdesk/limits.json`. A window at 100% in the stored usage counts too; the grace notice alone blocks until the fullest known window resets (else for 5 hours), and Claude's "earlier usage-limit notes no longer apply" frees the account again.

- Every 5 minutes the watcher also reads each account's live usage with that account's own login (what Claude's `/usage` shows): the 5-hour window when the plan has one (Team plans do, for example), the weekly window and the weekly Opus/Sonnet windows. A window at 100% blocks the account until it resets; when none is full any more, the block ends, also when a limit was reset early. Extra usage that is on and has budget left keeps an account usable. `taskdesk account usage` shows it now, `taskdesk accounts` shows it next to each account (`[5h 40% · week 93%]`).
- The dialog offers the next saved account that is **not** blocked, and skips the others.
- If every saved account is blocked, the dialog has no switch button. It says so and names the account that is free first, with its reset time in local time: *All 3 saved accounts are at their usage limit. The next one is free again on Thu 20 Nov, 03:00 (a@example.com).*
- `taskdesk accounts` shows "(usage limit until …)" next to a blocked account. `taskdesk use` refuses a blocked account and names a free one; `--force` switches anyway.
- Limits are sometimes reset early (by Anthropic, or after you raise a spend limit). The kit only knows the time from Claude's message, so the dialog, `use` and `accounts` all say so: check claude.ai/settings/usage in that account, and if it is free, `taskdesk use <account> --force`.

Each one asks at most once every 15 minutes. Limit lines older than 10 minutes are ignored: a session file that sync copies or merges in brings its old limits along, and those used to bring the dialog for a limit long past.

If a switch from the dialog did not work, these show what happened:

```bash
tail -n 30 ~/Library/Logs/taskdesk-watch.log      # did the dialog run, and what did the click start?
cat ~/.config/taskdesk/last-switch.log            # the switch itself (from this version on)
taskdesk accounts; taskdesk chrome               # which account terminal and Chrome are on now
```

### Early warning at 98% (optional)

```bash
taskdesk setup --usage
```

The dialog then comes a little before the limit: at 98% of the 5-hour or the weekly limit, so a running task (or the coordinator's handoff file) can still be wrapped up. Another threshold: `--usage-threshold 95`. Off again: `--no-usage`.

- Setup sets Claude Code's status line (`statusLine` in `~/.claude/settings.json`) to `taskdesk statusline`, re-run every 60 seconds. Claude Code passes it the account's usage (`rate_limits` in the status line input, there for claude.ai subscribers after the first answer of a session). The line shows `5h 87% · week 41%` and the values go to `~/.config/taskdesk/usage.json`, per session, with the time they last changed: a re-run in an idle terminal brings its old values again, and they never replace what another session reported since.
- Already have a status line? Setup keeps it: it moves your command to `~/.config/taskdesk/config.json` (`usageChained`), runs it with the same input and prints its output before the usage part. `--no-usage` puts your own status line back.
- The watcher reads `usage.json` and shows the terminal dialog once per window (keyed by the reset time), with the same 15-minute cooldown and never while another dialog is open. `taskdesk status`, the status page and `doctor` show the usage too.
- After a switch with `taskdesk use`, `usage.json` is cleared, because its values belonged to the account you left.
- **Terminal: the status line. Desktop app: the coordinator's report.** The desktop app's Code tab runs Claude Code in stream-json mode, which never runs the status line (tested with Claude Code 2.1.325: 6 runs in 12 seconds in a terminal, none in 25 seconds with the app's flags). There the [coordinator](coordinator.md#near-the-limit) reads the usage with its `get_usage` tool and passes it on with `taskdesk usage report`. That writes the same entry to `usage.json` (source `desktop`), and the watcher then shows the app's dialog (a click switches the terminal and the app). `report` works without `--usage`. Without a coordinator in the app, the dialog at the limit itself (or at the grace notice) is the signal there.

```bash
taskdesk usage                                                     # what is known now
taskdesk usage report "Weekly · all models" 68 2026-11-20T13:00:00Z
echo '{"plan":{"windows":[…]}}' | taskdesk usage report            # get_usage's JSON
```

Labels with "5-hour" count for the 5-hour limit, labels with "Weekly" for the weekly one; several windows of one kind (per model) keep the highest. Other windows are ignored. It never logs in or switches by itself. Anthropic's terms forbid automated access and bypassing product restrictions, so the decision stays with you. If you regularly need more, extra usage or an API key for the terminal app are the cleaner options.

## What gets merged across accounts

Every account and org folder of the desktop app is merged:

- **Sessions:** the newest copy of each session wins.
- **Deleted sessions** stay deleted everywhere. **Archive state** follows the account the app is on: what you archive or un-archive there is copied to every other account and org, and on a switch the account you leave wins, so you always take one set of open sessions with you.
- **Scheduled tasks:** the copy in the most recently changed account wins, so a renamed, rescheduled or turned-off task is the same everywhere. The whole file wins, not each task: if two accounts change different tasks before the next sync, the change in the account edited first is lost, so edit scheduled tasks in one account at a time.
- **Scratch workspaces with their transcripts, folder trust and session presets** are copied to every account.
- **Nothing is ever deleted.** Before the first change of a run, a backup goes to `~/.claude/backups/claude-sync-<time>/`, and the last 3 backups are kept.

To see what would change, or to run the merge yourself:

```bash
taskdesk sync
```

```bash
taskdesk sync --apply
```

## Settings

What happens to each setting when you switch accounts. `~/Library/Application Support/Claude` is shortened to *App folder*.

**The same for every account** (stored on your Mac, nothing to do):

| Setting | Where it lives |
|---|---|
| Claude Code settings: permissions and allow list, default permission mode (yours: bypass), model, effort and fast mode if set, output style, env, hooks, status line, enabled plugins, the strict-mode deny list | `~/.claude/settings.json` |
| Instructions and memory: global `CLAUDE.md`, auto-memory per folder, a repo's own `CLAUDE.md` | `~/.claude/CLAUDE.md`, `~/.claude/projects/*/memory`, the repo |
| Your own skills, subagents, slash commands, output styles, keyboard shortcuts | `~/.claude/skills`, `agents`, `commands`, `output-styles`, `keybindings.json` |
| Plugins and marketplaces installed in Claude Code | `~/.claude/plugins` |
| Your connectors, their logins and keys | `~/.claude.json` and the macOS Keychain |
| Terminal prompt history and session transcripts | `~/.claude/history.jsonl`, `~/.claude/projects` |
| Desktop app: language, theme, sidebar style, window and pane layout, pinned sessions and section order | App folder: `config.json`, `claude_desktop_config.json`, `window-state.json` |
| Desktop notifications: permission requests, questions, task complete, sound, Dock bounce | the app's local storage |
| Keep awake while Claude works (also on battery), prompt suggestions, archive inactive sessions after N days, worktree location | the app's local storage |
| Remote Control default for new sessions, this Mac's device name | `claude_desktop_config.json` |
| Browser: Claude in Chrome on/off, preferred browser, browser-pane tools on/off, allowed sites, sign-ins in the pane | `claude_desktop_config.json`, the pane's own storage |
| Scheduled tasks on/off (Code and Cowork), Cowork web search, Cowork files folder | `claude_desktop_config.json` |
| Dev-server configs for the local browser | `.claude/launch.json` in each project |

**Kept per account on your Mac, carried over by `taskdesk sync`** (runs in the background; by hand: `taskdesk sync --apply`):

| Setting | Where it lives |
|---|---|
| Code sessions, archive, deleted sessions, scratch workspaces with their transcripts | App folder `claude-code-sessions/<account>/<org>`, `scratch-workspaces/…` |
| Local scheduled tasks | `scheduled-tasks.json` in the same folder |
| Folder trust | `~/.claude.json` |
| Session presets (start folders) | `ccd-session-presets.json` |
| Bypass-permissions opt-in, model auto-fallback | `claude_desktop_config.json` (`…ByAccount`) |

**Per account, not carried over:**

| Setting | Why, and what to do |
|---|---|
| Which claude.ai connectors are on, and their per-tool switches | The connectors belong to the account. With strict mode, switch them off once per account (+ → Connectors), see [connectors](connectors.md#strict-mode). |
| Skills and plugins from claude.ai or your organization (e.g. inbox-sweep) | Come from that account's organization (App folder `local-agent-mode-sessions/skills-plugin/<org>`). To keep one everywhere, put it in `~/.claude/skills` or install it as a Claude Code plugin. |
| Cowork sessions | App folder `local-agent-mode-sessions/<account>`; they stay with that account. |
| Branch prefix, auto-archive when a PR closes | Stored in the claude.ai account: set once per account (Settings → Claude Code). |
| claude.ai chats, projects, styles, profile instructions, chat memory, Artifacts, Claude Docs | Stored in the claude.ai account. Make documents that should outlive an account as Google Docs or DOCX. |
| Cloud sessions and cloud routines (`/schedule`), Remote Control device list | Stored in the claude.ai account. |
| Plan, usage limits, billing | Stored in the claude.ai account. |
| One-time hints and notices | Cosmetic; you see them once more. |
