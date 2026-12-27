#!/usr/bin/env bash
# Says whether .github/workflows/testflight.yml builds (the job "decide"): writes build=true|false to $GITHUB_OUTPUT.
# A push or a run by hand always builds. The nightly run builds master's head only when:
#   - the newest commit on master that touches the app (the workflow's push paths) has no ios-b tag on it or after it,
#   - no scheduled run since 00:00 UTC built already (there is a cron time every hour of the night, GitHub drops most),
#   - no other TestFlight run is waiting or running (it builds the change, or replaces itself with a newer one), and
#   - no earlier run of a commit that carries the change got a runner: such a run built and failed for real (or
#     uploaded and only missed its tag), and that needs a fix or a run by hand, not a new try every night. Runs GitHub
#     dropped from the queue ("not acquired by Runner", cancelled before a runner) never got one, so they are tried again.
# Env: EVENT (github.event_name), REPO, GH_TOKEN (actions: read), GITHUB_SHA. Needs the full history with tags.
set -euo pipefail
out="${GITHUB_OUTPUT:-/dev/stdout}"
decide() { echo "build=$1" >> "$out"; echo "Build: $1 ($2)"; [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "TestFlight build: $1 ($2)" >> "$GITHUB_STEP_SUMMARY"; exit 0; }

[ "${EVENT:-}" = schedule ] || decide true "${EVENT:-push}"

wf=.github/workflows/testflight.yml
# The push paths of the workflow, so this list never drifts from it.
mapfile -t paths < <(awk '/^    paths:/{p=1;next} p&&/^      - /{gsub(/^      - |'\''/,"");print;next} p{exit}' "$wf")
[ "${#paths[@]}" -gt 0 ] || { echo "No push paths found in $wf" >&2; exit 1; }
pathspec=()
for p in "${paths[@]}"; do pathspec+=(":(glob)$p"); done

head="${GITHUB_SHA:?}"
change="$(git log -1 --format=%H "$head" -- "${pathspec[@]}")"
[ -n "$change" ] || decide false "no app change on master"

# Built: an ios-b tag on the change or on a commit after it.
while read -r tag; do
  sha="$(git rev-list -n 1 "$tag")"
  if git merge-base --is-ancestor "$change" "$sha" 2>/dev/null; then decide false "${change:0:8} is in $tag"; fi
done < <(git tag -l 'ios-b*' --sort=-version:refname | head -20)

runs="$(gh api "repos/$REPO/actions/workflows/testflight.yml/runs?per_page=50" \
  -q '.workflow_runs[] | "\(.id) \(.status) \(.head_sha) \(.event) \(.head_branch) \(.created_at)"')"
tonight="$(date -u +%Y-%m-%dT00:00:00Z)"
while read -r id status sha event branch created; do
  [ -n "$id" ] || continue
  [ "$id" = "${GITHUB_RUN_ID:-}" ] && continue
  # A run by hand on another branch never uploads (the environment deploys from master only): a dry run of a pull
  # request (`-f dry_run=true`). It neither holds up nor counts as a build of master's change.
  [ "$event" = workflow_dispatch ] && [ "$branch" != master ] && continue
  case "$status" in
    queued|in_progress|waiting|pending|requested) decide false "run $id is $status" ;;
  esac
  carries=true
  git merge-base --is-ancestor "$change" "$sha" 2>/dev/null || carries=false
  night=false
  if [ "$event" = schedule ] && [[ "$created" > "$tonight" ]]; then night=true; fi
  [ "$carries$night" != falsefalse ] || continue
  got="$(gh api "repos/$REPO/actions/runs/$id/jobs" -q '[.jobs[] | select(.name == "Build and upload" and (.runner_name // "") != "")] | length')"
  [ "$got" != 0 ] || continue
  [ "$carries" = true ] || decide false "run $id was tonight's build"
  decide false "run $id of ${sha:0:8} built on a runner; fix it or run the workflow by hand"
done <<< "$runs"

decide true "${change:0:8} has no build yet"
