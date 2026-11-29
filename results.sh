#!/usr/bin/env bash
# Works with the shipped result bundles under results/ (see results/README.md).
# Usage: ./results.sh <command> [options] [<group | experiment name | experiment id>...]; ./results.sh --help
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/scripts/toolbox.sh"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
usage: ./results.sh <command> [options] [<group | experiment name | experiment id>...]

  build-db [--out=.cache/results.sqlite] [--keep-artifacts] [--keep-unpacked]
      check, unpack and ingest the selected result bundles (default: all) into an SQLite result
      store; experiments already in the store are skipped
  summary [--db=.cache/results.sqlite]
      pass rates per experiment as the thesis reports them: replacement runs from
      configs/replacements.json applied, the tasks of results/excluded-tasks.json dropped
  unpack [--to=.cache/results]
      check and unpack the selected result bundles, print their directories
EOF
  exit 2
}

[[ $# -ge 1 ]] || usage
case "$1" in
  build-db | summary | unpack) ;;
  *) usage ;;
esac
for arg in "${@:2}"; do
  if [[ "$arg" == -h || "$arg" == --help ]]; then usage; fi
done

missing=()
for tool in bun zstd tar; do command -v "$tool" >/dev/null || missing+=("$tool"); done
[[ ${#missing[@]} -eq 0 ]] || {
  echo "error: missing tools: ${missing[*]} (see README.md, Prerequisites)" >&2
  exit 1
}
if [[ "$1" == build-db ]]; then
  # --omit=optional keeps out better-sqlite3, an optional peer of drizzle-orm (see run.sh).
  for pkg in experiment-core result-store; do
    [[ -d "$root/pipelines/$pkg/node_modules" ]] ||
      (cd "$root/pipelines/$pkg" && npm ci --omit=dev --omit=optional --no-audit --no-fund)
  done
fi
exec bun "$root/scripts/results.ts" "$@"
