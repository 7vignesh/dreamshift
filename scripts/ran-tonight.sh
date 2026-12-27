#!/usr/bin/env bash
# Exit 0 when this workflow already had its scheduled run tonight. The nightly builds have a cron time every hour of the
# night, since GitHub starts scheduled runs hours late and drops most of them: the first that starts does the night's build, the others
# stop here. The night begins at 00:00 UTC (not "some hours ago": a late run would then stop the next night's build).
# A cancelled run does not count, a failed one gets one more try, and no answer from GitHub means "not yet" (exit 1).
# Usage: ran-tonight.sh <workflow file>. Env: REPO, GH_TOKEN (actions: read), GITHUB_RUN_ID.
set -euo pipefail
since="$(date -u +%Y-%m-%dT00:00:00Z)"
ran="$(gh api "repos/${REPO:?}/actions/workflows/${1:?}/runs?event=schedule&created=>=$since&per_page=20" \
  --jq "[.workflow_runs[] | select(.id < ${GITHUB_RUN_ID:?} and .conclusion != \"cancelled\")] | (map(select(.conclusion != \"failure\")) + .[1:])[0].html_url // empty")" || exit 1
[ -n "$ran" ] || exit 1
echo "Tonight's scheduled run was $ran"
