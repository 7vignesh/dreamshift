#!/usr/bin/env bash
# Adds one person to a shared Dreamshift server (multiplayer). Run as root, after install-server.sh:
#
#   sudo ./scripts/add-person.sh <id> [options]
#   sudo ./scripts/add-person.sh alice --name "Alice Example" --admin --docker
#
# <id>: lower-case letters, digits, "-" (starts with a letter). The person's Linux user is td-<id>. They join with a
# code from the Dreamshift network (sudo taskdesk-join <id>, or Settings › Environments › Add): their devices
# then sign in as <id>@taskdesk.invalid. --login (a Tailscale login) is no longer accepted (TAS-298).
# Options:
#   --name N         display name (default: the id)
#   --admin          may manage people, accounts and other people's tasks (the first person is always admin)
#   --git-name N     git identity of the person's agents (default: the name)
#   --git-email E    (default: <id>@taskdesk.invalid)
#   --port P         port of the person's connector gateway (default: the first free one from 7391)
#   --color C        hex colour, e.g. #3b82f6
#   --accounts A,B   order of Claude account labels the person's tasks use (default: all they may use; the other
#                    engines' accounts have their own order in the app, Settings › AI models)
#   --wake W         allowAgentWake: yes | notify (default) | no
#   --docker         rootless Docker for the person (an own daemon in their user manager; no docker group)
#   --sudo           general passwordless sudo for the person's user (their agents can then do anything as root;
#                    their task units run without the sandbox). Leave it out unless you trust every agent they run.
#   --no-gateway     write the gateway's files but start no gateway (scripts/server/people-request.sh starts it as
#                    a step of its own, so the app can show it)
#   --dry-run        show what would change, change nothing
#
# What it does (each part skipped when already done; safe to run again):
#  1. Linux user td-<id>: no password, no SSH key (reachable only through Dreamshift's wrapper and root), home 0750,
#     ~/tmp ~/Source ~/.local/bin, subuid/subgid ranges, linger on (a user manager for /run/user/<uid>).
#  2. The service's access to the home, at once and without a restart: an ACL for the user taskdesk on the home
#     (u:taskdesk:rwX, and as the default for what is made in it: a file's own group bits still cap it, so secret
#     files made 0600 stay the person's alone), the home in the service's writable paths (a drop-in of its own,
#     taskdesk.service.d/person-td-<id>.conf, and `systemctl bind` into the running service; a restart only where
#     that cannot work), and taskdesk in the group td-<id> as before (for files that come in without the ACL; it
#     counts from the service's next restart). No engine is installed for the person: Claude Code, Codex and the
#     other engines are installed once for everyone (scripts/install-claude.sh, install-codex.sh, ...).
#  3. /etc/taskdesk/people.allow (who the wrapper may run as), with --sudo also /etc/taskdesk/people.sudo and
#     /etc/sudoers.d/td-<id>.
#  4. An entry in /srv/taskdesk/data/people.json (taskdesk 0640). Creating that file turns Dreamshift into a shared
#     server. Fields (server/people.ts checks them):
#       id, name, linuxUser ("td-<id>"), admin, color?, git {name, email}, gateway {port}, accountOrder[],
#       allowAgentWake ("yes" | "notify" | "no")
#  5. The kit and the connector gateway: ~/.config/taskdesk/gateway.json {person, port}, td-<id> in
#     /etc/taskdesk/kit.people, then scripts/person-gateway.sh (links /opt/taskdesk/kit, starts
#     taskdesk-gateway@td-<id> on 127.0.0.1:<port>).
# The service reads people.json again by itself when the app asked for the person (people-request.sh); after a run
# by hand, restart it once and give them an invite link (both printed at the end). Optionally copy the person's connectors and keys from their computer
# with `taskdesk export-to <server> --user td-<id> --use-server`.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=server/lib.sh
. "$ROOT/scripts/server/lib.sh"
parse_dry "$@"
set -- "${ARGS[@]+"${ARGS[@]}"}"

usage() { sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
[ $# -ge 1 ] || usage
case "$1" in -h | --help) usage ;; esac
ID="$1"
shift
NAME="" ADMIN=false GIT_NAME="" GIT_EMAIL="" PORT="" COLOR="" ACCOUNTS="" WAKE=notify DOCKER=0 SUDO=0 GATEWAY=1
while [ $# -gt 0 ]; do
  case "$1" in
    --login) die "--login is gone: Dreamshift no longer uses Tailscale logins. People join with a code: Settings › Environments › Add." ;;
    --name) NAME="${2:?}"; shift 2 ;;
    --admin) ADMIN=true; shift ;;
    --git-name) GIT_NAME="${2:?}"; shift 2 ;;
    --git-email) GIT_EMAIL="${2:?}"; shift 2 ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --color) COLOR="${2:?}"; shift 2 ;;
    --accounts) ACCOUNTS="${2:?}"; shift 2 ;;
    --wake) WAKE="${2:?}"; shift 2 ;;
    --docker) DOCKER=1; shift ;;
    --sudo) SUDO=1; shift ;;
    --no-gateway) GATEWAY=0; shift ;;
    *) die "unknown option $1 (--help)" ;;
  esac
done
[[ $ID =~ ^[a-z][a-z0-9-]{0,29}$ ]] || die "id '$ID': lower-case letters, digits and -, starting with a letter"
U="td-$ID"
H="/home/$U"
NAME="${NAME:-$ID}"
GIT_NAME="${GIT_NAME:-$NAME}"
case "$WAKE" in yes | notify | no) ;; *) die "--wake must be yes, notify or no" ;; esac
[[ -z $PORT || $PORT =~ ^[0-9]+$ ]] || die "--port must be a number"
[[ -z $COLOR || $COLOR =~ ^#[0-9a-fA-F]{3,8}$ ]] || die "--color must be a hex colour like #3b82f6"
need_root

ETC=/etc/taskdesk
DATA=/srv/taskdesk/data
# TASKDESK_PEOPLE_FILE: tests only (server/addperson.test.ts), like TASKDESK_DROPIN_DIR.
PEOPLE="${TASKDESK_PEOPLE_FILE:-$DATA/people.json}"
ALLOW="$ETC/people.allow"
SUDO_LIST="$ETC/people.sudo"
id taskdesk >/dev/null 2>&1 || dry || die "no user taskdesk: run scripts/install-server.sh first"
have jq || die "jq is missing: run scripts/install-server.sh first"
# No person ever gets an id Dreamshift's code uses for something else (shared/people/reserved-ids.json `never`).
jq -e --arg id "$ID" '.never | index($id) == null' "$ROOT/shared/people/reserved-ids.json" >/dev/null || die "id '$ID' is reserved"

# Run a command as the person, with a clean login-like environment and their user manager's bus.
as_person() {
  local uid
  uid="$(id -u "$U")"
  sudo -u "$U" -H env -i HOME="$H" USER="$U" LOGNAME="$U" SHELL=/bin/bash LANG=C.UTF-8 \
    PATH="$H/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
    bash -c 'cd ~ && "$@"' _ "$@"
}
# Adds a subordinate id range to /etc/subuid or /etc/subgid when the user has none (useradd usually makes one).
ensure_subid() {
  local file="$1" flag="$2" next
  grep -q "^$U:" "$file" 2>/dev/null && return 0
  next="$(awk -F: 'BEGIN{m=100000} {e=$2+$3; if (e>m) m=e} END{print m}' "$file" 2>/dev/null || echo 100000)"
  run usermod "$flag" "$next-$((next + 65535))" "$U"
}
# Adds one line to a root-owned list file (0644) unless it is there.
add_line() {
  local file="$1" line="$2"
  grep -qxF "$line" "$file" 2>/dev/null && return 0
  { cat "$file" 2>/dev/null || true; echo "$line"; } | write_file "$file" 0644 root:root
}

# The service (user taskdesk) gets the new home at once, without a restart (step 2 in the header).
DROPIN_DIR=${TASKDESK_DROPIN_DIR:-/etc/systemd/system/taskdesk.service.d}
grant_service_access() {
  step "2. Service access"
  if ! id taskdesk >/dev/null 2>&1; then
    dry || die "no user taskdesk: run scripts/install-server.sh first"
  fi
  if ! have setfacl; then
    if dry; then echo "    would install acl (setfacl)"; else apt_install acl; fi
  fi
  # Named user taskdesk, rwX, on the home and as its default: what the person makes later carries it too, capped by the
  # file's own group bits (a file made 0600 stays theirs alone). The home stays 0750 for everyone else.
  run setfacl -m u:taskdesk:rwX -m d:u:taskdesk:rwX "$H"
  # The group as before: it reaches files that came in without the ACL (moved in from elsewhere), from the service's
  # next restart on.
  run usermod -aG "$U" taskdesk
  # The service's sandbox (ProtectSystem=strict) writes only where ReadWritePaths says: this person's home, in a drop-in
  # of its own for the next start (install-server.sh's multiplayer.conf lists everyone on its next run), and into the
  # running service's mount namespace now.
  if [ -d "$DROPIN_DIR" ] || dry; then
    printf '%s\n' "# Written by Taskdesk's add-person.sh: the service may write $U's home (remove-person.sh deletes it)." \
      '[Service]' "ReadWritePaths=-$H" | write_file "$DROPIN_DIR/person-$U.conf" 0644 root:root
    if changed && systemd_up; then run systemctl daemon-reload; fi
  fi
  if dry; then
    echo "    would bind $H into the running taskdesk.service (systemctl bind)"
  elif systemd_up && systemctl is-active -q taskdesk.service; then
    if systemctl bind taskdesk.service "$H" "$H" 2>/dev/null; then
      ok "taskdesk.service may write $H now (no restart)"
    else
      # An older systemd (bind came in 243) or a mount it refuses: a restart does it (working tasks resume).
      warn "could not bind $H into the running service: restarting it once"
      systemctl try-restart taskdesk.service || warn "taskdesk.service did not restart: run it by hand"
    fi
  fi
  ok "the service reaches $H (ACL for taskdesk, its writable paths)"
}

step "1. Linux user $U"
if id "$U" >/dev/null 2>&1; then
  ok "$U exists (uid $(id -u "$U"))"
else
  run useradd --create-home --home-dir "$H" --shell /bin/bash --user-group "$U"
  run passwd -l "$U" >/dev/null
  ok "$U created (no password, no SSH key)"
fi
if id "$U" >/dev/null 2>&1; then
  [ "$(getent passwd "$U" | cut -d: -f6)" = "$H" ] || die "$U has another home than $H"
  if id -nG "$U" | tr ' ' '\n' | grep -Eqx 'sudo|adm|docker'; then
    die "$U is in the sudo, adm or docker group: remove it (gpasswd -d $U <group>); use --sudo for general sudo"
  fi
fi
run chmod 0750 "$H"
if id "$U" >/dev/null 2>&1; then
  ensure_subid /etc/subuid --add-subuids
  ensure_subid /etc/subgid --add-subgids
fi
systemd_up && run loginctl enable-linger "$U"
ok "home 0750, linger on"

grant_service_access
# After the ACL: these folders inherit its default (their own modes cap it: ~/tmp stays the person's alone).
run install -d -o "$U" -g "$U" -m 0700 "$H/tmp"
run install -d -o "$U" -g "$U" -m 0750 "$H/Source" "$H/.local" "$H/.local/bin"
ok "$H/tmp, Source, .local/bin"

if [ "$DOCKER" = 1 ]; then
  step "Rootless Docker"
  [ -f /etc/apt/sources.list.d/docker.list ] || dry || die "no Docker apt repo: install-server.sh (without SKIP_DOCKER) first"
  apt_install docker-ce-rootless-extras uidmap dbus-user-session
  if dry; then
    echo "    would run dockerd-rootless-setuptool.sh install as $U"
  else
    uid="$(id -u "$U")"
    for _ in $(seq 1 30); do [ -S "/run/user/$uid/bus" ] && break; sleep 1; done
    [ -S "/run/user/$uid/bus" ] || die "no user bus for $U (/run/user/$uid/bus) after enable-linger"
    install -d -o "$U" -g "$U" -m 0700 "$H/.config" "$H/.config/docker"
    # Like the system daemon (limits.sh): published ports on 127.0.0.1, rotated logs.
    write_file "$H/.config/docker/daemon.json" 0644 "$U:$U" <<'EOF'
{
  "log-driver": "local",
  "log-opts": { "max-size": "20m", "max-file": "5" },
  "ip": "127.0.0.1",
  "features": { "buildkit": true }
}
EOF
    if ! as_person systemctl --user is-enabled -q docker 2>/dev/null; then
      as_person dockerd-rootless-setuptool.sh install 2>&1 | sed 's/^/    │ /'
    elif changed; then
      as_person systemctl --user restart docker
    fi
    for _ in $(seq 1 30); do as_person env DOCKER_HOST="unix:///run/user/$uid/docker.sock" docker info >/dev/null 2>&1 && break; sleep 1; done
    as_person env DOCKER_HOST="unix:///run/user/$uid/docker.sock" docker info >/dev/null 2>&1 || die "rootless Docker does not answer for $U"
    ok "rootless Docker (/run/user/$uid/docker.sock; the wrapper sets DOCKER_HOST)"
  fi
fi

step "3. Wrapper lists and sudo"
[ -d "$ETC" ] || run install -d -o root -g root -m 0700 "$ETC"
add_line "$ALLOW" "$U"
ok "$ALLOW has $U"
if [ "$SUDO" = 1 ]; then
  add_line "$SUDO_LIST" "$U"
  tmp="$(mktemp)"
  printf '# Written by Taskdesk'"'"'s scripts/add-person.sh --sudo: general passwordless sudo for %s.\n%s ALL=(ALL) NOPASSWD:ALL\n' "$U" "$U" >"$tmp"
  visudo -cqf "$tmp" || { rm -f "$tmp"; die "sudoers file for $U does not pass visudo"; }
  install_copy "$tmp" "/etc/sudoers.d/$U" 0440 root:root
  rm -f "$tmp"
  dry || visudo -cq || { rm -f "/etc/sudoers.d/$U"; die "sudoers check failed: removed /etc/sudoers.d/$U again"; }
  warn "$U has general sudo; its task units run without the sandbox"
else
  [ -e "/etc/sudoers.d/$U" ] && warn "/etc/sudoers.d/$U exists (from an earlier --sudo): left as it is"
  ok "no sudo for $U"
fi

step "4. people.json"
cur='{"people":[]}'
if [ -f "$PEOPLE" ]; then cur="$(cat "$PEOPLE")"; fi
printf '%s' "$cur" | jq -e '.people | type == "array"' >/dev/null 2>&1 || die "$PEOPLE is not {\"people\": [...]}: fix it first"
if printf '%s' "$cur" | jq -e --arg id "$ID" '.people[] | select(.id == $id)' >/dev/null; then
  PORT="$(printf '%s' "$cur" | jq -r --arg id "$ID" '.people[] | select(.id == $id) | .gateway.port')"
  ok "$ID is in $PEOPLE already (gateway port $PORT): edit the file by hand to change the entry"
else
  GIT_EMAIL="${GIT_EMAIL:-$ID@taskdesk.invalid}"
  if [ "$(printf '%s' "$cur" | jq '.people | length')" = 0 ] && [ "$ADMIN" != true ]; then
    ADMIN=true
    info "the first person is an admin"
  fi
  if [ -z "$PORT" ]; then
    PORT=7391
    used="$(printf '%s' "$cur" | jq -r '.people[].gateway.port')"
    while grep -qx "$PORT" <<<"$used" || { have ss && [ -n "$(ss -Hltn "sport = :$PORT" 2>/dev/null)" ]; }; do PORT=$((PORT + 1)); done
  fi
  accounts_json="$(tr ', ' '\n\n' <<<"$ACCOUNTS" | sed '/^$/d' | jq -R . | jq -s .)"
  # shellcheck disable=SC2016  # jq program
  entry="$(jq -n --arg id "$ID" --arg name "$NAME" --arg user "$U" --argjson admin "$ADMIN" \
    --arg color "$COLOR" --arg gn "$GIT_NAME" --arg ge "$GIT_EMAIL" --argjson port "$PORT" --arg wake "$WAKE" \
    --argjson accounts "$accounts_json" \
    '{id: $id, name: $name, linuxUser: $user, admin: $admin}
       + (if $color == "" then {} else {color: $color} end)
       + {git: {name: $gn, email: $ge}, gateway: {port: $port}, accountOrder: $accounts, allowAgentWake: $wake}')"
  # Added to the file as it is now, not to the copy read above: the service writes people.json too (a role change, a
  # rename, a removal), and one that came in between must stay.
  now='{"people":[]}'
  if [ -f "$PEOPLE" ]; then now="$(cat "$PEOPLE")"; fi
  # shellcheck disable=SC2016  # jq program
  new="$(printf '%s' "$now" | jq -e --indent 2 --arg id "$ID" --argjson p "$entry" 'if (.people | type) != "array" then error("bad") elif any(.people[]; .id == $id) then . else .people += [$p] end')" ||
    die "$PEOPLE changed into something that is not {\"people\": [...]}: fix it first"
  printf '%s\n' "$new" | write_file "$PEOPLE" 0640 taskdesk:taskdesk
  ok "$ID added to $PEOPLE (admin: $ADMIN, gateway port $PORT)"
fi

step "5. Kit and connector gateway"
GW="$H/.config/taskdesk/gateway.json"
if [ -f "$GW" ]; then
  ok "$GW exists"
else
  run install -d -o "$U" -g "$U" -m 0700 "$H/.config" "$H/.config/taskdesk"
  jq -n --arg p "$ID" --argjson port "$PORT" '{person: $p, port: $port}' | write_file "$GW" 0600 "$U:$U"
  ok "$GW (person $ID, port $PORT)"
fi
add_line "$ETC/kit.people" "$U"
if [ "$GATEWAY" = 0 ]; then
  ok "gateway files ready (started separately)"
elif dry; then
  echo "    would run scripts/person-gateway.sh $U"
elif [ -x /opt/taskdesk/kit/bin/taskdesk ] && systemd_up; then
  "$ROOT/scripts/person-gateway.sh" "$U" | sed 's/^/  /' || warn "kit for $U: see above"
else
  warn "no kit in /opt/taskdesk/kit yet: install-server.sh adopts $U on its next run"
fi

step "Next"
cat <<NEXT
  1. Added from the app: nothing to do. By hand: let the service read people.json (restarts Dreamshift; working tasks
     resume):  sudo systemctl restart taskdesk
     (with scripts/server/limits.sh in use, run it again: it caps the new user's slice)
  2. Added from the app: the app shows their invite link. By hand: an invite link for their first device (one device,
     30 minutes; the desktop app's start page):  sudo taskdesk-join $ID
     (or make it in Settings › Environments › Add on a device that is in already)
  3. Optional, their connectors and keys from their computer:  taskdesk export-to <this machine> --user $U --use-server
  4. Optional, GitHub for their agents:  sudo -u $U -H gh auth login
NEXT
