/**
 * Gemeinsame Bausteine der Container-Workflows: Laufzeitbasis, Harness-Schicht, Dependency-Image,
 * Sandbox-Parameter und die Archivprüfung im fertigen Image; der Schichtenpfad (`dataset-workflow.ts`) baut darauf auf.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnInherit } from "./child-process.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PACKAGE_ROOT = path.resolve(HERE, "..");
export const REPO_ROOT = path.resolve(PACKAGE_ROOT, "..", "..");

export async function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const { code, signal } = await spawnInherit(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
  });
  if (code !== 0) throw new Error(`${command} endete mit ${code ?? signal ?? "unbekannt"}`);
}

export function safeName(value: string, limit = 70): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, limit);
}

/** Frisches, leeres Zielverzeichnis; ohne Angabe ein temporaeres unter /var/tmp. */
export function freshRoot(requested?: string): string {
  if (!requested) return fs.mkdtempSync("/var/tmp/masterarbeit-migration.");
  const root = path.resolve(requested);
  fs.mkdirSync(root, { recursive: true });
  if (fs.readdirSync(root).length) throw new Error(`Workflow-Ziel muss leer sein: ${root}`);
  return root;
}

export function imageExists(tag: string): boolean {
  return spawnSync("docker", ["image", "inspect", tag], { stdio: "ignore" }).status === 0;
}

/**
 * Gemeinsame Sandbox-Parameter der lokalen Containerläufe: read-only Wurzel, eigener uid/gid,
 * zwei tmpfs und die Volumes. Spiegelt scripts/lib/container.sh, damit lokale Tests und
 * Workflow unter denselben Bedingungen laufen.
 */
export function sandboxDockerArgs(options: {
  /** `/work` als tmpfs (kurzlebige Proben) oder als Hostverzeichnis (echte Laeufe). */
  work: { tmpfsSize: string } | { volume: string };
  volumes: string[];
  network?: string;
  env?: string[];
  tmpSize?: string;
  /** `--ulimit`-Einträge (`name=wert`), etwa `core=0`. */
  ulimits?: string[];
  /** Benannt und im Hintergrund statt `--rm`: der Container bleibt nach dem Ende für Status und Logs stehen. */
  detach?: { name: string };
}): string[] {
  const uid = process.getuid?.() ?? 10001;
  const gid = process.getgid?.() ?? 10001;
  return [
    "run",
    ...(options.detach ? ["--detach", `--name=${options.detach.name}`] : ["--rm"]),
    ...(options.network ? [`--network=${options.network}`] : []),
    "--read-only",
    `--user=${uid}:${gid}`,
    // exec: yarn berry writes the bin wrappers for `yarn <script>` into os.tmpdir() (/tmp/xfs-*).
    `--tmpfs=/tmp:rw,exec,nosuid,nodev,size=${options.tmpSize ?? "128m"},uid=${uid},gid=${gid}`,
    "volume" in options.work
      ? `--volume=${options.work.volume}:/work:rw`
      : // exec ist Pflicht: docker setzt bei --tmpfs von sich aus noexec, und unter /work liegen
        // seit dem Archiv-Transport die entpackten Node-Runtimes, die ausgeführt werden müssen
        // (ohne exec scheitert schon test -x, weil access(X_OK) den Mount-Flag berücksichtigt).
        `--tmpfs=/work:rw,exec,nosuid,nodev,size=${options.work.tmpfsSize},uid=${uid},gid=${gid}`,
    ...options.volumes.map((volume) => `--volume=${volume}`),
    ...(options.env ?? []).map((entry) => `--env=${entry}`),
    ...(options.ulimits ?? []).map((entry) => `--ulimit=${entry}`),
  ];
}

export function imageId(tag: string): string {
  const result = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag], {
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`Image fehlt: ${tag}`);
  return result.stdout.trim();
}

export function imageSizeBytes(tag: string): number {
  const result = spawnSync("docker", ["image", "inspect", "--format", "{{.Size}}", tag], {
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`Image fehlt: ${tag}`);
  return Number(result.stdout.trim());
}

/** Laufzeitbasis ohne Harness-Code; Tag = Hash von Dockerfile.runtime, Build nur wenn es fehlt. */
export function ensureRuntimeImage(): string {
  const result = spawnSync(path.join(PACKAGE_ROOT, "scripts", "ensure-runtime-image.sh"), [], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`ensure-runtime-image.sh endete mit ${result.status ?? result.signal}`);
  }
  const tag = result.stdout.trim().split("\n").at(-1) ?? "";
  if (!tag.startsWith("masterarbeit-runtime:")) throw new Error(`Unerwartetes Runtime-Tag: ${tag}`);
  return tag;
}

/** Harness-Werkzeugimage (Target `harness` auf der Laufzeitbasis); baut Dockerfile.deps. */
export async function buildBaseImage(image: string): Promise<void> {
  await run(path.join(PACKAGE_ROOT, "scripts", "build-local.sh"), [image]);
}

/** Harness als oberste Schicht auf dem Datensatz-Unterbau (Target `dataset`). */
export async function buildHarnessLayer(image: string, baseImage: string): Promise<void> {
  await run(path.join(PACKAGE_ROOT, "scripts", "build-local.sh"), [image, baseImage]);
}

/**
 * Baut das datensatzweite Dependency-Image oder verwendet es wieder. Das Tag IST der Cache: sein
 * Inhalt hängt allein am Datensatz-Hash der Dependency-Deskriptoren, nicht am Harness-Code und
 * nicht an der Experiment-Config. Existiert das Tag, entfällt der teure Schritt komplett.
 */
export async function ensureDepsImage(options: {
  /** Liefert das Harness-Werkzeugimage; wird nur aufgerufen, wenn das Deps-Image fehlt. */
  baseImage: () => Promise<string>;
  depsImage: string;
  /** Kontextwurzel mit dependency-inputs/ und dependency-bundle/. */
  contextRoot: string;
  dependencyKeyCount: number;
  skipBuild?: boolean;
}): Promise<boolean> {
  if (imageExists(options.depsImage)) {
    process.stdout.write(
      `Deps-Image wird wiederverwendet, Build übersprungen: ${options.depsImage}\n`,
    );
    return true;
  }
  if (options.skipBuild) {
    throw new Error(
      `Deps-Image fehlt und --skip-image-build verbietet den Bau: ${options.depsImage}`,
    );
  }
  process.stdout.write(
    `Deps-Image wird gebaut: ${options.depsImage} (${options.dependencyKeyCount} Dependency-Sätze)\n`,
  );
  const baseImage = await options.baseImage();
  fs.copyFileSync(
    path.join(PACKAGE_ROOT, "Dockerfile.deps"),
    path.join(options.contextRoot, "Dockerfile"),
  );
  await run("docker", [
    "build",
    "--file",
    path.join(options.contextRoot, "Dockerfile"),
    "--build-arg",
    `HARNESS_IMAGE=${baseImage}`,
    "--tag",
    options.depsImage,
    options.contextRoot,
  ]);
  await run("docker", [
    "run",
    "--rm",
    "--read-only",
    "--network=none",
    "--entrypoint=/bin/sh",
    options.depsImage,
    "-c",
    "set -eu; test -s /opt/prewarmed-stores.tar.zst",
  ]);
  return false;
}

const AWK_ARCHIVE_CHECK = `awk '
  $NF == "migration-dependencies/manifest.json" { dependencyManifest = 1 }
  $NF == "migration-runtimes/manifest.json" { runtimeManifest = 1 }
  /^l/ && $0 ~ / migration-dependencies\\/[^/]+\\/tree ->/ { treeSymlink = 1 }
  /^d/ && $NF ~ /^migration-dependencies\\/[^/]+\\/tree\\/$/ { treeDirectory = 1 }
  END {
    if (treeSymlink) { print "Archiv enthaelt tree-Symlinks statt Verzeichnisse" > "/dev/stderr" }
    if (!dependencyManifest || !runtimeManifest || !treeDirectory || treeSymlink) {
      printf("Archivpruefung fehlgeschlagen: dep=%d runtimes=%d tree=%d symlink=%d\\n", dependencyManifest, runtimeManifest, treeDirectory, treeSymlink) > "/dev/stderr";
      exit 1
    }
  }'`;

/**
 * Symlink-/Pfadfehler der Stores sind auf dem Build-Host unsichtbar, weil dessen Caches
 * existieren; sie zeigen sich erst im fremd gestarteten Container (Fixes e48f0b45, bd3f3721).
 * Deshalb wird das Archiv im Image selbst geprüft: aufgelöste tree-Verzeichnisse, vorhandenes
 * Dependency-Manifest und lauffähige Node-Runtimes aus dem entpackten Runtime-Store.
 * Das Archiv ist über alle abgeleiteten Images bitgleich (dasselbe COPY --from), deshalb läuft
 * die teure Volllesung nur einmal; die übrigen prüfen nur, dass es angekommen ist.
 */
export async function verifyPrewarmedStores(
  image: string,
  verification: { archive: boolean; runtimeVersions: string[] },
): Promise<void> {
  const script = [
    "set -eu",
    // Ohne benannte Fehlschläge endet der Block stumm mit Exit 1 und der Grund bleibt unklar.
    'fail() { echo "[verify] $1" >&2; exit 1; }',
    'test -s "$MIGRATION_PREWARMED_ARCHIVE" || fail "Archiv fehlt oder ist leer: $MIGRATION_PREWARMED_ARCHIVE"',
    ...(verification.archive
      ? [
          // Ein Durchlauf ohne Zwischendatei: die Liste ist millionenzeilig.
          '{ tar --zstd --ignore-zeros -tvf "$MIGRATION_PREWARMED_ARCHIVE" | ' +
            AWK_ARCHIVE_CHECK.replace(/\n\s*/g, " ") +
            '; } || fail "Archivinhalt unvollstaendig"',
          'mkdir -p "$(dirname "$MIGRATION_DEPENDENCY_ROOT")" || fail "Zielbaum nicht anlegbar: $(dirname "$MIGRATION_DEPENDENCY_ROOT")"',
          'touch "$(dirname "$MIGRATION_DEPENDENCY_ROOT")/.schreibprobe" || fail "Zielbaum nicht beschreibbar (uid $(id -u))"',
          'rm -f "$(dirname "$MIGRATION_DEPENDENCY_ROOT")/.schreibprobe"',
          'tar --zstd --ignore-zeros -xf "$MIGRATION_PREWARMED_ARCHIVE"' +
            ' -C "$(dirname "$MIGRATION_DEPENDENCY_ROOT")" migration-runtimes' +
            ' || fail "Runtime-Store nicht entpackbar (tmpfs zu klein?)"',
          'echo "[verify] Runtime-Store entpackt: $(du -sm "$MIGRATION_RUNTIME_ROOT" | cut -f1) MiB" >&2',
          ...verification.runtimeVersions.flatMap((version) => [
            `node_bin="$MIGRATION_RUNTIME_ROOT/node-${version}/node_modules/.bin/node"`,
            `test -x "$node_bin" || fail "Node-${version}-Binary fehlt: $node_bin"`,
            `test "$("$node_bin" --version | cut -d. -f1)" = "v${version}" ||` +
              ` fail "Node-${version} meldet eine andere Hauptversion"`,
          ]),
        ]
      : []),
  ].join("\n");
  await run("docker", [
    // Das tmpfs /work traegt die entpackten migration-runtimes; 4 GiB waren bei react70 zu knapp.
    ...sandboxDockerArgs({ work: { tmpfsSize: "8192m" }, volumes: [] }),
    "--entrypoint=/bin/sh",
    image,
    "-c",
    script,
  ]);
}
