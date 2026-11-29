# Sourced by run.sh and results.sh: re-executes the calling script inside the toolbox container
# (scripts/Dockerfile.toolbox), so the host needs only Docker. The containers the harness starts run
# next to it on the host daemon. Runs on the host, so it sticks to bash 3.2 (macOS).

toolbox_fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# Absolute path of $1 relative to $PWD; components that do not exist yet are kept as given.
toolbox_resolve() {
  local dir="$1" tail=""
  case "$dir" in /*) ;; *) dir="$PWD/$dir" ;; esac
  while [ ! -d "$dir" ]; do
    tail="/$(basename "$dir")$tail"
    dir="$(dirname "$dir")"
  done
  printf '%s%s\n' "$(cd "$dir" && pwd)" "$tail"
}

toolbox_exec() {
  local script="$1" root arg value socket gid name tty
  shift
  root="$(cd "$(dirname "$script")" && pwd)"
  [ $# -gt 0 ] || return 0
  for arg in "$@"; do
    case "$arg" in -h | --help) return 0 ;; esac
  done

  # The harness passes host paths to the containers it starts, so the repository is mounted at
  # its host path and every path the scripts see must lie inside it.
  inside() { case "$1" in "$root" | "$root"/*) return 0 ;; *) return 1 ;; esac; }
  inside "$PWD" ||
    toolbox_fail "run the scripts from inside the package directory $root, or set REPLICATION_HOST=1"
  for arg in "$@"; do
    value="$arg"
    case "$arg" in --*=*) value="${arg#*=}" ;; esac
    case "$value" in /* | *..*) ;; *) continue ;; esac
    inside "$(toolbox_resolve "$value")" ||
      toolbox_fail "$value: paths outside the package directory are not visible in the toolbox; use a path inside it or set REPLICATION_HOST=1"
  done

  command -v docker >/dev/null || toolbox_fail "docker not found (see README.md, Prerequisites)"
  socket=/var/run/docker.sock
  case "${DOCKER_HOST:-}" in
    "") ;;
    unix://*) socket="${DOCKER_HOST#unix://}" ;;
    *) toolbox_fail "the toolbox needs a local unix socket, DOCKER_HOST is $DOCKER_HOST; set REPLICATION_HOST=1 to use the host tools" ;;
  esac
  if [ "$(uname -s)" = Darwin ]; then
    # Docker Desktop serves the daemon socket to containers under this fixed path.
    socket=/var/run/docker.sock gid=0
  else
    [ -S "$socket" ] || toolbox_fail "no Docker socket at $socket"
    gid="$(stat -c %g "$socket")"
  fi

  echo "preparing the toolbox image (the first build takes about a minute)" >&2
  docker build --quiet --tag replication-toolbox - <"$root/scripts/Dockerfile.toolbox" >/dev/null

  local env_args=(--env "HOME=$root/.cache/toolbox-home" --env "TMPDIR=$root/.cache/tmp"
    --env "HARNESS_TMPDIR=$root/.cache/tmp" --env "DOCKER_HOST=unix:///var/run/docker.sock")
  mkdir -p "$root/.cache/toolbox-home" "$root/.cache/tmp"
  for name in $(compgen -e); do
    case "$name" in
      OPENAI_* | ANTHROPIC_* | OPENROUTER_*)
        if [ -n "${!name:-}" ]; then env_args+=(--env "$name"); fi
        ;;
    esac
  done
  tty=""
  if [ -t 0 ] && [ -t 1 ]; then tty="--interactive --tty"; fi
  echo "running in the toolbox container (set REPLICATION_HOST=1 to use the host tools)" >&2
  exec docker run --rm --init $tty --user "$(id -u):$(id -g)" --group-add "$gid" \
    --volume "$socket:/var/run/docker.sock" --volume "$root:$root" --workdir "$PWD" \
    "${env_args[@]}" replication-toolbox "$root/$(basename "$script")" "$@"
}

if [ "${REPLICATION_TOOLBOX:-}" != 1 ] && [ "${REPLICATION_HOST:-}" != 1 ]; then
  toolbox_exec "${BASH_SOURCE[1]}" "$@"
fi
