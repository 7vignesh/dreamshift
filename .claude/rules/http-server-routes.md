---
paths:
  - "server/index.ts"
  - "server/publictask.ts"
  - "server/publictask.test.ts"
  - "server/unixsocket.ts"
  - "server/unixsocket.test.ts"
  - "scripts/doctor-server.sh"
  - "server/routes/media.ts"
  - "server/places.ts"
  - "server/routes/places.ts"
  - "web/i18n/de/settings.ts"
  - "server/routes/connectors.ts"
  - "server/routes/connectorcatalog.ts"
  - "server/logins.ts"
  - "server/routes/logins.ts"
  - "web/i18n/de/logins.ts"
  - "server/browser.ts"
  - "server/routes/browser.ts"
  - "server/routes/mac.ts"
  - "server/bots.ts"
  - "server/routes/bots.ts"
  - "server/routes/usage.ts"
  - "server/mesh.ts"
  - "server/routes/mesh.ts"
  - "server/routes/whatsapp.ts"
  - "server/whatsapp.ts"
  - "server/routes/passwords.ts"
  - "server/routes/sitelogins.ts"
  - "server/sitelogins.ts"
  - "server/routes/reports.ts"
  - "server/routes/errors.ts"
  - "web/errors.ts"
  - "server/routes/agents.ts"
  - "server/routes/notify.ts"
  - "web/notify.ts"
  - "server/routes/router.ts"
  - "server/ctx.ts"
---

`server/index.ts`: the HTTP server (only for this app: Host check + `x-taskdesk` header), WebSocket updates, the unix sockets (`TASKDESK_SOCKET`, `TASKDESK_ADMIN_SOCKET`), startup. A socket is never taken over: a socket file another process still accepts on stays (the main socket: the instance exits at once), only a dead one is removed; once a minute the service checks that the file at each path is still the socket it bound (device + inode) and binds it again the same safe way when it is gone or stale (`server/unixsocket.ts`, tests `server/unixsocket.test.ts`). `doctor-server.sh` sends one HTTP request over each socket. The API is in `server/routes/`, one module per topic (`tasks.ts`, `system.ts` with this machine's disk/memory/CPU, folders, keep awake, terminals and dictation, `setup.ts` the setup checklist and GitHub sign-in, `media.ts`, `accounts.ts`, `places.ts`, `settings.ts`, `connectors.ts`, `connectorcatalog.ts` the one connector catalog and Connect (note `connector-catalog`), `logins.ts`, `browser.ts`, `mac.ts`, `mobile.ts`, `bots.ts`, `todos.ts`, `usage.ts`, `update.ts` server updates, `mesh.ts` the Dreamshift network, `whatsapp.ts`, `passwords.ts` Dreamshift's own vaults, `sitelogins.ts` website logins from 1Password and other managers, `reports.ts` bug reports, `errors.ts` the window's errors; `agents.ts` and `notify.ts` are empty placeholders); `router.ts` has the router and the shared Host/Origin checks; a body that is not a JSON object, and a broken %-escape in a path part (a `URIError` of `decodeURIComponent`), are answered with 400, `readBody` and `failed`, `readbody.test.ts`. A route that takes raw bytes (an upload, a recording, a sound, a webhook) reads them with `readCapped(req, res, limit, error)`: over the limit it answers 413 with the error through `tooLarge` (the answer reaches the client; never `for await (… of req)` with a throw, which cuts the connection under it), the phone listener's JSON bodies too (`readJson` in `server/mobile.ts` parses what `readCapped` read), tests `uploadlimit.test.ts`, `voicelimit.test.ts`. `server/ctx.ts`: who a request or a task acts for (`byAgent`: an agent asked; every "only the person" rule calls `byAgent(ctx)`, never its own copy of the check). Local callers (docs/local-callers.md): on a computer and a single-user server any local process can reach the 127.0.0.1 port, so `withLocalCaller` in `server/identity.ts` asks `server/localcaller.ts` which process holds the connection's other end (Linux `/proc`, macOS `lsof` + `ps -E`, once per connection, started as it opens, batched on macOS): one started by the service (except a terminal the person opened, `byPerson` in `terminal.ts`), carrying a task's `TASKDESK_TASK`, a Chrome Dreamshift runs for agents, or (Linux, systemd) in the service's or the browser host's cgroup acts as an agent (`via` = its task, else `LOCAL_AGENT`), like the `api` tool; the desktop app, browsers and the person's own terminals are the person. A lookup that fails or takes over 4 s is tried once more, then counts as an agent for that request only (not kept). Also for WebSocket upgrades; an agent may not attach to a person's terminal. Multiplayer unchanged. `TASKDESK_LOCAL_CALLERS=off` is the emergency switch. Tests `server/localcaller.test.ts`.

See also (notes that name the same files; read them before you change shared rules): `web-push`, `browser-host`, `server-browser`, `computer-channel`, `taskdesk-network-mesh`, `merge-split-proposals`, `github-star`, `website-logins`, `password-manager`, `connectors-logins`, `places-placement`, `messenger-channels`, `whatsapp`, `usage-costs`, `task-list-sync`, `settings`, `store-terminal-env`, `bots`, `client-errors`, `web-misc`, `model-routing`, `bug-reports`.

What of a task leaves the service (`server/publictask.ts`): every JSON answer (`json`, `jsonGz`, `jsonCached`, `jsonCachedBy`, `jsonListBy` in `routes/router.ts`, so also an agent's `api` result), the phone listener's `json` and the WebSocket's live messages go through `toWire`, which drops `INTERNAL_TASK_FIELDS` (today `relay`, whose snapshot holds the task's /mcp token) from every task at any depth. The store and the runner keep them. A new Task field that holds a secret goes into that list; `server/publictask.test.ts` fails on a Task field whose type names a token, secret, password or key and is not in it. `toWire` also sends half an emoji (a lone surrogate from a cut text) as `�`: the iPhone's `JSONDecoder` refuses a whole answer that holds one. Saved files keep their text.

The person's own settings both apps change (`server/routes/settings.ts`, `PERSONAL`): the phones through `POST /api/settings/personal` (mobile.ts allows only that path), the web through `POST /api/settings` with one key. One entry per key (`fits` the shape the web route takes as that key, `apply` the check, the agent rule and the save), so a new setting, check or agent refusal is written once. The phones' own paths for the name, the language and the rebrand reveal (`POST /api/settings/name`, `/language`, `/brand-revealed`, `PHONE_PATHS`) call the same entry, and so does the name the tour's end sends with `onboarded`; tests `server/personalsettings.test.ts`, `server/profileroutes.test.ts`.
