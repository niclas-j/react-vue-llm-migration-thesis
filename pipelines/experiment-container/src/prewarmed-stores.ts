import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  loadMigrationPlan,
  readJsonOrNull,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { spawnInherit } from "./child-process.js";

const SAFE_DEPENDENCY_KEY = /^[A-Za-z0-9._-]+$/;

/** Dekompressionsflag von tar aus der Archivendung; nur die vom Build erzeugten Formate. */
function decompressionFlag(archive: string): string {
  if (archive.endsWith(".zst")) return "--zstd";
  if (archive.endsWith(".gz") || archive.endsWith(".tgz")) return "--gzip";
  throw new Error(`Unbekanntes Archivformat für vorgewärmte Stores: ${archive}`);
}

/**
 * Dependency-Keys, die der anstehende Plan wirklich braucht. Das Archiv ist suite-weit und
 * enthält die Vereinigung aller Mitglieder; entpackt wird nur diese Teilmenge.
 */
export function planDependencyKeys(bundleRoot: string, planPath: string): string[] {
  const { tasks } = loadMigrationPlan(path.resolve(bundleRoot), planPath);
  const keys = [...new Set(tasks.map(({ manifest }) => manifest.workspace.dependencyKey))].sort();
  for (const key of keys) {
    if (!SAFE_DEPENDENCY_KEY.test(key)) throw new Error(`Unsicherer Dependency-Key: ${key}`);
  }
  return keys;
}

/** Namen der satzübergreifend geteilten Dateien; nur zum Entpacken, danach entfernt. */
const POOL_MEMBER = "migration-pool";

/**
 * Archive aus scripts/pack-prewarmed-stores.sh beginnen mit dem Pool; ältere Mehrstrom-Archive
 * ohne Hardlinks haben keinen. Gelesen wird nur der Anfang des Stroms.
 */
function archiveHasPool(archive: string): boolean {
  const listed = spawnSync(
    "sh",
    ["-c", 'tar "$1" -tf "$2" 2>/dev/null | head -n 1', "sh", decompressionFlag(archive), archive],
    { encoding: "utf8" },
  );
  return listed.stdout.trim().replace(/\/$/, "") === POOL_MEMBER;
}

export interface EnsurePrewarmedStoresOptions {
  /** Ohne Angabe wird das gesamte Archiv entpackt. */
  dependencyKeys?: readonly string[];
}

/** Lies inside the dependency store, so removing the store removes it too. */
export const PREWARMED_STORE_STATE_FILE = ".prewarmed-archive.json";

const ARCHIVE_SAMPLE_BYTES = 1024 * 1024;

interface ArchiveIdentity {
  size: number;
  mtimeMs: number;
  /** SHA-256 over the first and last MiB: hashing the whole multi-GB archive costs too much. */
  sampleSha256: string;
}

export interface PrewarmedStoreState {
  schemaVersion: "prewarmed-store-state-v1";
  archive: ArchiveIdentity;
  /** `null` = the whole archive is unpacked. */
  dependencyKeys: string[] | null;
}

function archiveIdentity(archive: string): ArchiveIdentity {
  const { size, mtimeMs } = fs.statSync(archive);
  const hash = createHash("sha256");
  const descriptor = fs.openSync(archive, "r");
  try {
    const head = Math.min(size, ARCHIVE_SAMPLE_BYTES);
    const tail = Math.min(size - head, ARCHIVE_SAMPLE_BYTES);
    for (const [length, position] of [
      [head, 0],
      [tail, size - tail],
    ] as const) {
      const buffer = Buffer.alloc(length);
      hash.update(buffer.subarray(0, fs.readSync(descriptor, buffer, 0, length, position)));
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return { size, mtimeMs, sampleSha256: hash.digest("hex") };
}

export function readPrewarmedStoreState(dependencyRoot: string): PrewarmedStoreState | null {
  const state = readJsonOrNull<PrewarmedStoreState>(
    path.join(dependencyRoot, PREWARMED_STORE_STATE_FILE),
  );
  if (state?.schemaVersion !== "prewarmed-store-state-v1") return null;
  if (state.dependencyKeys !== null && !Array.isArray(state.dependencyKeys)) return null;
  return state;
}

/**
 * Records which archive filled the store and which dependency sets are complete. Written only
 * after a successful extraction, so an interrupted one never counts as unpacked.
 */
export function writePrewarmedStoreState(
  dependencyRoot: string,
  archive: string,
  dependencyKeys: readonly string[] | null,
): void {
  const state: PrewarmedStoreState = {
    schemaVersion: "prewarmed-store-state-v1",
    archive: archiveIdentity(archive),
    dependencyKeys: dependencyKeys === null ? null : [...dependencyKeys].sort(),
  };
  writeJsonAtomic(path.join(dependencyRoot, PREWARMED_STORE_STATE_FILE), state);
}

/**
 * Entpackt die im Run-Image mitgelieferten Stores (Dependencies + Runtimes) in den
 * beschreibbaren Zielbaum. Das Archiv ersetzt die früheren Image-Layer, weil das Packen von
 * Millionen Kleindateien nur auf dem Zielserver bezahlbar ist.
 *
 * A store that stays in place across calls is reused only as far as it is known to be correct:
 * the state file names the archive that filled it and the dependency sets unpacked so far. A
 * later call with other sets extracts only the missing ones; a store without state file or from
 * a different archive (another dataset image, an interrupted extraction) is removed and unpacked
 * anew. Returns whether anything was extracted.
 */
export async function ensurePrewarmedStores(
  environment: NodeJS.ProcessEnv = process.env,
  options: EnsurePrewarmedStoresOptions = {},
): Promise<boolean> {
  const archive = environment.MIGRATION_PREWARMED_ARCHIVE;
  const dependencyRoot = environment.MIGRATION_DEPENDENCY_ROOT;
  if (!archive || !dependencyRoot || !fs.existsSync(archive)) return false;
  const manifest = path.join(dependencyRoot, "manifest.json");

  const requested = [...new Set(options.dependencyKeys ?? [])].sort();
  for (const key of requested) {
    if (!SAFE_DEPENDENCY_KEY.test(key)) throw new Error(`Unsicherer Dependency-Key: ${key}`);
  }

  const target = path.dirname(path.resolve(dependencyRoot));
  const pool = path.join(target, POOL_MEMBER);
  const state = readPrewarmedStoreState(dependencyRoot);
  // undefined = no reusable store, null = the whole archive is unpacked.
  const recorded =
    state && isDeepStrictEqual(state.archive, archiveIdentity(archive))
      ? state.dependencyKeys
      : undefined;
  if (recorded === null) return false;
  const unpacked = recorded && requested.length ? recorded : null;
  // A recorded set whose tree was removed from outside is extracted again.
  const missing = unpacked
    ? requested.filter(
        (key) => !unpacked.includes(key) || !fs.existsSync(path.join(dependencyRoot, key, "tree")),
      )
    : requested;
  if (unpacked && !missing.length) return false;

  if (unpacked) {
    // A half-extracted set of an interrupted call must not be mixed with the new extraction.
    for (const key of missing) {
      fs.rmSync(path.join(dependencyRoot, key), { recursive: true, force: true });
    }
    fs.rmSync(pool, { recursive: true, force: true });
  } else {
    const stale = [path.resolve(dependencyRoot), path.join(target, "migration-runtimes"), pool];
    if (stale.some((root) => fs.existsSync(root))) {
      const reason = recorded
        ? "only a subset is unpacked, the whole archive is requested"
        : state
          ? "filled from a different archive"
          : "no state file of a completed extraction";
      process.stderr.write(
        `[run-prep] Existing prewarmed stores under ${target} are not reusable (${reason}); removing them\n`,
      );
      for (const root of stale) fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // Das suite-weite Manifest listet die Vereinigung aller Mitglieder; überzählige Sätze sind
  // erlaubt, fehlende scheitern später beim Anhängen des Layers (fail-closed). Der Pool steht im
  // Archiv vorn, damit die Hardlinks der gewählten Sätze ein Ziel haben. A later partial
  // extraction needs the pool again: its names were removed after the previous one. Sets
  // unpacked in different calls therefore no longer share inodes with each other.
  const sets = missing.map((key) => `migration-dependencies/${key}`);
  const members = requested.length
    ? [
        ...(archiveHasPool(archive) ? [POOL_MEMBER] : []),
        ...(unpacked
          ? sets
          : ["migration-dependencies/manifest.json", ...sets, "migration-runtimes"]),
      ]
    : [];
  const kept = unpacked?.filter((key) => !missing.includes(key)) ?? [];

  fs.mkdirSync(target, { recursive: true });
  const started = Date.now();
  process.stderr.write(
    `[run-prep] Prewarmed Stores werden entpackt … ${archive} → ${target}` +
      `${requested.length ? ` (${missing.length} Dependency-Satz/Sätze${unpacked ? `, ${kept.length} already unpacked` : ""})` : " (vollständig)"}\n`,
  );
  const { code, signal } = await spawnInherit("tar", [
    decompressionFlag(archive),
    // Ältere Archive sind mehrteilige tar-Ströme (Stores + je Store der aufgelöste tree).
    "--ignore-zeros",
    "-x",
    "-f",
    archive,
    "-C",
    target,
    ...members,
  ]);
  if (code !== 0) {
    // tar extracts every member it finds and fails on the rest; a set that never appeared is
    // missing from the archive, e.g. in an image built only for another task subset.
    const absent = missing.filter((key) => !fs.existsSync(path.join(dependencyRoot, key)));
    if (absent.length) {
      throw new Error(
        `Dependency sets missing from the prewarmed archive ${archive}: ${absent.join(", ")}. ` +
          "The dataset image was built for other tasks (task-subset image); build it for these " +
          "tasks or without a task selection.",
      );
    }
    throw new Error(
      `Entpacken der vorgewärmten Stores fehlgeschlagen: tar endete mit ${code ?? signal ?? "unbekannt"}`,
    );
  }
  fs.rmSync(pool, { recursive: true, force: true });
  if (!fs.existsSync(manifest)) {
    throw new Error(
      `Archiv ${archive} enthält keinen vollständigen Dependency-Store: ${manifest} fehlt nach dem Entpacken`,
    );
  }
  writePrewarmedStoreState(
    dependencyRoot,
    archive,
    requested.length ? [...kept, ...missing] : null,
  );
  process.stderr.write(
    `[run-prep] Prewarmed Stores entpackt (${((Date.now() - started) / 1_000).toFixed(1)}s)\n`,
  );
  return true;
}

/**
 * Entfernt die entpackten Stores nach dem Lauf. Sie sind eine reine Ableitung des Archivs im
 * Image (Resume und Re-Exec entpacken neu) und belegen je Volllauf ~19 GB auf dem Host-Bind-Mount.
 * Nur aktiv, wenn ein Archiv konfiguriert ist: sonst zeigt die Wurzel womöglich auf einen
 * fremd verwalteten Store, der nicht diesem Lauf gehört.
 */
export function removePrewarmedStores(environment: NodeJS.ProcessEnv = process.env): boolean {
  const archive = environment.MIGRATION_PREWARMED_ARCHIVE;
  const dependencyRoot = environment.MIGRATION_DEPENDENCY_ROOT;
  if (!archive || !dependencyRoot || !fs.existsSync(archive)) return false;
  const resolvedDependencyRoot = path.resolve(dependencyRoot);
  const parent = path.dirname(resolvedDependencyRoot);
  const runtimeRoot = path.resolve(
    environment.MIGRATION_RUNTIME_ROOT ?? path.join(parent, "migration-runtimes"),
  );
  let removed = false;
  for (const root of [resolvedDependencyRoot, runtimeRoot, path.join(parent, POOL_MEMBER)]) {
    if (!fs.existsSync(root)) continue;
    fs.rmSync(root, { recursive: true, force: true });
    removed = true;
  }
  if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  return removed;
}

const JOB_WORKSPACE = /^job-\d+-/;

/**
 * Host-seitiges Aufräumen eines beendeten Laufs: `prewarmed` und verwaiste Task-Workspaces
 * (`job-*`, bleiben nach docker stop liegen). `bundle` bleibt für finalize-partial/Resume.
 */
export function removeRunWorkLeftovers(workRoot: string): string[] {
  if (!fs.existsSync(workRoot)) return [];
  const removed: string[] = [];
  for (const entry of fs.readdirSync(workRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name !== "prewarmed" && !JOB_WORKSPACE.test(entry.name)) continue;
    const target = path.join(workRoot, entry.name);
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(target);
  }
  return removed.sort();
}
