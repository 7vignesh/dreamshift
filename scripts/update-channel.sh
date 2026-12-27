# shellcheck shell=bash
# Update channel of a Dreamshift install, shared by update-mac.sh and update-server.sh (sourced, not run), and what counts
# as a change of the service (td_service_same, td_service_files; install.sh and install-server.sh use them too).
#
#   stable  the newest release tag vX.Y.Z (the default for a new install from the public repository)
#   beta    the newest beta tag vX.Y.Z-beta.N, or the newest vX.Y.Z when that is newer (beta gets every release too)
#   edge    the newest commit of origin's trunk: every merge goes live within minutes (the maintainers' own installs)
#   trunk   the old name of edge, accepted everywhere (channel files from before say it; keep until at least 2027-06-30)
#
# Where the channel comes from, first match wins:
#   1. TASKDESK_UPDATE_CHANNEL=stable|beta|edge in the environment
#   2. the channel file (Mac: ~/.taskdesk/update-channel, server: /etc/taskdesk/update-channel), one word
#   3. an install that existed before channels did: edge (it kept following the trunk, as before)
#   4. scripts/update-channel.default in the checkout (a local, untracked file of a maintainer: edge)
#   5. stable
# Every case writes the result into a missing channel file (case 1 too), so a later change of the repository does not switch an install.
# Switching: write the other word into the file. No channel ever goes back to an older commit: moving from edge to
# beta or stable stays on the running commit until a tag is newer than it.

# td_channel_word <word>: the channel a word names (trunk is edge), nothing for an unknown word.
td_channel_word() {
  case "$1" in
    stable | beta | edge) printf '%s\n' "$1" ;;
    trunk) printf 'edge\n' ;;
  esac
}

# td_update_channel <channel file> <existing install: 0|1> <checkout dir>: prints the channel (stable, beta or edge).
td_update_channel() {
  local file="$1" existing="$2" dir="$3" c="${TASKDESK_UPDATE_CHANNEL:-}" w
  if [ -z "$c" ] && [ -f "$file" ]; then c="$(tr -d ' \t\r\n' < "$file")"; fi
  if [ -z "$c" ]; then
    if [ "$existing" = 1 ]; then
      c=edge
    elif [ -f "$dir/scripts/update-channel.default" ]; then
      c="$(tr -d ' \t\r\n' < "$dir/scripts/update-channel.default")"
    fi
    c="$(td_channel_word "$c")"
    [ -n "$c" ] || c=stable
    { mkdir -p "$(dirname "$file")" && printf '%s\n' "$c" > "$file"; } 2>/dev/null || true
  fi
  w="$(td_channel_word "$c")"
  if [ -z "$w" ]; then
    echo "Unknown update channel \"$c\" (in TASKDESK_UPDATE_CHANNEL or $file): use stable, beta or edge." >&2
    return 2
  fi
  # A new install started with TASKDESK_UPDATE_CHANNEL (curl … | sudo TASKDESK_UPDATE_CHANNEL=beta bash) keeps that
  # channel: the timer's later runs have no such variable and read the file.
  if [ ! -f "$file" ]; then { mkdir -p "$(dirname "$file")" && printf '%s\n' "$w" > "$file"; } 2>/dev/null || true; fi
  printf '%s\n' "$w"
}

# The newest release tag of the tag names on stdin: vX.Y.Z only (no pre-releases), compared as numbers.
td_newest_release() {
  { grep -E '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || true; } | sed 's/^v//' \
    | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 | sed '/./s/^/v/'
}

# The newest tag for beta of the tag names on stdin: vX.Y.Z-beta.N or vX.Y.Z, compared as versions (a release X.Y.Z is
# newer than every X.Y.Z-beta.N; the betas of one version by their number). Other pre-releases are left out.
td_newest_beta() {
  { grep -E '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-beta\.(0|[1-9][0-9]*))?$' || true; } \
    | sed -E 's/^v([0-9]+)\.([0-9]+)\.([0-9]+)-beta\.([0-9]+)$/\1 \2 \3 0 \4 &/; s/^v([0-9]+)\.([0-9]+)\.([0-9]+)$/\1 \2 \3 1 0 &/' \
    | sort -k1,1n -k2,2n -k3,3n -k4,4n -k5,5n | tail -n 1 | awk '{print $6}'
}

# td_release_branch_ref <git function> <X.Y>: prints the commit of the trusted release/X.Y branch, or returns 1.
# When the checkout has an origin remote, only origin/release/X.Y is trusted (never a local branch).
td_release_branch_ref() {
  local git="$1" xy="$2" ref
  if "$git" remote get-url origin >/dev/null 2>&1; then
    ref="refs/remotes/origin/release/$xy"
  else
    ref="refs/heads/release/$xy"
  fi
  "$git" rev-parse -q --verify "$ref^{commit}" 2>/dev/null
}

# td_on_release_branch <git function> <commit>: returns 0 when <commit> is on a trusted release/X.Y branch.
td_on_release_branch() {
  local git="$1" commit="$2" prefix ref
  if "$git" remote get-url origin >/dev/null 2>&1; then
    prefix="refs/remotes/origin/release/"
  else
    prefix="refs/heads/release/"
  fi
  while IFS= read -r ref; do
    [ -n "$ref" ] || continue
    case "${ref#"$prefix"}" in
      *[!0-9.]*) continue ;;
    esac
    if printf '%s\n' "${ref#"$prefix"}" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' \
      && "$git" merge-base --is-ancestor "$commit" "$ref" 2>/dev/null; then
      return 0
    fi
  done < <("$git" for-each-ref --format='%(refname)' "$prefix" 2>/dev/null)
  return 1
}

# td_commit_version <git function> <commit>: package.json's X.Y.Z version at <commit>, or empty.
td_commit_version() {
  local git="$1" commit="$2"
  "$git" show "$commit:package.json" 2>/dev/null \
    | sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' | head -n 1
}

# td_version_gt <a> <b>: returns 0 when plain version X.Y.Z <a> is strictly greater than <b>.
td_version_gt() {
  local a="$1" b="$2"
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" != "$b" ] \
    && [ "$(printf '%s\n%s\n' "$a" "$b" | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)" = "$a" ]
}

# td_update_is_forward <git function> <from commit> <to commit>
# Returns 0 when moving from <from> to <to> never goes back: same-branch descendant, or a newer version across a
# diverged hotfix release/X.Y branch (e.g. v0.4.1 on release/0.4 → v0.5.0 or edge on master).
td_update_is_forward() {
  local git="$1" cur="$2" new="$3" cur_v new_v
  [ "$cur" = "$new" ] && return 0
  if "$git" merge-base --is-ancestor "$cur" "$new" 2>/dev/null; then return 0; fi
  if "$git" merge-base --is-ancestor "$new" "$cur" 2>/dev/null; then return 1; fi
  cur_v="$(td_commit_version "$git" "$cur")"
  new_v="$(td_commit_version "$git" "$new")"
  td_version_gt "$new_v" "$cur_v"
}

# td_update_target <git function> <channel> <running commit or ""> <trunk commit>
# Prints "<commit> <label>": what to install. edge: the trunk commit (label "trunk"). stable: the newest release tag;
# beta: the newest beta or release tag. The tag must be on the trunk or on its own release/X.Y branch (a hotfix);
# when the running commit is already at or ahead of it (an install that came from edge, or from a newer beta), the
# running commit is kept. A tag on exactly the running commit is always accepted (nothing to install).
# Returns 4 when the channel has no tag yet, 5 when its newest tag is neither on the trunk nor on release/X.Y.
td_update_target() {
  local git="$1" ch="$2" cur="$3" trunk="$4" tag new xy rb
  case "$ch" in edge | trunk) printf '%s %s\n' "$trunk" trunk; return 0 ;; esac
  if [ "$ch" = beta ]; then
    tag="$("$git" tag -l 'v*' | td_newest_beta)"
  else
    tag="$("$git" tag -l 'v*' | td_newest_release)"
  fi
  [ -n "$tag" ] || return 4
  new="$("$git" rev-parse "$tag^{commit}")"
  xy="$(printf '%s\n' "$tag" | sed -E 's/^v([0-9]+\.[0-9]+)\..*/\1/')"
  # Already running exactly that tag's commit: nothing to install, so nothing to refuse (a hotfix tag whose
  # release/X.Y branch is gone or could not be fetched must not turn every check into a failed update).
  if [ -n "$cur" ] && [ "$new" = "$cur" ]; then printf '%s %s\n' "$new" "$tag"; return 0; fi
  if ! "$git" merge-base --is-ancestor "$new" "$trunk"; then
    rb="$(td_release_branch_ref "$git" "$xy" || true)"
    if [ -z "$rb" ] || ! "$git" merge-base --is-ancestor "$new" "$rb"; then
      echo "Release $tag is not on the trunk or release/$xy: not installing it." >&2
      return 5
    fi
  fi
  if [ -n "$cur" ] && [ "$new" != "$cur" ] && ! td_update_is_forward "$git" "$cur" "$new"; then new="$cur"; fi
  printf '%s %s\n' "$new" "$tag"
}

# td_install_target <git function> <channel> <running commit or ""> <trunk commit>: what a (re)install checks out,
# "<commit> <label>" like td_update_target. Only a repository without any tag for the channel (4) installs the trunk;
# any other failure (5: the newest tag is off the trunk and its release branch) returns it, and the installer stops:
# a stable or beta install never ends on unreleased trunk code (#2955).
td_install_target() {
  local rc=0 out
  out="$(td_update_target "$@")" || rc=$?
  case "$rc" in
    0) printf '%s\n' "$out" ;;
    4) printf '%s %s (no release yet)\n' "$4" trunk ;;
    *) return "$rc" ;;
  esac
}

# td_service_files <checkout>: the web/ and kit/ files the service imports (scripts/service-files.mjs) into the array
# TD_SERVICE_FILES, one path per entry. Fails, with the array empty, when the list cannot be made (no node, a checkout
# from before the script, no output): the callers then count the update as a change of the service and restart.
# NODE picks the node binary (default: node on the PATH).
td_service_files() {
  local out line
  TD_SERVICE_FILES=()
  out="$("${NODE:-node}" "$1/scripts/service-files.mjs" "$1" 2>/dev/null)" && [ -n "$out" ] || return 1
  while IFS= read -r line; do
    if [ -n "$line" ]; then TD_SERVICE_FILES+=("$line"); fi
  done <<<"$out"
  [ "${#TD_SERVICE_FILES[@]}" -gt 0 ]
}

# td_service_same <git function> <checkout> <from commit> <to commit> <path>...: returns 0 only when the service's code
# is the same in both commits: the paths given plus the web/ and kit/ files it imports (listed from <checkout>'s files).
# Anything else returns non-zero, also a list that cannot be made (and a shell without this function, where the call
# fails too): a needed restart is never skipped.
td_service_same() {
  local git="$1" checkout="$2" from="$3" to="$4"
  shift 4
  td_service_files "$checkout" || return 1
  "$git" diff --quiet "$from" "$to" -- "$@" "${TD_SERVICE_FILES[@]}"
}

# td_update_retry_due <marker file> <by hand: 1 or 0>: whether an install that stopped halfway is tried again now. The
# updater touches the marker before each try and removes it once the install is done: a run by hand (and Update now)
# tries again at once, the timer at most once an hour after the last try, so a broken release does not install every
# few minutes. A missing marker (the try's time is unknown) counts as due. update-mac.sh and update-server.sh both use it.
td_update_retry_due() {
  [ "$2" = 1 ] || [ ! -e "$1" ] || [ -n "$(find "$1" -mmin +60 2>/dev/null)" ]
}
