#!/usr/bin/env bash
# Removes one person from a shared Dreamshift server (multiplayer): the other half of add-person.sh. Run as root:
#
#   sudo ./scripts/remove-person.sh <id> [--dry-run]
#
# An admin does the same in the app (Settings › Team › Remove from server): the service takes the person out of
# people.json, stops their tasks, deletes their phone token and network devices, and leaves the rest as a request that
# scripts/server/people-request.sh hands to this script (server/removeperson.ts).
#
# What it does (each part skipped when already done; safe to run again):
#  1. Takes <id> out of /srv/taskdesk/data/people.json (when it is still there: a run by hand). No login, phone or
#     device signs in as them any more once the service reads the file again (step 7).
#  2. Stops and disables their connector gateway, taskdesk-gateway@td-<id>.
#  3. Takes td-<id> off /etc/taskdesk/people.allow (the wrapper runs no task as them any more), kit.people and
#     people.sudo, deletes /etc/sudoers.d/td-<id> when Dreamshift wrote it (add-person.sh --sudo) and the service's
#     drop-in for their home (taskdesk.service.d/person-td-<id>.conf, add-person.sh; from the service's next start).
#  4. Ends everything that still runs as td-<id> (task units, terminals, rootless Docker) and turns linger off.
#  5. Locks the Linux user (no password).
#  6. On a Dreamshift network server: takes their devices off the network and deletes their Headscale user.
#  7. Only when step 1 changed people.json: restarts the service so it reads the file (working tasks resume).
# What stays: /home/td-<id> with everything in it and the locked Linux user td-<id>, so nothing of theirs is lost, and
# their tasks and chats in Dreamshift (admins can still open them). Delete the home when nobody needs it any more:
#   sudo userdel -r td-<id>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=server/lib.sh
. "$ROOT/scripts/server/lib.sh"
parse_dry "$@"
set -- "${ARGS[@]+"${ARGS[@]}"}"

usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
[ $# -eq 1 ] || usage
case "$1" in -h | --help) usage ;; esac
ID="$1"
[[ $ID =~ ^[a-z][a-z0-9-]{0,29}$ ]] || die "id '$ID': lower-case letters, digits and -, starting with a letter"
U="td-$ID"
need_root

ETC=/etc/taskdesk
DATA=/srv/taskdesk/data
PEOPLE="$DATA/people.json"
HS_CONFIG=/etc/headscale/config.yaml

# drop_line FILE LINE: takes one line out of a root-owned list file (0644) when it is there.
drop_line() {
  local file="$1" line="$2"
  [ -f "$file" ] && grep -qxF "$line" "$file" || return 0
  { grep -vxF "$line" "$file" || true; } | write_file "$file" 0644 root:root
}

step "1. people.json"
WAS_IN=0
if [ -f "$PEOPLE" ] && jq -e --arg id "$ID" '.people | type == "array" and any(.[]; .id == $id)' "$PEOPLE" >/dev/null 2>&1; then
  jq --indent 2 --arg id "$ID" '.people |= map(select(.id != $id))' "$PEOPLE" | write_file "$PEOPLE" 0640 taskdesk:taskdesk
  WAS_IN=1
  ok "$ID taken out of $PEOPLE"
else
  ok "$ID is not in $PEOPLE"
fi

step "2. Connector gateway"
GW="taskdesk-gateway@$U.service"
if systemd_up; then
  if systemctl is-enabled -q "$GW" 2>/dev/null || systemctl is-active -q "$GW" 2>/dev/null; then
    run systemctl disable --now "$GW" >/dev/null 2>&1 || warn "could not stop $GW: systemctl status $GW"
    ok "$GW stopped and disabled"
  else
    ok "$GW does not run"
  fi
  # Its port (deploy/taskdesk-gateway@.socket): let go, and free for the next person.
  if [ -d "/etc/systemd/system/taskdesk-gateway@$U.socket.d" ]; then
    run systemctl disable --now "taskdesk-gateway@$U.socket" >/dev/null 2>&1 || true
    run rm -rf "/etc/systemd/system/taskdesk-gateway@$U.socket.d"
    run systemctl daemon-reload
    ok "taskdesk-gateway@$U.socket stopped and removed"
  fi
else
  info "no systemd here: $GW skipped"
fi

step "3. Wrapper lists and sudo"
drop_line "$ETC/people.allow" "$U"
drop_line "$ETC/kit.people" "$U"
drop_line "$ETC/people.sudo" "$U"
if [ -f "/etc/sudoers.d/$U" ]; then
  if head -n 1 "/etc/sudoers.d/$U" | grep -q "^# Written by Taskdesk"; then
    run rm -f "/etc/sudoers.d/$U"
    ok "/etc/sudoers.d/$U deleted"
  else
    warn "/etc/sudoers.d/$U was not written by Dreamshift: left as it is"
  fi
fi
PERSON_DROPIN="${TASKDESK_DROPIN_DIR:-/etc/systemd/system/taskdesk.service.d}/person-$U.conf"
if [ -f "$PERSON_DROPIN" ] && head -n 1 "$PERSON_DROPIN" | grep -q "^# Written by Taskdesk"; then
  run rm -f "$PERSON_DROPIN"
  systemd_up && run systemctl daemon-reload
  ok "$PERSON_DROPIN deleted"
fi
ok "$U is off people.allow, kit.people and people.sudo"

step "4. What still runs as $U"
if id "$U" >/dev/null 2>&1; then
  systemd_up && { run loginctl disable-linger "$U" 2>/dev/null || true; }
  # By the exact user, never by a name pattern: TERM first, then KILL what is left after a few seconds.
  if pgrep -u "$U" >/dev/null 2>&1; then
    run pkill -TERM -u "$U" || true
    if ! dry; then
      for _ in 1 2 3 4 5; do pgrep -u "$U" >/dev/null 2>&1 || break; sleep 1; done
      pkill -KILL -u "$U" 2>/dev/null || true
    fi
    ok "processes of $U ended"
  else
    ok "nothing runs as $U"
  fi
else
  ok "no Linux user $U"
fi

step "5. Lock $U"
if id "$U" >/dev/null 2>&1; then
  run usermod --lock "$U"
  ok "$U locked (home /home/$U kept; the app gives a new person of the same name another id, so it never gets these files)"
fi

step "6. Dreamshift network"
if [ -f "$HS_CONFIG" ] && have headscale; then
  hs() { headscale -c "$HS_CONFIG" "$@"; }
  LOGIN="$ID@taskdesk.invalid"
  NODES="$(hs nodes list -o json 2>/dev/null | jq -r --arg u "$LOGIN" '.[]? | select(.user.name == $u) | .id' 2>/dev/null || true)"
  for n in $NODES; do
    [[ $n =~ ^[0-9]+$ ]] || continue
    run hs nodes delete --identifier "$n" --force >/dev/null 2>&1 || warn "could not delete device $n"
  done
  HS_UID="$(hs users list -o json 2>/dev/null | jq -r --arg u "$LOGIN" '.[]? | select(.name == $u) | .id' 2>/dev/null | head -n 1 || true)"
  if [[ $HS_UID =~ ^[0-9]+$ ]]; then run hs users destroy --identifier "$HS_UID" --force >/dev/null 2>&1 || warn "could not delete the Headscale user $LOGIN"; fi
  ok "no device of $ID on the Dreamshift network"
else
  ok "no Dreamshift network here"
fi

step "7. Service"
if [ "$WAS_IN" = 1 ] && systemd_up && systemctl is-active -q taskdesk 2>/dev/null; then
  run systemctl restart taskdesk
  ok "taskdesk restarted (it reads people.json at start; working tasks resume)"
else
  ok "nothing to restart"
fi

step "Kept"
cat <<KEPT
  /home/$U and the locked Linux user $U, and $ID's tasks and chats in Dreamshift. When nobody needs the files any more:
    sudo userdel -r $U
KEPT
