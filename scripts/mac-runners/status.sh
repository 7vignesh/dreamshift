#!/usr/bin/env bash
# Sets the label mac-runner:ready on the merge queue's status issue while one of the team's own Macs
# (self-hosted runner with the label td-mac) is online and idle, and takes it off when none is.
# ios.yml reads the label (no secret needed) and builds on such a Mac, else on GitHub's macos-26.
# Runs every 2 min from a systemd user timer (setup.sh). Reads the runners with GH_RUNNER_ADMIN_TOKEN
# (fine-grained, this repository only, Administration read/write; its own API quota); changes the label with
# the normal gh login, only when the state changes.
set -euo pipefail
repo="${MAC_RUNNERS_REPO:-dreamshiftdev/dreamshift}"
issue="${MAC_RUNNERS_ISSUE:-975}"
state="$HOME/.local/state/taskdesk-mac-runners"; mkdir -p "$state"
# A read that fails (no token, an expired one, GitHub not answering) counts as no idle Mac. The label would otherwise
# stay as it was, and ios.yml would keep sending master's builds to a Mac that may be asleep or unplugged, where they
# wait in the queue. The label comes off first; then this run fails, so the timer's unit shows it.
unread=""; idle=""
tok="$(taskdesk secret get GH_RUNNER_ADMIN_TOKEN)" || unread=1
if [ -z "$unread" ]; then
  idle="$(GH_TOKEN="$tok" gh api "repos/$repo/actions/runners" --jq \
    '[.runners[] | select(.status=="online" and .busy==false and ([.labels[].name] | index("td-mac")))] | map(.name) | join(",")')" || { unread=1; idle=""; }
fi
want=off; [ -n "$idle" ] && want=ready
printf '%s %s idle=%s%s\n' "$(date -Is)" "$want" "$idle" "${unread:+ (read failed)}" >"$state/last"
[ "$(cat "$state/label" 2>/dev/null)" = "$want" ] && exit "${unread:-0}"
if [ "$want" = ready ]; then
  gh issue edit "$issue" -R "$repo" --add-label mac-runner:ready >/dev/null
else
  gh issue edit "$issue" -R "$repo" --remove-label mac-runner:ready >/dev/null
fi
echo "$want" >"$state/label"
echo "mac-runner:ready -> $want ($idle)"
exit "${unread:-0}"
