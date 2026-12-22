# Local callers: the person or an agent?

On a computer (Mac, single-user) and on a single-user server, Dreamshift's API listens on `127.0.0.1:5270`. The `Host`
check and the `x-taskdesk` header stop other websites, not other processes: any process of this machine can call it.
Agents run as the same Unix user as the person, so until this change an agent that used `curl` from its shell instead
of its `api` tool was the person, and every "only the person may" rule (pairing a computer, "without asking", the
WhatsApp allowlist, vault levels, join codes, bug reports, GitHub sign-in, …) did not hold for it.

The rule now: **a request on that port acts as the person only when the process that sent it is the person's own.**
Every other local caller acts as an agent and gets exactly what the `api` tool gets (`server/identity.ts`
`withLocalCaller`, `server/localcaller.ts`).

A shared server (several people) is unchanged: there only the Dreamshift network node's `serve` socket names a person, a request that
starts on the server itself acts as nobody (`localRefused`), and agents run as their own Linux users.

## Who is who

The kernel tells which process holds the other end of the TCP connection (Linux: `/proc/net/tcp` and
`/proc/<pid>/fd`; macOS: `lsof`). That process and its ancestors decide, in this order, walking up from the caller:

| Found | Counts as |
| --- | --- |
| a terminal the person opened in the app (their click: the terminal button, a card's Run, a sign-in terminal) | the person |
| this service's own process (the caller was started by Dreamshift: an agent session, a tool, a connector, a scheduled job's gate, a terminal an agent opened) | an agent (of the nearest chat in `TASKDESK_TASK`, else of no known chat) |
| `TASKDESK_TASK=<a task of this service>` in the environment (every session has it, children inherit it, also across `setsid` and daemons; on a Mac only readable for programs that are not Apple's own, see Limits) | that chat's agent |
| a Chrome whose `--user-data-dir` is one Dreamshift runs for agents (the server browser, the Mac's Dreamshift Chrome, the re-login Chrome) | an agent, also when the page is Dreamshift's own |
| Linux, the service started by systemd: the caller runs in the service's own cgroup or the browser host's (a double fork leaves the process tree, not the cgroup) | an agent |
| none of these: the desktop app, a browser, the person's own terminal, a launchd job of theirs | the person |
| no process found (another Unix user, it went away), the lookup failed or took longer than 4 s | an agent for this request only (fails closed, see below) |

An agent's request gets the same `Ctx` as the `api` tool in single-user mode: `via` = its chat, or `local-agent` when
the chat is not known. Every route that refuses agents (`byAgent` in `server/ctx.ts`) refuses it. An agent may not
attach to (type into) a terminal the person opened (`/pty/` in `server/index.ts`).

A `TASKDESK_TASK` of a chat this service does not know does not count: that is an agent of the real service trying a
second (test) instance, which it started itself. To that instance it is not an agent (it did not start it).

## Why the process, not a secret

- **A secret in the page or a cookie set on `GET /`:** any local process can `curl` the page or the cookie. Worthless.
- **A secret the desktop app gets through its preload:** the desktop app's main process would have to get it from
  somewhere first: a file, the environment, the Keychain, or the API. Agents run as the same user and can read the same
  file, start the same command and call the same API. It only moves the question to "who may fetch the secret", which
  is this question again.
- **A cookie issued after a checked request:** Electron keeps cookies in a plain SQLite file in the app's folder,
  readable by every process of the user.
- **The peer process** is the one fact an agent cannot fake by reading files: the kernel says which process holds the
  socket, and the tree and environment of that process say who started it. A plain browser on this computer needs
  nothing extra either: its network process is not below the service and carries no chat.

## When the lookup fails: the person is not locked out

A lookup can fail (`lsof` missing or busy, a process that went away) or be slow on a busy machine. Dreamshift then:

- tries it once more right away;
- after 4 s at most lets the request go on as an agent's, **for that request only**: the answer is not kept, so the
  person's next request looks again;
- logs `[callers] … acts as an agent: the lookup failed (…)` in the service log.

So the app always answers, and everything an agent may do (nearly everything: chats, cards, settings that are not
"only the person") works as before. What waits for a lookup that works is only the person-only actions (pairing a
computer, "without asking", allowlists, vault levels, join codes, bug reports, …); they answer with their usual 403
and work again on the next try.

Why not fail open (a failed lookup = the person): an agent could make the lookup fail or time out on purpose (start
thousands of processes, load the machine) and so become the person. Why not recognize the desktop app or the browser
without the lookup: nothing in the request itself tells them from `curl` (headers, the page and cookies are all
readable or copyable by a same-user process), so the only positive proof is the process, which is the lookup.
`TASKDESK_LOCAL_CALLERS=off` is the switch when the lookup cannot work on a machine at all.

## The unix sockets of a server

A server also listens on two unix sockets, both 0600 and owned by the service's user: `TASKDESK_ADMIN_SOCKET` (the
service's own scripts, run with `sudo`) and `TASKDESK_SOCKET` (where the Dreamshift network node's `serve` forwards
to; the node runs as root). On a single-user server agents run as that same user, so the file mode does not keep
them out. The kernel names the process that opened such a connection (`SO_PEERCRED`, read with `perl`, which every
Debian and Ubuntu has; `unixCallerOf` in `server/localcaller.ts`, once per connection, before its first request):

- a process of another user (root's node, a script run with `sudo`): as before;
- a process of the service's own user: judged by the table above. An agent (or a lookup that failed) is an agent on
  the admin socket (single-user; on a shared server it acts as nobody there), and on serve's socket its own
  `X-Forwarded-For` counts for nothing: it is a request from this machine (`fromThisMachine`), which acts as nobody.

## Cost

One lookup per TCP connection, started as the connection opens (so it runs while the request arrives) and kept for
the connection's life (keep-alive, 60 s on this port). On the Mac the connections that open at the same moment share
one `lsof` and one `ps` (the app opens several at once); on Linux it is a read of `/proc` for the socket owner's
processes only.

## Terminals, the kit, scripts

- **Terminals in the app** are the person's when the person opened them (`byPerson` in `server/terminal.ts`): the
  terminal button, a card command the person ran, the sign-in terminals. A terminal an agent opens (the `command`
  action through its `api` tool) is the agent's, and so is everything that runs in it.
- **The kit** (`taskdesk …`) does not call the service's API. Run by the person in their own terminal it would be the
  person; inside an agent's shell, the agent.
- **Scripts** that call the local API: `restart-service.sh`, `doctor-server.sh`, `install-server.sh` and
  `smoke-server.sh` only read or use calls agents may make; `smoke-server.sh` and `design-audit.mjs` start their own
  instance, so their calls are not below it.

## Limits

This makes the API's rules hold for agents. It is not a sandbox: agents run as the same Unix user as the person.

- A same-user process can change Dreamshift's files directly (`~/.taskdesk`, the settings, the launchd plist) and restart
  the service; the API's rules do not cover that. The real boundaries are the ones that need the person's device:
  the Mac guard (Touch ID or the phone), protected connectors, on-request vaults ([security-model.md](security-model.md)).
  Root's own request files on a server follow from this: on a single-user server, where the agents share the
  service's user, root takes from them only what an agent may ask for too (the hardening's `check` and `apply`; the
  broker's bot rules). Closing or opening public SSH and the lock-out guard's `confirm` then take `sudo` over SSH
  ([server-security.md](server-security.md), "Closing public SSH").
- On a Mac only the process tree really counts. macOS shows no environment for Apple's own programs (`curl`, `sh`,
  `sleep`, …), so `TASKDESK_TASK` is seen only on other programs (Claude Code, node, Homebrew tools), and there are
  no cgroups. A process that leaves the tree is then the person: one an agent detaches on purpose (`(curl … &)` after
  its shell exits, `nohup` + exit, `disown`), or one it asks the system to start (`open -a`, an AppleScript to
  Terminal, `launchctl`, `ssh localhost`, cron). The plain case, an agent's `curl` from its shell, is caught; a
  deliberate escape is not. Linux closes the detach case with the environment (readable for every process of the
  user) and the cgroup; `systemd-run --user` or `ssh localhost` still leave it.
- An agent that drives the person's own browser or the desktop app (computer use, `chrome-devtools` on the person's
  Chrome) clicks as the person. That is the same as a person's click, and is guarded where it
  matters by the approvals above.
- A Claude Code session the person runs by hand in their own terminal (outside Dreamshift) is the person's tool and
  counts as the person.
- WSL: a request from the Windows browser comes in through WSL's localhost relay, whose socket belongs to root, so it
  acts as an agent and the person-only actions answer 403 there. A Windows program an agent starts through WSL's
  interop comes in the same way, so the relay is not trusted ([windows-wsl.md](windows-wsl.md)).
  With interop on (WSL's default) a process can also be started from Windows into WSL outside the service's
  process tree, so on WSL the check stops an agent's plain calls but is no boundary against a deliberate escape.

`TASKDESK_LOCAL_CALLERS=off` in the service's environment brings back the old rule (every local caller is the person),
for an emergency only.
