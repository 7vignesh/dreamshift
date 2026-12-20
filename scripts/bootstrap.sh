#!/usr/bin/env bash
# Dreamshift on your own server in one step. On a fresh Ubuntu 24.04 machine (amd64 or arm64), as root:
#
#   curl -fsSL https://dreamshift.dev/install.sh | sudo bash
#
# or as the machine's cloud-init user data (deploy/cloud-init.yaml), so nobody has to be at the terminal. No account
# anywhere is needed: the server runs its own private network, the Dreamshift network (docs/mesh.md), and you open it
# with the desktop app and a one-time invite link (a computer's; a phone gets its own code there: Settings ›
# Environments › Add › Add phone).
#
# What it does (safe to run again; a second run updates):
#  1. git, curl and jq; clones dreamshiftdev/dreamshift (a partial clone) to /opt/taskdesk-deploy (TASKDESK_DEPLOY_DIR), on the newest
#     release vX.Y.Z (channel stable), the newest beta (TASKDESK_UPDATE_CHANNEL=beta) or the newest trunk commit (=edge).
#  2. The network: the Dreamshift network, the only one (Tailscale is no longer supported; a tailscaled this machine runs
#     for anything else is left as it is).
#  3. scripts/install-server.sh with TASKDESK_MULTIPLAYER=1 (each person's agents as their own Linux user; you are the
#     first) and WITH_HARDEN=1 (automatic updates; a firewall with nothing open but SSH and the network's ports; SSH
#     with keys only where that cannot lock you out).
#  4. The Dreamshift network: scripts/server/mesh-first.sh (Headscale on 443/tcp and 3478/udp of <ip>.sslip.io, you as
#     the first person, an invite link + QR code at the end and at every SSH login until your first device joined; a new
#     code any time: sudo taskdesk-join).
#
# Settings (environment): TASKDESK_MESH_HOST (your own name for the network, an A record to this server; default
# <ip with dashes>.sslip.io), TASKDESK_OWNER_ID / TASKDESK_OWNER_NAME (the first person on the Dreamshift network, default
# admin / Admin), TASKDESK_UPDATE_CHANNEL (stable | beta | edge), TASKDESK_REPO (another clone URL), TASKDESK_REF
# (a branch, tag or commit to install instead), WITH_HARDEN=0, TASKDESK_IMAGE_BUILD=1 (build a machine image: install
# everything, set up no network; the first SSH login finishes it), TASKDESK_CLAIM=tdc1_… (a setup without SSH, docs/
# deploy.md: the install reports its steps, sealed with this token, to the setup relay, and the invite link appears on the
# page the token was made with, the desktop app or https://dreamshift.dev/setup; kept root-only in /etc/taskdesk/claim,
# never logged; TASKDESK_SETUP_RELAY=off turns the reports off). Everything is logged to /var/log/taskdesk-bootstrap.log.
set -euo pipefail

# Every setting above may also be given under the new name DREAMSHIFT_* (the product is being renamed): a copy of
# scripts/envalias.sh (this file is downloaded on its own; kit/test/envalias.test.mjs checks the copy).
dreamshift_env_mirror() {
  local _h _n _s _o _n2 _t _v _oc _nc _seen _mark="" _list=""
  if command -v sha256sum >/dev/null 2>&1; then _h="sha256sum"; else _h="shasum -a 256"; fi
  _seen=",${_DREAMSHIFT_ENV_MIRROR:-},"
  for _n in $(compgen -e); do
    case "$_n" in
      TASKDESK_?*) _s="${_n#TASKDESK_}" ;;
      DREAMSHIFT_?*) _s="${_n#DREAMSHIFT_}" ;;
      *) continue ;;
    esac
    case " $_list " in *" $_s "*) ;; *) _list="$_list $_s" ;; esac
  done
  for _s in $(printf '%s\n' $_list | LC_ALL=C sort); do
    _t=""
    case "$_seen" in *",$_s:"*) _t="${_seen#*,"$_s":}"; _t="${_t%%,*}" ;; esac
    _o="TASKDESK_$_s"; _n2="DREAMSHIFT_$_s"
    if [ -n "${!_o+x}" ] && [ -n "${!_n2+x}" ]; then
      _v="${!_n2}"
      if [ "${!_o}" != "${!_n2}" ]; then
        _oc=1; _nc=1
        if [ -n "$_t" ]; then
          [ "$(printf '%s' "${!_o}" | $_h | cut -c1-8)" = "$_t" ] && _oc=0
          [ "$(printf '%s' "${!_n2}" | $_h | cut -c1-8)" = "$_t" ] && _nc=0
        fi
        [ "$_oc" = 1 ] && [ "$_nc" = 0 ] && _v="${!_o}"
      fi
    elif [ -n "${!_n2+x}" ]; then
      if [ -n "$_t" ] && [ "$(printf '%s' "${!_n2}" | $_h | cut -c1-8)" = "$_t" ]; then unset "$_n2"; continue; fi
      _v="${!_n2}"
    elif [ -n "${!_o+x}" ]; then
      if [ -n "$_t" ] && [ "$(printf '%s' "${!_o}" | $_h | cut -c1-8)" = "$_t" ]; then unset "$_o"; continue; fi
      _v="${!_o}"
    else
      continue
    fi
    export "$_o=$_v" "$_n2=$_v"
    _mark="$_mark,$_s:$(printf '%s' "$_v" | $_h | cut -c1-8)"
  done
  if [ -n "$_mark" ]; then export _DREAMSHIFT_ENV_MIRROR="${_mark#,}"; else unset _DREAMSHIFT_ENV_MIRROR; fi
}
dreamshift_env_mirror

REPO="${TASKDESK_REPO:-https://github.com/dreamshiftdev/dreamshift.git}"
DIR="${TASKDESK_DEPLOY_DIR:-/opt/taskdesk-deploy}"
LOG=/var/log/taskdesk-bootstrap.log
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { DIE_MSG="$*"; printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Run it as root: curl -fsSL https://dreamshift.dev/install.sh | sudo bash"
[ "$(uname)" = Linux ] || die "This is for a Linux server. On a Mac: git clone the repository and run ./scripts/install.sh"
command -v apt-get >/dev/null || die "This needs Ubuntu (24.04 recommended): apt-get is missing"

# Everything also goes into the log (cloud-init runs without a terminal; `tail -f` it over SSH).
touch "$LOG" && chmod 600 "$LOG"
exec > >(tee -a "$LOG") 2>&1
echo "=== Dreamshift bootstrap $(date -u +%FT%TZ)"

# A setup without SSH (docs/deploy.md, "Without SSH"): the setup token from the user data. Kept root-only, never
# printed, and out of the environment of everything below (the reporter reads the file). A token whose setup already
# ended here (claim-used, written by taskdesk-claim) is refused: a used claim never yields another invite link.
CLAIM=/etc/taskdesk/claim
if [ -n "${TASKDESK_CLAIM:-}" ]; then
  if printf '%s' "$TASKDESK_CLAIM" | grep -Eqx 'tdc1_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{43}'; then
    install -d -m 0700 /etc/taskdesk
    claim_id="$(printf '%s' "$TASKDESK_CLAIM" | cut -c6-27)"
    if grep -qxF "$claim_id" /etc/taskdesk/claim-used 2>/dev/null; then
      echo "  setup token: this server's setup with it ended already; not used again"
    else
      # A token seen for the first time starts its 48 hours now (taskdesk-claim reads claim-created; root-only).
      if [ "$(cat "$CLAIM" 2>/dev/null)" != "$TASKDESK_CLAIM" ] || [ ! -s /etc/taskdesk/claim-created ]; then
        (umask 077 && printf '%s\n' "$(($(date +%s) * 1000))" >/etc/taskdesk/claim-created)
      fi
      (umask 077 && printf '%s\n' "$TASKDESK_CLAIM" >"$CLAIM")
      # Another relay or none (TASKDESK_SETUP_RELAY=off|https://…) for the claim timer too (taskdesk-claim.service).
      # Always a file, empty for the default relay: lib.sh up to v0.3.2 (the stable release then) ran a sed on it under
      # `set -e`, so a missing claim.env ended mesh-first.sh silently at its first step and the setup page hung after
      # "Install". Every reader takes an empty file as "the default relay".
      (umask 077 && : >/etc/taskdesk/claim.env)
      case "${TASKDESK_SETUP_RELAY:-}" in
        '') ;;
        off | https://*) if printf '%s' "$TASKDESK_SETUP_RELAY" | grep -Eqx 'off|https://[A-Za-z0-9.:/_~%-]+'; then
            (umask 077 && printf 'TASKDESK_SETUP_RELAY=%s\n' "$TASKDESK_SETUP_RELAY" >/etc/taskdesk/claim.env)
          else echo "  TASKDESK_SETUP_RELAY is not off or a plain https address: ignored"; unset TASKDESK_SETUP_RELAY; fi ;;
        *) echo "  TASKDESK_SETUP_RELAY must be off or an https address: ignored"; unset TASKDESK_SETUP_RELAY ;;
      esac
      echo "  setup token: the install reports its steps to your setup page"
    fi
  else
    echo "  TASKDESK_CLAIM is not a setup token (tdc1_ and 66 more characters): ignored"
  fi
fi
unset TASKDESK_CLAIM
SR_STEP=""
# report ARGS...: scripts/server/setup-report.mjs (or REPORTER, a copy of the trunk's, for one last word when the
# release has none), once the code and Node are here; never fails the install.
REPORTER=""
report() {
  local r="${REPORTER:-$DIR/scripts/server/setup-report.mjs}"
  if [ ! -s "$CLAIM" ] || ! command -v node >/dev/null || [ ! -f "$r" ]; then return 0; fi
  timeout 30 node "$r" "$@" || true
}
on_exit() {
  local rc=$?
  if [ "$rc" != 0 ] && [ -n "$SR_STEP" ]; then report step "$SR_STEP" failed "${DIE_MSG:-stopped (exit $rc)}"; fi
  return "$rc"
}
trap on_exit EXIT

say "1/4 Dreamshift's code"
# apt may be busy right after boot (unattended-upgrades): wait for its lock instead of failing.
apt_get() { apt-get -o DPkg::Lock::Timeout=900 "$@"; }
node22() { command -v node >/dev/null && node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' 2>/dev/null; }
# The setup report needs Node from the start (install-server.sh would install the same Node 22 later). Its apt source
# (NodeSource; the key as an .asc file, so no gpg is needed) goes in before the one `apt-get update` below, and nodejs
# comes with git in the same install. Only for the report, so it never fails or holds up the install: every step is
# time-boxed, and a failed one leaves Node to install-server.sh.
NODE_SRC=/etc/apt/sources.list.d/nodesource.list
node_source() {
  install -d -m 0755 /etc/apt/keyrings || return 1
  timeout 60 curl -fsSL -o /etc/apt/keyrings/nodesource.asc.new https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    && mv -f /etc/apt/keyrings/nodesource.asc.new /etc/apt/keyrings/nodesource.asc \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_22.x nodistro main" >"$NODE_SRC"
}
NODE_EARLY=0
if [ -s "$CLAIM" ] && ! node22 && command -v curl >/dev/null && node_source; then NODE_EARLY=1; fi
for i in 1 2 3 4 5; do
  if apt_get update -qq; then break; fi
  # NodeSource out of reach must not hold up the install: without it at once (install-server.sh tries again).
  if [ "$NODE_EARLY" = 1 ]; then rm -f "$NODE_SRC"; NODE_EARLY=0; echo "apt update failed: going on without Node for the setup report"; continue; fi
  echo "apt update failed, retry $i"; sleep 20
done
BASE_PKGS=(git curl ca-certificates jq)
if [ "$NODE_EARLY" = 1 ] && timeout 900 apt-get -o DPkg::Lock::Timeout=600 install -y -qq "${BASE_PKGS[@]}" nodejs >/dev/null; then
  :
else
  apt_get install -y -qq "${BASE_PKGS[@]}" >/dev/null
  # Node for the report when it could not come with the install above (curl was missing, or NodeSource failed): its
  # own shell without -e/pipefail, every step time-boxed.
  node_for_report() {
    set +e +o pipefail
    node_source || return 1
    timeout 300 apt-get -o DPkg::Lock::Timeout=120 update -qq >/dev/null 2>&1 || return 1
    timeout 600 apt-get -o DPkg::Lock::Timeout=120 install -y -qq nodejs >/dev/null 2>&1 || return 1
  }
  if [ -s "$CLAIM" ] && ! node22; then
    ( node_for_report ) || echo "  Node for the setup report: not installed now (install-server.sh does it; the report starts then)"
  fi
fi
g() { git -c safe.directory="$DIR" -C "$DIR" "$@"; }
# One install or update of the deploy checkout at a time (update-server.sh takes the same lock): a second run waits
# here, before it fetches or checks anything out, so it never moves the checkout under a running install (#2955).
# Children get the lock's fd closed (8>&-), so nothing they leave running keeps it.
exec 8>/run/lock/taskdesk-deploy.lock
if ! flock -n 8; then
  echo "  another Dreamshift install or update runs: waiting for it"
  flock 8
fi
if [ -d "$DIR/.git" ]; then
  g fetch --quiet --tags origin
else
  # Without the files of old commits (--filter=blob:none, a partial clone): about half the download. Every commit,
  # tree and tag still comes (the channels, merge-base and `cat-file -e <commit>:<path>` work as before); a file of
  # an old commit that a later git command needs is fetched from origin then, by itself.
  git clone --quiet --filter=blob:none "$REPO" "$DIR"
fi
TRUNK="$(g symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')" || true
TRUNK="${TRUNK:-master}"
# The channel's release is picked by the freshly fetched trunk's update-channel.sh, not the copy of the checkout from
# an earlier install: an older copy does not know newer kinds of release tags (hotfix tags on release/X.Y) (#2955).
CH_HELPER="$(mktemp)"
if g show "origin/$TRUNK:scripts/update-channel.sh" >"$CH_HELPER" 2>/dev/null && [ -s "$CH_HELPER" ]; then
  # shellcheck disable=SC1090
  . "$CH_HELPER"
else
  # shellcheck source=scripts/update-channel.sh disable=SC1091
  . "$DIR/scripts/update-channel.sh"
fi
rm -f "$CH_HELPER"
declare -F td_install_target >/dev/null || die "scripts/update-channel.sh of $REPO is too old for this installer"
EXISTING=0
[ -f /etc/taskdesk/deployed-commit ] && EXISTING=1

# The network is always the Dreamshift network (TAS-298). TASKDESK_NETWORK=mesh (deploy/cloud-init.yaml) is still
# accepted; tailscale and TS_AUTHKEY are ignored with a note. /etc/taskdesk/network says mesh for older readers.
case "${TASKDESK_NETWORK:-mesh}" in
  mesh) ;;
  *) echo "  TASKDESK_NETWORK=$TASKDESK_NETWORK: Tailscale is no longer supported, setting up the Dreamshift network" ;;
esac
[ -z "${TS_AUTHKEY:-}" ] || echo "  TS_AUTHKEY: Tailscale is no longer supported, ignored (the Dreamshift network needs no account)"
unset TS_AUTHKEY
install -d -m 0700 /etc/taskdesk
printf 'mesh\n' >/etc/taskdesk/network
chmod 0644 /etc/taskdesk/network
FINISH=scripts/server/mesh-first.sh

CHANNEL="$(td_update_channel /etc/taskdesk/update-channel "$EXISTING" "$DIR")"
if [ -n "${TASKDESK_REF:-}" ]; then
  # --verify: a plain rev-parse of a missing name prints the name itself, which then broke the checkout (a commit).
  TARGET="$(g rev-parse -q --verify "origin/$TASKDESK_REF^{commit}" || g rev-parse -q --verify "$TASKDESK_REF^{commit}")" \
    || die "TASKDESK_REF $TASKDESK_REF is no branch, tag or commit of $REPO"
  WHAT="$TASKDESK_REF"
  export DEPLOY_BRANCH=1
else
  HEAD_NOW=""
  [ "$EXISTING" = 1 ] && HEAD_NOW="$(cat /etc/taskdesk/deployed-commit)"
  # The trunk only when the channel has no release at all; any other failure stops here, nothing checked out.
  OUT="$(td_install_target g "$CHANNEL" "$HEAD_NOW" "$(g rev-parse "origin/$TRUNK")")" \
    || die "Channel $CHANNEL: its newest release could not be picked (see above). Not installing unreleased code; $DIR is unchanged."
  TARGET="${OUT%% *}" WHAT="${OUT#* }"
  [ "$WHAT" = "trunk (no release yet)" ] && WHAT="$TRUNK (no release yet)"
  # A release older than this one-step setup (or than its Dreamshift network path) lacks that script: take the trunk.
  if ! g cat-file -e "$TARGET:$FINISH" 2>/dev/null; then
    TARGET="$(g rev-parse "origin/$TRUNK")" WHAT="$TRUNK (the newest release predates $FINISH)"
  fi
  # A setup without SSH on a release from before it: the channel stays as it is. The trunk's reporter (a copy, run
  # once) tells the setup page that this release cannot report and to join over SSH; then the claim goes.
  if [ -s "$CLAIM" ] && ! g cat-file -e "$TARGET:scripts/server/setup-report.mjs" 2>/dev/null; then
    REPORTER="$(mktemp --suffix=.mjs /run/taskdesk-setup-report.XXXXXX)" || REPORTER=""
    if [ -n "$REPORTER" ] && g show "origin/$TRUNK:scripts/server/setup-report.mjs" >"$REPORTER" 2>/dev/null; then
      report init
      report noreport "This release ($WHAT) cannot report its setup. The install goes on: in 10 to 15 minutes open the server over SSH (ssh root@<its IP>) and make an invite link with: sudo taskdesk-join"
    fi
    [ -z "$REPORTER" ] || rm -f "$REPORTER"
    rm -f "$CLAIM" /etc/taskdesk/claim-created /etc/taskdesk/claim.env
    REPORTER=""
    echo "  setup token: this release cannot report its setup; make the invite link over SSH after the install"
  fi
  export TASKDESK_DEPLOY_TRUNK=1
fi
g checkout --quiet --detach "$TARGET"
echo "  $(g rev-parse --short HEAD) ($WHAT, channel $CHANNEL) in $DIR"
# From here on the checkout's own copy of this script and its helpers run.

# A setup without SSH: not for a machine image (one token, many machines).
if [ -s "$CLAIM" ]; then
  if [ "${TASKDESK_IMAGE_BUILD:-0}" = 1 ]; then
    report init
    report step code failed "A setup token works only on a new server, not in a machine image. Open the server over SSH instead."
    rm -f "$CLAIM" /etc/taskdesk/claim-created /etc/taskdesk/claim.env
    echo "  setup token: not used (no machine image)"
  else
    report init
    report step code "done" "$(g rev-parse --short HEAD) ($WHAT)"
  fi
fi

say "2/4 The Dreamshift network (no account needed)"
echo "  set up after the install: Headscale on 443/tcp and 3478/udp of this server; your devices connect with an invite link"

say "3/4 Install (10 to 15 minutes on a new machine)"
HARDEN="${WITH_HARDEN:-1}"
# harden.sh keeps root's key login (and leaves SSH alone without a key), so it is safe before the network is up.
[ "${TASKDESK_IMAGE_BUILD:-0}" = 1 ] && HARDEN=0
SR_STEP=install
report step install running "Node, Claude Code, Chrome, Docker and the Dreamshift service"
rc=0
WITH_HARDEN="$HARDEN" TASKDESK_MULTIPLAYER=1 "$DIR/scripts/install-server.sh" 8>&- \
  | sed -u '/^Left for you/,$d' || rc=${PIPESTATUS[0]}
[ "$rc" = 0 ] || die "install-server.sh failed (see above and $LOG)"
report step install "done"
SR_STEP=""

# An SSH login shows /etc/taskdesk/motd (the address, or the step that is left) and a fresh
# invite link until the first device joined (taskdesk-join --motd).
install -d -m 0755 /etc/update-motd.d
cat >/etc/update-motd.d/90-taskdesk <<'MOTD'
#!/bin/sh
# Written by Taskdesk's bootstrap.sh.
[ -r /etc/taskdesk/motd ] && { echo; cat /etc/taskdesk/motd; echo; }
[ -x /usr/local/sbin/taskdesk-join ] && /usr/local/sbin/taskdesk-join --motd
exit 0
MOTD
chmod 0755 /etc/update-motd.d/90-taskdesk

if [ "${TASKDESK_IMAGE_BUILD:-0}" = 1 ]; then
  echo "Machine image build: done. The first root SSH login runs $DIR/$FINISH."
  exit 0
fi

# Hardened above already when it was safe then; else the script below does it.
LATER_HARDEN="$([ "$HARDEN" = 1 ] && echo 0 || echo "${WITH_HARDEN:-1}")"
say "4/4 The Dreamshift network"
# mesh-first.sh reports its own steps (network, person, harden, join) to the setup page.
TASKDESK_SETUP_HARDENED="$HARDEN" WITH_HARDEN="$LATER_HARDEN" "$DIR/scripts/server/mesh-first.sh" 8>&-

echo
echo "Dreamshift is open source. If it saves you time, a star helps others find it: https://github.com/dreamshiftdev/dreamshift"
