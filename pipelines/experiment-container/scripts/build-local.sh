#!/usr/bin/env bash
# Baut die Harness-Schicht (Dockerfile) auf einer Basis: ohne zweites Argument auf der
# Laufzeitbasis (Target `harness`), sonst auf dem uebergebenen Datensatz-Unterbau (Target
# `dataset`, das Messimage).
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "$script_dir/../../.." && pwd)"
git_sha="$(git -C "$repo_root" rev-parse HEAD)"
short_sha="${git_sha:0:12}"
image="${1:-masterarbeit-harness:local-$short_sha}"
base_image="${2:-}"
if [[ -n "$base_image" ]]; then
  target=dataset
else
  target=harness
  base_image="$("$script_dir/ensure-runtime-image.sh")"
fi

source_paths=(
  pipelines/experiment-core
  pipelines/experiment-container
  pipelines/extractor
  pipelines/harness
  pipelines/version-harness
  pipelines/config
)

source_sha="$(
  cd "$repo_root"
  find "${source_paths[@]}" -type f \
    ! -path '*/node_modules/*' \
    ! -path '*/coverage/*' \
    -print0 \
    | sort -z \
    | xargs -0 sha256sum \
    | sha256sum \
    | cut -d' ' -f1
)"

if git -C "$repo_root" status --porcelain -- "${source_paths[@]}" | grep -q .; then
  source_dirty=true
else
  source_dirty=false
fi

docker build \
  --file "$repo_root/pipelines/experiment-container/Dockerfile" \
  --target "$target" \
  --build-arg "BASE_IMAGE=$base_image" \
  --build-arg "HARNESS_GIT_SHA=$git_sha" \
  --build-arg "HARNESS_SOURCE_SHA256=$source_sha" \
  --build-arg "HARNESS_SOURCE_DIRTY=$source_dirty" \
  --tag "$image" \
  "$repo_root"

printf '%s\n' "Image gebaut: $image (Target $target auf $base_image)"
printf '%s\n' "Harness-Git-SHA: $git_sha"
printf '%s\n' "Quell-SHA-256: $source_sha"
printf '%s\n' "Dirty: $source_dirty"
