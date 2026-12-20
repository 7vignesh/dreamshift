#!/usr/bin/env bash
# Checks the Linux packages of the desktop app on a clean Linux (CI), the way scripts/windows-install-check.ps1 checks
# the Windows installer. Needs a display (xvfb-run) and, for the .deb, sudo.
#
#   1. The AppImage of build A, "installed" in ~/Applications, starts once (TASKDESK_SMOKE=1) with version A.
#   2. Started for real, it makes itself a desktop app: the menu entry with the taskdesk:// handler, its icon and the
#      sign-in start (electron/linux.cjs), with an isolated HOME.
#   3. Its updater (electron/updater.cjs setupLinux, TASKDESK_UPDATE_TEST=1) finds version B, downloads it, checks its
#      SHA-256 and swaps it in; the swapped AppImage starts with version B. B is a folder with build B's AppImage
#      (served with a releases list of its own on 127.0.0.1), or `github`: the real rolling release desktop-edge.
#   4. A wrong SHA-256 is refused and leaves the AppImage as it was (folder B only).
#   5. The .deb of build A installs (apt), starts, and has the launcher, the menu entry and the setuid sandbox.
#
#   scripts/linux-install-check.sh -A dist-desktop/a -VersionA 0.0.1 -B dist-desktop/b -VersionB 0.0.2
#   scripts/linux-install-check.sh -A previous -VersionA 0.2.40 -B github -VersionB 0.2.41 -NoDeb
set -euo pipefail

A="" VA="" B="" VB="" DEB=1
while [ $# -gt 0 ]; do
  case "$1" in
    -A) A="$2"; shift 2 ;;
    -VersionA) VA="$2"; shift 2 ;;
    -B) B="$2"; shift 2 ;;
    -VersionB) VB="$2"; shift 2 ;;
    -NoDeb) DEB=0; shift ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
[ -n "$A" ] && [ -n "$VA" ] || { echo "usage: $0 -A <dir> -VersionA X.Y.Z [-B <dir>|github -VersionB X.Y.Z] [-NoDeb]" >&2; exit 2; }

case "$(uname -m)" in aarch64|arm64) ARCH=aarch64; DEBARCH=arm64 ;; *) ARCH=x86_64; DEBARCH=amd64 ;; esac
IMG="Taskdesk-$ARCH.AppImage"
ok() { echo "ok: $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

WORK="$(mktemp -d)"
SERVER_PID=""
APP_PID=""
cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# A home of its own: the checks see only what the app wrote.
export HOME="$WORK/home"
mkdir -p "$HOME/Applications"
unset XDG_CONFIG_HOME XDG_DATA_HOME
export TASKDESK_URL=http://127.0.0.1:9
APP="$HOME/Applications/$IMG"
cp "$A/$IMG" "$APP"
chmod +x "$APP"

smoke() { # <AppImage> <version>
  local out
  out="$(TASKDESK_SMOKE=1 timeout 120 "$1" 2>&1)" || { echo "$out" >&2; fail "$1 did not start"; }
  echo "$out" | grep -q "\[smoke\] ok: linux, $2," || { echo "$out" >&2; fail "$1 is not version $2"; }
}

# 1. Starts, version A.
smoke "$APP" "$VA"
ok "AppImage $VA starts"

# 2. Started for real: menu entry, handler, icon, sign-in start.
"$APP" >"$WORK/run.log" 2>&1 &
APP_PID=$!
for _ in $(seq 1 60); do
  [ -f "$HOME/.local/share/applications/taskdesk.desktop" ] && [ -f "$HOME/.config/autostart/taskdesk.desktop" ] && break
  sleep 1
done
kill "$APP_PID" 2>/dev/null || true
wait "$APP_PID" 2>/dev/null || true
APP_PID=""
entry="$HOME/.local/share/applications/taskdesk.desktop"
[ -f "$entry" ] || { cat "$WORK/run.log" >&2; fail "no menu entry"; }
grep -qx "Exec=$APP %U" "$entry" || fail "menu entry starts $(grep '^Exec=' "$entry")"
# dreamshift:// too (the product's new name, electron/deeplink.cjs) in builds from then on; build A may be an older release.
grep -qxE 'MimeType=x-scheme-handler/taskdesk;(x-scheme-handler/dreamshift;)?' "$entry" || fail "menu entry has no taskdesk:// handler"
[ -f "$HOME/.local/share/icons/hicolor/512x512/apps/taskdesk.png" ] || fail "no icon"
grep -qx "Exec=$APP" "$HOME/.config/autostart/taskdesk.desktop" || fail "sign-in start: $(cat "$HOME/.config/autostart/taskdesk.desktop")"
if command -v xdg-mime >/dev/null; then
  h="$(xdg-mime query default x-scheme-handler/taskdesk || true)"
  [ "$h" = taskdesk.desktop ] || fail "taskdesk:// opens with '$h'"
  ok "taskdesk:// opens Dreamshift"
  if grep -q 'x-scheme-handler/dreamshift;' "$entry"; then
    h="$(xdg-mime query default x-scheme-handler/dreamshift || true)"
    [ "$h" = taskdesk.desktop ] || fail "dreamshift:// opens with '$h'"
    ok "dreamshift:// opens Dreamshift"
  fi
fi
ok "menu entry, icon and sign-in start"

# 3. Update A → B through the app's own updater.
if [ -n "$B" ]; then
  [ -n "$VB" ] || fail "-B needs -VersionB"
  # Build B is a new build: on the edge channel until a promotion (electron/updater.cjs, docs/RELEASING.md).
  export TASKDESK_UPDATE_CHANNEL=edge
  if [ "$B" = github ]; then
    unset TASKDESK_UPDATE_API
    # GitHub answers the app's anonymous releases call with 403 once the runner's shared address used up its 60 calls
    # an hour, which failed this check about every second run. With a token (CI's GH_TOKEN) the real list is fetched
    # here and served as is on 127.0.0.1; the downloads still come from GitHub.
    if [ -n "${GH_TOKEN:-}" ]; then
      srv="$WORK/gh"
      mkdir -p "$srv"
      # The edge channel reads the rolling release desktop-edge (electron/updater.cjs); a list of its own holds it.
      curl -fsS -H "Authorization: Bearer $GH_TOKEN" -H 'Accept: application/vnd.github+json' \
        "https://api.github.com/repos/${GITHUB_REPOSITORY:-dreamshiftdev/dreamshift}/releases/tags/desktop-edge" -o "$srv/edge.json" \
        || fail "could not read GitHub's release desktop-edge"
      node -e 'const fs = require("fs"); fs.writeFileSync(process.argv[2], JSON.stringify([JSON.parse(fs.readFileSync(process.argv[1], "utf8"))]))' "$srv/edge.json" "$srv/releases.json"
      port=$((20000 + RANDOM % 20000))
      (cd "$srv" && exec python3 -m http.server "$port" --bind 127.0.0.1) >/dev/null 2>&1 &
      SERVER_PID=$!
      for _ in $(seq 1 30); do curl -fs "http://127.0.0.1:$port/releases.json" >/dev/null && break; sleep 0.5; done
      export TASKDESK_UPDATE_API="http://127.0.0.1:$port/releases.json"
    fi
  else
    # The releases list GitHub would give, for build B in a folder, on 127.0.0.1.
    srv="$WORK/srv"
    mkdir -p "$srv/download"
    cp "$B/$IMG" "$srv/download/$IMG"
    (cd "$srv/download" && sha256sum "$IMG" > SHA256SUMS)
    port=$((20000 + RANDOM % 20000))
    base="http://127.0.0.1:$port"
    # Both shapes, as on GitHub while apps from before are bridged (until LEGACY_UNTIL, electron/updater.cjs): the
    # rolling release desktop-edge that a new app reads, and a release desktop-v<B> of its own that an app from before
    # (A from before the change, e.g. in the desktop smoke) reads.
    assets='[{"name":"'"$IMG"'","browser_download_url":"'"$base/download/$IMG"'"},{"name":"SHA256SUMS","browser_download_url":"'"$base/download/SHA256SUMS"'"}]'
    cat > "$srv/releases.json" <<JSON
[{"tag_name":"desktop-edge","draft":false,"prerelease":true,"body":"<!-- desktop: desktop-v$VB -->","html_url":"$base/page","assets":$assets},
 {"tag_name":"desktop-v$VB","draft":false,"prerelease":false,"body":"<!-- bridge -->","html_url":"$base/page","assets":$assets}]
JSON
    (cd "$srv" && exec python3 -m http.server "$port" --bind 127.0.0.1) >/dev/null 2>&1 &
    SERVER_PID=$!
    for _ in $(seq 1 30); do curl -fs "$base/releases.json" >/dev/null && break; sleep 0.5; done
    export TASKDESK_UPDATE_API="$base/releases.json"

    # 4. First a wrong hash: refused, the AppImage stays A.
    good="$(cat "$srv/download/SHA256SUMS")"
    echo "$(printf '0%.0s' $(seq 1 64))  $IMG" > "$srv/download/SHA256SUMS"
    if TASKDESK_UPDATE_TEST=1 timeout 300 "$APP" >"$WORK/bad.log" 2>&1; then cat "$WORK/bad.log" >&2; fail "a wrong SHA-256 was taken"; fi
    grep -q 'SHA-256 does not match' "$WORK/bad.log" || { cat "$WORK/bad.log" >&2; fail "no SHA-256 refusal"; }
    smoke "$APP" "$VA"
    for f in "$HOME/Applications"/.*.part; do [ -e "$f" ] && fail "a partial download was left: $f"; done
    ok "wrong SHA-256 refused, $VA kept"
    echo "$good" > "$srv/download/SHA256SUMS"
  fi
  TASKDESK_UPDATE_TEST=1 timeout 600 "$APP" >"$WORK/update.log" 2>&1 || { cat "$WORK/update.log" >&2; fail "update to $VB failed"; }
  grep -q "\[update-test\] ready $VB" "$WORK/update.log" || { cat "$WORK/update.log" >&2; fail "update did not reach $VB"; }
  smoke "$APP" "$VB"
  ok "AppImage updated itself $VA → $VB"
fi

# 5. The .deb (the package dreamshift; until 2027-03-31 also the old launcher taskdesk-desktop, linux.OLD_NAMES_UNTIL).
if [ "$DEB" = 1 ]; then
  deb="$(cd "$A" && pwd)/taskdesk_$DEBARCH.deb"
  [ -f "$deb" ] || fail "no $deb"
  sudo apt-get install -y -qq "$deb" >/dev/null
  [ -x /usr/bin/dreamshift-desktop ] || fail "no /usr/bin/dreamshift-desktop"
  if [ "$(date -u +%Y%m%d)" -le 20270331 ]; then [ -x /usr/bin/taskdesk-desktop ] || fail "no /usr/bin/taskdesk-desktop (old name)"; fi
  [ "$(stat -c %a /opt/Dreamshift/chrome-sandbox)" = 4755 ] || fail "chrome-sandbox is $(stat -c %a /opt/Dreamshift/chrome-sandbox)"
  [ "$(stat -c %U /opt/Dreamshift/chrome-sandbox)" = root ] || fail "chrome-sandbox not owned by root"
  grep -q 'MimeType=x-scheme-handler/taskdesk;' /usr/share/applications/taskdesk.desktop || fail "deb menu entry has no handler"
  grep -qx 'Exec=/usr/bin/dreamshift-desktop %U' /usr/share/applications/taskdesk.desktop || fail "deb menu entry does not start dreamshift-desktop"
  [ "$(cat /opt/Dreamshift/resources/package-type)" = deb ] || fail "package-type"
  # The setuid sandbox works: no --no-sandbox here.
  smoke /usr/bin/dreamshift-desktop "$VA"
  ok ".deb $VA installs and starts (with the sandbox)"
  sudo apt-get remove -y -qq dreamshift >/dev/null
  [ ! -e /usr/bin/dreamshift-desktop ] && [ ! -e /usr/bin/taskdesk-desktop ] || fail ".deb did not uninstall"
  ok ".deb uninstalls"
fi
echo "All Linux install checks passed."
