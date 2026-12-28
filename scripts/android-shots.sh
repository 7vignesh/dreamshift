#!/usr/bin/env bash
# Screenshots of the Android app on a running emulator (the Android workflow's `shots` job, reactivecircus/android-emulator-runner).
# Usage: scripts/android-shots.sh <apk> <out dir>. The app starts in its in-app demo (`--ez demo true`) and opens a page
# (`--es open <page>`); nothing leaves the emulator.
set -euo pipefail
apk="$1"; out="$2"
pkg=dev.dreamshift.mobile
activity="$pkg/dev.taskdesk.mobile.MainActivity"
mkdir -p "$out"
adb wait-for-device
adb install -r "$apk"
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
# A slow emulator's launcher or system UI can stop answering for a moment; its "… isn't responding" dialog then covers the
# app in every screenshot and hides it from uiautomator. No such dialogs on this run (dump_ui still answers one that shows).
adb shell settings put global hide_error_dialogs 1

shot() { adb shell screencap -p "/sdcard/$1.png"; adb pull "/sdcard/$1.png" "$out/$1.png" >/dev/null; }

read_ui() {
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null &&
    adb pull /sdcard/ui.xml "$out/ui.xml" >/dev/null
}

# The screen as uiautomator sees it. Any "… isn't responding" dialog of another app (Pixel Launcher, System UI) is answered
# with Wait first, so every wait below sees the app again instead of the dialog. Logged, so an ANR of the app itself shows.
dump_ui() {
  local at x y
  read_ui || return 1
  for _ in 1 2 3; do
    grep -Fq "t responding" "$out/ui.xml" || return 0
    grep -o 'text="[^"]*t responding"' "$out/ui.xml" | head -1 | sed 's/^/Answered Wait: /' >&2 || true
    at=$(node_center text Wait) || return 0
    read -r x y <<<"$at"
    adb shell input tap "$x" "$y"
    sleep 1
    read_ui || return 1
  done
}

# The center of the first node whose attribute (text, content-desc) is the value, ignoring case.
node_center() {
  python3 - "$out/ui.xml" "$1" "$2" <<'PYNODE'
import re
import sys
import xml.etree.ElementTree as ET

for node in ET.parse(sys.argv[1]).iter("node"):
    if node.get(sys.argv[2], "").lower() == sys.argv[3].lower():
        left, top, right, bottom = map(int, re.findall(r"\d+", node.attrib["bounds"]))
        print((left + right) // 2, (top + bottom) // 2)
        break
else:
    sys.exit(1)
PYNODE
}

start_map() {
  adb shell am force-stop "$pkg"
  adb shell am start -n "$activity" --ez demo true --es open devices
}

wait_for_map() {
  for attempt in $(seq 1 20); do
    if dump_ui && grep -Fq 'text="Dreamshift network"' "$out/ui.xml"; then return 0; fi
    # Deliver the page intent again after startup if the first frame was still the welcome page.
    if [ "$attempt" -eq 5 ]; then
      adb shell am start -n "$activity" --ez demo true --es open devices
    elif [ "$attempt" -eq 10 ]; then
      # Re-delivering the intent can leave the same activity in front throughout startup.
      shot map-before-restart
      start_map
    fi
    sleep 2
  done
  shot map-timeout
  echo "The Environments map did not load" >&2
  return 1
}

card_center() { node_center content-desc "$1"; }

tap_card() {
  # uiautomator sometimes returns an empty tree ("null root node"): dump again until the card is there.
  local at x y
  for _ in $(seq 1 10); do
    if dump_ui && at=$(card_center "$1" 2>/dev/null); then
      read -r x y <<<"$at"
      adb shell input tap "$x" "$y"
      return 0
    fi
    sleep 1
  done
  echo "Map card not found: $1" >&2
  return 1
}

show_details() {
  local width height
  read -r width height < <(adb shell wm size | tail -1 | tr -d '\r' | awk '{split($NF, size, "x"); print size[1], size[2]}')
  adb shell input swipe "$((width / 2))" "$((height * 9 / 10))" "$((width / 2))" "$((height * 2 / 5))" 400
  sleep 1
}

start_map
wait_for_map
shot 1-environments-map

tap_card "Build server"
show_details
shot 2-environments-map-details

start_map
wait_for_map
tap_card "Old box"
show_details
shot 3-environments-map-offline

open_list() {
  local page="$1" name="$2" marker="$3"
  adb shell am force-stop "$pkg"
  adb shell am start -n "$activity" --ez demo true --ez demoLists true --es open "$page"
  for attempt in $(seq 1 15); do
    if dump_ui && grep -Fq "$marker" "$out/ui.xml"; then break; fi
    if [ "$attempt" -eq 5 ]; then
      adb shell am start -n "$activity" --ez demo true --ez demoLists true --es open "$page"
    fi
    sleep 2
  done
  sleep 1
  shot "$name"
}

# The task list while the server updates itself (RestartNotice): the calm line instead of "Offline · view only".
adb shell am force-stop "$pkg"
adb shell am start -n "$activity" --ez demo true --ez demoRestart true
for attempt in $(seq 1 15); do
  if dump_ui && grep -Fq 'Updating your server' "$out/ui.xml"; then break; fi
  sleep 2
done
sleep 1
shot 8-task-list-updating
adb shell am force-stop "$pkg"

# The task list during a slow update (ListStatus): the small sync mark at the end of the open search field, then an
# old list's line.
adb shell am start -n "$activity" --ez demo true --ez demoSyncing true
for attempt in $(seq 1 15); do
  if dump_ui && grep -Fq 'Updating…' "$out/ui.xml"; then break; fi
  sleep 2
done
sleep 1
shot 8b-task-list-syncing
adb shell am force-stop "$pkg"

adb shell am start -n "$activity" --ez demo true --ez demoStaleList true
for attempt in $(seq 1 15); do
  if dump_ui && grep -Fq 'Showing the list from' "$out/ui.xml"; then break; fi
  sleep 2
done
sleep 1
shot 8c-task-list-stale
adb shell am force-stop "$pkg"

open_list connectors 4-connectors "google-work"
open_list keys 5-keys "OPENAI_API_KEY"
open_list computer 6-computer "Alice"
open_list passwords 7-passwords "Alice"

# Settings › Passwords and keys › Connect a password manager: each manager's dialog with its Step by step closed, then open
# and scrolled down (ConnectGuide.kt; the demo's guides from web/demo.json), English, then German (`--es demoLang de` last:
# the app keeps the language it was given).
pw_dialog() {
  local lang="$1" m="$2" open="$3" name="$4"
  adb shell am force-stop "$pkg"
  adb shell am start -n "$activity" --ez demo true --ez demoLists true --es open passwords --es demoPwConnect "$m" --ez demoPwGuide "$open" --es demoLang "$lang"
  for _ in $(seq 1 15); do
    if dump_ui && grep -Fq 'android.widget.EditText' "$out/ui.xml"; then break; fi
    sleep 2
  done
  sleep 1
  shot "$name-1"
  local width height
  read -r width height < <(adb shell wm size | tail -1 | tr -d '\r' | awk '{split($NF, size, "x"); print size[1], size[2]}')
  for i in 2 3 4 5; do
    adb shell input swipe "$((width / 2))" "$((height * 3 / 5))" "$((width / 2))" "$((height / 4))" 400
    sleep 1
    shot "$name-$i"
  done
}
for m in onepassword bitwarden keepassxc; do
  pw_dialog en "$m" false "9-pwguide-en-$m-closed"
  pw_dialog en "$m" true "9-pwguide-en-$m-open"
done
for m in onepassword bitwarden keepassxc; do pw_dialog de "$m" true "9-pwguide-de-$m-open"; done
adb shell am force-stop "$pkg"
rm -f "$out/ui.xml"
