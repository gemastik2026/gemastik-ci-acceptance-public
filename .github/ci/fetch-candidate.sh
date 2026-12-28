set -euo pipefail
candidate="$1"
destination="$2"
base="${3:-}"
[[ "$candidate" =~ ^[0-9a-f]{40}$ ]]
if [[ -n "$base" ]]; then
  [[ "$base" =~ ^[0-9a-f]{40}$ ]]
fi
remote="$(git remote get-url origin)"
git clone --bare --shared . "$destination"
git --git-dir="$destination" remote set-url origin "$remote"
if [[ -n "$base" ]]; then
  git --git-dir="$destination" fetch --no-tags origin "$base"
fi
git --git-dir="$destination" fetch --no-tags origin "$candidate"
