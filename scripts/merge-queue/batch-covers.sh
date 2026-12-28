#!/usr/bin/env bash
# Whether a merge_group commit was already tested as part of a batch (README.md, "Batches"): exit 0 when its files (the
# git tree) are exactly those of a commit of a queue-batch/* branch whose CI passed. Any doubt or API error: exit 1, and
# ci.yml runs everything. Usage: batch-covers.sh <commit>. Env: GITHUB_REPOSITORY, GH_TOKEN (contents and actions: read).
#
# Only a `push` run of ci.yml in this repository counts, so a fork cannot make one: its runs are `pull_request` runs.
set -euo pipefail
repo="repos/${GITHUB_REPOSITORY:?}"
tree="$(gh api "$repo/git/commits/${1:?}" --jq .tree.sha)" || exit 1
[ -n "$tree" ] || exit 1
heads="$(gh api "$repo/git/matching-refs/heads/queue-batch/" --jq '.[] | "\(.object.sha) \(.ref)"')" || exit 1
while read -r head ref; do
  [ -n "$head" ] || continue
  # The batch's own commits: everything it adds to master, one per PR.
  trees="$(gh api "$repo/compare/master...$head?per_page=100" --jq '.commits[].commit.tree.sha')" || continue
  grep -qx "$tree" <<< "$trees" || continue
  # The run ends a moment after its last job, "CI passed", which the bot waits for: give it up to 30 s.
  for _ in 1 2 3 4 5 6; do
    state="$(gh api "$repo/actions/workflows/ci.yml/runs?head_sha=$head&event=push&per_page=5" \
      --jq "[.workflow_runs[] | select(.head_repository.full_name == \"$GITHUB_REPOSITORY\" and \"refs/heads/\" + .head_branch == \"$ref\")][0] | .conclusion // .status // \"\"")" || exit 1
    case "$state" in in_progress|queued) sleep 5 ;; *) break ;; esac
  done
  if [ "$state" = success ]; then
    where="the whole batch"
    [ "$(tail -n 1 <<< "$trees")" = "$tree" ] || where="a state inside the batch"
    echo "CI passed on ${ref#refs/heads/} (${head:0:8}), exactly these files are $where: skipping the core jobs."
    exit 0
  fi
done <<< "$heads"
echo "No tested batch has exactly these files: running everything."
exit 1
