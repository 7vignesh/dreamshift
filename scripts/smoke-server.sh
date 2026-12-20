#!/usr/bin/env bash
# Smoke test of server mode (CI and a fresh server): starts the service with TASKDESK_MODE=server on a spare port
# with its own data folder, checks the API, the Host and header guards, the web UI and the server browser (live view
# guards, the agents' endpoint through chrome-devtools-mcp, no Chrome port), then stops it.
# Needs a build (pnpm build). Usage: ./scripts/smoke-server.sh [port]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${1:-5297}"
HOST_NAME=td-smoke.example.com
DATA="$(mktemp -d)"
LOG="$DATA/service.log"
URL="http://127.0.0.1:$PORT"

# Two Claude accounts with fake tokens (never used: no task starts; no usage calls).
# The server browser starts with a throwaway profile in $DATA. CI containers often have no user namespaces: no sandbox there.
SANDBOX="${TASKDESK_BROWSER_SANDBOX:-$([ -n "${CI:-}" ] && echo 0 || echo 1)}"
env -u TASKDESK_SOCKET -u TASKDESK_ADMIN_SOCKET TASKDESK_MODE=server TASKDESK_DATA="$DATA" TASKDESK_PORT="$PORT" TASKDESK_PUBLIC_HOSTS="$HOST_NAME" TASKDESK_MOBILE=0 \
  TASKDESK_ACCOUNT_WORK_TOKEN=fake-work TASKDESK_ACCOUNT_WORK_EMAIL=work@example.com TASKDESK_ACCOUNT_personal_TOKEN=fake-private \
  TASKDESK_ACCOUNTS="work PERSONAL" TASKDESK_ACCOUNT_USAGE=off TASKDESK_BROWSER_SANDBOX="$SANDBOX" \
  node "$ROOT/server/index.ts" >"$LOG" 2>&1 &
PID=$!
cleanup() { kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; rm -rf "$DATA" 2>/dev/null || { sleep 3; rm -rf "$DATA"; }; }
trap cleanup EXIT

for _ in $(seq 1 40); do
  curl -fs -o /dev/null -H 'x-taskdesk: 1' "$URL/api/settings" && break
  kill -0 "$PID" 2>/dev/null || { cat "$LOG"; echo "the service exited" >&2; exit 1; }
  sleep 0.5
done

fails=0
expect() { # name, wanted, got
  if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: wanted $2, got $3"; fails=1; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

SETUP="$(curl -fs -H 'x-taskdesk: 1' "$URL/api/setup")"
expect "/api/setup mode" server "$(echo "$SETUP" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).mode))')"
expect "/api/setup chrome" false "$(echo "$SETUP" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).chrome))')"
accounts() { curl -fs -H 'x-taskdesk: 1' "$URL/api/accounts" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).map((a)=>(a.active?"*":"")+a.email).join(" ")))'; }
expect "/api/accounts: two accounts (labels in any case), the first in use" "*work@example.com personal" "$(accounts)"
expect "/api/accounts has no token" 0 "$(curl -fs -H 'x-taskdesk: 1' "$URL/api/accounts" | grep -c fake- || true)"
expect "switch to an unknown account" 400 "$(code -X POST -H 'x-taskdesk: 1' -H 'content-type: application/json' -d '{"email":"x@example.com"}' "$URL/api/accounts/switch")"
expect "switch to the second account" 200 "$(code -X POST -H 'x-taskdesk: 1' -H 'content-type: application/json' -d '{"email":"personal"}' "$URL/api/accounts/switch")"
expect "/api/accounts after the switch" "work@example.com *personal" "$(accounts)"
expect "API without x-taskdesk" 403 "$(code "$URL/api/setup")"
expect "API with an unknown Host" 403 "$(code -H 'x-taskdesk: 1' -H 'Host: evil.example' "$URL/api/setup")"
expect "API with the public Host" 200 "$(code -H 'x-taskdesk: 1' -H "Host: $HOST_NAME" "$URL/api/setup")"
expect "web UI with an unknown Host" 403 "$(code -H 'Host: evil.example' "$URL/")"
expect "web UI with the public Host" 200 "$(code -H "Host: $HOST_NAME" "$URL/")"
expect "web UI on 127.0.0.1" 200 "$(code "$URL/")"
expect "media with an unknown Host" 403 "$(code -H 'Host: evil.example' "$URL/media?path=/etc/passwd")"
# WebSocket: an https page on the public name may connect, another site may not (101 = upgraded).
# The handshake by hand: the status of the service's answer as soon as it comes, 000 when it closes the connection
# without one, "timeout" after 10 s. The service answers a local connection only after it looked up which process holds
# it (server/localcaller.ts), which may take LOOKUP_MS (4 s) on a busy machine: a 2 s limit read that as 000.
handshake() { # url, then request headers ("Name: value")
  node -e '
    const [url, ...headers] = process.argv.slice(1);
    const own = Object.fromEntries(headers.map((h) => [h.slice(0, h.indexOf(":")), h.slice(h.indexOf(":") + 1).trim()]));
    // A fresh handshake nonce (RFC 6455), not a secret.
    const key = require("node:crypto").randomBytes(16).toString("base64");
    const req = require("node:http").request(url, { headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key, ...own } });
    const say = (status) => { console.log(status); process.exit(0); };
    req.on("upgrade", (res) => say(res.statusCode));
    req.on("response", (res) => say(res.statusCode));
    req.on("error", () => say("000"));
    setTimeout(() => say("timeout"), 10000);
    req.end();
  ' "$@"
}
expect "WebSocket from https://$HOST_NAME" 101 "$(handshake "$URL/ws" "Origin: https://$HOST_NAME")"
expect "WebSocket from another site" 000 "$(handshake "$URL/ws" "Origin: https://evil.example")"

# The server browser (⇧B). Without any Chrome on this machine the service says so and these checks are skipped.
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=new Function("j","return "+process.argv[1])(JSON.parse(s));console.log(v)})' "$1"; }
for _ in $(seq 1 60); do
  [ "$(curl -fs -H 'x-taskdesk: 1' "$URL/api/browser" | json 'j.profiles[0]?.state ?? j.error')" = running ] && break
  sleep 0.5
done
B="$(curl -fs -H 'x-taskdesk: 1' "$URL/api/browser")"
if [ "$(echo "$B" | json 'j.profiles.length')" = 0 ]; then
  echo "  skip server browser checks: $(echo "$B" | json 'j.error')"
else
  expect "server browser runs" running "$(echo "$B" | json 'j.profiles[0].state')"
  expect "server browser API without x-taskdesk" 403 "$(code "$URL/api/browser")"
  expect "agent socket is 0600" 600 "$(stat -c %a "$DATA/browser/default.sock" 2>/dev/null || stat -f %Lp "$DATA/browser/default.sock")"
  expect "agents' browser config is 0600" 600 "$(stat -c %a "$DATA/browser/mcp-default.json" 2>/dev/null || stat -f %Lp "$DATA/browser/mcp-default.json")"
  ticket() { curl -fs -X POST -H 'x-taskdesk: 1' -H 'content-type: application/json' -d '{"profile":"default"}' "$URL/api/browser/ticket" | json 'j.ticket'; }
  expect "live view without Origin" 000 "$(handshake "$URL/browser/default?ticket=$(ticket)")"
  expect "live view from another site" 000 "$(handshake "$URL/browser/default?ticket=$(ticket)" 'Origin: https://evil.example')"
  T="$(ticket)"
  expect "live view from the app with a ticket" 101 "$(handshake "$URL/browser/default?ticket=$T" "Origin: https://$HOST_NAME" "Host: $HOST_NAME")"
  # A ticket works once; a made-up one is closed right after the upgrade (code 4401), never served.
  LV="$(cd "$ROOT" && node --input-type=module -e '
    import { WebSocket } from "ws";
    const [url, host, t] = process.argv.slice(1);
    const once = (ticket) => new Promise((r) => { const ws = new WebSocket(`${url}?ticket=${ticket}`, { headers: { origin: `https://${host}`, host } }); let got = ""; ws.on("message", (d) => { const m = JSON.parse(d.toString()); if (!got) got = m.t; if (m.t === "frame") { ws.close(); r("frame"); } }); ws.on("close", (c) => r(got || String(c))); setTimeout(() => { ws.terminate(); r(got || "timeout"); }, 15000); });
    console.log(await once(t), await once(t), await once("made-up"));
  ' "ws://127.0.0.1:$PORT/browser/default" "$HOST_NAME" "$(ticket)")"
  expect "live view: frame, then the used ticket and a made-up one are refused" "frame 4401 4401" "$LV"
  # The agents' way in: chrome-devtools-mcp with the service's config opens a page and reads it.
  MCP="$(cd "$ROOT" && timeout 90 node --input-type=module -e '
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
    import { readFileSync } from "node:fs";
    const c = new Client({ name: "smoke", version: "1" });
    // The entry file from the package bin (it moved between versions), as server/browser.ts does.
    const pkg = JSON.parse(readFileSync("node_modules/chrome-devtools-mcp/package.json", "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin["chrome-devtools-mcp"];
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["node_modules/chrome-devtools-mcp/" + bin, "--config", process.argv[1]], stderr: "ignore" }));
    // Agents open only http(s) pages and about:blank (cdpmux.ts webUrl), so the smoke page is a blank one.
    const r = await c.callTool({ name: "new_page", arguments: { url: "about:blank" } });
    console.log(!r.isError && /about:blank/.test(JSON.stringify(r)) ? "ok" : JSON.stringify(r).slice(0, 200));
    await c.close();
  ' "$DATA/browser/mcp-default.json" 2>&1 | tail -1)"
  expect "an agent drives the server browser through chrome-devtools-mcp" ok "$MCP"
  if command -v ss >/dev/null; then
    expect "no Chrome process listens on a TCP port" "" "$(ss -Hltnp 2>/dev/null | grep -E '"(chrome|chromium|headless_shell)"' || true)"
  fi
fi

if [ "$fails" != 0 ]; then
  echo "--- service log"; cat "$LOG"; exit 1
fi
echo "Server mode smoke test passed."
