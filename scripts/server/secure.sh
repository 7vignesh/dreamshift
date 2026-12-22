#!/usr/bin/env bash
# The server's security hardening, asked for in the app (setup item `security`, POST /api/server-security) and run as
# root by deploy/taskdesk-security.service. Also by hand:
#
#   sudo ./scripts/server/secure.sh check            # read the state and every open port, change nothing
#   sudo ./scripts/server/secure.sh apply            # harden.sh: firewall, automatic security updates, SSH keys
#                                                    # only, fail2ban while SSH is public; then the port check
#   sudo ./scripts/server/secure.sh apply-close-ssh  # the same, and SSH only over the Dreamshift network
#   sudo ./scripts/server/secure.sh undo             # open public SSH again
#   sudo ./scripts/server/secure.sh confirm          # you got in over the Dreamshift network: keep public SSH closed
#   sudo ./scripts/server/secure.sh revert           # the lock-out guard's timer: open public SSH again unless a
#                                                    # Dreamshift network login came in (never from the app)
#   sudo ./scripts/server/secure.sh --from-request DATA  # the word the service left in DATA/security/request
#
# From the request file only `check` and `apply` on a single-user server: there the agents run as the service's own
# Linux user and can write that file too, so closing public SSH, `undo` and `confirm` (the person's own) come from it
# only with TASKDESK_SECURITY_TRUST_PERSON=1 (install-server.sh sets it in taskdesk-security.service on a server with
# several people, whose agents run as their own td-* users, like the broker's). Else the person runs them by hand.
#
# Safe to run again; it reuses harden.sh (which refuses whatever would lock you out). Closing public SSH:
# - only over the Dreamshift network (the only private network, TAS-298), and only when that way in works first
#   (harden.sh --lockdown: mesh node up, TCP 22 served to 127.0.0.1:22, and sshd listening). A system tailscaled this
#   machine runs for anything else changes nothing.
# - a backup of the firewall rules right before closing (/var/lib/taskdesk-security/ufw-backup), and a timer
#   (taskdesk-security-revert, 10 minutes) that restores that backup and opens public SSH again, unless a real SSH
#   login from the Dreamshift network (127.0.0.1/::1: the userspace mesh node's TCP serve hands it to sshd) came
#   in after closing, or the person confirmed (`confirm`).
#   A check that only sees the way in still up proves nothing about logging in, so it never disarms the timer.
# The result for the app: /var/lib/taskdesk-security/status.json (server/serversecurity.ts reads it).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$HERE/lib.sh"
need_root

STATE_DIR="${TASKDESK_SECURITY_DIR:-/var/lib/taskdesk-security}"
STATUS="$STATE_DIR/status.json"
ACTIONS="check apply apply-close-ssh undo confirm"
# Not from the app's request file: only the timer runs it.
INTERNAL="revert"
# The person's own: from the request file only where the agents cannot write it (see the top).
PERSON_ONLY="apply-close-ssh undo confirm"
REVERT_UNIT=taskdesk-security-revert
NODE="$(command -v node || echo /usr/local/bin/node)"

valid() { case " $ACTIONS $INTERNAL " in *" $1 "*) return 0 ;; esac; return 1; }

ACTION="${1:-}"
FROM_REQUEST=""
if [ "$ACTION" = --from-request ]; then
  FROM_REQUEST=1
  DATA="${2:-}"
  { [ -n "$DATA" ] && [ -d "$DATA/security" ]; } || die "--from-request needs the service's data folder"
  # The service (not root) owns these: never through a link (a link in the folder's place could point root anywhere).
  { [ ! -L "$DATA" ] && [ ! -L "$DATA/security" ]; } || die "$DATA/security is a link: refused"
  REQ="$DATA/security/request"
  ACTION=""
  # Read one short word without following a link and without blocking on a fifo, then delete the file.
  if [ -f "$REQ" ] && [ ! -L "$REQ" ]; then
    ACTION="$(dd if="$REQ" iflag=nofollow,nonblock bs=32 count=1 status=none 2>/dev/null | tr -dc 'a-z-')" || ACTION=""
  fi
  rm -f -- "$REQ"
  [ -n "$ACTION" ] || exit 0
  case " $ACTIONS " in *" $ACTION "*) ;; *) die "unknown action '${ACTION}' in the request" ;; esac
fi
valid "$ACTION" || die "unknown action '${ACTION}' (check, apply, apply-close-ssh, undo, confirm)"

install -d -m 0755 "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -w 600 9 || die "another run did not end within 10 minutes"

# The Dreamshift network is set up: bootstrap.sh wrote mesh into /etc/taskdesk/network, or mesh.sh put
# TASKDESK_MESH_CONTROL into the env file. Else there is no private network (none).
network() {
  if [ "$(head -1 /etc/taskdesk/network 2>/dev/null)" = mesh ]; then echo mesh
  elif grep -q '^TASKDESK_MESH_CONTROL=' /etc/taskdesk/env 2>/dev/null; then echo mesh
  else echo none; fi
}
LOCKED_FILE="${TASKDESK_LOCKED_FILE:-/etc/taskdesk/harden/locked-down}"
locked() { [ -f "$LOCKED_FILE" ]; }

ssh_state() {
  if ! have ss || ! ss -Hltn 'sport = :22' 2>/dev/null | grep -q .; then
    echo none
  elif locked; then echo private
  else echo public; fi
}
# harden.sh leaves SSH as it was, passwords included, when no account here has a key (Dreamshift network).
keys_only() {
  # Ubuntu 24.04 starts sshd per connection (ssh.socket): /run/sshd may be missing, and sshd -T fails without it.
  # Pass -C connection values so Match blocks (e.g. Match LocalPort or Match Address in sshd_config.d) do not make sshd -T exit 255.
  [ -d /run/sshd ] || install -d -m 0755 /run/sshd 2>/dev/null || true
  [ "$(sshd -T -C user=root,host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=22 2>/dev/null | sed -n 's/^passwordauthentication //p')" = no ]
}
hardened() { [ -f "$STATE_DIR/hardened" ] && echo 1 || echo 0; }
revert_at() { cat "$STATE_DIR/revert-at" 2>/dev/null || echo 0; }

# status STATE MESSAGE: the file for the app, with the port audit.
status() {
  "$NODE" "$HERE/secure.mjs" status --out "$STATUS" --state "$1" --action "$ACTION" --message "$2" \
    --network "$(network)" --ssh "$(ssh_state)" --revert-at "$(revert_at)" --hardened "$(hardened)"
}
fail() {
  status failed "$1" || true
  die "$1"
}

if [ -n "$FROM_REQUEST" ] && [ "${TASKDESK_SECURITY_TRUST_PERSON:-0}" != 1 ]; then
  case " $PERSON_ONLY " in
    *" $ACTION "*) fail "On a server for one person only you change SSH, as root in an SSH session of your own: sudo $HERE/secure.sh $ACTION" ;;
  esac
fi

status running "Started $ACTION" >/dev/null || true

backup_firewall() {
  [ -d /etc/ufw ] || return 0
  rm -rf "$STATE_DIR/ufw-backup.new"
  cp -a /etc/ufw "$STATE_DIR/ufw-backup.new"
  [ -f "$LOCKED_FILE" ] && touch "$STATE_DIR/ufw-backup.new/.was-locked-down"
  rm -rf "$STATE_DIR/ufw-backup"
  mv "$STATE_DIR/ufw-backup.new" "$STATE_DIR/ufw-backup"
  chmod 0700 "$STATE_DIR/ufw-backup"
}

# A timer that runs `revert` in 10 minutes: public SSH opens again (and the firewall backup comes back) unless a login
# over the Dreamshift network came in by then, or the person confirmed. A failed earlier run of the unit would block the name.
arm_revert() {
  date +%s >"$STATE_DIR/locked-at"
  systemd_up || return 0
  systemctl stop "$REVERT_UNIT.timer" "$REVERT_UNIT.service" >/dev/null 2>&1 || true
  systemctl reset-failed "$REVERT_UNIT.timer" "$REVERT_UNIT.service" >/dev/null 2>&1 || true
  systemd-run --quiet --unit="$REVERT_UNIT" --on-active=10min --timer-property=AccuracySec=10s \
    "$HERE/secure.sh" revert >/dev/null || return 1
  echo $((($(date +%s) + 600) * 1000)) >"$STATE_DIR/revert-at"
}
disarm_revert() {
  if systemd_up; then systemctl stop "$REVERT_UNIT.timer" >/dev/null 2>&1 || true; fi
  rm -f "$STATE_DIR/revert-at" "$STATE_DIR/locked-at"
}
# A real SSH login over the Dreamshift network since public SSH was closed, in sshd's journal: from 127.0.0.1 or ::1 (the
# userspace mesh node forwards TCP 22 to 127.0.0.1:22).
private_login() {
  local since
  since="$(cat "$STATE_DIR/locked-at" 2>/dev/null)" || return 1
  [ -n "$since" ] && have journalctl || return 1
  journalctl -q -o cat --since "@$since" -u ssh -u sshd 2>/dev/null \
    | grep -Eq 'Accepted [a-z/-]+ for [^ ]+ from (127\.0\.0\.1|::1) '
}
# Back to before closing: public SSH open, the firewall rules from the backup taken right before.
open_again() {
  "$HERE/harden.sh" --undo-lockdown || return 1
  if [ -d "$STATE_DIR/ufw-backup" ] && [ -d /etc/ufw ]; then
    rm -rf /etc/ufw.taskdesk-new
    cp -a "$STATE_DIR/ufw-backup" /etc/ufw.taskdesk-new
    rm -f /etc/ufw.taskdesk-new/.was-locked-down
    rm -rf /etc/ufw.taskdesk-old
    mv /etc/ufw /etc/ufw.taskdesk-old && mv /etc/ufw.taskdesk-new /etc/ufw && rm -rf /etc/ufw.taskdesk-old
    if have ufw && grep -q '^ENABLED=yes' /etc/ufw/ufw.conf 2>/dev/null; then ufw reload >/dev/null; fi
    rm -rf "$STATE_DIR/ufw-backup"
  fi
}
# The way in still works: the Dreamshift network node up with TCP 22 served to 127.0.0.1:22 and sshd listening.
MESH_SOCK=/run/taskdesk-mesh/tailscaled.sock
private_way_in() {
  [ "$(network)" = mesh ] || return 1
  have tailscale && [ -S "$MESH_SOCK" ] && tailscale --socket="$MESH_SOCK" ip -4 >/dev/null 2>&1 || return 1
  [ -n "$(tailscale --socket="$MESH_SOCK" serve status --json 2>/dev/null | jq -r '.TCP["22"].TCPForward // empty' 2>/dev/null)" ] || return 1
  ss -Hltn 'sport = :22' 2>/dev/null | awk '{print $4}' | grep -Eq '^(0\.0\.0\.0|\*|\[::\]|127\.0\.0\.1|\[::1\]):22$'
}

case "$ACTION" in
  check)
    out="$(status "done" "Checked")"
    ok "$out"
    ;;
  undo)
    disarm_revert
    open_again || fail "opening public SSH again failed: it may still be closed (journalctl -u taskdesk-security)"
    out="$(status "done" "Public SSH is open again (keys only, fail2ban)")"
    ok "$out"
    ;;
  confirm)
    if [ -f "$STATE_DIR/revert-at" ]; then
      disarm_revert
      rm -rf "$STATE_DIR/ufw-backup"
      out="$(status "done" "Confirmed: SSH only over the Dreamshift network stays")"
    else
      out="$(status "done" "Nothing to confirm")"
    fi
    ok "$out"
    ;;
  revert)
    [ -f "$STATE_DIR/revert-at" ] || exit 0
    if private_login; then
      disarm_revert
      rm -rf "$STATE_DIR/ufw-backup"
      out="$(status "done" "SSH only over the Dreamshift network: a login over it came in, so it stays")"
    else
      disarm_revert
      open_again || fail "the lock-out guard could not open public SSH again (journalctl -u taskdesk-security-revert)"
      out="$(status reverted "No login over the Dreamshift network within 10 minutes: public SSH is open again and the firewall as before")"
    fi
    ok "$out"
    ;;
  apply | apply-close-ssh)
    "$HERE/harden.sh" || fail "harden.sh failed; nothing was closed (journalctl -u taskdesk-security)"
    touch "$STATE_DIR/hardened"
    msg="Firewall on, automatic security updates on"
    if keys_only; then msg="$msg, SSH keys only"
    else msg="$msg; SSH still takes passwords: no account here has an SSH key, add yours to /root/.ssh/authorized_keys and harden the server again"; fi
    if [ "$ACTION" = apply-close-ssh ]; then
      net="$(network)"
      case "$net" in
        mesh)
          net_label="the Dreamshift network"
          if locked; then
            msg="$msg; SSH already only over $net_label"
          else
            private_way_in || fail "$msg; public SSH stays open: SSH over the Dreamshift network is not ready yet (run scripts/server/mesh.sh)"
            backup_firewall
            arm_revert || fail "$msg; public SSH stays open: the lock-out guard's timer did not start"
            if ! "$HERE/harden.sh" --lockdown; then
              disarm_revert
              open_again >/dev/null 2>&1 || true
              fail "$msg; closing public SSH failed, it stays open"
            fi
            if private_way_in; then
              where="confirm in the app"
              [ "${TASKDESK_SECURITY_TRUST_PERSON:-0}" = 1 ] || where="sudo $HERE/secure.sh confirm"
              msg="$msg; SSH only over $net_label now. Log in over $net_label within 10 minutes (or $where), else public SSH opens again by itself"
            else
              msg="$msg; SSH closed, but the private way in is down: public SSH opens again by itself in 10 minutes"
            fi
          fi
          ;;
        *) msg="$msg; SSH stays public with keys only and fail2ban: the Dreamshift network is not set up on this server" ;;
      esac
    elif locked; then
      if [ "$(network)" = mesh ]; then msg="$msg; SSH only over the Dreamshift network"
      else msg="$msg; public SSH closed"; fi
    else
      msg="$msg; SSH public with fail2ban"
    fi
    out="$(status "done" "$msg")"
    ok "$msg"
    ok "$out"
    ;;
esac
