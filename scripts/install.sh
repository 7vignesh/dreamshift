#!/usr/bin/env bash
# Sets up Dreamshift on this Mac: checks what it needs, builds the UI, installs the background service (launchd),
# the Mac app (~/Applications/Taskdesk.app), the ui-walkthrough skill and the update job. Safe to run again.
#
# The service runs its own copy of the repo (~/.taskdesk/app, the trunk of origin), like a server runs /srv/taskdesk/app:
# a checkout you work in (branches, edits, agents) never changes what runs. Run from such a checkout, this script hands
# over to scripts/update-mac.sh, which brings the copy to the newest trunk and runs the copy's install.sh.
# TASKDESK_INSTALL_HERE=1 installs this checkout itself instead (developing Dreamshift with pnpm watch / pnpm restart;
# the update job is then off). That choice is kept in ~/.taskdesk/install-here: install.sh in that checkout then stays
# there, until update-mac.sh goes back to the copy. A service that still runs a checkout from before (no such file)
# moves to the copy.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# TASKDESK_* also as DREAMSHIFT_* (the product is being renamed; scripts/envalias.sh says which value wins).
if [ -f "$ROOT/scripts/envalias.sh" ]; then . "$ROOT/scripts/envalias.sh"; dreamshift_env_mirror; fi
APP_DIR="${TASKDESK_APP_DIR:-$HOME/.taskdesk/app}"
HERE_FILE="$HOME/.taskdesk/install-here"
if [ "${TASKDESK_INSTALL_HERE:-0}" = 1 ] && [ "$ROOT" != "$APP_DIR" ]; then
  mkdir -p "$HOME/.taskdesk"
  printf '%s\n' "$ROOT" > "$HERE_FILE"
fi
# Git hooks of this checkout: private-scan before every commit and push (keeps hooks set up before).
"$ROOT/scripts/git-hooks.sh" || true
if [ "${TASKDESK_INSTALL_HERE:-0}" != 1 ] && [ "$ROOT" != "$APP_DIR" ] && [ -x "$ROOT/scripts/update-mac.sh" ] \
  && [ "$(cat "$HERE_FILE" 2>/dev/null)" != "$ROOT" ]; then
  echo "Dreamshift runs its own copy in $APP_DIR (merged code only); this checkout stays yours to work in."
  exec "$ROOT/scripts/update-mac.sh"
fi
cd "$ROOT"
LABEL="dev.taskdesk.service"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
APP="$HOME/Applications/Taskdesk.app"
SKILL="$HOME/.claude/skills/ui-walkthrough"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$1"; }
fail() { printf '  \033[31m✗\033[0m %s\n' "$1"; progress failed null "$1"; exit 1; }
# Update Now's steps for the open app (scripts/update-mac.sh sets TASKDESK_PROGRESS_FILE; web/updateprogress.ts).
progress() {  # progress <phase> [percent] [message]
  [ -n "${TASKDESK_PROGRESS_FILE:-}" ] || return 0
  local msg="${3:-}"
  msg="${msg//\\/}"
  msg="${msg//\"/}"
  printf '{"phase":"%s","percent":%s,"message":"%s","at":%s}\n' "$1" "${2:-null}" "$msg" "$(date +%s)" >"$TASKDESK_PROGRESS_FILE.tmp" 2>/dev/null \
    && mv -f "$TASKDESK_PROGRESS_FILE.tmp" "$TASKDESK_PROGRESS_FILE" 2>/dev/null || true
}

echo "Checking this Mac"
[ "$(uname)" = Darwin ] || fail "Dreamshift runs on macOS only."
command -v node >/dev/null || fail "Node.js is missing. Install Node 22.18 or newer (brew install node)."
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
  || fail "Node $(node -v) is too old. Dreamshift runs .ts files directly and needs Node 22.18 or newer (brew upgrade node)."
ok "Node $(node -v)"
if ! command -v pnpm >/dev/null; then
  if command -v corepack >/dev/null; then corepack enable pnpm >/dev/null 2>&1 || true; fi
  command -v pnpm >/dev/null || fail "pnpm is missing. Install it: npm install -g pnpm"
fi
ok "pnpm $(pnpm -v)"
if command -v claude >/dev/null; then ok "Claude Code $(claude --version 2>/dev/null | head -1)"; else warn "Claude Code is missing. Install it: curl -fsSL https://claude.ai/install.sh | bash, then run claude once and sign in."; fi
if [ -d "/Applications/Google Chrome.app" ] || [ -d "$HOME/Applications/Google Chrome.app" ]; then ok "Google Chrome"; else warn "Google Chrome is missing. Agents use it to check their work."; fi
if command -v ffmpeg >/dev/null; then ok "ffmpeg"; else warn "ffmpeg is missing (UI videos need it): brew install ffmpeg"; fi
NODE="$(command -v node)"
mkdir -p "$HOME/.taskdesk" "$HOME/Applications" "$HOME/Library/LaunchAgents"

echo "Building"
progress installing
pnpm install --silent
progress building
pnpm build >/dev/null
ok "UI built (dist/)"
# pnpm can skip Electron's download in a fresh clone (its build script, from the store's cache): fetch it then.
[ -d node_modules/electron/dist/Electron.app ] || node node_modules/electron/install.js >/dev/null || fail "Electron did not download: node node_modules/electron/install.js"

# A link of ours: it points into a Dreamshift checkout (this one, or the one Dreamshift ran from before it moved).
ours() { local t; t="$(readlink "$1" 2>/dev/null)" || return 1; case "$t" in "$ROOT"/*) return 0 ;; */"$2") [ -x "${t%/"$2"}/scripts/install.sh" ] ;; *) return 1 ;; esac; }

# 0. The ui-walkthrough skill: agents record a short video of every UI change. A skill you already have stays.
if [ -e "$SKILL" ] && ! ours "$SKILL" skills/ui-walkthrough; then
  ok "ui-walkthrough skill: your own copy in $SKILL stays"
else
  mkdir -p "$HOME/.claude/skills"
  ln -sfn "$ROOT/skills/ui-walkthrough" "$SKILL"
  (cd "$ROOT/skills/ui-walkthrough" && npm install --silent --no-audit --no-fund && npx --yes playwright install chromium >/dev/null 2>&1) \
    && ok "ui-walkthrough skill linked and installed" || warn "ui-walkthrough: install failed; run npm install && npx playwright install chromium in skills/ui-walkthrough"
fi

# 1. Service: always on, restarts after a crash or a login.
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$ROOT/server/index.ts</string></array>
  <key>AssociatedBundleIdentifiers</key><array><string>dev.taskdesk.app</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$HOME/.taskdesk/service.log</string>
  <key>StandardErrorPath</key><string>$HOME/.taskdesk/service.log</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$HOME/.local/bin:$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
    <key>SHELL</key><string>${SHELL:-/bin/zsh}</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
</dict></plist>
PL
# The service runs server/ directly: a restart is needed only when that code, the dependencies or this job changed.
# A UI-only update keeps it (and the tasks on this Mac) running; the open window reloads itself from dist/. The web/ and
# kit/ files the service imports are its code too (scripts/service-files.mjs); when that list cannot be made, it restarts.
# shellcheck source=scripts/update-channel.sh
. "$ROOT/scripts/update-channel.sh"
SHARED_OK=1
td_service_files "$ROOT" || SHARED_OK=0
SERVICE_STAMP="$(cat "$PLIST" package.json pnpm-lock.yaml; find server electron/server.cjs ${TD_SERVICE_FILES[@]+"${TD_SERVICE_FILES[@]}"} -type f ! -name '*.test.ts' -print0 | LC_ALL=C sort -z | xargs -0 cat)"
SERVICE_STAMP="$(printf '%s' "$SERVICE_STAMP" | shasum | cut -c1-40)"
SERVICE_STAMP_FILE="$HOME/.taskdesk/service.build"
if [ "${FORCE_SERVICE:-0}" != 1 ] && [ "$SHARED_OK" = 1 ] && [ "$(cat "$SERVICE_STAMP_FILE" 2>/dev/null)" = "$SERVICE_STAMP" ] && launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  ok "Service: unchanged, keeps running"
elif [ -n "${TASKDESK_RESTART_MARK:-}" ]; then
  # Run through the Mac channel (run_on_mac, a card's "Run on Mac"): the service carries that channel, so restarting
  # it now would cut it before this command's result reaches the server. The Mac agent restarts it right after.
  mkdir -p "$(dirname "$TASKDESK_RESTART_MARK")"
  printf '%s\n' "$ROOT/scripts/restart-service.sh" > "$TASKDESK_RESTART_MARK"
  ok "Service: restarts as soon as the server has this command's result"
elif [ "${XPC_SERVICE_NAME:-}" = "$LABEL" ]; then
  # Inside the service (Dreamshift's terminal or an agent on this Mac): a bootout ends every process of the service's
  # job, this script too. So the restart waits for the end of this script (below), and runs in a job of its own.
  RESTART_AT_END=1
  ok "Service: restarts when this script is done"
else
  progress restarting
  "$ROOT/scripts/restart-service.sh"
fi
printf '%s\n' "$SERVICE_STAMP" > "$SERVICE_STAMP_FILE"

# 1a. Mac guard helper: the dialog that approves a request of the server here, with Touch ID (native/macguard.swift,
# started by the service: server/macguardmac.ts). Built again only when its source changed. Without swiftc the
# approval stays on the iPhone.
GUARD_BIN="$HOME/.taskdesk/bin/taskdesk-guard"
GUARD_STAMP="$(shasum native/macguard.swift | cut -c1-40)"
if [ "$(cat "$GUARD_BIN.build" 2>/dev/null)" != "$GUARD_STAMP" ] || [ ! -x "$GUARD_BIN" ]; then
  mkdir -p "$(dirname "$GUARD_BIN")"
  if swiftc -O native/macguard.swift -o "$GUARD_BIN.new" 2>/dev/null; then
    mv "$GUARD_BIN.new" "$GUARD_BIN"
    printf '%s\n' "$GUARD_STAMP" > "$GUARD_BIN.build"
    ok "Mac guard: Touch ID on this Mac"
  else
    warn "Mac guard: swiftc missing (xcode-select --install); approvals stay on the iPhone"
  fi
fi

# 1a'. Website logins helper: this Mac's Secure Enclave key for on-request logins, approved here with Touch ID
# (native/loginskey.swift, started by the service: server/loginsmac.ts; docs/logins.md "On the Mac"). The key itself
# lives in ~/.taskdesk/logins-key.json and survives a rebuild (the Secure Enclave, not the binary, holds it).
LOGINS_BIN="$HOME/.taskdesk/bin/taskdesk-logins"
LOGINS_STAMP="$(shasum native/loginskey.swift | cut -c1-40)"
if [ "$(cat "$LOGINS_BIN.build" 2>/dev/null)" != "$LOGINS_STAMP" ] || [ ! -x "$LOGINS_BIN" ]; then
  mkdir -p "$(dirname "$LOGINS_BIN")"
  if swiftc -O native/loginskey.swift -o "$LOGINS_BIN.new" 2>/dev/null; then
    mv "$LOGINS_BIN.new" "$LOGINS_BIN"
    printf '%s\n' "$LOGINS_STAMP" > "$LOGINS_BIN.build"
    ok "Website logins: Touch ID on this Mac"
  else
    warn "Website logins: swiftc missing (xcode-select --install); logins on request stay on the iPhone"
  fi
fi

# Apple speech helper: Apple's built-in on-device speech to text as a dictation engine (native/applespeech.swift,
# run by the service: server/speech/apple.ts). It needs the macOS 26 SDK to build (Xcode 26 or its command line tools)
# and macOS 26 to run; without them dictation keeps its other engines. Never fails the install.
SPEECH_BIN="$HOME/.taskdesk/bin/taskdesk-applespeech"
SPEECH_STAMP="$(shasum native/applespeech.swift | cut -c1-40)"
if [ "$(cat "$SPEECH_BIN.build" 2>/dev/null)" != "$SPEECH_STAMP" ] || [ ! -x "$SPEECH_BIN" ]; then
  mkdir -p "$(dirname "$SPEECH_BIN")"
  if swiftc -O native/applespeech.swift -o "$SPEECH_BIN.new" 2>/dev/null; then
    mv "$SPEECH_BIN.new" "$SPEECH_BIN"
    printf '%s\n' "$SPEECH_STAMP" > "$SPEECH_BIN.build"
    ok "Apple speech to text: built (needs macOS 26 to run)"
  else
    rm -f "$SPEECH_BIN.new"
    warn "Apple speech to text: needs the macOS 26 SDK (Xcode 26); dictation keeps its other engines"
  fi
fi

# 1a''. The signed logins helper (docs/logins.md, "Bound to the signed helper"): each desktop release publishes the
# helper signed with Dreamshift's Developer ID and its keychain group (scripts/mac-sign.mjs step 7). Its key lives in
# that group, so no other program on this Mac can use it, and its Touch ID approvals count without the Computer
# guard. The release whose zip names this checkout's helper source is fetched once and checked (signature, notarized
# Developer ID, the group); the service prefers it (server/loginsmac.ts). Until a release has this source (a new
# helper is released within the hour), a signed helper of before stays. TASKDESK_SIGNED_LOGINS=0 skips it.
LOGINS_APP="$HOME/.taskdesk/bin/TaskdeskLogins.app"
LOGINS_SHORT="$(printf %s "$LOGINS_STAMP" | cut -c1-12)"
if [ "${TASKDESK_SIGNED_LOGINS:-1}" != 0 ] && [ "$(cat "$LOGINS_APP.build" 2>/dev/null)" != "$LOGINS_SHORT" ]; then
  LARCH="$(uname -m)"; [ "$LARCH" = x86_64 ] && LARCH=x64
  LNAME="TaskdeskLogins-$LOGINS_SHORT-darwin-$LARCH.zip"
  # The rolling edge release first (every master build's files, docs/RELEASING.md "The desktop app"), then the newest
  # releases (a beta or stable, and the desktop-v… releases from before).
  LAPI="https://api.github.com/repos/${TASKDESK_RELEASES_REPO:-dreamshiftdev/dreamshift}/releases"
  LURL="$( { curl -fsSL --max-time 20 "$LAPI/tags/desktop-edge"; curl -fsSL --max-time 20 "$LAPI?per_page=30"; } 2>/dev/null \
    | grep -o "\"browser_download_url\": *\"https://[^\"]*/$LNAME\"" | head -1 | sed 's/.*"\(https:[^"]*\)"$/\1/')"
  if [ -n "$LURL" ]; then
    LTMP="$(mktemp -d)"
    # Each tool's whole output is read first and matched after: under pipefail, `tool | grep -q` fails when grep stops
    # at the first match and the tool then dies of SIGPIPE (exit 141), which refused every good helper.
    LAPP="$LTMP/x/TaskdeskLogins.app"
    if curl -fsSL --max-time 120 "$LURL" -o "$LTMP/h.zip" && ditto -x -k "$LTMP/h.zip" "$LTMP/x" \
      && codesign --verify --strict "$LAPP" 2>/dev/null \
      && LSIG="$(codesign -dvv "$LAPP" 2>&1)" \
      && LENT="$(codesign -d --entitlements - --xml "$LAPP" 2>/dev/null)" \
      && LGK="$(spctl -a -t exec -vv "$LAPP" 2>&1)" \
      && printf '%s\n' "$LSIG" | grep '^Identifier=dev.taskdesk.app.logins$' >/dev/null \
      && printf '%s\n' "$LSIG" | grep '^Authority=Developer ID Application:' >/dev/null \
      && printf '%s\n' "$LENT" | grep 'dev.taskdesk.logins' >/dev/null \
      && printf '%s\n' "$LGK" | grep 'source=Notarized Developer ID' >/dev/null; then
      rm -rf "$LOGINS_APP.new" && mv "$LTMP/x/TaskdeskLogins.app" "$LOGINS_APP.new" && rm -rf "$LOGINS_APP" && mv "$LOGINS_APP.new" "$LOGINS_APP"
      printf '%s\n' "$LOGINS_SHORT" > "$LOGINS_APP.build"
      ok "Website logins: Dreamshift's signed helper (its key stays with it)"
    else
      warn "Website logins: the signed helper of the release did not pass its checks; the one built here stays"
    fi
    rm -rf "$LTMP"
  fi
fi

# 1b. Updates: every 5 minutes the job dev.taskdesk.update brings the copy to the newest trunk (scripts/update-mac.sh
# --auto): a merge is live within minutes, the open app shows "New version ready"; an update that restarts the service
# waits up to 10 min for a moment without a running agent session. Only for the copy: a checkout installed with
# TASKDESK_INSTALL_HERE=1 is yours to update. TASKDESK_AUTO_UPDATE=0 turns the job off.
UPLABEL="dev.taskdesk.update"
UPPLIST="$HOME/Library/LaunchAgents/$UPLABEL.plist"
if [ "$ROOT" = "$APP_DIR" ] && [ "${TASKDESK_AUTO_UPDATE:-1}" != 0 ]; then
  UPNEW="$(cat <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$UPLABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$ROOT/scripts/update-mac.sh</string><string>--auto</string></array>
  <key>StartInterval</key><integer>300</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$HOME/.taskdesk/update.log</string>
  <key>StandardErrorPath</key><string>$HOME/.taskdesk/update.log</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$HOME/.local/bin:$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
</dict></plist>
PL
)"
  if [ "$(cat "$UPPLIST" 2>/dev/null)" != "$UPNEW" ]; then
    printf '%s\n' "$UPNEW" > "$UPPLIST"
    # Inside the job itself a bootout would end this run: the new plist then loads at the next login.
    if [ "${XPC_SERVICE_NAME:-}" != "$UPLABEL" ]; then
      launchctl bootout "gui/$(id -u)/$UPLABEL" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$UPPLIST" 2>/dev/null || true
    fi
  fi
  launchctl print "gui/$(id -u)/$UPLABEL" >/dev/null 2>&1 || launchctl bootstrap "gui/$(id -u)" "$UPPLIST" 2>/dev/null || true
  # launchd does not fire its interval on every Mac: the desktop app starts the job when it has not run for 15 min
  # (electron/launchd.cjs).
  ok "Updates: every 5 minutes from origin's trunk (log ~/.taskdesk/update.log)"
elif [ -f "$UPPLIST" ]; then
  launchctl bootout "gui/$(id -u)/$UPLABEL" 2>/dev/null || true
  rm -f "$UPPLIST"
  ok "Updates: job off (this checkout is yours to update; scripts/update-mac.sh goes back to the copy)"
fi

# Dictation: Apple Speech on this Mac by default (the desktop app, Settings › Voice), no download. WITH_DICTATION=1
# installs the older local path as before: whisper.cpp with large-v3-turbo, the Silero voice detector and the Qwen3-4B
# clean-up (about 3.5 GB). Settings › Voice also offers smaller local models that fit this Mac.
if [ "${WITH_DICTATION:-0}" = 1 ]; then
  command -v whisper-server >/dev/null || brew install whisper-cpp >/dev/null || echo "Dictation: install whisper-cpp with brew"
  M="$HOME/.taskdesk/models"; mkdir -p "$M"
  HF="https://huggingface.co/ggerganov/whisper.cpp/resolve/main"
  W="ggml-large-v3-turbo-q5_0.bin"
  [ -f "$M/$W" ] || { curl -fL -o "$M/$W.part" "$HF/$W" && mv "$M/$W.part" "$M/$W"; } || echo "Dictation: model download failed; run install.sh again"
  [ -f "$M/ggml-silero-v5.1.2.bin" ] || { curl -fL -o "$M/silero.part" "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin" && mv "$M/silero.part" "$M/ggml-silero-v5.1.2.bin"; } || echo "Dictation: voice detector download failed; run install.sh again"
  # AI clean-up of dictated text (filler words, self-corrections): llama.cpp with Qwen3-4B, also on this Mac (2.5 GB).
  command -v llama-server >/dev/null || brew install llama.cpp >/dev/null || echo "Dictation: install llama.cpp with brew (AI clean-up off)"
  Q="Qwen3-4B-Instruct-2507-Q4_K_M.gguf"
  [ -f "$M/$Q" ] || { curl -fL -C - -o "$M/$Q.part" "https://huggingface.co/bartowski/Qwen_Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen_$Q" && mv "$M/$Q.part" "$M/$Q"; } || echo "Dictation: clean-up model download failed; run install.sh again"
fi

# 2. App: Electron with our main file, renamed to Dreamshift. Most updates change only the UI or the server (the open
# window reloads itself), so the app is rebuilt only when its own files changed. Then it is built off to the side,
# swapped in while closed for a moment, registered again (else the Dock can show the plain Electron icon) and opened
# again when it was open.
# An optional server address (TASKDESK_URL; a server on the Dreamshift network joins with TASKDESK_JOIN, at the end) is
# remembered across app updates. Without it the app opens the local service.
if [ -n "${TASKDESK_URL:-}" ]; then
  SERVER_FILE="$HOME/Library/Application Support/Taskdesk/server.json" node -e 'require("./electron/server.cjs").write(process.env.SERVER_FILE, process.env.TASKDESK_URL)'
  ok "App server: $TASKDESK_URL"
fi
# Sign with a stable identity: macOS then keeps the Accessibility and Input Monitoring permissions (window
# tiling, fn key, paste) over updates. An ad-hoc signature is tied to the exact build, so after each app rebuild
# the old entry in System Settings stays on but no longer matches, and macOS asks again. Without an Apple
# certificate, a self-signed local one ("Dreamshift Local Signing" in the login keychain, made once; an existing
# "Taskdesk Local Signing" certificate from before the rename is reused so macOS keeps every permission across the
# update) does the same: the permission then follows the identifier and that certificate. Untrusted is fine for codesign by its hash.
LOCAL_SIGN="Dreamshift Local Signing"
LEGACY_LOCAL_SIGN="Taskdesk Local Signing"
local_sign_id() {
  local ids id
  ids=$(security find-identity -p codesigning 2>/dev/null || true)
  id=$(printf '%s\n' "$ids" | awk -v n="\"$LOCAL_SIGN\"" 'index($0, n) {print $2; exit}')
  [ -n "$id" ] || id=$(printf '%s\n' "$ids" | awk -v n="\"$LEGACY_LOCAL_SIGN\"" 'index($0, n) {print $2; exit}')
  printf '%s\n' "$id"
}
# An Apple certificate counts only while Apple has not revoked it: macOS moves an app signed with a revoked one to
# the Trash as malware ("Malware removed and moved to the Trash"). `find-identity -v` still lists a revoked one as
# valid, so each is checked with OCSP (offline the check passes, as before). "Apple Development: Created via API" are
# the throwaway certificates of Xcode's cloud signing, which the TestFlight workflow revokes within the hour
# (scripts/asc-dev-certs.mjs): never used here. SIGN_ID is the certificate's SHA-1 hash, so a renewed certificate of
# the same name also rebuilds the app (the hash is in APP_STAMP).
apple_sign_id() {
  local hash name pem
  pem=$(mktemp)
  security find-identity -v -p codesigning 2>/dev/null \
    | awk -F'"' '/Apple Development|Developer ID Application/ && !/Created via API/ {split($1, a, " "); print a[2] "\t" $2}' \
    | while IFS=$'\t' read -r hash name; do
        security find-certificate -a -Z -p -c "$name" 2>/dev/null \
          | awk -v h="$hash" '/^SHA-1 hash:/ {on = ($3 == h); next} on && /BEGIN CERT/ {p = 1} p {print} p && /END CERT/ {exit}' > "$pem"
        [ -s "$pem" ] && security verify-cert -c "$pem" -p codeSign -R ocsp -L -q >/dev/null 2>&1 && { echo "$hash"; break; }
      done
  rm -f "$pem"
}
SIGN_ID=$(apple_sign_id || true)
if [ -z "$SIGN_ID" ] && [ "${TASKDESK_ADHOC_SIGN:-0}" != 1 ]; then
  SIGN_ID=$(local_sign_id || true)
  if [ -z "$SIGN_ID" ]; then
    # The system's LibreSSL: a .p12 from OpenSSL 3+ (Homebrew) is refused by `security import`.
    T=$(mktemp -d)
    printf '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=%s\n[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n' "$LOCAL_SIGN" > "$T/c.cnf"
    P12PASS=$(/usr/bin/openssl rand -hex 16)
    if /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -keyout "$T/k.pem" -out "$T/c.pem" -days 7300 -config "$T/c.cnf" >/dev/null 2>&1 \
      && /usr/bin/openssl pkcs12 -export -inkey "$T/k.pem" -in "$T/c.pem" -out "$T/id.p12" -passout "pass:$P12PASS" -name "$LOCAL_SIGN" >/dev/null 2>&1 \
      && security import "$T/id.p12" -k "$HOME/Library/Keychains/login.keychain-db" -P "$P12PASS" -T /usr/bin/codesign >/dev/null 2>&1; then
      SIGN_ID=$(local_sign_id || true)
      [ -n "$SIGN_ID" ] && ok "App signing: made the local certificate \"$LOCAL_SIGN\" (login keychain). Allow Dreamshift once more in Accessibility; it then stays over updates."
    fi
    rm -rf "$T"
    [ -n "$SIGN_ID" ] || warn "App signing: no local certificate; ad hoc (macOS asks for Accessibility again after each app update)"
  fi
fi
# Every file of electron/ except tests: a new module is in the app without a change here (a fixed list once left
# connect.cjs out, and the app stopped at start with "Cannot find module './connect.cjs'").
APP_FILES=()
for f in electron/*.cjs electron/*.html; do
  case "$f" in *.test.cjs) ;; *) APP_FILES+=("$f") ;; esac
done
# What the app is made of; the recipe number goes up when this section builds the app differently.
# The Dreamshift network's helper (electron/mesh.cjs, docs/mesh.md) is built from mesh/ with Go when it is here.
MESH_FILES=(mesh/go.mod mesh/go.sum mesh/meshclient/meshclient.go mesh/cmd/taskdesk-net/main.go mesh/cmd/taskdesk-net/build-tags)
# Without Go on the PATH, the pinned one of scripts/mesh-go.sh (a cache of this person, SHA-256 checked).
GO_BIN="$(command -v go 2>/dev/null || true)"
[ -n "$GO_BIN" ] || GO_BIN="$( (ROOT="$PWD"; . ./scripts/mesh-go.sh; mesh_go_bin >&2; echo "$GO") 2>/dev/null || true)"
HAS_GO=0
[ -n "$GO_BIN" ] && HAS_GO=1
# The app's version is Dreamshift's own (package.json), like the Windows and Linux builds; part of the stamp, so a release
# rebuilds the app once and it never shows an old number.
APP_VERSION="$(node -p "require('./package.json').version")"
APP_STAMP="recipe 7 | v$APP_VERSION | ${SIGN_ID:-adhoc} | go $HAS_GO | $(cat "${APP_FILES[@]}" "${MESH_FILES[@]}" native/fnkey.swift native/allowpanel.swift assets/Taskdesk.icns assets/Taskdesk.png assets/Dreamshift.png node_modules/electron/package.json | shasum | cut -c1-40)"
STAMP_FILE="$APP/Contents/Resources/app/.build"
if [ -d "$APP" ] && [ "${FORCE_APP:-0}" != 1 ] && [ "$(cat "$STAMP_FILE" 2>/dev/null)" = "$APP_STAMP" ]; then
  ok "App: unchanged, stays open ($APP)"
else
  progress app
  STAGE_DIR="$HOME/.taskdesk/app-build"
  STAGE="$STAGE_DIR/Taskdesk.app"
  rm -rf "$STAGE_DIR"
  mkdir -p "$STAGE_DIR"
  cp -R node_modules/electron/dist/Electron.app "$STAGE"
  mkdir -p "$STAGE/Contents/Resources/app"
  cp "${APP_FILES[@]}" "$STAGE/Contents/Resources/app/"
  # fn key helper for dictation (needs the Xcode command line tools).
  swiftc -O native/fnkey.swift -o "$STAGE/Contents/Resources/app/taskdesk-fn" 2>/dev/null || echo "Dictation: swiftc missing, fn key off"
  # The drag helper next to System Settings for the permissions (electron/allowpanel.cjs); without it the Allow buttons
  # open the pane alone.
  swiftc -O native/allowpanel.swift -o "$STAGE/Contents/Resources/app/taskdesk-allow" 2>/dev/null || echo "Permissions: swiftc missing, no drag helper"
  # The Dreamshift network's helper: join a server with an invite link.
  if [ "$HAS_GO" = 1 ]; then
    (cd mesh && CGO_ENABLED=0 "$GO_BIN" build -trimpath -tags "$(cat cmd/taskdesk-net/build-tags)" -ldflags='-s -w' -o "$STAGE/Contents/Resources/app/taskdesk-net" ./cmd/taskdesk-net) || echo "Dreamshift network: the helper did not build, invite links off"
  else
    echo "Dreamshift network: Go could not be installed (scripts/mesh-go.sh), invite links off"
  fi
  printf '{"name":"taskdesk","productName":"Taskdesk","version":"%s","main":"main.cjs"}\n' "$APP_VERSION" > "$STAGE/Contents/Resources/app/package.json"
  printf '%s\n' "$APP_STAMP" > "$STAGE/Contents/Resources/app/.build"
  cp assets/Dreamshift.icns "$STAGE/Contents/Resources/electron.icns"  # the bundle icon is Dreamshift (scripts/desktop-mac.mjs)
  # The v0.6.0 brand icons the app switches the Dock to after the reveal (electron/brand.cjs brandIconPath): main.cjs
  # looks in <its folder>/../assets, which is Contents/Resources/assets here. Without them the Dock kept Taskdesk.
  mkdir -p "$STAGE/Contents/Resources/assets"
  cp assets/Taskdesk.png assets/Dreamshift.png "$STAGE/Contents/Resources/assets/"
  P="$STAGE/Contents/Info.plist"
  # Shown as Dreamshift the way the release build does it (scripts/desktop-mac.mjs, infoPlistEdits, #5346): the
  # unlocalized CFBundleName and CFBundleDisplayName stay Taskdesk, the file's name (Taskdesk.app); any other value
  # makes Finder take the app for one the person renamed and show "Taskdesk". The name a person reads comes from each
  # .lproj's InfoPlist.strings (localizedNames), which LSHasLocalizedDisplayName makes Finder, the Dock and the menu use.
  /usr/libexec/PlistBuddy -c "Set :CFBundleName Taskdesk" -c "Set :CFBundleDisplayName Taskdesk" -c "Set :CFBundleIdentifier dev.taskdesk.app" \
    -c "Set :CFBundleShortVersionString $APP_VERSION" -c "Set :CFBundleVersion $APP_VERSION" "$P"
  /usr/libexec/PlistBuddy -c "Delete :CFBundleAlternateNames" "$P" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :CFBundleAlternateNames array" -c "Add :CFBundleAlternateNames:0 string Dreamshift" "$P"
  /usr/libexec/PlistBuddy -c "Add :LSHasLocalizedDisplayName bool true" "$P" 2>/dev/null || /usr/libexec/PlistBuddy -c "Set :LSHasLocalizedDisplayName true" "$P"
  NAMES="$(node --input-type=module -e 'import { localizedNames } from "./scripts/desktop-mac.mjs"; process.stdout.write(localizedNames())')"
  for L in "$STAGE"/Contents/Resources/*.lproj; do [ -d "$L" ] && printf '%s\n' "$NAMES" > "$L/InfoPlist.strings"; done
  # taskdesk:// links (invite links from Settings › Environments › Add) open with this app (main.cjs, open-url),
  # and dreamshift:// ones, the product's new name (electron/deeplink.cjs).
  /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" -c "Add :CFBundleURLTypes:0 dict" -c "Add :CFBundleURLTypes:0:CFBundleURLName string Dreamshift" \
    -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string taskdesk" \
    -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:1 string dreamshift" "$P" 2>/dev/null || true
  [ -n "$SIGN_ID" ] && codesign --force --sign "$SIGN_ID" -i dev.taskdesk.fn "$STAGE/Contents/Resources/app/taskdesk-fn" 2>/dev/null || true
  [ -n "$SIGN_ID" ] && [ -f "$STAGE/Contents/Resources/app/taskdesk-allow" ] && { codesign --force --sign "$SIGN_ID" -i dev.taskdesk.allow "$STAGE/Contents/Resources/app/taskdesk-allow" 2>/dev/null || true; }
  [ -f "$STAGE/Contents/Resources/app/taskdesk-net" ] && { codesign --force --sign "${SIGN_ID:--}" -i dev.taskdesk.net "$STAGE/Contents/Resources/app/taskdesk-net" 2>/dev/null || true; }
  codesign --force --deep --sign "${SIGN_ID:--}" "$STAGE" 2>/dev/null || codesign --force --deep --sign - "$STAGE" 2>/dev/null || true
  # From ad hoc to a stable signature: the old permission entries match no build any more but still show as on, so
  # they go once; the app then asks, and the person allows it one last time.
  if [ -n "$SIGN_ID" ] && grep -q '| adhoc |' "$STAMP_FILE" 2>/dev/null; then
    for svc in Accessibility ListenEvent; do tccutil reset "$svc" dev.taskdesk.app >/dev/null 2>&1 || true; tccutil reset "$svc" dev.taskdesk.fn >/dev/null 2>&1 || true; done
    ok "App permissions: reset once for the new signature; allow Dreamshift in Accessibility when macOS asks"
  fi

  # Swap: the open app closes only now, for the moment of the move, and opens again right after.
  WAS_OPEN=0
  if pgrep -f "$APP/Contents/MacOS/" >/dev/null 2>&1; then
    WAS_OPEN=1
    osascript -e 'tell application id "dev.taskdesk.app" to quit' 2>/dev/null || true
    for _ in $(seq 1 40); do pgrep -f "$APP/Contents/MacOS/" >/dev/null 2>&1 || break; sleep 0.25; done
    pkill -f "$APP/Contents/MacOS/" 2>/dev/null || true
  fi
  rm -rf "$APP.old"
  [ -d "$APP" ] && mv "$APP" "$APP.old"
  mv "$STAGE" "$APP"
  rm -rf "$APP.old" "$STAGE_DIR"
  LSREG=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
  [ -x "$LSREG" ] && "$LSREG" -f "$APP" >/dev/null 2>&1 || true
  touch "$APP"
  if [ "$WAS_OPEN" = 1 ]; then
    open "$APP" 2>/dev/null || true
    ok "App: updated and opened again ($APP)"
  else
    ok "App: $APP"
  fi
fi

# The service runs the new version now; what follows (kit setup, Cua Driver) is its own step in the update panel.
progress finishing

# 3. Dreamshift's command line (kit/): it updates with this checkout. `dreamshift` on the PATH points here (also when
# Dreamshift moved to its own copy), and its old name `taskdesk` until 2027-06-30 (CLI_COMPAT_UNTIL, kit/lib/cliname.mjs;
# after it the kit's start removes that link); a Mac with saved choices gets its setup again (launchd jobs, hooks,
# connectors).
DS_LINK="$HOME/.local/bin/dreamshift"
TD_LINK="$HOME/.local/bin/taskdesk"
if { [ ! -e "$DS_LINK" ] && [ ! -L "$DS_LINK" ]; } || ours "$DS_LINK" kit/bin/dreamshift; then mkdir -p "$HOME/.local/bin"; ln -sfn "$ROOT/kit/bin/dreamshift" "$DS_LINK"; fi
if [ "${TASKDESK_COMPAT_TODAY:-$(date -u +%Y%m%d)}" -le 20270630 ] && { [ ! -e "$TD_LINK" ] || ours "$TD_LINK" kit/bin/taskdesk; }; then
  mkdir -p "$HOME/.local/bin"; ln -sfn "$ROOT/kit/bin/taskdesk" "$TD_LINK"
fi
node "$ROOT/kit/bin/dreamshift" _migrate >"$HOME/.taskdesk/kit-migrate.log" 2>&1 || warn "Kit: moving the old settings failed, see ~/.taskdesk/kit-migrate.log"
if [ -f "$HOME/.config/taskdesk/config.json" ]; then
  if TASKDESK_KIT_UPDATE=1 node "$ROOT/kit/bin/dreamshift" setup >"$HOME/.taskdesk/kit-setup.log" 2>&1; then ok "Kit: setup done (log ~/.taskdesk/kit-setup.log)"
  else echo "Kit: setup failed, see ~/.taskdesk/kit-setup.log"; fi
fi
# 4. Computer use: Cua Driver (MIT, github.com/trycua/cua) with its official installer, so agents can use Mac apps in the
# background. Only when it is missing (this script runs every 5 minutes on the update job): CuaDriver.app goes to
# /Applications, a `cua-driver` link to ~/.local/bin. Never the optional perception extension (AGPL). The two permissions
# (Accessibility, Screen Recording) are the person's: the welcome tour and the setup checklist walk through them.
# A failed download is tried again after a day, never makes the install fail. TASKDESK_CUA=0 turns it off.
CUA_FAIL="$HOME/.taskdesk/cua-install-failed"
if [ "${TASKDESK_CUA:-1}" = 0 ]; then :
elif [ -d /Applications/CuaDriver.app ] && [ -x "$HOME/.local/bin/cua-driver" ]; then ok "Cua Driver: installed"
elif [ -n "$(find "$CUA_FAIL" -mtime -1 2>/dev/null)" ]; then warn "Cua Driver: the last install failed; trying again tomorrow (or: rm $CUA_FAIL, then run this script)"
else
  echo "Installing Cua Driver (computer use)"
  if /bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)" -- --no-connect --no-test --no-modify-path </dev/null >"$HOME/.taskdesk/cua-install.log" 2>&1 \
    && [ -d /Applications/CuaDriver.app ]; then
    rm -f "$CUA_FAIL"; ok "Cua Driver: installed (log ~/.taskdesk/cua-install.log). Allow it in the welcome tour or the setup checklist."
  else
    date > "$CUA_FAIL"; warn "Cua Driver: install failed, see ~/.taskdesk/cua-install.log. Computer use stays off; run this script again to retry."
  fi
fi
# Keep it current (newest stable release out for 3 days, once a day): scripts/cua-maintain.sh, also run by update-mac.sh
# when there is nothing new of Dreamshift.
"$ROOT/scripts/cua-maintain.sh" || true
# Its connector, for every agent session (only when not there yet; the kit may be missing on a Mac that is not moved to it yet).
if [ -d /Applications/CuaDriver.app ] && [ -L "$DS_LINK" ] && [ "$(readlink "$DS_LINK")" = "$ROOT/kit/bin/dreamshift" ]; then
  if node "$ROOT/kit/bin/dreamshift" list 2>/dev/null | grep -Eq '^cua-driver +registered'; then ok "Cua Driver: connector there"
  else node "$ROOT/kit/bin/dreamshift" add cua-driver >"$HOME/.taskdesk/cua-connector.log" 2>&1 && ok "Cua Driver: connector added" || warn "Cua Driver: connector not added, see ~/.taskdesk/cua-connector.log"
  fi
fi
# Refresh the Dreamshift Chrome Bridge extension files when already configured (keeps config.js untouched).
if [ -f "$HOME/.taskdesk/chrome-extension/config.js" ] && [ -d "$ROOT/chrome-extension/extension" ]; then
  # Every file but config.js (and the example): the popup, confirm page and icons came with the store version.
  ( cd "$ROOT/chrome-extension/extension" && find . -type f ! -name config.js ! -name config.example.js ! -name '.*' -print0 \
      | while IFS= read -r -d '' f; do mkdir -p "$HOME/.taskdesk/chrome-extension/$(dirname "$f")" && cp "$f" "$HOME/.taskdesk/chrome-extension/$f" || exit 1; done ) \
    && ok "Chrome extension: updated" || warn "Chrome extension: could not update files"
fi
if [ "${RESTART_AT_END:-0}" = 1 ]; then "$ROOT/scripts/restart-service.sh" --detached; fi
# A Dreamshift server's invite link (taskdesk://join?…: the end of its setup, Settings › Environments › Add › Add computer, or
# `sudo taskdesk-join` on it): the app joins that server's network and opens on it. It asks once, naming the server
# (open-url in electron/main.cjs), the same as pasting the link with File › Server › Add Server….
JOINING=0
if [ -n "${TASKDESK_JOIN:-}" ]; then
  case "$TASKDESK_JOIN" in
    taskdesk://join\?*)
      if [ -d "$APP" ] && open -a "$APP" "$TASKDESK_JOIN" 2>/dev/null; then
        JOINING=1; ok "App: joining your server (click Join in the app)"
      else
        warn "App: could not open the invite link; open Dreamshift and paste it with File › Server › Add Server…"
      fi ;;
    *) warn "TASKDESK_JOIN is not an invite link (taskdesk://join?…); open Dreamshift and paste the link with File › Server › Add Server…" ;;
  esac
fi
echo
echo "Done. Open Dreamshift:  open \"$APP\""
echo "Log: ~/.taskdesk/service.log. The welcome tour starts on the first open."
if [ "$JOINING" = 0 ]; then
  echo "Have a Dreamshift server? Paste its invite link (taskdesk://join?…) in the app: the welcome tour's "Dreamshift is already on my server", or File › Server › Add Server…"
fi
echo
echo "Dreamshift is open source. If it saves you time, a star helps others find it: https://github.com/dreamshiftdev/dreamshift"
