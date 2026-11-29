#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
package_root="$(cd -- "$script_dir/.." && pwd)"
repo_root="$(cd -- "$package_root/../.." && pwd)"
# shellcheck source=lib/container.sh
source "$script_dir/lib/container.sh"
git_sha="$(git -C "$repo_root" rev-parse HEAD)"
short_sha="${git_sha:0:12}"
image="${EXPERIMENT_IMAGE:-masterarbeit-harness:local-$short_sha}"
smoke_root="${SMOKE_ROOT:-/var/tmp}"
output="${1:-$(mktemp -d "$smoke_root/masterarbeit-container-smoke-result.XXXXXX")}"
bundle="$(mktemp -d "$smoke_root/masterarbeit-container-smoke-bundle.XXXXXX")"
draft="$(mktemp "$smoke_root/masterarbeit-container-smoke-draft.XXXXXX.json")"

cleanup() {
  case "$bundle" in
    "$smoke_root"/masterarbeit-container-smoke-bundle.*) rm -rf -- "$bundle" ;;
  esac
  case "$draft" in
    "$smoke_root"/masterarbeit-container-smoke-draft.*.json) rm -f -- "$draft" ;;
  esac
}
trap cleanup EXIT

render_draft \
  "$package_root/examples/smoke-manifest.draft.json" \
  "$draft" \
  "$git_sha"

"$package_root/node_modules/.bin/tsx" "$package_root/src/cli.ts" seal \
  "--bundle=$bundle" \
  "--draft=$draft"

if ! docker image inspect "$image" >/dev/null 2>&1; then
  "$script_dir/build-local.sh" "$image"
fi

mkdir -p "$output"
sandbox_docker_args "$bundle" "$output"
docker run "${SANDBOX_DOCKER_ARGS[@]}" "$image"

"$package_root/node_modules/.bin/tsx" "$package_root/src/cli.ts" verify-result \
  "--result=$output"
printf '%s\n' "Lokaler Smoke-Test erfolgreich: $output"
