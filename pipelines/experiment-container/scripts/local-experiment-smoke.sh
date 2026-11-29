#!/usr/bin/env bash
# Modellfreier Smoke-Test des Schichtenmodells (Datensatz-Image + Experiment-Config).
#
# Ein Mini-Bundle aus den Testfixtures wuerde trotzdem ein echtes Deps-Image brauchen (die
# Dependency-Installation ist der teure Schritt und laesst sich nicht sinnvoll leer stellen).
# Deshalb setzt dieser Pfad auf einem bereits gebauten Datensatz-Image auf und prueft genau die
# Gates, die ohne Modellaufruf pruefbar sind: Bundle-Bindung im Image und Plankompilation im
# Container. Der Volltest ist die dokumentierte Realprobe in der README.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
package_root="$(cd -- "$script_dir/.." && pwd)"
repo_root="$(cd -- "$package_root/../.." && pwd)"

dataset_image="${DATASET_IMAGE:-${1:-}}"
config="${EXPERIMENT_CONFIG:-${2:-$repo_root/pipelines/experiments/vue70-closure-repair-qwen27b/experiment.json}}"
if [[ -z "$dataset_image" ]]; then
  printf '%s\n' "Aufruf: $0 <dataset-image> [experiment.json]" >&2
  printf '%s\n' "Ein Datensatz-Image entsteht mit: npm run dataset:package -- --dataset=<id> ..." >&2
  exit 2
fi

printf '%s\n' "[1/2] Bundle-Bindung im Datensatz-Image"
label="$(docker image inspect --format \
  '{{index .Config.Labels "de.htwk.masterarbeit.dataset-bundle-sha256"}}' "$dataset_image")"
manifest_sha="$(docker run --rm --read-only --network=none \
  --entrypoint=/usr/local/bin/node "$dataset_image" \
  -e 'process.stdout.write(require("/dataset/manifest.json").datasetBundleSha256)')"
if [[ "$label" != "$manifest_sha" ]]; then
  printf '%s\n' "Label und /dataset/manifest.json weichen ab: $label != $manifest_sha" >&2
  exit 1
fi
printf '%s\n' "      datasetBundleSha256=$manifest_sha"

printf '%s\n' "[2/2] Plankompilation im Container (kein Modellaufruf)"
uid="$(id -u)"
gid="$(id -g)"
docker run --rm --read-only "--user=$uid:$gid" \
  "--tmpfs=/tmp:rw,exec,nosuid,nodev,size=128m,uid=$uid,gid=$gid" \
  "--tmpfs=/work:rw,exec,nosuid,nodev,size=4096m,uid=$uid,gid=$gid" \
  "--volume=$(dirname -- "$config"):/experiment:ro" \
  "$dataset_image" validate-experiment \
  --experiment=/experiment --dataset=/dataset --work=/work \
  ${SMOKE_ALLOW_DIRTY:+--allow-dirty}

printf '%s\n' "Experiment-Smoke erfolgreich (ohne Modellaufruf): $dataset_image"
