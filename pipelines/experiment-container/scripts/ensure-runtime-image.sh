#!/usr/bin/env bash
# Stellt die Laufzeitbasis sicher und gibt ihr Tag auf stdout aus. Das Tag haengt allein am
# Rezept (Dockerfile.runtime); existiert es, entfaellt der Build. Build-Ausgaben gehen nach stderr.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
package_root="$(cd -- "$script_dir/.." && pwd)"
recipe="$package_root/Dockerfile.runtime"
image="masterarbeit-runtime:$(sha256sum "$recipe" | cut -c1-12)"

if docker image inspect "$image" >/dev/null 2>&1; then
  printf '%s\n' "Laufzeitbasis wird wiederverwendet: $image" >&2
else
  printf '%s\n' "Laufzeitbasis wird gebaut: $image" >&2
  # Dockerfile per stdin: das Rezept kopiert nichts und braucht keinen Kontext.
  docker build --tag "$image" - <"$recipe" >&2
fi
printf '%s\n' "$image"
