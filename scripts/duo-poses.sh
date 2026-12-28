#!/usr/bin/env bash
# The iPhone Duo's poses (Mac only, local): fold, unfold and partly fold the Duo simulator around an open task and the
# ways it closes, and check that nothing is left behind. Before one split view served every pose, a pose change or a closing chat could leave
# the chat's bar buttons as empty glass circles at the bottom (docs/cards.md); every past fix covered one trigger only.
#
# Needs: the Duo simulator (iOS 27.1 runtime, a device named "Duo"), Xcode's Device Hub (the poses have no simctl
# command: this script presses Device Hub's Closed / Partially Open / Open buttons through System Events, so the
# calling app needs Accessibility), and a simulator build made with Xcode 27 (the iOS 27.1 SDK) in ios/build: Actions ›
# Store screenshots with devices ["iPhone Duo"] uploads one as `duo-simulator-app`. ios.yml builds with Xcode 26: that
# app runs in the Duo's compatibility window (narrow, upright, an iPhone layout), where none of these checks mean
# anything, so the first case stops on it.
# Writes PNGs to ios-shots/duo-poses/; exits 1 when a check finds something left behind.
# DUO_CASES="1 6" runs only those cases (case 1 makes the reference shot the others compare with). DUO_SERVE=0 uses a demo
# server that already runs (`SHOTS_ONLY=serve scripts/ios-shots.sh` in a job of its own): a short run per case then
# fits a caller that cannot wait a quarter of an hour.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/ios-shots/duo-poses"; mkdir -p "$OUT"; [ -n "${DUO_CASES:-}" ] || rm -f "$OUT"/*.png
CASES="${DUO_CASES:-1 2 3 4 5 6 7}"
DEV="${DUO_DEVICE:-$(xcrun simctl list devices available -j | python3 -c 'import json,sys; d=json.load(sys.stdin)["devices"]; print(next(x["udid"] for k,v in d.items() for x in v if x["name"] in ("Duo", "iPhone Duo")))')}"
xcrun simctl boot "$DEV" 2>/dev/null || true
xcrun simctl bootstatus "$DEV" -b >/dev/null 2>&1 || true
# DUO_APPEARANCE=dark runs the cases in dark mode (empty glass shows far more there than on white).
xcrun simctl ui "$DEV" appearance "${DUO_APPEARANCE:-light}"
open -g -a /Applications/Xcode.app/Contents/Applications/DeviceHub.app; sleep 6

# The demo server and the app (ios-shots.sh in serve mode), until this script ends.
if [ "${DUO_SERVE:-1}" != 0 ]; then
  # The warm-up shot needs a display too: the Duo has two, and simctl refuses to pick one.
  SHOTS_ONLY=serve SHOTS_DEVICE="$DEV" SHOTS_DISPLAY="${SHOTS_DISPLAY:-primary}" "$ROOT/scripts/ios-shots.sh" > "$OUT/serve.log" 2>&1 &
  SERVE=$!
  trap 'kill $SERVE 2>/dev/null; pkill -f "$ROOT/server/index.ts" 2>/dev/null || true' EXIT
  for _ in $(seq 1 180); do grep -q "^serving:" "$OUT/serve.log" 2>/dev/null && break; sleep 1; done
  grep -q "^serving:" "$OUT/serve.log" || { tail -20 "$OUT/serve.log"; echo "demo server did not start"; exit 1; }
fi
SHOT="$ROOT/ios-shots/shot.sh"

# Device Hub's pose buttons sit five levels under its window (a full walk of the window takes a minute).
pose() { "$ROOT/scripts/duo-pose.sh" "$1" || exit 1; }
# The app, launched with a task open.
launch() {
  # A close request an earlier run left behind would close the task right after the launch.
  rm -f "$(xcrun simctl get_app_container "$DEV" dev.taskdesk.mobile data 2>/dev/null)/tmp/demoCloseNow"
  # The in-app demo without its "Leave the demo" bar (-demoInApp 1), as a paired app looks: that bar is a real glass
  # capsule at the very spot where left-behind glass shows, so with it the checks could not tell the two apart.
  SHOTS_DISPLAY=primary "$SHOT" _launch 7 -demoInApp 1 -demoOpen demo-long -demoCloseWatch 1 >/dev/null 2>&1 || true; rm -f "$ROOT/ios-shots/_launch.png"
}
# The open task closes (as back, archive or "nothing else needs you" close it).
# Switch the tab as a tap on the tab bar would (tasks, todos, settings).
to_tab() { echo "$1" > "$(xcrun simctl get_app_container "$DEV" dev.taskdesk.mobile data)/tmp/demoTabNow"; sleep 4; }
close_task() { touch "$(xcrun simctl get_app_container "$DEV" dev.taskdesk.mobile data)/tmp/demoCloseNow"; sleep 4; }
# A shot of a screen that has drawn: right after a pose change the screen is still black, and a busy Mac needs more than
# the launch's wait before the app draws (a blank page). Up to a minute, then the shot as it is.
snap() {
  for _ in $(seq 1 30); do
    xcrun simctl io "$DEV" screenshot --display="$1" --mask=black "$OUT/$2.png" >/dev/null 2>&1 || true
    if [ -f "$OUT/check.py" ] && python3 -c "import sys; sys.exit(0 if float(sys.argv[1]) > 0.02 else 1)" \
      "$(python3 "$OUT/check.py" "$OUT/$2.png" .05 .85 .15 .85 2>/dev/null || echo 0)"; then
      sleep 3; xcrun simctl io "$DEV" screenshot --display="$1" --mask=black "$OUT/$2.png" >/dev/null 2>&1 || true; return 0
    fi
    sleep 2
  done
  echo "note  $2: the screen did not draw in time"
}
inner() { snap primary-1 "$1"; }
outer() { snap primary "$1"; }

FAIL=0
# The open Duo with no task open: the bottom of the right page (left of the side strip) is plain background.
# Left-behind bar buttons show there as glass circles and capsules.
cat > "$OUT/check.py" <<'PY'
import struct, sys, zlib
def png(path):
    d = open(path, 'rb').read(); i = 8; w = h = 0; ct = 0; idat = b''
    while i < len(d):
        n, t = struct.unpack('>I4s', d[i:i + 8]); c = d[i + 8:i + 8 + n]; i += 12 + n
        if t == b'IHDR': w, h, _, ct = struct.unpack('>IIBB', c[:10])
        elif t == b'IDAT': idat += c
    bpp = {2: 3, 6: 4}[ct]; raw = zlib.decompress(idat); s = w * bpp; rows = []; prev = bytearray(s); p = 0
    for _ in range(h):
        f = raw[p]; line = bytearray(raw[p + 1:p + 1 + s]); p += 1 + s
        for x in range(s):
            a = line[x - bpp] if x >= bpp else 0; b = prev[x]; cc = prev[x - bpp] if x >= bpp else 0
            if f == 1: line[x] = (line[x] + a) & 255
            elif f == 2: line[x] = (line[x] + b) & 255
            elif f == 3: line[x] = (line[x] + (a + b) // 2) & 255
            elif f == 4:
                pa, pb, pc = abs(b - cc), abs(a - cc), abs(a + b - 2 * cc)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else cc)) & 255
        rows.append(line); prev = line
    return w, h, bpp, rows
w, h, bpp, rows = png(sys.argv[1])
x0, x1, y0, y1 = map(float, sys.argv[2:6])
px = [tuple(rows[y][x * bpp:x * bpp + 3]) for y in range(int(h * y0), int(h * y1), 2) for x in range(int(w * x0), int(w * x1), 2)]
bg = sorted(px)[len(px) // 2]
# Glass is nearly the background's color: its rim and shadow differ by a few levels only.
off = sum(1 for q in px if max(abs(q[k] - bg[k]) for k in range(3)) > 5)
print(f'{off / len(px):.4f}')
PY
# The same part of two shots (fractions of their size): how much of it differs.
cat > "$OUT/diff.py" <<'PY'
import sys
# png() of check.py (its first part).
src = open(sys.argv[1]).read()
png = {}; exec(src.split('w, h, bpp, rows = png')[0], png); png = png['png']
w, h, bpp, a = png(sys.argv[2]); w2, h2, _, b = png(sys.argv[3])
if (w, h) != (w2, h2): print('1.0000'); sys.exit()
x0, x1, y0, y1 = map(float, sys.argv[4:8])
n = off = 0
for y in range(int(h * y0), int(h * y1), 2):
    for x in range(int(w * x0), int(w * x1), 2):
        n += 1; off += max(abs(a[y][x * bpp + k] - b[y][x * bpp + k]) for k in range(3)) > 5
print(f'{off / n:.4f}')
PY
# clear <shot> <what> x0 x1 y0 y1: that part of the shot (fractions of its size) is plain background.
clear() {
  local r; r="$(python3 "$OUT/check.py" "$OUT/$1.png" "$3" "$4" "$5" "$6")"
  if python3 -c "import sys; sys.exit(0 if float('$r') < 0.003 else 1)"; then echo "ok    $1 ($2 clear)"; else echo "FAIL  $1: something is drawn $2 ($r)"; FAIL=1; fi
}
# same <shot> <reference> <what> x0 x1 y0 y1: that part looks as in the reference (the same pose, freshly launched).
# Left-behind glass sits over the reply box and the list, where plain background cannot be expected.
same() {
  local r; r="$(python3 "$OUT/diff.py" "$OUT/check.py" "$OUT/$1.png" "$OUT/$2.png" "$4" "$5" "$6" "$7")"
  if python3 -c "import sys; sys.exit(0 if float('$r') < 0.01 else 1)"; then echo "ok    $1 ($3 as in $2)"; else echo "FAIL  $1: $3 differs from $2 ($r)"; FAIL=1; fi
}
# The open Duo with a task open: the bottom band of the chat column (reply box), left of the side strip. The list on the
# left may scroll differently after a pose change, so it is left out; left-behind glass reaches into the chat column.
# Nothing may sit centered at the bottom of the app, not even in the reference: a glass capsule there (a tab bar slot
# whose tab bar is in the side strip) lies over the reply box, and its lower rim reaches below Reply into a blank strip.
clear_chat_rim() { clear "$1" "below Reply on the open Duo" .39 .55 .946 .974; }
# The app fills the open Duo's inner screen: a compatibility window (an app built without the iOS 27.1 SDK) leaves the
# screen's left part black (--mask=black), the app's own background is never pure black.
wide() {
  local r; r="$(python3 - "$OUT/check.py" "$OUT/$1.png" <<'PY'
import sys
png = {}; exec(open(sys.argv[1]).read().split('w, h, bpp, rows = png')[0], png)
w, h, bpp, rows = png['png'](sys.argv[2])
px = [rows[y][x * bpp:x * bpp + 3] for y in range(int(h * .3), int(h * .7), 6) for x in range(int(w * .02), int(w * .08), 6)]
print(f'{sum(1 for q in px if max(q) == 0) / len(px):.4f}')
PY
)"
  if python3 -c "import sys; sys.exit(0 if float('$r') < 0.9 else 1)"; then echo "ok    $1 (the app fills the inner screen)"
  else echo "FAIL  $1: the app shows in a compatibility window; build it with Xcode 27 (see the top of this script)"; exit 1; fi
}
same_bottom() {
  clear_chat_rim "$1"
  same "$1" "$2" "at the bottom of the open Duo" .42 .90 .84 .99
}
# The open Duo with no task open: the bottom of the right page, left of the side strip.
clear_bottom() { clear "$1" "at the bottom of the empty right page" .45 .88 .80 .97; }
# The closed Duo with the chat open: below the reply box, above the home indicator (the back button belongs in the strip).
clear_under_reply() { clear "$1" "under the reply box" .30 .60 .945 .965; }

# 1. Open: a task closes in the split view.
case1() {
  # The first launch after unfolding may find the inner screen still dark: the reference is the second.
  pose Open; launch; launch; inner 1-open-chat; wide 1-open-chat; clear_chat_rim 1-open-chat; launch; inner 1-open-chat-again; same_bottom 1-open-chat-again 1-open-chat; close_task; inner 1-closed-task; clear_bottom 1-closed-task
}
# 2. Open → Closed → Open → Closed → Open with a task open, then it closes.
case2() {
  launch; pose Closed; outer 2-closed-chat; clear_under_reply 2-closed-chat; pose Open; inner 2-reopened-chat; same_bottom 2-reopened-chat 1-open-chat; pose Closed; outer 2-closed-again; clear_under_reply 2-closed-again; pose Open
  inner 2-open-chat; same_bottom 2-open-chat 1-open-chat; close_task; inner 2-closed-task; clear_bottom 2-closed-task
}
# 3. Closed: back to the list, then unfold.
case3() {
  pose Closed; launch; close_task; outer 3-closed-list; pose Open; inner 3-opened-list; clear_bottom 3-opened-list
}
# 4. Partly folded and back with a task open, then it closes.
case4() {
  launch; pose "Partially Open"; inner 4-partly-chat; pose Open; inner 4-open-chat; same_bottom 4-open-chat 1-open-chat; pose Closed; outer 4-closed-chat; clear_under_reply 4-closed-chat; pose Open
  inner 4-reopened-chat; same_bottom 4-reopened-chat 1-open-chat; close_task; inner 4-closed-task; clear_bottom 4-closed-task
}
# 5. Folded and unfolded while the app is in the background, then the task closes.
case5() {
  pose Closed; launch; xcrun simctl launch "$DEV" com.apple.Preferences >/dev/null; sleep 2
  pose Open; xcrun simctl launch "$DEV" dev.taskdesk.mobile >/dev/null; sleep 4; inner 5-back-chat; same_bottom 5-back-chat 1-open-chat
  close_task; inner 5-closed-task; clear_bottom 5-closed-task
}
# 6. Launched folded with a task open, then unfolded (the phone mostly lives folded).
case6() {
  pose Closed; launch; outer 6-closed-chat; clear_under_reply 6-closed-chat; pose Open; inner 6-unfolded-chat; same_bottom 6-unfolded-chat 1-open-chat
  pose "Partially Open"; pose Open; inner 6-unfolded-again; same_bottom 6-unfolded-again 1-open-chat
}

# Another tab while folded (To-dos has a search field, which the system puts at the bottom), back to the chat, unfold.
case7() {
  pose Closed; launch; to_tab todos; to_tab tasks; outer 7-closed-chat; clear_under_reply 7-closed-chat
  pose Open; inner 7-unfolded-chat; same_bottom 7-unfolded-chat 1-open-chat
  to_tab todos; to_tab settings; to_tab tasks; inner 7-tabs-open; same_bottom 7-tabs-open 1-open-chat
}
for c in $CASES; do "case$c"; done
echo "shots: $OUT"
exit $FAIL
