#!/usr/bin/env bash
# Runs one experiment configuration end to end: unpacks its dataset, builds the dataset image,
# runs the experiment (or a model-free dataset check or replay), ingests the result and prints a summary.
# Usage: ./run.sh <config dir | experiment.json> [options]; ./run.sh --help lists the options.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/scripts/toolbox.sh"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
container_pkg="$root/pipelines/experiment-container"
tsx="$container_pkg/node_modules/.bin/tsx"
packages=(experiment-core experiment-container extractor harness version-harness result-store)

usage() {
  cat <<'EOF'
usage: ./run.sh <config dir | experiment.json> [options]

  --tasks=a,b,c     run only these task ids
  --limit=N         run only the first N tasks of the config's task list
  --gold-check      model-free dataset check of the selected tasks instead of the model run
  --replay[=<bundle dir | experiment id>]
                    model-free replay: rerun the harness on the selected tasks and answer every
                    model call from the recorded runs of the shipped result bundle (default: the
                    bundle of this config), then compare the outcomes with the recording
  --dry-run         print every step and command without running anything
  --out=<dir>       output directory (default runs/<experiment name>-<UTC timestamp>)
  --concurrency=N   parallel tasks inside the container (default: the config's value)
  --allow-dirty     build and run from a checkout with local changes (the run is flagged dirty)

--tasks and --limit run a derived config with a reduced execution.taskSubset, so the experiment
id differs from the thesis run. Without them the config runs unchanged. --replay always runs a
derived config limited to the tasks whose recording is complete; it needs no credentials.
With --tasks or --limit the dataset image installs only the dependency sets of the selected tasks
(tag suffix -subset-<hash>); without them it installs every set of the dataset.
EOF
  exit 2
}

config=""
tasks_opt=""
limit=""
gold_check=0
replay=""
dry_run=0
out=""
concurrency=""
allow_dirty=0
for arg in "$@"; do
  case "$arg" in
    --tasks=*) tasks_opt="${arg#--tasks=}" ;;
    --limit=*) limit="${arg#--limit=}" ;;
    --gold-check) gold_check=1 ;;
    --replay) replay=config ;;
    --replay=*) replay="${arg#--replay=}" ;;
    --dry-run) dry_run=1 ;;
    --out=*) out="${arg#--out=}" ;;
    --concurrency=*) concurrency="${arg#--concurrency=}" ;;
    --allow-dirty) allow_dirty=1 ;;
    -h | --help) usage ;;
    -*)
      echo "unknown option: $arg" >&2
      usage
      ;;
    *)
      [[ -z "$config" ]] || usage
      config="$arg"
      ;;
  esac
done
[[ -n "$config" ]] || usage
[[ -z "$tasks_opt" || -z "$limit" ]] || {
  echo "--tasks and --limit exclude each other" >&2
  exit 2
}
[[ "$gold_check" -eq 0 || -z "$replay" ]] || {
  echo "--gold-check and --replay exclude each other" >&2
  exit 2
}
[[ -z "$limit" || "$limit" =~ ^[1-9][0-9]*$ ]] || {
  echo "--limit expects a positive integer: $limit" >&2
  exit 2
}
[[ -z "$concurrency" || "$concurrency" =~ ^[1-9][0-9]*$ ]] || {
  echo "--concurrency expects a positive integer: $concurrency" >&2
  exit 2
}

[[ -d "$config" ]] && config="$config/experiment.json"
[[ -f "$config" ]] || {
  echo "no experiment config: $config" >&2
  exit 1
}
config="$(cd "$(dirname "$config")" && pwd)/$(basename "$config")"

say() { printf '\n== %s\n' "$*"; }
fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}
# Prints a command and runs it, or only prints it with --dry-run.
run() {
  printf '+ %s\n' "$*"
  [[ "$dry_run" -eq 1 ]] || "$@"
}
in_dir() {
  local dir="$1"
  shift
  printf '+ (cd %s && %s)\n' "${dir#"$root"/}" "$*"
  [[ "$dry_run" -eq 1 ]] || (cd "$dir" && "$@")
}

say "Prerequisites"
prerequisite() {
  if [[ "$dry_run" -eq 1 ]]; then echo "warning: $1"; else fail "$1"; fi
}
missing=()
for tool in docker node npm bun zstd jq sha256sum tar git; do
  command -v "$tool" >/dev/null || missing+=("$tool")
done
if [[ "${#missing[@]}" -gt 0 ]]; then
  prerequisite "missing tools: ${missing[*]} (see README.md, Prerequisites)"
fi
if command -v node >/dev/null; then
  node_major="$(node -p 'process.versions.node.split(".")[0]')"
  if [[ "$node_major" -lt 24 ]]; then
    prerequisite "Node.js >= 24 required, found $(node --version)"
  fi
fi
if command -v docker >/dev/null && ! docker info >/dev/null 2>&1; then
  prerequisite "docker is installed but the daemon is not reachable (is it running, may this user use it?)"
fi
# The harness records the commit of every run. An unpacked archive without .git gets one local
# commit with fixed metadata, so its hash depends only on the package content. The data parts stay
# out of it.
data_parts=(data results recheck corpus mutation transfer)
create_local_commit() {
  local git=(env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
    GIT_AUTHOR_NAME="replication package" GIT_AUTHOR_EMAIL="replication@localhost"
    GIT_AUTHOR_DATE="2000-01-01T00:00:00+0000" GIT_COMMITTER_NAME="replication package"
    GIT_COMMITTER_EMAIL="replication@localhost" GIT_COMMITTER_DATE="2000-01-01T00:00:00+0000"
    git -C "$root" -c init.defaultBranch=main -c commit.gpgsign=false -c core.hooksPath=/dev/null)
  "${git[@]}" init -q
  "${git[@]}" config core.autocrlf false
  mkdir -p "$root/.git/info"
  printf '/%s/\n' "${data_parts[@]}" >"$root/.git/info/exclude"
  printf '/*.zip\n' >>"$root/.git/info/exclude"
  "${git[@]}" add -A
  "${git[@]}" commit -q --no-verify -m "Local commit of the replication package"
  echo "NOTE: not a git clone, so created the local commit $(git -C "$root" rev-parse HEAD) of the code; runs record it instead of the commit of the GitHub snapshot"
}
if [[ ! -e "$root/.git" && "$dry_run" -eq 1 ]]; then
  echo "not a git clone: would create a local commit of the code"
else
  [[ -e "$root/.git" ]] || create_local_commit
  git -C "$root" rev-parse --verify HEAD >/dev/null 2>&1 ||
    fail "$root has no usable git commit; the harness records the commit of every run"
fi
echo "ok (free disk space here: $(df -h --output=avail "$root" | tail -1 | tr -d ' '))"

name="$(jq -r '.name' "$config")"
dataset_id="$(jq -r '.dataset.id' "$config")"
pin="$(jq -r '.dataset.bundleSha256 // empty' "$config")"
provider="$(jq -r '.treatment.provider' "$config")"
model="$(jq -r '.treatment.model' "$config")"
index="$root/data/datasets.json"
[[ -f "$index" ]] || fail "missing $index"
entry="$(jq -c --arg id "$dataset_id" '.datasets[] | select(.id == $id)' "$index")"
[[ -n "$entry" ]] || fail "dataset $dataset_id is not shipped under data/ (see data/README.md)"
strand="$(jq -r '.strand' <<<"$entry")"
bundle_sha="$(jq -r '.bundleSha256' <<<"$entry")"
if [[ -n "$pin" && "$pin" != "$bundle_sha" ]]; then
  fail "config pins dataset.bundleSha256=$pin, data/ ships $bundle_sha"
fi
echo "experiment $name: dataset $dataset_id ($strand), model $provider/$model"

if [[ "$gold_check" -eq 0 && -z "$replay" && "$dry_run" -eq 0 ]]; then
  say "Credentials ($provider)"
  have() { [[ -n "${!1:-}" ]]; }
  case "$provider" in
    openai-compatible)
      if ! { have OPENAI_BASE_URL && have OPENAI_API_KEY; } &&
        ! { have VLLM_MANAGER_URL && have VLLM_MANAGER_TOKEN; }; then
        fail "provider openai-compatible needs OPENAI_BASE_URL and OPENAI_API_KEY (an OpenAI-compatible endpoint serving model $model)"
      fi
      ;;
    anthropic) have ANTHROPIC_API_KEY || fail "provider anthropic needs ANTHROPIC_API_KEY" ;;
    openrouter) have OPENROUTER_API_KEY || fail "provider openrouter needs OPENROUTER_API_KEY" ;;
    deepseek) have DEEPSEEK_API_KEY || fail "provider deepseek needs DEEPSEEK_API_KEY" ;;
    zai) have ZAI_API_KEY || fail "provider zai needs ZAI_API_KEY" ;;
    opencode-go) have OPENCODE_GO_API_KEY || fail "provider opencode-go needs OPENCODE_GO_API_KEY" ;;
    *) fail "unknown provider in config: $provider" ;;
  esac
  echo "ok"
fi

say "Dependencies"
# The result store's devDependency better-sqlite3 is also an optional peer of drizzle-orm, so npm
# installs (and compiles) it unless optional packages are omitted too; the store uses bun:sqlite.
for pkg in "${packages[@]}"; do
  if [[ ! -d "$root/pipelines/$pkg/node_modules" ]]; then
    omit=(--omit=dev)
    [[ "$pkg" == result-store ]] && omit+=(--omit=optional)
    in_dir "$root/pipelines/$pkg" npm ci "${omit[@]}" --no-audit --no-fund
  fi
done
echo "ok"

cache="$root/.cache/datasets/$dataset_id"
bundle="$cache/bundle"
marker="$cache/.unpacked"
say "Dataset $dataset_id"
if [[ -f "$marker" && "$(cat "$marker")" == "$bundle_sha" && -f "$bundle/manifest.json" ]]; then
  echo "already unpacked: ${bundle#"$root"/}"
else
  mapfile -t parts < <(jq -r '.parts[]' <<<"$entry")
  echo "+ cat ${parts[*]/#/data/} | sha256sum   (expect $(cut -d' ' -f1 "$root/data/$dataset_id.sha256"))"
  echo "+ cat ${parts[*]/#/data/} | zstd -d | tar -x -C ${cache#"$root"/}"
  echo "+ tsx scripts/bundle-sha256.mts . ${bundle#"$root"/}   (expect $bundle_sha)"
  if [[ "$dry_run" -eq 0 ]]; then
    actual="$(cd "$root/data" && cat "${parts[@]}" | sha256sum | cut -d' ' -f1)"
    [[ "$actual" == "$(cut -d' ' -f1 "$root/data/$dataset_id.sha256")" ]] ||
      fail "archive checksum mismatch for $dataset_id: $actual"
    rm -rf "$bundle" "$cache/.unpack" "$marker"
    mkdir -p "$cache/.unpack"
    (cd "$root/data" && cat "${parts[@]}") | zstd -d -q -c | tar -x -C "$cache/.unpack"
    mv "$cache/.unpack/$dataset_id" "$bundle"
    rmdir "$cache/.unpack"
    unpacked_sha="$("$tsx" "$root/scripts/bundle-sha256.mts" "$root" "$bundle" | jq -r '.bundleSha256')"
    [[ "$unpacked_sha" == "$bundle_sha" ]] || fail "unpacked bundle hash $unpacked_sha != $bundle_sha"
    echo "$bundle_sha" >"$marker"
    echo "unpacked and verified: ${bundle#"$root"/} ($bundle_sha)"
  fi
fi
if [[ -n "$pin" ]]; then
  echo "bundle hash matches the config pin dataset.bundleSha256"
else
  echo "the config does not pin dataset.bundleSha256; the bundle matches data/datasets.json"
fi

say "Task selection"
selected=""
if [[ -n "$tasks_opt" ]]; then
  selected="$tasks_opt"
elif [[ -n "$limit" ]]; then
  if [[ "$dry_run" -eq 1 && ! -x "$tsx" ]]; then
    echo "+ tsx scripts/experiment-info.mts <config> <bundle>   (first $limit tasks)"
    selected="<first $limit tasks>"
  elif [[ "$dry_run" -eq 1 && ! -f "$marker" ]] && [[ "$(jq '.execution.taskSubset == null' "$config")" == true ]]; then
    selected="<first $limit tasks of the dataset corpus>"
  else
    info="$("$tsx" "$root/scripts/experiment-info.mts" "$config" "$bundle")"
    selected="$(jq -r --argjson n "$limit" '.tasks[:$n] | join(",")' <<<"$info")"
  fi
fi
if [[ -n "$selected" ]]; then
  tr ',' '\n' <<<"$selected" | sed 's/^/  /'
else
  echo "all tasks of the config"
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="${out:-$root/runs/$name-$stamp}"
[[ "$out" == /* ]] || out="$PWD/$out"
case "$out" in /tmp | /tmp/*) fail "--out must not lie under /tmp: $out" ;; esac
if [[ -d "$out" && -n "$(ls -A "$out")" ]]; then fail "output directory is not empty: $out"; fi

recording=""
if [[ -n "$replay" ]]; then
  say "Recording"
  recording="$out/experiment/replay-recording.json"
  recording_report="$out/experiment/replay-recording-report.json"
  if [[ -f "$replay/result-manifest.json" ]]; then
    recorded_bundle="$(cd "$replay" && pwd)"
  else
    source_id="$replay"
    if [[ "$replay" == config ]]; then
      if [[ "$dry_run" -eq 1 && ! -x "$tsx" ]]; then
        source_id="<experiment id of $name>"
      else
        source_id="$("$tsx" "$root/scripts/experiment-info.mts" "$config" | jq -r '.experimentId')"
      fi
    fi
    echo "+ ./results.sh unpack $source_id"
    recorded_bundle="$root/.cache/results/$source_id"
    if [[ "$dry_run" -eq 0 ]]; then
      recorded_bundle="$("$root/results.sh" unpack "$source_id" | tail -1)"
    fi
  fi
  tasks_arg=()
  [[ -n "$selected" ]] && tasks_arg=("--tasks=$selected")
  echo "+ tsx scripts/replay-recording.mts --bundle=${recorded_bundle#"$root"/} --name=$name --out=${recording#"$root"/} ${tasks_arg[*]}"
  if [[ "$dry_run" -eq 0 ]]; then
    recorded_id="$(jq -r '.experimentId' "$recorded_bundle/result-manifest.json")"
    [[ "${recorded_id%-*}" == "$name" ]] || fail "the bundle records $recorded_id, not an experiment named $name"
    mkdir -p "$(dirname "$recording")"
    "$tsx" "$root/scripts/replay-recording.mts" "--bundle=$recorded_bundle" "--name=$name" \
      "--out=$recording" "${tasks_arg[@]}" >"$recording_report"
    jq -r '.missing[] | "  not in the bundle: \(.)"' "$recording_report"
    jq -r '.skipped[] | "  skipped \(.taskId): \(.issues | join("; "))"' "$recording_report"
    selected="$(jq -r '[.recorded[].taskId] | unique | join(",")' "$recording_report")"
    [[ -n "$selected" ]] || fail "no selected task has a complete recording in $recorded_bundle"
    echo "recorded runs of $recorded_id to replay: $(jq '.recorded | length' "$recording_report")"
  else
    selected="${selected:-<recorded tasks>}"
  fi
fi

run_config="$config"
if [[ "$gold_check" -eq 0 && -n "$selected" ]]; then
  say "Derived config"
  run_config="$out/experiment/experiment.json"
  prompt="$(dirname "$config")/$(jq -r '.prompt.path' "$config")"
  echo "+ jq '.execution.taskSubset = [selected tasks] | del(.execution.excludedTasks)' > ${run_config#"$root"/}"
  echo "+ cp $prompt $(dirname "$run_config")/"
  if [[ "$dry_run" -eq 0 ]]; then
    mkdir -p "$(dirname "$run_config")"
    jq --arg tasks "$selected" \
      '.execution.taskSubset = ($tasks | split(",")) | del(.execution.excludedTasks)' \
      "$config" >"$run_config"
    cp "$prompt" "$(dirname "$run_config")/"
    original_id="$("$tsx" "$root/scripts/experiment-info.mts" "$config" | jq -r '.experimentId')"
    derived_id="$("$tsx" "$root/scripts/experiment-info.mts" "$run_config" | jq -r '.experimentId')"
    echo "NOTE: the task selection runs a derived config with experiment id $derived_id;"
    echo "      the thesis config has id $original_id. Run without --tasks/--limit to reproduce it."
  fi
fi

subset_sha=""
keys_flag=()
if [[ -n "$tasks_opt" || -n "$limit" ]]; then
  say "Dependency sets"
  if [[ "$dry_run" -eq 1 ]] && [[ ! -x "$tsx" || ! -f "$marker" || "$selected" == "<"* ]]; then
    echo "+ tsx scripts/experiment-info.mts <config> <bundle> --tasks=<selected tasks>   (dependency sets of the selection)"
  else
    deps_info="$("$tsx" "$root/scripts/experiment-info.mts" "$config" "$bundle" "--tasks=$selected")"
    subset_sha="$(jq -r '.dependencySubsetSha256 // empty' <<<"$deps_info")"
    echo "$(jq '.dependencyKeys | length' <<<"$deps_info") of $(jq '.dependencyKeyCount' <<<"$deps_info") dependency sets of the dataset"
    if [[ -n "$subset_sha" ]]; then
      keys_flag=("--dependency-keys=$(jq -r '.dependencyKeys | join(",")' <<<"$deps_info")")
    else
      echo "the selection needs every set; using the full dataset image"
    fi
  fi
fi

say "Dataset image"
head="$(git -C "$root" rev-parse HEAD 2>/dev/null || echo "<local-commit>")"
image="masterarbeit-dataset:${bundle_sha:0:12}-${head:0:12}${subset_sha:+-subset-${subset_sha:0:12}}"
dirty_flag=()
[[ "$allow_dirty" -eq 1 ]] && dirty_flag=(--allow-dirty)
if [[ "$allow_dirty" -eq 0 && "$head" != "<"* ]] && [[ -n "$(git -C "$root" status --porcelain -- pipelines)" ]]; then
  git -C "$root" status --short -- pipelines | head -20 >&2
  fail "the harness under pipelines/ has local changes; commit or revert them, or pass --allow-dirty (the run is then flagged dirty)"
fi
if command -v docker >/dev/null && docker image inspect "$image" >/dev/null 2>&1; then
  echo "reusing $image"
else
  package_root="$cache/package-$stamp"
  in_dir "$container_pkg" npm run --silent dataset:package -- \
    "--bundle=$bundle" "--root=$package_root" "${dirty_flag[@]}" "${keys_flag[@]}"
  if [[ "$dry_run" -eq 0 ]]; then
    built="$(jq -r '.datasetImage' "$package_root/dataset-package.json")"
    [[ "$built" == "$image" ]] || fail "dataset:package built $built, expected $image"
  fi
fi
[[ "$dry_run" -eq 1 ]] || echo "$image" >"$cache/image-tag"

concurrency_flag=()
[[ -n "$concurrency" ]] && concurrency_flag=("--concurrency=$concurrency")
tasks_flag=()
[[ -n "$selected" ]] && tasks_flag=("--tasks=$selected")
[[ "$dry_run" -eq 1 ]] || mkdir -p "$out"

if [[ "$gold_check" -eq 1 && "$strand" == version ]]; then
  say "Gold check (no model calls)"
  status=0
  in_dir "$container_pkg" npm run --silent experiment:gold-check -- \
    "--dataset-image=$image" "--dataset=$dataset_id" "--out=$out/gold-check" "--work=$out/work" \
    "${tasks_flag[@]}" "${concurrency_flag[@]}" || status=$?
  [[ "$status" -eq 0 || "$status" -eq 2 ]] || fail "gold check failed with exit code $status"
  say "Summary"
  run bun "$root/scripts/summary.ts" "--gold-check=$out/gold-check"
elif [[ "$gold_check" -eq 1 ]]; then
  say "Scaffold baseline (no model calls)"
  echo "Framework datasets carry no reference implementation in the target framework; the check"
  echo "runs the sealed target tests against the untouched scaffold, where every task should fail."
  run "$tsx" "$root/scripts/framework-baseline.mts" "--config=$config" "--dataset=$bundle" \
    "--out=$out/baseline-input" "${tasks_flag[@]}"
  status=0
  in_dir "$container_pkg" npm run --silent experiment:re-exec -- \
    "--dataset-image=$image" "--input=$out/baseline-input" "--results=$out/baseline" \
    "--work=$out/work" "${concurrency_flag[@]}" || status=$?
  [[ "$status" -eq 0 || "$status" -eq 2 ]] || fail "baseline check failed with exit code $status"
  say "Summary"
  run bun "$root/scripts/summary.ts" "--baseline=$out/baseline"
else
  say "Experiment run${replay:+ (replay without model calls)}"
  replay_flag=()
  [[ -n "$recording" ]] && replay_flag=("--replay-recording=$recording")
  status=0
  in_dir "$container_pkg" npm run --silent experiment:run -- \
    "--config=$run_config" "--dataset-image=$image" "--results=$out/results" "--work=$out/work" \
    "${concurrency_flag[@]}" "${dirty_flag[@]}" "${replay_flag[@]}" || status=$?
  [[ "$status" -eq 0 ]] || fail "experiment run failed with exit code $status; see $out/results"
fi
if [[ -n "$replay" ]]; then
  say "Agreement with the recording"
  run bun "$root/scripts/replay-compare.ts" "--recording-report=$recording_report" "--results=$out/results" ||
    agreement=$?
elif [[ "$gold_check" -eq 0 ]]; then
  say "Result store"
  store="$root/.cache/store"
  in_dir "$root/pipelines/result-store" env "MA_DATA_ROOT=$store" bun src/cli.ts init
  in_dir "$root/pipelines/result-store" env "MA_DATA_ROOT=$store" bun src/cli.ts ingest-bundle \
    "--root=$out/results" "--expect-config=$run_config"
  say "Summary"
  run bun "$root/scripts/summary.ts" "--db=$store/db/results.sqlite" "--results=$out/results"
fi
[[ "$dry_run" -eq 1 ]] && echo && echo "dry run: nothing was executed"
echo "output: $out"
[[ "${agreement:-0}" -eq 0 ]] || exit 1
