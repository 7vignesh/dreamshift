#!/usr/bin/env bash
# Checks a Dreamshift server set up by scripts/install-server.sh. Run as root: sudo ./scripts/doctor-server.sh
# Prints one line per check (✓ fine, ! optional or not done yet, ✗ broken) and exits 1 when something is broken.
# Never prints a secret: it only says whether a value is set. Each Claude account token is tried with one tiny
# `claude -p` call (a few tokens of that account's usage); DOCTOR_PROBE=0 skips that.
set -uo pipefail

USER_NAME=taskdesk
HOME_DIR=/home/$USER_NAME
APP=/srv/taskdesk/app
DATA=/srv/taskdesk/data
ENV_FILE=/etc/taskdesk/env
PORT="${TASKDESK_PORT:-5270}"
URL="http://127.0.0.1:$PORT"
BAD=0

ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$1"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; BAD=1; }
have() { command -v "$1" >/dev/null 2>&1; }
check() { if eval "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1${3:+: $3}"; fi; }
envset() { [ -r "$ENV_FILE" ] && grep -Eq "^$1=.+" "$ENV_FILE"; }
# The value of NAME in the env file (last one wins, quotes dropped). Only ever passed on, never printed.
envval() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'; }
# Same, with the name in any case (account labels: TASKDESK_ACCOUNT_work_TOKEN = WORK, as the service reads them).
envvali() { grep -Ei "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'; }
# Tries a Claude token as the taskdesk user. The token goes through the environment, never the command line.
probe() {
  local out
  out="$(CLAUDE_CODE_OAUTH_TOKEN="$1" HOME="$HOME_DIR" timeout 120 runuser -u "$USER_NAME" -- "$HOME_DIR/.local/bin/claude" -p 'Reply with the single word OK.' --model haiku --max-turns 1 --output-format text </dev/null 2>&1)"
  if printf '%s\n' "$out" | grep -Eq '^[[:space:]]*OK\.?[[:space:]]*$'; then return 0; fi
  PROBE_ERR="$(printf '%s' "$out" | grep -v '^[[:space:]]*$' | tail -1 | cut -c1-140)"
  return 1
}

[ "$(id -u)" = 0 ] || { echo "Run it as root: sudo $0" >&2; exit 2; }

echo "Tools"
check "Node 22.18 or newer ($(node -v 2>/dev/null || echo missing))" \
  "node -e 'const [a,b]=process.versions.node.split(\".\").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'"
check "pnpm $(pnpm -v 2>/dev/null)" "have pnpm"
check "git, ffmpeg, gh" "have git && have ffmpeg && have gh"
check "Claude Code for $USER_NAME" "[ -x $HOME_DIR/.local/bin/claude ]" "run install-server.sh again"
if have docker; then check "Docker answers for $USER_NAME" "sudo -u $USER_NAME docker info" "is the docker service up and $USER_NAME in the docker group?"; else warn "Docker is not installed"; fi
check "Playwright Chromium for $USER_NAME" "ls -d $HOME_DIR/.cache/ms-playwright/chromium* " "run install-server.sh again"
check "ui-walkthrough skill" "[ -f $HOME_DIR/.claude/skills/ui-walkthrough/SKILL.md ]"

echo "User, folders and secrets"
check "user $USER_NAME" "id $USER_NAME"
check "$DATA belongs to $USER_NAME" "[ \"\$(stat -c %U $DATA)\" = $USER_NAME ]"
check "$APP is built (dist/)" "[ -f $APP/dist/index.html ]" "cd $APP && sudo -u $USER_NAME pnpm build"
check "$ENV_FILE is root:root 0600" "[ \"\$(stat -c '%U:%G %a' $ENV_FILE)\" = 'root:root 600' ]" "sudo chown root:root $ENV_FILE && sudo chmod 600 $ENV_FILE"
LABELS="$(grep -Ei '^TASKDESK_ACCOUNT_[A-Z0-9_]+_TOKEN=.*[^[:space:]]' "$ENV_FILE" 2>/dev/null | sed -E 's/^[Tt][Aa][Ss][Kk][Dd][Ee][Ss][Kk]_[Aa][Cc][Cc][Oo][Uu][Nn][Tt]_(.*)_[Tt][Oo][Kk][Ee][Nn]=.*/\1/' | tr '[:lower:]' '[:upper:]' | sort -u)"
NACCOUNTS=0
if [ -n "$LABELS" ]; then
  NACCOUNTS="$(printf '%s\n' "$LABELS" | wc -l | tr -d ' ')"
  ok "$NACCOUNTS Claude account(s): $(printf '%s' "$LABELS" | tr '\n' ' ')"
  envset CLAUDE_CODE_OAUTH_TOKEN && warn "CLAUDE_CODE_OAUTH_TOKEN is set too: with TASKDESK_ACCOUNT_*_TOKEN it is not used (remove it)"
  if envset TASKDESK_ACCOUNT_AUTOSWITCH && grep -Eiq '^TASKDESK_ACCOUNT_AUTOSWITCH=(0|off|false|no)' "$ENV_FILE"; then warn "auto-switch at a usage limit is off (TASKDESK_ACCOUNT_AUTOSWITCH)"; else ok "auto-switch at a usage limit is on"; fi
elif envset CLAUDE_CODE_OAUTH_TOKEN; then
  NACCOUNTS=1
  ok "CLAUDE_CODE_OAUTH_TOKEN is set (one Claude account; add more as TASKDESK_ACCOUNT_<LABEL>_TOKEN)"
else
  bad "no Claude token: sudo -u $USER_NAME -H $HOME_DIR/.local/bin/claude setup-token, then sudoedit $ENV_FILE (TASKDESK_ACCOUNT_<LABEL>_TOKEN=...)"
fi
if [ "${DOCTOR_PROBE:-1}" = 0 ]; then
  warn "Claude tokens not tried (DOCTOR_PROBE=0)"
elif [ -x "$HOME_DIR/.local/bin/claude" ]; then
  if [ -n "$LABELS" ]; then
    for L in $LABELS; do
      if probe "$(envvali "TASKDESK_ACCOUNT_${L}_TOKEN")"; then ok "account $L: Claude accepts the token"; else bad "account $L: the token does not work ($PROBE_ERR): claude setup-token again"; fi
    done
  elif envset CLAUDE_CODE_OAUTH_TOKEN; then
    if probe "$(envval CLAUDE_CODE_OAUTH_TOKEN)"; then ok "Claude accepts CLAUDE_CODE_OAUTH_TOKEN"; else bad "CLAUDE_CODE_OAUTH_TOKEN does not work ($PROBE_ERR): claude setup-token again"; fi
  fi
fi
if envset TASKDESK_PUBLIC_HOSTS; then ok "TASKDESK_PUBLIC_HOSTS is set"; else warn "TASKDESK_PUBLIC_HOSTS is empty: the server's Dreamshift network name will get 403 (sudo scripts/server/mesh.sh sets it)"; fi
if sudo -u $USER_NAME -H gh auth status >/dev/null 2>&1; then ok "gh is signed in for $USER_NAME"; else warn "gh is not signed in for $USER_NAME: sudo -u $USER_NAME -H gh auth login"; fi

echo "Service"
if [ -d /run/systemd/system ]; then
  check "taskdesk.service is enabled" "systemctl is-enabled taskdesk"
  check "taskdesk.service is running" "systemctl is-active taskdesk" "journalctl -u taskdesk -n 50"
else
  warn "no systemd here: start the service by hand"
fi
# Several people (people.json): the TCP port refuses every request without a person's identity. The API checks then
# go over TASKDESK_ADMIN_SOCKET (env file or unit), as the first admin in people.json.
API=(curl -fs -m 10 -H 'x-taskdesk: 1')
NOAPI=""
if [ -f "$DATA/people.json" ]; then
  ADMIN_SOCK="$(envval TASKDESK_ADMIN_SOCKET)"
  [ -n "$ADMIN_SOCK" ] || ADMIN_SOCK="$(systemctl show taskdesk -p Environment --value 2>/dev/null | tr ' ' '\n' | sed -n 's/^TASKDESK_ADMIN_SOCKET=//p' | tail -1)"
  PERSON="$(jq -r '([.people[] | select(.admin)][0].id) // .people[0].id // empty' "$DATA/people.json" 2>/dev/null)"
  if [ -n "$ADMIN_SOCK" ] && [ -S "$ADMIN_SOCK" ] && [ -n "$PERSON" ]; then
    API+=(--unix-socket "$ADMIN_SOCK" -H "x-taskdesk-person: $PERSON")
    ok "several people: the API checks run as $PERSON over $ADMIN_SOCK"
  else
    NOAPI="several people: the API checks need TASKDESK_ADMIN_SOCKET (the TCP port refuses requests without a person)"
    warn "$NOAPI"
  fi
fi
SETUP="$("${API[@]}" "$URL/api/setup" 2>/dev/null)"
if [ -n "$SETUP" ]; then
  ok "the API answers on $URL"
  [ "$(echo "$SETUP" | jq -r .mode)" = server ] && ok "mode: server" || bad "mode is not server (TASKDESK_MODE=server in the unit?)"
  [ "$(echo "$SETUP" | jq -r .claude)" = true ] && ok "the service finds Claude Code" || bad "the service does not find Claude Code"
  [ "$(echo "$SETUP" | jq -r '.login != null')" = true ] && ok "the service has a Claude login ($(echo "$SETUP" | jq -r '.login.email'))" || bad "the service has no Claude login (TASKDESK_ACCOUNT_<LABEL>_TOKEN or CLAUDE_CODE_OAUTH_TOKEN)"
  SEEN="$("${API[@]}" "$URL/api/accounts" 2>/dev/null | jq -r '[.[] | select(.expired | not)] | length' 2>/dev/null)"
  if [ "${SEEN:-0}" = "$NACCOUNTS" ]; then ok "the service sees $SEEN Claude account(s)"; else warn "the service sees ${SEEN:-no} account(s), $ENV_FILE has $NACCOUNTS: sudo systemctl restart taskdesk"; fi
elif [ -n "$NOAPI" ]; then
  warn "API checks skipped"
else
  bad "the API does not answer on $URL"
fi
# With a time limit, as every check here: a port systemd holds but nobody serves takes the connection and never answers.
code() { curl -s -m 10 -o /dev/null -w '%{http_code}' "$@"; }
[ "$(code "$URL/api/setup")" = 403 ] && ok "the API refuses calls without the x-taskdesk header" || bad "the API answers without the x-taskdesk header"
[ "$(code -H 'x-taskdesk: 1' -H 'Host: evil.example' "$URL/api/setup")" = 403 ] && ok "the API refuses an unknown Host" || bad "the API answers to an unknown Host"
[ "$(code -H 'Host: evil.example' "$URL/")" = 403 ] && ok "the web UI refuses an unknown Host" || bad "the web UI answers to an unknown Host"
if have ss; then
  if ss -Hltn "sport = :$PORT" | awk '{print $4}' | grep -qv '^127\.0\.0\.1:'; then bad "port $PORT listens beyond 127.0.0.1"; else ok "port $PORT listens on 127.0.0.1 only"; fi
fi

echo "Server browser"
if [ -r "$ENV_FILE" ] && grep -Eiq '^TASKDESK_BROWSER=(0|off|false|no)' "$ENV_FILE"; then
  warn "the server browser is off (TASKDESK_BROWSER in $ENV_FILE)"
else
  CHROME=""
  for c in /usr/bin/google-chrome-stable /opt/google/chrome/chrome; do [ -x "$c" ] && CHROME="$c" && break; done
  [ -z "$CHROME" ] && CHROME="$(ls -d $HOME_DIR/.cache/ms-playwright/chromium-*/chrome-linux*/chrome 2>/dev/null | sort -V | tail -1)"
  if [ -n "$CHROME" ]; then ok "Chrome for the server browser: $("$CHROME" --version 2>/dev/null | head -1) ($CHROME)"; else bad "no Chrome for the server browser: run install-server.sh again"; fi
  check "chrome-devtools-mcp for the agents" "[ -f $APP/node_modules/chrome-devtools-mcp/package.json ]" "cd $APP && sudo -u $USER_NAME pnpm install"
  BROWSER_JSON="$("${API[@]}" "$URL/api/browser" 2>/dev/null)"
  if [ -n "$BROWSER_JSON" ]; then
    STATE="$(echo "$BROWSER_JSON" | jq -r '.profiles[0].state // "none"')"
    if [ "$STATE" = running ]; then ok "the server browser runs (profile $(echo "$BROWSER_JSON" | jq -r '.profiles[0].name'), Chrome $(echo "$BROWSER_JSON" | jq -r '.profiles[0].version'))"
    else bad "the server browser is $STATE: $(echo "$BROWSER_JSON" | jq -r '.error // .profiles[0].error // "see journalctl -u taskdesk"')"; fi
    [ "$(echo "$BROWSER_JSON" | jq -r '.profiles[0].sandbox')" = true ] && ok "Chrome's sandbox is on" || warn "Chrome runs without its sandbox (TASKDESK_BROWSER_SANDBOX=0 or no AppArmor userns profile)"
    SOCK="$(echo "$BROWSER_JSON" | jq -r '.profiles[0].socket // empty')"
    if [ -n "$SOCK" ] && [ -S "$SOCK" ]; then
      [ "$(stat -c '%U %a' "$SOCK")" = "$USER_NAME 600" ] && ok "agent socket $SOCK is $USER_NAME 0600" || bad "agent socket $SOCK is $(stat -c '%U %a' "$SOCK"), not $USER_NAME 0600"
    else bad "no agent socket for the server browser"; fi
    CFG="$DATA/browser/mcp-default.json"
    if [ -f "$CFG" ]; then
      [ "$(stat -c '%U %a' "$CFG")" = "$USER_NAME 600" ] && ok "the agents' browser config is $USER_NAME 0600" || bad "$CFG is $(stat -c '%U %a' "$CFG"), not 0600"
      grep -q '"ws://127.0.0.1:' "$CFG" && ok "agents reach the browser on 127.0.0.1 only" || bad "$CFG does not point to 127.0.0.1"
    else bad "$CFG is missing"; fi
    if [ "$(echo "$BROWSER_JSON" | jq -r '.mac.online')" = true ]; then ok "the Mac shares its Dreamshift Chrome right now ($(echo "$BROWSER_JSON" | jq -r '.mac.version'))"; else ok "the Mac's Dreamshift Chrome is not shared (the normal state; the Mac turns it on)"; fi
  elif [ -n "$NOAPI" ]; then
    warn "server browser checks skipped (no API)"
  else
    bad "the service does not answer /api/browser"
  fi
  if have ss; then
    # Chrome talks to Dreamshift over a pipe: no Chrome process may listen on any port (no DevTools on the network).
    CHROME_PORTS="$(ss -Hltnp 2>/dev/null | grep -E '"(chrome|chromium|chrome_crashpad|headless_shell)"' || true)"
    [ -z "$CHROME_PORTS" ] && ok "no Chrome process listens on a TCP port" || bad "Chrome listens on a TCP port: $CHROME_PORTS"
    WIDE="$(ss -Hltnp 2>/dev/null | grep -E 'users:\(\("(node|chrome)' | awk '{print $4}' | grep -Ev '^(127\.0\.0\.1|\[::1\]):[0-9]+$' || true)"
    # Public on purpose: the sign-in address (mesh.sh step 5) and the published pages (pages.sh, its own service).
    SIGNIN="$(envval TASKDESK_SIGNIN_PORT)"
    case "$SIGNIN" in '' | *[!0-9]*) ;; *) WIDE="$(printf '%s\n' "$WIDE" | grep -Ev ":$SIGNIN\$" || true)" ;; esac
    if [ -f /etc/taskdesk/pages.conf ]; then
      PAGES="$(sed -n 's/^TASKDESK_PAGES_PORT=\([0-9]*\).*/\1/p' /etc/taskdesk/pages.conf | tail -1)"
      WIDE="$(printf '%s\n' "$WIDE" | grep -Ev ":${PAGES:-8443}\$" || true)"
    fi
    [ -z "$WIDE" ] && ok "Dreamshift and Chrome listen on loopback only" || bad "Dreamshift or Chrome listens on: $WIDE"
  fi
  check "$(dirname "$DATA")/run is $USER_NAME 0700 (Mac browser tunnel)" "[ \"\$(stat -c '%U %a' $(dirname "$DATA")/run)\" = '$USER_NAME 700' ]" "run install-server.sh again"
fi

# The Dreamshift network (docs/mesh.md): the server's own private network, its people's only way in (TAS-298). A system
# tailscaled this machine runs for anything else is not Dreamshift's and not checked here.
MESH_CONTROL="$(envval TASKDESK_MESH_CONTROL)"
MESH_SOCK=/run/taskdesk-mesh/tailscaled.sock
echo "Dreamshift network"
if [ -z "$MESH_CONTROL" ]; then
  bad "not set up: no device can reach this server. sudo scripts/server/mesh-first.sh (docs/mesh.md)"
  # Why the automatic switch (mesh-auto.sh, every update) failed: the app shows it too, but the admins of a server from
  # before the network may have no way into the app until it is up.
  MESH_TRY="$(jq -r 'select(.ok == false) | "\(.reason // "failed"): \(.detail // "")"' /var/lib/taskdesk-update/mesh.json 2>/dev/null || true)"
  [ -n "$MESH_TRY" ] && warn "the automatic switch failed ($MESH_TRY); sudo scripts/server/mesh-auto.sh --now tries again"
else
  for unit in taskdesk-headscale taskdesk-mesh; do
    if systemctl is-active -q "$unit" 2>/dev/null; then ok "$unit is running"; else bad "$unit is not running: sudo systemctl restart $unit (or sudo scripts/server/mesh.sh)"; fi
  done
  if have tailscale && [ -S "$MESH_SOCK" ] && MESH_IP="$(tailscale --socket="$MESH_SOCK" ip -4 2>/dev/null | head -1)" && [ -n "$MESH_IP" ]; then
    ok "the server's node is up ($MESH_IP)"
    SERVE="$(tailscale --socket="$MESH_SOCK" serve status --json 2>/dev/null || true)"
    if printf '%s' "$SERVE" | jq -e '.TCP["22"].TCPForward // empty' >/dev/null 2>&1; then ok "SSH is served on the Dreamshift network (private way in)"
    else warn "SSH is not served on the Dreamshift network: sudo scripts/server/mesh.sh"; fi
  elif ! have tailscale; then
    bad "the tailscale package (the engine of the server's node) is missing: run scripts/install-server.sh again"
  else
    bad "the server's node on the Dreamshift network is not up: sudo scripts/server/mesh.sh"
  fi
fi

echo "Sockets"
for name in TASKDESK_SOCKET TASKDESK_ADMIN_SOCKET; do
  f="$(envval "$name")"
  if [ -z "$f" ]; then warn "$name is not set (install-server.sh sets it)"
  elif [ -S "$f" ]; then
    [ "$(stat -c '%U %a' "$f")" = "$USER_NAME 600" ] && ok "$name $f ($USER_NAME 0600)" || bad "$f is $(stat -c '%U %a' "$f"), not $USER_NAME 0600"
  else bad "$name=$f but there is no socket (restart taskdesk; RuntimeDirectory in a drop-in?)"; fi
done
# A socket file nobody listens on (a test instance with the service's sockets replaced it and exited) still passes the
# checks above, while the Dreamshift network node's serve gets "connection refused" (502). So: one real HTTP request over each socket.
# Any HTTP answer counts (TASKDESK_SOCKET answers 403 to a request that does not come from serve); none is broken.
for name in TASKDESK_SOCKET TASKDESK_ADMIN_SOCKET; do
  f="$(envval "$name")"
  [ -n "$f" ] && [ -S "$f" ] || continue
  c="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --unix-socket "$f" -H 'x-taskdesk: 1' http://localhost/api/setup 2>/dev/null)"
  if [ -n "$c" ] && [ "$c" != 000 ]; then ok "$name answers over HTTP ($c)"
  else bad "$name $f does not answer (a stale socket file: sudo systemctl restart taskdesk; the service also binds it again within a minute)"; fi
done

# ---- Optional pieces: "!" when not set up, "✗" when set up but broken ------------------------------------------------
UNITDIR=/etc/systemd/system
if [ -f "$DATA/people.json" ] || [ -f "$UNITDIR/taskdesk.service.d/multiplayer.conf" ]; then
  echo "Several people"
  W=/usr/local/libexec/taskdesk-as
  if [ ! -x "$W" ]; then bad "no wrapper $W: sudo TASKDESK_MULTIPLAYER=1 $APP/scripts/install-server.sh"
  elif cmp -s "$W" "$APP/deploy/taskdesk-as"; then ok "wrapper $W is the one of this Dreamshift"
  else warn "wrapper $W differs from $APP/deploy/taskdesk-as: run install-server.sh (TASKDESK_MULTIPLAYER=1)"; fi
  R=/usr/local/libexec/taskdesk-relay.mjs
  if cmp -s "$R" "$APP/deploy/taskdesk-relay.mjs"; then ok "session relay $R is the one of this Dreamshift"
  else warn "session relay $R missing or different: a deploy ends running sessions; run install-server.sh (TASKDESK_MULTIPLAYER=1)"; fi
  if [ -x /usr/local/libexec/taskdesk-relay ]; then ok "session relay in Go /usr/local/libexec/taskdesk-relay"
  else warn "no Go session relay /usr/local/libexec/taskdesk-relay: the Node one runs (~110 MB per session); run install-server.sh"; fi
  [ "$(stat -c '%U %a' "$W" 2>/dev/null)" = "root 755" ] || bad "$W is not root 0755"
  check "sudoers rule /etc/sudoers.d/taskdesk-as" "[ -f /etc/sudoers.d/taskdesk-as ] && visudo -cqf /etc/sudoers.d/taskdesk-as"
  if [ -f "$DATA/people.json" ]; then
    for u in $(jq -r '.people[]?.linuxUser // empty' "$DATA/people.json" 2>/dev/null); do
      problems=""
      id "$u" >/dev/null 2>&1 || problems="no such user"
      [ -z "$problems" ] && ! grep -qxF "$u" /etc/taskdesk/people.allow 2>/dev/null && problems="not in /etc/taskdesk/people.allow"
      [ -z "$problems" ] && [ ! -x "/home/$u/.local/bin/claude" ] && [ ! -x /usr/local/bin/claude ] && problems="no Claude Code (scripts/install-claude.sh)"
      [ -z "$problems" ] && ! cat "$UNITDIR/taskdesk.service.d/multiplayer.conf" "$UNITDIR/taskdesk.service.d/person-$u.conf" 2>/dev/null | grep -Eq -- "-/home/$u( |$)" && problems="home not writable for the service (run install-server.sh again)"
      if [ -z "$problems" ]; then ok "$u"; else bad "$u: $problems (scripts/add-person.sh)"; fi
      if [ -f "/home/$u/.config/taskdesk/gateway.json" ]; then
        systemctl is-active -q "taskdesk-gateway@$u" && ok "taskdesk-gateway@$u runs" || bad "taskdesk-gateway@$u is not running: journalctl -u taskdesk-gateway@$u -n 30"
      else warn "$u has no connector gateway yet (add-person.sh, or export-to from their Mac)"; fi
    done
  else
    warn "multiplayer drop-in without $DATA/people.json: still single-user (scripts/add-person.sh)"
  fi
fi

SIGNIN_PORT="$(envval TASKDESK_SIGNIN_PORT)"
if [ -n "$(envval TASKDESK_MESH_CONTROL)" ]; then
  echo "Sign-in address (scripts/server/mesh.sh step 5)"
  SIGNIN_CERT="$(envval TASKDESK_SIGNIN_CERT)"
  SIGNIN_CERT="${SIGNIN_CERT:-/var/lib/taskdesk-signin/cert.pem}"
  if [ -z "$SIGNIN_PORT" ]; then warn "not set up: connector sign-ins on a phone need it; run sudo scripts/server/mesh.sh again"
  elif [ "$SIGNIN_PORT" = off ]; then ok "off (TASKDESK_SIGNIN_PORT=off)"
  else
    if [ -r "$SIGNIN_CERT" ] && [ "$(stat -c '%G %a' "$SIGNIN_CERT")" = "$USER_NAME 640" ]; then ok "certificate $SIGNIN_CERT ($USER_NAME 0640)"
    else bad "no readable certificate (group $USER_NAME, 0640) for the sign-in address at $SIGNIN_CERT: sudo systemctl start taskdesk-signin-cert.service (or run mesh.sh again)"; fi
    systemctl is-enabled -q taskdesk-signin-cert.path 2>/dev/null && ok "taskdesk-signin-cert.path copies it on every renewal" || bad "taskdesk-signin-cert.path is not enabled: run mesh.sh again"
    if ss -Htln "sport = :$SIGNIN_PORT" 2>/dev/null | grep -q .; then ok "Dreamshift listens on $SIGNIN_PORT/tcp"
    else bad "nothing listens on $SIGNIN_PORT/tcp: journalctl -u taskdesk | grep signin-return"; fi
    # The service notes the first finished TLS handshake from an address that is not this server's (signinreturn.ts).
    if grep -qs "\"origin\":\"https://[^\"]*:$SIGNIN_PORT\",\"reachedAt\"" "$DATA/signin-return.json"; then ok "reached from outside this server (the firewall in front lets $SIGNIN_PORT/tcp in)"
    else warn "nothing outside this server has reached $SIGNIN_PORT/tcp yet: if sign-ins end on a page that does not load, open it in the firewall in front of the server"; fi
    if have ufw && ufw status 2>/dev/null | grep -q '^Status: active'; then
      ufw status 2>/dev/null | grep -qE "^$SIGNIN_PORT(/tcp)?[[:space:]]+ALLOW" && ok "ufw allows $SIGNIN_PORT/tcp (a cloud firewall in front must too)" || bad "ufw does not allow $SIGNIN_PORT/tcp: run mesh.sh again"
    fi
  fi
fi

echo "Hardening (scripts/server/harden.sh)"
if have ufw && ufw status 2>/dev/null | grep -q '^Status: active'; then
  ufw status verbose 2>/dev/null | grep -q 'deny (incoming)' && ok "ufw active, deny incoming" || bad "ufw does not deny incoming by default"
  # Public = a rule from Anywhere. A rule limited to some addresses (an admin's fixed IP) is not public.
  SSH_RULES="$(ufw status 2>/dev/null | grep -E '^22(/tcp)?( \(v6\))?[[:space:]]+ALLOW')"
  SSH_FROM="$(echo "$SSH_RULES" | grep -v 'Anywhere' | sed 's/[[:space:]]*#.*//' | awk '{print $NF}' | sort -u | tr '\n' ' ')"
  if echo "$SSH_RULES" | grep -q 'Anywhere'; then warn "public SSH (22) is open: harden.sh --lockdown once SSH over the Dreamshift network works"
  elif [ -n "${SSH_FROM// /}" ]; then ok "no public SSH rule (22 only from ${SSH_FROM% })"
  else ok "no public SSH rule"; fi
else
  warn "ufw is not active (harden.sh)"
fi
if have sshd; then
  # Ubuntu 24.04 starts sshd per connection (ssh.socket): /run/sshd may be missing, and sshd -T fails without it.
  # Pass -C connection values so Match blocks (e.g. Match LocalPort in sshd_config.d) do not make sshd -T exit 255.
  [ -d /run/sshd ] || install -d -m 0755 /run/sshd 2>/dev/null || true
  eff="$(sshd -T -C user=root,host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=22 2>/dev/null | grep -E '^(permitrootlogin|passwordauthentication) ' | tr '\n' ' ')"
  case "$eff" in *"permitrootlogin no"*"passwordauthentication no"*) ok "sshd: keys only, no root" ;; *) warn "sshd allows ${eff:-?} (harden.sh)" ;; esac
fi
systemctl is-enabled -q unattended-upgrades 2>/dev/null && ok "unattended-upgrades on" || warn "unattended-upgrades is off (harden.sh)"
if [ "$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)" -gt 0 ]; then ok "swap $(awk '/^SwapTotal:/ {print int($2/1048576)}' /proc/meminfo) GB"; else warn "no swap (harden.sh)"; fi

echo "Updates, limits, reboots, backups"
mm="$(systemctl show taskdesk -p MemoryMax --value 2>/dev/null)"
if [ -n "$mm" ] && [ "$mm" != infinity ]; then ok "taskdesk.service MemoryMax $((mm / 1024 / 1024 / 1024)) GB"; else warn "taskdesk.service has no memory ceiling (limits.sh)"; fi
bm="$(systemctl show taskdesk-browser -p MemoryMax --value 2>/dev/null)"
if [ -n "$bm" ] && [ "$bm" != infinity ]; then ok "taskdesk-browser.service MemoryMax $((bm / 1024 / 1024 / 1024)) GB"; elif systemctl cat taskdesk-browser >/dev/null 2>&1; then warn "the server browser has no memory ceiling (limits.sh)"; fi
op="$(systemctl show taskdesk-browser -p OOMPolicy --value 2>/dev/null)"
[ -z "$op" ] || [ "$op" = continue ] || warn "taskdesk-browser.service OOMPolicy is $op: one out-of-memory kill ends every Chrome (update-server.sh installs the new unit)"
if [ -f "$DATA/people.json" ]; then
  if [ -f "$UNITDIR/taskdesk-agents.slice" ]; then ok "the agents' units go into taskdesk-agents.slice"; else warn "the agents' td-* units have no memory ceiling (limits.sh)"; fi
fi
if systemctl is-enabled -q taskdesk-update.timer 2>/dev/null; then
  us="$(jq -r '"channel " + (.channel // "?") + ", " + (.state // "?") + (if .auto == false then " (paused in the app)" else "" end)' /var/lib/taskdesk-update/status.json 2>/dev/null || echo "no check yet")"
  case "$us" in *failed*) warn "automatic updates: $us: /var/lib/taskdesk-update/last.log" ;; *) ok "automatic updates every 5 min: $us" ;; esac
else
  warn "no automatic updates: run update-server.sh once as root (it sets up taskdesk-update.timer)"
fi
if systemctl is-enabled -q taskdesk-reboot.timer 2>/dev/null; then
  ok "automatic reboots: $(taskdesk-reboot-if-needed --status 2>/dev/null | jq -r '"last decision " + .decision + " (" + .reason + ")"' 2>/dev/null || echo on)"
elif [ -f /var/run/reboot-required ]; then
  warn "a reboot is due since $(date -d "@$(stat -c %Y /var/run/reboot-required)" +%F) and no automatic reboot is set up (auto-reboot.sh)"
else
  warn "no automatic reboots for updates (auto-reboot.sh)"
fi
if systemctl is-enabled -q taskdesk-backup.timer 2>/dev/null; then
  last="$(cat /var/lib/taskdesk-backup.last-ok 2>/dev/null)"
  # A run can save the snapshot (and last-ok) and still fail, e.g. without the dump of Headscale's database: the unit
  # stays failed until the next good run.
  if systemctl is-failed -q taskdesk-backup.service 2>/dev/null; then bad "the last backup run failed (last good one: ${last:-none}): journalctl -u taskdesk-backup -n 50"
  elif [ -z "$last" ]; then warn "backups on, none finished yet: sudo systemctl start taskdesk-backup"
  elif [ $(($(date +%s) - $(date -d "$last" +%s))) -lt 172800 ]; then ok "last backup $last"
  else bad "last backup $last is older than 2 days: journalctl -u taskdesk-backup -n 50"; fi
else
  warn "no backups set up (backup.sh)"
fi

echo "Browser exits (scripts/server/browser-exit.sh)"
n=0
for u in $(systemctl list-units --all --plain --no-legend 'taskdesk-exit-*' 2>/dev/null | awk '{print $1}'); do
  n=$((n + 1))
  systemctl is-active -q "$u" && ok "$u runs" || bad "$u is not running: journalctl -u $u -n 30"
done
if [ "$n" = 0 ]; then
  if envset TASKDESK_BROWSER_PROXY || envset TASKDESK_BROWSER_EXITS; then ok "exits come from elsewhere (no taskdesk-exit-* unit)"; else ok "no exits: the server browser uses the server's own connection"; fi
fi

echo
if [ "$BAD" = 0 ]; then echo "All required checks passed."; else echo "Some checks failed (✗ above)."; fi
exit "$BAD"
