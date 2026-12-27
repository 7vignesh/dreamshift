#!/usr/bin/env bash
# Updates Dreamshift on this Mac, the way update-server.sh does on a server: the service runs its own copy of the repo
# (~/.taskdesk/app, a clone on the trunk), never a checkout you work in. This script brings that copy to the newest
# trunk of origin and runs its install.sh (the UI is rebuilt; the service restarts only when server code changed,
# working tasks resume; the app is rebuilt only when electron/ changed).
#
#   ./scripts/update-mac.sh          from any Dreamshift checkout (the first run creates ~/.taskdesk/app and moves the
#                                     service, the app, the skill and the kit links there)
#   ~/.taskdesk/app/scripts/update-mac.sh --now
#                                     update at once in a launchd job of its own (from an agent, Dreamshift's terminal,
#                                     the app's Dreamshift › Update Now): the service restart cannot end it halfway
#   ~/.taskdesk/app/scripts/update-mac.sh --auto
#                                     what the launchd job dev.taskdesk.update runs every 5 minutes: quiet; a merge is
#                                     live within minutes (the open app shows "New version ready" top right and loads
#                                     it). An update that restarts the service waits up to 10 min for a moment without
#                                     a running agent session, then restarts anyway (the sessions resume)
#
# Only merged code runs: the copy follows its update channel (scripts/update-channel.sh: stable = the newest release tag,
# beta = the newest beta or release tag, edge = origin's trunk; the channel is in ~/.taskdesk/update-channel, which
# Settings › Maintenance › Update settings writes, or TASKDESK_UPDATE_CHANNEL), refuses local changes and never goes back to an
# older commit.
# FORCE=1 installs again also when nothing changed. TASKDESK_APP_DIR moves the copy. To run a checkout of your own
# instead (developing Dreamshift itself): TASKDESK_INSTALL_HERE=1 ./scripts/install.sh in that checkout.
set -euo pipefail
# The header comment above is the usage text: --help prints it, and anything
# else unknown is refused here, before any git, install or root step runs.
usage() { sed -n '2,/^[^#]/p' "$0" | sed -e '$d' -e 's/^# \?//'; }
case "${1:-}" in
  '' | --auto | --now) ;;
  -h | --help) usage; exit 0 ;;
  *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
esac
HERE="$(cd "$(dirname "$0")/.." && pwd)"
# TASKDESK_* also as DREAMSHIFT_* (the product is being renamed; scripts/envalias.sh says which value wins).
if [ -f "$HERE/scripts/envalias.sh" ]; then . "$HERE/scripts/envalias.sh"; dreamshift_env_mirror; fi
APP_DIR="${TASKDESK_APP_DIR:-$HOME/.taskdesk/app}"
LABEL="dev.taskdesk.service"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
AUTO=0
[ "${1:-}" = --auto ] && AUTO=1
# Update Now's progress for the open app (web/updateprogress.ts via electron/main.cjs): one JSON object per step in
# this file. Only a run the person started (--now) writes it; the quiet runs of the job leave it alone.
PROGRESS_FILE="$HOME/.taskdesk/update-progress.json"
progress() {  # progress <phase> [percent] [message]
  [ -n "${TASKDESK_PROGRESS_FILE:-}" ] || return 0
  local msg="${3:-}"
  msg="${msg//\\/}"
  msg="${msg//\"/}"
  printf '{"phase":"%s","percent":%s,"message":"%s","at":%s}\n' "$1" "${2:-null}" "$msg" "$(date +%s)" >"$TASKDESK_PROGRESS_FILE.tmp" 2>/dev/null \
    && mv -f "$TASKDESK_PROGRESS_FILE.tmp" "$TASKDESK_PROGRESS_FILE" 2>/dev/null || true
}
if [ "${1:-}" = --now ]; then
  TASKDESK_PROGRESS_FILE="$PROGRESS_FILE" progress starting
  # Update at once, in a one-shot launchd job of its own: run from inside the service (an agent, Dreamshift's terminal)
  # or the app (Dreamshift › Update Now), the service's restart or the app's swap would end this script halfway.
  NOW_LABEL="dev.taskdesk.update-now"
  launchctl remove "$NOW_LABEL" 2>/dev/null || true
  launchctl submit -l "$NOW_LABEL" -o "$HOME/.taskdesk/update.log" -e "$HOME/.taskdesk/update.log" -- /usr/bin/env -u XPC_SERVICE_NAME -u TASKDESK_TASK \
    "PATH=$PATH" "TASKDESK_PROGRESS_FILE=$PROGRESS_FILE" /bin/bash -c '"$0"; launchctl remove '"$NOW_LABEL" "$APP_DIR/scripts/update-mac.sh"
  # Some Macs do not start a submitted job by themselves (electron/launchd.cjs): start it; without -k a job that
  # already runs is left alone.
  launchctl kickstart "gui/$(id -u)/$NOW_LABEL" 2>/dev/null || true
  echo "Updating in the background (log ~/.taskdesk/update.log); the open app shows \"New version ready\"."
  exit 0
fi
say() { echo "$(date '+%F %T') $*"; }
export TASKDESK_PROGRESS_FILE="${TASKDESK_PROGRESS_FILE:-}"
# A run that stops with an error tells the open app, with the last line of its reason.
LAST_ERR=""
on_exit() {
  local rc=$?
  release_lock
  [ "$rc" = 0 ] && return
  # install.sh's own fail() already said why.
  grep -q '"phase":"failed"' "${TASKDESK_PROGRESS_FILE:-/nonexistent}" 2>/dev/null && return
  progress failed null "${LAST_ERR:-The update stopped (exit $rc). The log: ~/.taskdesk/update.log}"
}
trap on_exit EXIT
fail_say() { LAST_ERR="$*"; say "$@" >&2; }
# One update at a time: two runs (the 5-minute job and Update Now, or two quick merges) would check out under each other
# and build the app in the same ~/.taskdesk/app-build, which leaves a broken Taskdesk.app behind. A lock directory with
# the owner's pid (macOS has no flock); a lock whose pid is gone is taken over. The job's quiet run leaves it to the run
# that holds it (the next run in 5 minutes picks up what is still new); a run started by hand waits for it.
LOCK_DIR="$HOME/.taskdesk/update.lock"
LOCK_WAIT="${TASKDESK_UPDATE_LOCK_WAIT:-1800}"
LOCKED=0
release_lock() {
  [ "$LOCKED" = 1 ] && [ "$(cat "$LOCK_DIR/pid" 2>/dev/null)" = "$$" ] && rm -rf "$LOCK_DIR"
  LOCKED=0
}
take_lock() {
  local waited=0 pid
  mkdir -p "$(dirname "$LOCK_DIR")"
  until mkdir "$LOCK_DIR" 2>/dev/null; do
    pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    # Gone, or never written (a run that stopped between mkdir and writing its pid; give a live one a moment).
    if { [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; } || { [ -z "$pid" ] && [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +1 2>/dev/null)" ]; }; then
      rm -rf "$LOCK_DIR"
      continue
    fi
    if [ "$AUTO" = 1 ]; then exit 0; fi
    [ "$waited" = 0 ] && say "another update is running (pid ${pid:-?}): waiting for it"
    if [ "$waited" -ge "$LOCK_WAIT" ]; then
      fail_say "another update (pid ${pid:-?}) is still running after $(( LOCK_WAIT / 60 )) min. If none runs: rm -rf $LOCK_DIR"
      exit 1
    fi
    sleep 2
    waited=$(( waited + 2 ))
  done
  printf '%s\n' "$$" > "$LOCK_DIR/pid"
  LOCKED=1
}
take_lock
# shellcheck source=scripts/update-channel.sh
. "$HERE/scripts/update-channel.sh"
CHANNEL_FILE="$HOME/.taskdesk/update-channel"
[ "$(uname)" = Darwin ] || { echo "update-mac.sh is for macOS. On a server: sudo ./scripts/update-server.sh" >&2; exit 2; }

FIRST=0
EXISTING=0
[ -d "$APP_DIR/.git" ] && EXISTING=1
if [ ! -d "$APP_DIR/.git" ]; then
  [ "$AUTO" = 1 ] && { say "no copy in $APP_DIR yet: run scripts/update-mac.sh once by hand"; exit 0; }
  URL="${UPDATE_FROM:-$(git -C "$HERE" remote get-url origin 2>/dev/null || echo https://github.com/dreamshiftdev/dreamshift.git)}"
  echo "Creating Dreamshift's own copy in $APP_DIR (from $URL)"
  mkdir -p "$(dirname "$APP_DIR")"
  git clone --quiet "$URL" "$APP_DIR"
  FIRST=1
fi
g() { git -C "$APP_DIR" "$@"; }
# The repository moved from github.com/linedesk/taskdesk (before that linedesk/taskdesk-oss) to github.com/taskdeskdev/taskdesk (07.12.2026),
# then to github.com/dreamshiftdev/dreamshift (18.12.2026, the rename to Dreamshift). GitHub forwards
# the old address; this points the copy at the new one. Remove after 2027-06-30.
case "$(g remote get-url origin 2>/dev/null)" in
  https://github.com/linedesk/taskdesk | https://github.com/linedesk/taskdesk.git | https://github.com/linedesk/taskdesk-oss | https://github.com/linedesk/taskdesk-oss.git | https://github.com/taskdeskdev/taskdesk | https://github.com/taskdeskdev/taskdesk.git) g remote set-url origin https://github.com/dreamshiftdev/dreamshift.git ;;
  git@github.com:linedesk/taskdesk.git | git@github.com:linedesk/taskdesk-oss.git | git@github.com:taskdeskdev/taskdesk.git) g remote set-url origin git@github.com:dreamshiftdev/dreamshift.git ;;
esac

if [ -n "$(g status --porcelain --untracked-files=no)" ]; then
  fail_say "$APP_DIR has local changes. It only runs merged code: work in your own checkout, then git -C \"$APP_DIR\" checkout -- . and run this again."
  exit 3
fi
CHANNEL="$(td_update_channel "$CHANNEL_FILE" "$EXISTING" "$APP_DIR")" || exit 2
# The download: git's own progress ("Receiving objects: 45% …") goes to the open app as the download's percent.
fetch() {
  if [ -z "$TASKDESK_PROGRESS_FILE" ]; then GIT_TERMINAL_PROMPT=0 g fetch --quiet --tags origin; return; fi
  progress downloading 0
  local last=""
  GIT_TERMINAL_PROMPT=0 g fetch --progress --tags origin 2>&1 | tr '\r' '\n' | while IFS= read -r l; do
    case "$l" in
      *"Receiving objects:"*%*)
        p="${l#*Receiving objects:}"; p="${p%%%*}"; p="${p// /}"
        case "$p" in '' | *[!0-9]*) ;; *) [ "$p" = "$last" ] || progress downloading "$p"; last="$p" ;; esac ;;
      *fatal:* | *error:*) echo "$l" >&2 ;;
    esac
  done
  return "${PIPESTATUS[0]}"
}
if ! fetch; then
  fail_say "Could not fetch from origin ($(g remote get-url origin)). Check your GitHub login (gh auth status)."
  exit 1
fi
progress downloading 100
TRUNK="$(g symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"
TRUNK="${TRUNK:-master}"
TRUNK_HEAD="$(g rev-parse "origin/$TRUNK")"
BEFORE="$(g rev-parse HEAD)"
# The commit to install: the trunk (edge), or the newest release tag (stable; beta: also beta tags); a fresh clone
# without any such tag takes the trunk.
STATUS=0
TARGET="$(td_update_target g "$CHANNEL" "$([ "$FIRST" = 1 ] || echo "$BEFORE")" "$TRUNK_HEAD")" || STATUS=$?
case "$STATUS" in
  0) ;;
  4) if [ "$FIRST" = 1 ]; then
       echo "No release (vX.Y.Z tag) yet: installing the trunk for now; the next release is installed when it is newer."
       TARGET="$TRUNK_HEAD trunk"
     else
       TARGET="$BEFORE the running commit (channel $CHANNEL: no release yet)"
     fi ;;
  *) exit 3 ;;
esac
NEW="${TARGET%% *}"
WHAT="${TARGET#* }"
[ "$WHAT" = trunk ] && WHAT="origin/$TRUNK"
SERVES_HERE=0
grep -qF "<string>$APP_DIR/server/index.ts</string>" "$PLIST" 2>/dev/null && SERVES_HERE=1
# The first-wait timestamp of an update deferred for a running agent session (below). Every path that installs or
# leaves nothing pending clears it: a stale timestamp would make the next update's wait read as already over.
WAIT_FILE="$HOME/.taskdesk/update-waiting"
# An install that stopped halfway leaves the copy on the new commit while the old one still runs. This file is there
# from before an install until it is done and holds the commit that was live; when it is tried again:
# td_update_retry_due (update-channel.sh, the same rule as update-server.sh).
UNFINISHED_FILE="$HOME/.taskdesk/update-unfinished"
LIVE="$BEFORE"
RETRY=0
if [ -f "$UNFINISHED_FILE" ]; then
  LIVE="$(cat "$UNFINISHED_FILE")"
  BY_HAND=0
  if [ "$AUTO" = 0 ]; then BY_HAND=1; fi
  if td_update_retry_due "$UNFINISHED_FILE" "$BY_HAND"; then RETRY=1; fi
fi

if [ "$BEFORE" = "$NEW" ] && [ "$SERVES_HERE" = 1 ] && [ "$FIRST" = 0 ] && [ "${FORCE:-0}" != 1 ] && [ "$RETRY" = 0 ]; then
  [ "$AUTO" = 1 ] || echo "Already up to date ($(g rev-parse --short HEAD), channel $CHANNEL). FORCE=1 installs again anyway."
  # Cua Driver's own updates do not wait for one of Dreamshift (at most once a day, scripts/cua-maintain.sh).
  [ -x "$APP_DIR/scripts/cua-maintain.sh" ] && "$APP_DIR/scripts/cua-maintain.sh" >/dev/null 2>&1 || true
  rm -f "$WAIT_FILE"
  progress latest
  exit 0
fi
if [ "$FIRST" = 0 ] && [ "$BEFORE" != "$NEW" ] && ! td_update_is_forward g "$BEFORE" "$NEW"; then
  rm -f "$WAIT_FILE"
  fail_say "$WHAT ($(g rev-parse --short "$NEW")) is not newer than the running copy ($(g rev-parse --short "$BEFORE")): not going back."
  exit 3
fi

if [ "$AUTO" = 1 ] && [ "$SERVES_HERE" = 1 ]; then
  # A restart of the service ends the agent sessions it runs (they resume, but lose the step they were in): an update
  # with server changes waits for a moment without one, at most WAIT_MAX seconds since it first waited.
  WAIT_MAX="${TASKDESK_UPDATE_WAIT:-600}"
  # Server code includes the web/ and kit/ files the service imports; when that list cannot be made it counts as changed.
  if ! td_service_same g "$APP_DIR" "$LIVE" "$NEW" server electron/server.cjs package.json pnpm-lock.yaml; then
    SVC_PID="$(launchctl list 2>/dev/null | awk -v l="$LABEL" '$3 == l { print $1 }')"
    # A chat whose agent works (busy or working in tasks.json, as store.ts agentWorks), whatever its engine: Codex,
    # Antigravity and the ACP agents run under names of their own (or as node with a script), Dreamshift's own agent loop
    # inside the service. The chat that runs this script does not count (as in update-server.sh).
    WORKING="$("${NODE:-node}" -e 'const [f, self] = process.argv.slice(1); const t = JSON.parse(require("fs").readFileSync(f, "utf8"))
      console.log(Array.isArray(t) ? t.filter((x) => x && x.id !== self && (x.busy === true || x.status === "working")).length : 0)' \
      "$HOME/.taskdesk/tasks.json" "${TASKDESK_TASK:-}" 2>/dev/null || echo 0)"
    case "$WORKING" in '' | *[!0-9]*) WORKING=0 ;; esac
    if [ -n "$SVC_PID" ] && [ "$SVC_PID" != - ] && [ "$WORKING" -gt 0 ]; then
      SINCE="$(cat "$WAIT_FILE" 2>/dev/null || true)"
      case "$SINCE" in '' | *[!0-9]*) SINCE="$(date +%s)"; printf '%s\n' "$SINCE" > "$WAIT_FILE" ;; esac
      if [ $(( $(date +%s) - SINCE )) -lt "$WAIT_MAX" ]; then
        say "update to $(g rev-parse --short "$NEW") waits: it restarts the service and an agent works in $WORKING chat(s)"
        exit 0
      fi
      say "update to $(g rev-parse --short "$NEW") waited $(( WAIT_MAX / 60 )) min: restarting now (the sessions resume)"
    fi
  fi
fi
# Also when the wait never applied (a --now run, no server here): this run installs, so the wait is over.
rm -f "$WAIT_FILE"

g checkout --quiet --detach "$NEW"
rm -f "$HOME/.taskdesk/install-here"   # back to the copy (a checkout run with TASKDESK_INSTALL_HERE=1 is left)
say "Updating $(git -C "$APP_DIR" rev-parse --short "$LIVE") → $(g rev-parse --short HEAD) ($WHAT, channel $CHANNEL)"
progress installing
printf '%s\n' "$LIVE" > "$UNFINISHED_FILE"
TASKDESK_INSTALL_HERE=1 "$APP_DIR/scripts/install.sh"
rm -f "$UNFINISHED_FILE"
progress ready
