#!/usr/bin/env bash
# Checks the package repositories of the Linux desktop app (scripts/linux-repo.mjs) the way a person uses them, on a
# clean Ubuntu (apt) and Fedora (dnf) in containers. Needs docker, gpg, dpkg-deb, rpm (rpmsign) and createrepo_c.
#
#   local: builds A and B in two folders, signs them with a throwaway key and serves them on 127.0.0.1 in GitHub's
#          layout (download/desktop-v<version>/…, the apt index in download/desktop/, the dnf repodata in rpm/):
#          the repository installs A, then publishes B, and `apt upgrade` / `dnf upgrade` bring B.
#            scripts/linux-repo-check.sh local -A dist-desktop/a -VersionA 0.0.1 -B dist-desktop/b -VersionB 0.0.2
#   rename: the step from the old package name: the release <tag>'s taskdesk .deb and .rpm from GitHub (from before
#          0.6.3) are installed, then B (the package dreamshift, with its transitional taskdesk .deb) is published in a
#          local repository like in `local`, and `apt upgrade` / `dnf upgrade` must replace taskdesk with dreamshift.
#            scripts/linux-repo-check.sh rename -Previous desktop-v0.6.381 -B dist-desktop -VersionB 0.6.400
#   live:  the real repositories (GitHub Releases and Pages): the previous release's package (if any) is installed
#          first, then the repository the package carries updates it to the newest version.
#            scripts/linux-repo-check.sh live -VersionB 0.2.41 [-Previous desktop-v0.2.40]
#
# The containers run on the host network: the local server listens on 127.0.0.1 only.
set -euo pipefail

MODE="${1:-}"; shift || true
A="" VA="" B="" VB="" PREV=""
while [ $# -gt 0 ]; do
  case "$1" in
    -A) A="$2"; shift 2 ;;
    -VersionA) VA="$2"; shift 2 ;;
    -B) B="$2"; shift 2 ;;
    -VersionB) VB="$2"; shift 2 ;;
    -Previous) PREV="$2"; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
case "$MODE" in local|rename|live) ;; *) echo "usage: $0 local|rename|live …" >&2; exit 2 ;; esac

HERE="$(cd "$(dirname "$0")/.." && pwd)"
# Both images pinned by digest (multi-arch: the same digest on x64 and arm64 runners).
UBUNTU=ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
FEDORA=fedora:41@sha256:f1a3fab47bcb3c3ddf3135d5ee7ba8b7b25f2e809a47440936212a3a50957f3d
REPO="${GITHUB_REPOSITORY:-dreamshiftdev/dreamshift}"
# The website that serves /linux/ and /rpm/ (repository dreamshiftdev/website; a fork: its own).
SITE="${SITE_URL:-https://dreamshift.dev}"
case "$(uname -m)" in aarch64|arm64) DEBARCH=arm64 RPMARCH=aarch64 ;; *) DEBARCH=amd64 RPMARCH=x86_64 ;; esac
ok() { echo "ok: $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

WORK="$(mktemp -d)"
chmod 755 "$WORK"
SERVER_PID=""
CONTAINERS=()
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  for c in "${CONTAINERS[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT

# A container that stays up, for steps with something in between (publishing B).
start() { # <name> <image> [docker args…]
  local name="$1" image="$2"; shift 2
  docker run -d --name "$name" --network host --security-opt seccomp=unconfined -v "$HERE/deploy/linux:/deploy:ro" "$@" "$image" sleep infinity >/dev/null
  CONTAINERS+=("$name")
}
in_() { docker exec "$1" bash -c "set -euo pipefail; $2"; }

# What every check asks of an installed package: the version, and the repository files it carries, as in deploy/linux.
# The package is dreamshift (taskdesk until 0.6.2, scripts/desktop-linux.mjs PACKAGE); its old launcher name stays a
# link until 2027-03-31 (electron/linux.cjs OLD_NAMES_UNTIL), and no file of the old /opt/Taskdesk is left behind.
OLD_NAMES=0; [ "$(date -u +%Y%m%d)" -le 20270331 ] && OLD_NAMES=1
deb_ok() { # <container> <version>
  in_ "$1" "
    v=\$(dpkg-query -W -f '\${Version}' dreamshift); [ \"\$v\" = '$2' ] || { echo \"installed \$v, not $2\"; exit 1; }
    cmp /etc/apt/sources.list.d/taskdesk.sources /deploy/taskdesk.sources
    cmp /usr/share/keyrings/taskdesk-archive-keyring.asc /deploy/taskdesk.asc
    grep -qx /etc/apt/sources.list.d/taskdesk.sources /var/lib/dpkg/info/dreamshift.conffiles
    [ \"\$(cat /opt/Dreamshift/resources/package-type)\" = deb ]
    [ ! -e /opt/Taskdesk ]
    [ -x /usr/bin/dreamshift-desktop ]
    [ $OLD_NAMES = 0 ] || [ \"\$(readlink -f /usr/bin/taskdesk-desktop)\" = /opt/Dreamshift/taskdesk ]" || fail "apt: not dreamshift $2 with its repository"
}
rpm_ok() { # <container> <version>
  in_ "$1" "
    v=\$(rpm -q --qf '%{VERSION}' dreamshift); [ \"\$v\" = '$2' ] || { echo \"installed \$v, not $2\"; exit 1; }
    ! rpm -q taskdesk >/dev/null
    cmp /etc/yum.repos.d/taskdesk.repo /deploy/taskdesk.repo
    cmp /etc/pki/rpm-gpg/RPM-GPG-KEY-taskdesk /deploy/taskdesk.asc
    rpm -q --qf '%{SIGPGP:pgpsig}%{RSAHEADER:pgpsig}\n' dreamshift | grep -qi 'key id'
    [ \"\$(cat /opt/Dreamshift/resources/package-type)\" = rpm ]
    [ ! -e /opt/Taskdesk ]
    [ $OLD_NAMES = 0 ] || [ \"\$(readlink -f /usr/bin/taskdesk-desktop)\" = /opt/Dreamshift/taskdesk ]" || fail "dnf: not dreamshift $2 with its repository"
}

if [ "$MODE" = local ] || [ "$MODE" = rename ]; then
  if [ "$MODE" = local ]; then
    [ -n "$A" ] && [ -n "$VA" ] && [ -n "$B" ] && [ -n "$VB" ] || fail "local needs -A, -VersionA, -B, -VersionB"
    VERSIONS="A B"
  else
    [ -n "$PREV" ] && [ -n "$B" ] && [ -n "$VB" ] || fail "rename needs -Previous, -B, -VersionB"
    VERSIONS="B"
  fi
  export GNUPGHOME="$WORK/gnupg"
  mkdir -m 700 "$GNUPGHOME"
  gpg -q --batch --passphrase '' --quick-gen-key "Dreamshift repository check" rsa3072 sign never 2>/dev/null
  KEY="$(gpg --with-colons --list-keys | awk -F: '/^fpr/{print $10; exit}')"
  gpg --armor --export "$KEY" > "$WORK/key.asc"
  chmod 644 "$WORK/key.asc"
  port=$((20000 + RANDOM % 20000))
  base="http://127.0.0.1:$port"
  srv="$WORK/srv"
  mkdir -p "$srv/download/desktop" "$srv/rpm"
  for v in $VERSIONS; do
    dir="$A" ver="$VA"; [ "$v" = B ] && dir="$B" ver="$VB"
    rel="$srv/download/desktop-v$ver"
    mkdir -p "$rel"
    cp "$dir/taskdesk_$DEBARCH.deb" "$dir/taskdesk-$RPMARCH.rpm" "$rel/"
    # The transitional taskdesk .deb, while the build makes one (until 2027-03-31).
    [ -f "$dir/taskdesk-transitional_$DEBARCH.deb" ] && cp "$dir/taskdesk-transitional_$DEBARCH.deb" "$rel/"
    node "$HERE/scripts/linux-repo.mjs" sign-rpm --key "$KEY" "$rel/taskdesk-$RPMARCH.rpm"
    rpm -K "$rel/taskdesk-$RPMARCH.rpm" >/dev/null 2>&1 || true
  done
  chmod -R a+rX "$srv"
  publish() { # <version>: what the release workflow does for that version
    local debs=("$srv/download/desktop-v$1/taskdesk_$DEBARCH.deb")
    [ -f "$srv/download/desktop-v$1/taskdesk-transitional_$DEBARCH.deb" ] && debs+=("$srv/download/desktop-v$1/taskdesk-transitional_$DEBARCH.deb")
    node "$HERE/scripts/linux-repo.mjs" apt --key "$KEY" --tag "desktop-v$1" --out "$srv/download/desktop" "${debs[@]}" >/dev/null
    node "$HERE/scripts/linux-repo.mjs" rpm --key "$KEY" --baseurl "$base/download/desktop-v$1/" --out "$WORK/rpm-$1" "$srv/download/desktop-v$1/taskdesk-$RPMARCH.rpm" >/dev/null
    rm -rf "$srv/rpm/repodata"
    cp -r "$WORK/rpm-$1/repodata" "$srv/rpm/repodata"
    chmod -R a+rX "$srv"
  }
  [ "$MODE" = local ] && publish "$VA"
  [ "$MODE" = rename ] && publish "$VB"
  (cd "$srv" && exec python3 -m http.server "$port" --bind 127.0.0.1) >"$WORK/http.log" 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 30); do curl -fs "$base/download/desktop/InRelease" >/dev/null && break; sleep 0.5; done

  # apt. The test's own list, with the system's sources for the dependencies; the package's taskdesk.sources (GitHub)
  # stays as it is but is not read here (Dir::Etc::SourceParts points at our folder).
  start td-apt "$UBUNTU" -v "$WORK/key.asc:/key.asc:ro"
  APT="-o Dir::Etc::SourceParts=/parts -o Dir::Etc::SourceList=/dev/null"
  in_ td-apt "
    mkdir /parts && cp /etc/apt/sources.list.d/ubuntu.sources /parts/
    install -m 644 /key.asc /usr/share/keyrings/check.asc
    echo 'deb [signed-by=/usr/share/keyrings/check.asc] $base/download/ desktop/' > /parts/check.list
    apt-get $APT update -qq 2>&1 | tee /tmp/update.log
    ! grep -E '^(W|E):' /tmp/update.log" || fail "apt update"
  if [ "$MODE" = local ]; then
    # Ubuntu's mirrors are sometimes mid-sync (a dependency 404s): try again with a fresh index, three times.
    in_ td-apt "for i in 1 2 3; do
      DEBIAN_FRONTEND=noninteractive apt-get $APT install -y -qq dreamshift >/dev/null && break
      [ \$i = 3 ] && exit 1; sleep 20; apt-get $APT update -qq >/dev/null
    done" || fail "apt install from the repository"
    deb_ok td-apt "$VA"
    ok "apt installs $VA from the signed repository"

    # A wrong signature is refused.
    cp "$srv/download/desktop/InRelease" "$WORK/InRelease.good"
    sed -i 's/^Origin: Dreamshift$/Origin: Taskdeks/' "$srv/download/desktop/InRelease"
    if in_ td-apt "apt-get $APT update -qq 2>&1 | grep -q 'not signed\|BADSIG\|signature'" ; then ok "apt refuses a changed index"; else fail "apt took a changed index"; fi
    cp "$WORK/InRelease.good" "$srv/download/desktop/InRelease"
  else
    # The old package, as people have it: the release's taskdesk .deb from GitHub.
    in_ td-apt "apt-get $APT install -y -qq curl ca-certificates >/dev/null
      curl -fsSLo /tmp/prev.deb https://github.com/$REPO/releases/download/$PREV/taskdesk_$DEBARCH.deb
      DEBIAN_FRONTEND=noninteractive apt-get $APT install -y -qq /tmp/prev.deb >/dev/null
      [ \"\$(dpkg-query -W -f '\${Package}' taskdesk)\" = taskdesk ] && [ -d /opt/Taskdesk ]" || fail "the old taskdesk .deb of $PREV"
    ok "apt: the old taskdesk package of $PREV is installed"
  fi

  # dnf: the test's repository next to Fedora's; the package's taskdesk.repo (Pages) is left out with --disablerepo.
  start td-dnf "$FEDORA" -v "$WORK/key.asc:/key.asc:ro"
  in_ td-dnf "printf '[check]\nname=check\nbaseurl=$base/rpm/\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file:///key.asc\nmetadata_expire=0\n' > /etc/yum.repos.d/check.repo"
  if [ "$MODE" = local ]; then
    in_ td-dnf "dnf install -y -q dreamshift >/dev/null" || fail "dnf install from the repository"
    rpm_ok td-dnf "$VA"
    ok "dnf installs $VA from the signed repository (package and repomd.xml checked)"
    publish "$VB"
  else
    in_ td-dnf "dnf install -y -q --disablerepo=check https://github.com/$REPO/releases/download/$PREV/taskdesk-$RPMARCH.rpm >/dev/null
      rpm -q taskdesk >/dev/null && [ -d /opt/Taskdesk ]" || fail "the old taskdesk .rpm of $PREV"
    ok "dnf: the old taskdesk package of $PREV is installed"
  fi

  # The update as a person runs it: apt upgrade (apt-get upgrade with new packages, so the transitional taskdesk can
  # bring dreamshift) and dnf upgrade, both only from our repository here (Fedora's and Ubuntu's own updates are not
  # the test's).
  from="$VA"; [ "$MODE" = rename ] && from="taskdesk $PREV"
  in_ td-apt "for i in 1 2 3; do apt-get $APT update -qq && DEBIAN_FRONTEND=noninteractive apt-get $APT upgrade --with-new-pkgs -y -qq >/dev/null && break; [ \$i = 3 ] && exit 1; sleep 20; done" || fail "apt upgrade"
  deb_ok td-apt "$VB"
  ok "apt upgrade: $from → dreamshift $VB"
  in_ td-dnf "dnf upgrade -y -q --refresh --disablerepo='*' --enablerepo=check >/dev/null" || fail "dnf upgrade"
  rpm_ok td-dnf "$VB"
  ok "dnf upgrade: $from → dreamshift $VB"
  echo "All repository checks passed."
  exit 0
fi

# live: the real repositories, as SETUP.md 6b3 tells people to use them.
[ -n "$VB" ] || fail "live needs -VersionB"
start td-apt "$UBUNTU"
in_ td-apt "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates >/dev/null"
if [ -n "$PREV" ]; then
  # The previous release's package from GitHub; a package from before the repository carries no sources file, so
  # the check adds it as SETUP.md says.
  in_ td-apt "curl -fsSLo /tmp/prev.deb https://github.com/$REPO/releases/download/$PREV/taskdesk_$DEBARCH.deb && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq /tmp/prev.deb >/dev/null"
fi
in_ td-apt "
  [ -f /usr/share/keyrings/taskdesk-archive-keyring.asc ] || install -m 644 /deploy/taskdesk.asc /usr/share/keyrings/taskdesk-archive-keyring.asc
  [ -f /etc/apt/sources.list.d/taskdesk.sources ] || install -m 644 /deploy/taskdesk.sources /etc/apt/sources.list.d/taskdesk.sources
  apt-get update -qq 2>&1 | tee /tmp/update.log
  ! grep -E '^(W|E):' /tmp/update.log
  # An installed package (taskdesk before 0.6.3) updates as a person does it; else a new install.
  if dpkg-query -W taskdesk dreamshift >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get upgrade --with-new-pkgs -y -qq -o Dpkg::Options::=--force-confnew >/dev/null
  else
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq -o Dpkg::Options::=--force-confnew dreamshift >/dev/null
  fi" || fail "apt from the real repository"
deb_ok td-apt "$VB"
ok "apt: dreamshift $VB from https://github.com/$REPO/releases/download/ desktop/${PREV:+ (updated from $PREV)}"

start td-dnf "$FEDORA"
if [ -n "$PREV" ]; then
  in_ td-dnf "dnf install -y -q https://github.com/$REPO/releases/download/$PREV/taskdesk-$RPMARCH.rpm >/dev/null"
fi
in_ td-dnf "
  [ -f /etc/yum.repos.d/taskdesk.repo ] || curl -fsSLo /etc/yum.repos.d/taskdesk.repo $SITE/linux/taskdesk.repo
  [ -f /etc/pki/rpm-gpg/RPM-GPG-KEY-taskdesk ] || curl -fsSLo /etc/pki/rpm-gpg/RPM-GPG-KEY-taskdesk $SITE/linux/taskdesk.asc
  # Without its key dnf would skip the repository and still exit 0; this makes it fail instead.
  # dnf can exit 0 without updating (#233): its output and what the repository offers show why in the log.
  echo \"taskdesk repository offers: \$(dnf repoquery -y -q --refresh --repo=taskdesk --setopt=taskdesk.skip_if_unavailable=False dreamshift)\"
  # An installed package (taskdesk before 0.6.3: dreamshift obsoletes it) updates from our repository; else a new install.
  if rpm -q taskdesk >/dev/null || rpm -q dreamshift >/dev/null; then
    dnf upgrade -y --refresh --disablerepo='*' --enablerepo=taskdesk --setopt=taskdesk.skip_if_unavailable=False
  else
    dnf install -y --refresh --setopt=taskdesk.skip_if_unavailable=False dreamshift
  fi" || fail "dnf from the real repository"
rpm_ok td-dnf "$VB"
ok "dnf: dreamshift $VB from $SITE/rpm/${PREV:+ (updated from $PREV)}"
echo "All repository checks passed."
