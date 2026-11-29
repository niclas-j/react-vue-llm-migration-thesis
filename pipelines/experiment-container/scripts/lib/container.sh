#!/usr/bin/env bash
# Gemeinsame Bausteine der lokalen Containerläufe (Draft-Renderer und Sandbox-Parameter).

# render_draft <quelle> <ziel> <git-sha>
# Übernimmt das Draft-Manifest und ergänzt createdAt sowie harnessGitSha.
render_draft() {
  node -e '
    const fs = require("node:fs");
    const source = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    source.createdAt = new Date().toISOString();
    source.harnessGitSha = process.argv[3];
    fs.writeFileSync(process.argv[2], JSON.stringify(source, null, 2) + "\n");
  ' "$1" "$2" "$3"
}

# sandbox_docker_args <bundle> <ergebnisverzeichnis> [tmp-groesse] [work-groesse]
# Setzt SANDBOX_DOCKER_ARGS auf die gemeinsamen Sandbox-Flags: read-only Wurzel, eigener
# uid/gid, zwei tmpfs und die beiden Volumes.
sandbox_docker_args() {
  local bundle="$1" output="$2" tmp_size="${3:-128m}" work_size="${4:-512m}" uid gid
  uid="$(id -u)"
  gid="$(id -g)"
  SANDBOX_DOCKER_ARGS=(
    --rm
    --read-only
    --user "$uid:$gid"
    --tmpfs "/tmp:rw,nosuid,nodev,size=$tmp_size,uid=$uid,gid=$gid"
    --tmpfs "/work:rw,nosuid,nodev,size=$work_size,uid=$uid,gid=$gid"
    --volume "$bundle:/run:ro"
    --volume "$output:/results:rw"
  )
}
