---
paths:
  - "server/mcp.ts"
  - "server/mcpproxy.ts"
  - "server/mcpproxy.test.ts"
  - "server/mcpproxykey.test.ts"
  - "server/mcpproxyexpand.test.ts"
  - "server/enginemcp.ts"
  - "server/enginemcp.test.ts"
  - "server/oauthcallback.ts"
  - "server/gatewayroute.ts"
  - "kit/lib/gateway.mjs"
  - "kit/lib/loopowner.mjs"
  - "kit/test/loopowner.test.mjs"
  - "deploy/taskdesk-gateway@.socket"
  - "deploy/taskdesk.socket"
  - "kit/test/gateway-key.test.mjs"
  - "kit/test/gateway-listchanged.test.mjs"
  - "server/mcpproxylistchanged.test.ts"
---

The proxy cache lifetime belongs to the lists too. Opening a connection must not extend it. A new cache period starts with empty lists, and a malformed entry is a cache miss. Cache keys exclude rotating auth header values and token-renewal timestamps (while upstream connection keys still include them), `pruneCache` keeps only the newest hashed entry per connector prefix, and `mcp-cache.json` loads and saves asynchronously (parsing oversized legacy files off the main thread). Tests in `server/mcpproxy.test.ts`.

A remote connector that answers 404 for the shared connection's session (it restarted or expired it) gets a new connection and the request once more (`request` in `mcpproxy.ts`, test `server/mcpproxysession.test.ts`).

Replacing a connector's key or renewing the GitHub App token changes its stamp in `kitStamp` (checked per message, using the key's id and update time or token expiry, never the value), so the next call opens a connection with the new key (`server/mcpproxy.ts`, test `server/mcpproxykey.test.ts`). In the connector gateway (`kit/lib/gateway.mjs`, `keyStamp`), each local connector compares an in-memory hash of its keys (read through `getSecret` for the gateway's own `CONFIG_DIR`, or `store.secret` for other folders) and restarts its process when a key changes; when a key cannot be read, the running process stays (`kit/test/gateway-key.test.mjs`).

`server/mcp.ts`: connectors per folder (read from `~/.claude.json`; a folder's `.mcp.json` server counts when it is approved (`enabledMcpjsonServers`, `enableAllProjectMcpServers`) by Claude Code's own trust rule: in `~/.claude.json` or `~/.claude/settings.json`, in a `.claude/settings.local.json` git does not track, and in the checked-in `.claude/settings.json` only when `~/.claude.json` marks the folder (or one above) `hasTrustDialogAccepted`; `disabledMcpjsonServers` counts from every file; tests `server/mcpapprovals.test.ts`); `mcpproxy.ts`: one process per local connector, shared by all sessions. `server/enginemcp.ts`: the same connectors for Codex and Antigravity: `taskServers` in `runner.ts` builds one set for every engine (folder or kit connectors, the server browser, `browser_mac`, `cua_mac`, protected ones); Claude Code takes it in process, the other engines get each server at `/mcp/<task>/<server>` (`engineServers`; Codex over HTTP, agy through the stdio bridge), so a task keeps its tools when it switches provider. An engine may show only some tools of a server (agy loads a few per server and cannot call the rest over ACP), so these engines also get `connectors` (`CALLER`), first in the list: one `call_tool` with a tiny schema (agy shows only tools whose schema is small, about 450 bytes) that reaches every tool of every task connector and the taskdesk tools. Tests `server/enginemcp.test.ts`. `server/oauthcallback.ts`: finishes a connector's browser sign-in when the browser runs on another device.

Every Dreamshift server requires the task token on the local engine MCP route. Codex passes it in an environment-backed header, and the ACP bridge passes it in its environment. A desktop service with one person still accepts its existing loopback clients. Away agents use their separate turn token.

A local connector in the gateway serves the Streamable HTTP GET stream (`text/event-stream`, same key as POST; POST answers stay one JSON body): its process's `notifications/{tools,prompts,resources}/list_changed` go to every open stream of that connector, after the tool list kept for "Asks you" (`protected.mjs` cache) is asked again from that process (dropped if it does not answer); other notifications, progress too, are dropped (`noticeOf`, `renewKept`, test `kit/test/gateway-listchanged.test.mjs`, which also checks that a remote connector's GET passes through). In `mcpproxy.ts` (engines reach person connectors through it) a list_changed drops the cached list and is sent on to every attached session (`listChanged`, test `server/mcpproxylistchanged.test.ts`).

When a turn ends or is replaced, its engine links release pending requests with the connector-closed error, including calls still waiting for the SDK server to connect. A late connection must never dispatch those calls. The link also tells its SDK server that it closed, so `mcpproxy.ts` cancels the calls that still run at the connector and frees the server browser's queue (tests `server/mcpproxycancel.test.ts`, `server/enginemcp.test.ts`).
`server/gatewayroute.ts`: `/gateway/u/<person>/(connectors|mcp/<name>)` on the web port forwards to the caller's own kit gateway on loopback (the Dreamshift network's way to it from the computer, `handleGateway`: allowed Host, else 404; the gateway still checks its key). The kit always reaches the gateway this way (`gatewayUrl` in `kit/lib/export.mjs`; the gateway listens on loopback only), and sends the key to the app's proxy port only while that app runs (`mayCall` in `kit/lib/meshlive.mjs`). Tests `server/gatewayroute.test.ts` (end to end with the real `allowedHost`).

Shared server: the connector routes (`routes/connectors.ts`) change a person's connectors, keys, sign-ins and folder rules only for the person (`byAgent` gets 403, like the level route in `logins.ts`); an agent reads them and uses `taskdesk` in its own shell (test `server/connectoragent.test.ts`). `POST /api/oauth-callback` (`finishCallback`) is the person's only and opens only a localhost address with a `code` or `error` (test `server/oauthcallbackroute.test.ts`).

See also (notes that name the same files; read them before you change shared rules): `taskdesk-network-mesh`.

`connectors.call_tool` (`server/enginemcp.ts`, for Codex, Antigravity and the agent loop) sends a call on only with `tool` as text and `arguments` as an object (or none): the guards (`unwrapCallTool` in `kit/lib/pretool.mjs`) check the target in that form, so anything else is refused before it goes out (`server/enginemcp.test.ts`).

`engineSafeAnswer` / `engineSafeSchema` (`server/enginemcp.ts`, applied in `dispatchMcp` in `server/index.ts` and, for the agent loop, in `loopTools` in `server/runner.ts`) normalizes `tools/list` schemas returned over `/mcp/<task>[/<connector>]` and those the loop sends to its model without mutating the cached lists: null or empty top-level `inputSchema` objects become `{ type: 'object', properties: {} }`, array schemas without `items` (or with `items: null`) receive `items: {}` (Gemini refuses the whole `GenerateContentRequest` with `INVALID_ARGUMENT` otherwise), and `pattern` / `patternProperties` regexes Go's RE2 refuses (`re2SafePattern`: Perl-only syntax such as lookarounds `(?!`, more than 1000 copies such as `.{1,2000}` (nested counts multiply), Unicode classes such as `\p{Emoji}` (the general categories stay), a range that ends on a class such as `[+-\s]`; in doubt it says no) are omitted so Antigravity's draft-07 toolbox validator does not fail the turn (`server/enginemcp.test.ts`); a quantifier after a braced escape (`\p{L}+`) is ordinary RE2 and stays.

`${VAR}` in a connector's config (`expandVars` in `server/mcpproxy.ts`) is filled only from the environment sessions get (`cleanEnv`), so the service's own secrets (`TASKDESK_SECRET_*`, `TASKDESK_ACCOUNT_*`, `CLAUDE_CODE_*`, the sockets) never reach a connector. On a shared server a person's connectors for engines (`engineServers` in `runner.ts`) are built by `personConnectorCfg`: `noExpand` (nothing of the service's environment, only `${VAR:-default}`) and the kit's headers as `fixedHeaders`. `cleanEnv` also drops the push keys' old names (`TASKDESK_APNS_KEY`, `TASKDESK_FCM_KEY`). Headers a helper prints (the service's `headersHelper`, or the person's kit as `fixedHeaders`) go through `checkHelperHeaders` (a JSON object of strings, header-token names, none of the connection's own such as `Host`, no name twice in any case, no CR/LF/NUL, size limits; `vaultmcp.ts` reads the gateway key through it too) and are merged after the expansion, as they are (GHSA-hxfr-74cj-rc9j). Tests `server/mcpproxyexpand.test.ts`.

## Loopback ports on a shared server

- systemd holds the service's port (`deploy/taskdesk.socket`, installed by `install-server.sh` at the server's port) and each person's gateway port (`deploy/taskdesk-gateway@.socket` plus the drop-in `taskdesk-gateway@<user>.socket.d/port.conf` that `scripts/person-gateway.sh` writes; it refuses the service's port and another person's). The service and the gateway listen on the fd systemd hands over (`systemdFd` in `kit/lib/loopowner.mjs`), else on the port as before (a computer, a test instance). A restart never frees the port.
- Before a key goes to a loopback port, the caller checks who holds it (`ownListener`, Linux; a Mac or Windows always passes): root (the socket), its own user, or the expected one. Callers: `callLink` (kit → service), `taskdesk headers --gateway` (sessions → gateway), `gatewayOwned` in `server/gatewayroute.ts` (the device proxy and `vaultmcp.ts` → gateway).
- The gateway takes approval headers and `/u/<person>/grant` only from the service's own user (`fromServiceUser`, `TASKDESK_SERVICE_USER` in the gateway unit); where the service is this same user (a computer, a server of one person) the loopback check stays the only one.

