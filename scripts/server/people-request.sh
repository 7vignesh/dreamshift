#!/usr/bin/env bash
# Adds the person an admin asked for in the app (Settings › Team, POST /api/people-admin), or finishes removing one
# (`kind: "remove"`, DELETE /api/people-admin/<id>: scripts/remove-person.sh, see server/removeperson.ts), run as root by
# deploy/taskdesk-people.service when the service leaves <data>/people/request.json (server/addperson.ts has the
# other half). The file comes from the unprivileged service, so nothing in it is trusted: it is read without following
# a link, deleted at once, and every field is checked here again with the rules of scripts/add-person.sh.
#
#   people-request.sh [DATA]        # DATA: the service's data folder (default /srv/taskdesk/data)
#
# What it does, in a few seconds and without restarting the service: scripts/add-person.sh --no-gateway (Linux user,
# the service's access to the home by ACL and `systemctl bind`, people.json; no engine: those are installed once for
# everyone), then scripts/person-gateway.sh (the person's connector gateway), then
# scripts/server/mesh.sh --join (the person's first invite link, valid 30 minutes). Never install-server.sh: the
# service reads people.json again itself once the status says done (server/addperson.ts syncAddStatus).
# The result for the app: /var/lib/taskdesk-people/status.json {kind: add|remove, rid, state: running|done|failed,
# step?: account|gateway|invite (while running), id, name, code?, message?, at} and the run's output in last.log next
# to it.
#
# For tests only (TASKDESK_PEOPLE_TEST=1: not root, other places): TASKDESK_PEOPLE_STATE, TASKDESK_PEOPLE_JSON,
# TASKDESK_PEOPLE_ADD, TASKDESK_PEOPLE_GATEWAY, TASKDESK_PEOPLE_MESH, TASKDESK_PEOPLE_ENV, TASKDESK_PEOPLE_REMOVE,
# TASKDESK_PEOPLE_ALLOW, TASKDESK_PEOPLE_HOME, TASKDESK_PEOPLE_ACCOUNTS.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$HERE/lib.sh"
TEST="${TASKDESK_PEOPLE_TEST:-}"
[ "$TEST" = 1 ] || need_root

DATA="${1:-/srv/taskdesk/data}"
STATE="${TASKDESK_PEOPLE_STATE:-/var/lib/taskdesk-people}"
PEOPLE="${TASKDESK_PEOPLE_JSON:-$DATA/people.json}"
ADD="${TASKDESK_PEOPLE_ADD:-$ROOT/scripts/add-person.sh}"
GATEWAY="${TASKDESK_PEOPLE_GATEWAY:-$ROOT/scripts/person-gateway.sh}"
MESH="${TASKDESK_PEOPLE_MESH:-$ROOT/scripts/server/mesh.sh}"
ENV_FILE="${TASKDESK_PEOPLE_ENV:-/etc/taskdesk/env}"
REMOVE="${TASKDESK_PEOPLE_REMOVE:-$ROOT/scripts/remove-person.sh}"
ALLOW="${TASKDESK_PEOPLE_ALLOW:-/etc/taskdesk/people.allow}"
HOMES="${TASKDESK_PEOPLE_HOME:-/home}"
ACCOUNTS="${TASKDESK_PEOPLE_ACCOUNTS:-/var/lib/taskdesk-accounts}"
REQ="$DATA/people/request.json"
STATUS="$STATE/status.json"
LOG="$STATE/last.log"
RESERVED_IDS="$ROOT/shared/people/reserved-ids.json"

# The service owns $DATA/people: never through a link (a link in its place could point root anywhere).
{ [ ! -L "$DATA" ] && [ -d "$DATA/people" ] && [ ! -L "$DATA/people" ]; } || die "$DATA/people is missing or a link: refused"
# The status holds an invite link: only root and the service's group may read it (never the people's own Linux users).
if [ -n "$TEST" ]; then GRP=""; else GRP="taskdesk"; fi
install -d -m 0750 ${GRP:+-o root -g "$GRP"} "$STATE"
exec 9>"$STATE/lock"
flock -w 3600 9 || die "another run did not end within an hour"
# The wait above can be long: look at the folder again now, and work inside the real one (a swapped-in link ends here).
[ ! -L "$DATA/people" ] && cd -P -- "$DATA/people" 2>/dev/null && [ "$(pwd -P)" = "$(cd -P -- "$DATA" && pwd -P)/people" ] || die "$DATA/people changed while waiting: refused"
REQ="$PWD/request.json"

[ -f "$REQ" ] && [ ! -L "$REQ" ] || { rm -f -- "$REQ"; exit 0; }
# One small file, read without following a link and without blocking on a fifo; then it is gone.
TEXT="$(dd if="$REQ" iflag=nofollow,nonblock bs=4096 count=1 status=none 2>/dev/null)" || TEXT=""
rm -f -- "$REQ"
[ -n "$TEXT" ] || exit 0
# This run's log only: a refused request must not show the lines of the run before.
: >"$LOG"
chmod 0640 "$LOG"

now_ms() { echo $(($(date +%s) * 1000)); }
# status STATE ID NAME MESSAGE [CODE]: the file for the app, written whole and moved into place.
# STEP: how far a running add got (account, gateway, invite), for the app's step line.
RID=""
KIND=add
STEP=""
status() {
  local tmp step=""
  tmp="$(mktemp "$STATE/status.XXXXXX")"
  [ "$1" = running ] && step="$STEP"
  jq -n --arg kind "$KIND" --arg rid "$RID" --arg state "$1" --arg id "$2" --arg name "$3" --arg message "$4" --arg code "${5:-}" --arg step "$step" --argjson at "$(now_ms)" \
    '{kind: $kind, rid: $rid, state: $state, id: $id, name: $name, at: $at}
     + (if $step == "" then {} else {step: $step} end)
     + (if $message == "" then {} else {message: $message} end)
     + (if $code == "" then {} else {code: $code} end)' >"$tmp"
  chmod 0640 "$tmp"
  [ -z "$GRP" ] || chgrp "$GRP" "$tmp"
  mv -f "$tmp" "$STATUS"
}
ID="" NAME=""
fail() {
  local tail=""
  [ -f "$LOG" ] && tail="$(tail -n 12 "$LOG" | sed 's/\x1b\[[0-9;]*m//g')"
  status failed "$ID" "$NAME" "$1${tail:+
$tail}"
  die "$1"
}

# Every field again, with add-person.sh's own rules; an odd request is refused, never repaired.
field() { printf '%s' "$TEXT" | jq -er "$1" 2>/dev/null; }
RID="$(field '.rid | select(type == "string" and test("^[0-9a-f]{8,32}$"))')" || { RID=""; fail "the request has no valid id"; }
KIND="$(field '(.kind // "add") | select(. == "add" or . == "remove")')" || { KIND=add; fail "the request has no valid kind"; }
ID="$(field '.id | select(type == "string" and test("^[a-z][a-z0-9-]{0,29}$"))')" || fail "the request has no valid person id"
NAME="$(field '.name | select(type == "string" and length >= 1 and length <= 40 and (test("[[:cntrl:]]") | not) and (test("^[\\s-]") | not))')" || fail "the request has no valid name"

if [ "$KIND" = remove ]; then
  # Removing: the service took the person out of people.json first (server/removeperson.ts), so root never ends the
  # access of someone still on the server; and the user must be one of Dreamshift's people (on the wrapper's list), so
  # a request can never touch another account of this machine.
  status running "$ID" "$NAME" "Removing $NAME"
  if [ -f "$PEOPLE" ]; then
    jq -e '.people | type == "array"' "$PEOPLE" >/dev/null 2>&1 || fail "$PEOPLE is not {\"people\": [...]}"
    jq -e --arg id "$ID" 'any(.people[]; .id == $id)' "$PEOPLE" >/dev/null && fail "$ID is still in people.json: the app takes them out first"
  fi
  grep -qxF "td-$ID" "$ALLOW" 2>/dev/null || fail "td-$ID is not one of the people of this server ($ALLOW)"
  echo "== remove-person.sh $ID" >>"$LOG"
  "$REMOVE" "$ID" >>"$LOG" 2>&1 || fail "remove-person.sh failed"
  status "done" "$ID" "$NAME" ""
  ok "$NAME removed ($ID)"
  exit 0
fi
# Ids the app never gives a new person (shared/people/reserved-ids.json, also server/addperson.ts); not for a removal,
# since the first person has one and the allow-list check limits a removal to this server's people.
jq -e --arg id "$ID" '.never + .app | index($id) == null' "$RESERVED_IDS" >/dev/null || fail "the id $ID is reserved"
LOGIN="$(field '.login | select(type == "string" and length <= 200 and test("^[^\\s,[:cntrl:]-][^\\s,[:cntrl:]]*@[^\\s,[:cntrl:]]+$"))')" || fail "the request has no valid login"
ADMIN="$(field '.admin | select(type == "boolean") | tostring')" || fail "the request has no valid admin flag"
REQ_MESH="$(field '.mesh | select(type == "boolean") | tostring')" || fail "the request has no valid network flag"
STEP=account
status running "$ID" "$NAME" "Adding $NAME"

# The server's own network decides how the person signs in: the request only says what the app saw.
SERVER_MESH=false
grep -q '^TASKDESK_MESH_CONTROL=' "$ENV_FILE" 2>/dev/null && SERVER_MESH=true
[ "$REQ_MESH" = "$SERVER_MESH" ] || fail "the server's network changed since the request was made: ask again"
# People reach the server only over the Dreamshift network (TAS-298): without it nobody can be added.
[ "$SERVER_MESH" = true ] || fail "set up the Dreamshift network on this server first: people join it with a code"
[ "$LOGIN" = "$ID@taskdesk.invalid" ] || fail "on the Dreamshift network the login is $ID@taskdesk.invalid"

if [ -f "$PEOPLE" ]; then
  jq -e '.people | type == "array"' "$PEOPLE" >/dev/null 2>&1 || fail "$PEOPLE is not {\"people\": [...]}"
  if jq -e --arg id "$ID" '.people[] | select(.id == $id)' "$PEOPLE" >/dev/null; then
    fail "$ID is in people.json already"
  fi
fi
# A person removed earlier keeps their home as an archive (remove-person.sh): a new person never gets it, nor what
# stays of theirs when the home is gone (userdel -r): their data folder and their accounts (server/addperson.ts removedIds).
if { [ -z "$TEST" ] && id "td-$ID" >/dev/null 2>&1; } || [ -e "$HOMES/td-$ID" ] || [ -e "$DATA/people/$ID" ] || [ -e "$ACCOUNTS/td-$ID" ]; then fail "td-$ID is left from a person removed earlier: the new person needs another id"; fi

ARGS=("$ID" --name "$NAME" --no-gateway)
[ "$ADMIN" = true ] && ARGS+=(--admin)

# The account: the Linux user, the service's access to the home (an ACL and a bind into the running service: no
# restart), the wrapper's list and people.json.
echo "== add-person.sh ${ARGS[*]}" >>"$LOG"
"$ADD" "${ARGS[@]}" >>"$LOG" 2>&1 || fail "add-person.sh failed"

# The connector gateway: the person works without it (no connectors yet), so a gateway that does not come up is a note
# in the log, not a failed add (doctor-server.sh and the next install-server.sh run show and retry it).
STEP=gateway
status running "$ID" "$NAME" "Adding $NAME"
echo "== person-gateway.sh td-$ID" >>"$LOG"
"$GATEWAY" "td-$ID" >>"$LOG" 2>&1 || echo "(the gateway of td-$ID did not start: see above)" >>"$LOG"

STEP=invite
status running "$ID" "$NAME" "Adding $NAME"
echo "== mesh.sh --join $ID --raw" >>"$LOG"
CODE="$("$MESH" --join "$ID" --raw 2>>"$LOG" | tail -n 1)" || fail "could not make the invite link"
case "$CODE" in taskdesk://join\?*) ;; *) fail "mesh.sh made no invite link" ;; esac
status "done" "$ID" "$NAME" "" "$CODE"
ok "$NAME added ($ID)"
