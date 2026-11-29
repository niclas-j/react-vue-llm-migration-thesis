/**
 * Wiederverwendung im Re-Exec-Pfad: Jobschlüssel für das Fortsetzen eines Durchgangs und ein über
 * Durchgänge hinweg nutzbarer Cache der Suite `og`. Beide Schlüssel fassen alles zusammen, was das
 * jeweilige Ergebnis bestimmt; der `og`-Schlüssel lässt allein die Zusatztests aus.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  hashFile,
  resolveInside,
  stableJsonSha256,
  writeJsonAtomic,
  type MigrationTaskManifest,
  type ReExecFileEntry,
  type ReExecJobInput,
  type ReExecJobResult,
  type ReExecLimits,
  type ReExecMode,
  type ReExecSuiteMode,
  type ReExecSuiteOutcome,
} from "../../experiment-core/src/index.js";

export const RE_EXEC_JOB_RESULT_SCHEMA = "re-exec-job-result-v1" as const;
export const RE_EXEC_OG_CACHE_SCHEMA = "re-exec-og-cache-v1" as const;
export const RE_EXEC_IMAGE_ID_ENV = "RE_EXEC_IMAGE_ID";
export const RE_EXEC_OVERLAY_SHA256_ENV = "RE_EXEC_OVERLAY_SHA256";

/** Harness-Stand, wie er in die Schlüssel eingeht. */
export interface ReExecHarnessState {
  gitSha: string;
  sourceDirty: string;
  imageId: string;
  overlaySha256: string;
}

export function harnessState(env: NodeJS.ProcessEnv): ReExecHarnessState {
  return {
    gitSha: env.HARNESS_GIT_SHA ?? "",
    sourceDirty: env.HARNESS_SOURCE_DIRTY ?? "",
    imageId: env[RE_EXEC_IMAGE_ID_ENV] ?? "",
    overlaySha256: env[RE_EXEC_OVERLAY_SHA256_ENV] ?? "",
  };
}

/**
 * Unter `--source-overlay` nennt der Git-SHA nur den Commit des Arbeitsbaums, nicht dessen
 * ungespeicherte Änderungen; ohne Inhalts-Hash der überlagerten Quellen wäre der Schlüssel bei
 * geändertem Harness derselbe.
 */
export function assertHarnessStateKnown(state: ReExecHarnessState, purpose: string): void {
  if (!state.gitSha) {
    throw new Error(`${purpose} braucht einen bekannten Harness-Stand: HARNESS_GIT_SHA fehlt`);
  }
  if (state.sourceDirty !== "false" && !state.overlaySha256) {
    throw new Error(
      `${purpose} braucht einen bekannten Harness-Stand: der Harness ist nicht als sauber ` +
        `ausgewiesen und ${RE_EXEC_OVERLAY_SHA256_ENV} fehlt`,
    );
  }
}

export interface ReExecKeys {
  jobKey: string;
  ogKey: string;
}

function contentEntries(root: string, files: readonly ReExecFileEntry[], label: string): unknown[] {
  return files
    .map((file) => ({
      path: file.path,
      sha256: hashFile(resolveInside(root, file.path, label)),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Die Datei-Hashes stammen aus den exportierten Dateien, nicht aus der Eingabe: gemessen wird, was
 * auf der Platte liegt. Die Zieltests sind über das Task-Manifest (Testliste, Hashes der geschützten
 * Dateien) und den Bündel-SHA des Images erfasst.
 */
export function reExecKeys(options: {
  job: ReExecJobInput;
  task: MigrationTaskManifest;
  jobInput: string;
  imageBundleSha256: string;
  harness: ReExecHarnessState;
  limits: ReExecLimits;
  mode: ReExecMode;
  coverage: boolean;
  suiteMode?: ReExecSuiteMode;
}): ReExecKeys {
  const { job } = options;
  const og = {
    schema: "re-exec-og-key-v1",
    recordSha256: job.recordSha256,
    runBundleSha256: job.datasetBundleSha256,
    imageBundleSha256: options.imageBundleSha256,
    taskSha256: stableJsonSha256(options.task),
    modelFiles:
      options.mode === "reference"
        ? []
        : contentEntries(path.join(options.jobInput, "files"), job.modelFiles, "Modelldatei"),
    harness: options.harness,
    limits: options.limits,
    mode: options.mode,
    coverage: options.coverage,
  };
  const ogKey = stableJsonSha256(og);
  return {
    ogKey,
    jobKey: stableJsonSha256({
      schema: "re-exec-job-key-v1",
      ogKey,
      originalOutcome: job.originalOutcome,
      extraTests: contentEntries(
        path.join(options.jobInput, "extra-tests"),
        job.extraTests,
        "Zusatztest",
      ),
      // Only when it deviates, so that the keys of stored `full` results stay valid.
      ...(options.suiteMode === "lazy" ? { suiteMode: options.suiteMode } : {}),
    }),
  };
}

interface StoredJobResult {
  schemaVersion: typeof RE_EXEC_JOB_RESULT_SCHEMA;
  jobKey: string;
  result: ReExecJobResult;
}

export function jobResultFile(outputRoot: string, runId: number): string {
  return path.join(outputRoot, "jobs", String(runId), "result.json");
}

export function writeJobResult(outputRoot: string, jobKey: string, result: ReExecJobResult): void {
  const stored: StoredJobResult = { schemaVersion: RE_EXEC_JOB_RESULT_SCHEMA, jobKey, result };
  writeJsonAtomic(jobResultFile(outputRoot, result.runId), stored);
}

function readJson<T>(file: string): T | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Nur ein Ergebnis mit demselben Jobschlüssel gilt als erledigt. */
export function readJobResult(
  outputRoot: string,
  runId: number,
  jobKey: string,
): ReExecJobResult | null {
  const stored = readJson<StoredJobResult>(jobResultFile(outputRoot, runId));
  if (!stored || stored.schemaVersion !== RE_EXEC_JOB_RESULT_SCHEMA) return null;
  if (stored.jobKey !== jobKey || stored.result?.runId !== runId) return null;
  return stored.result;
}

interface StoredOgOutcome {
  schemaVersion: typeof RE_EXEC_OG_CACHE_SCHEMA;
  ogKey: string;
  runId: number;
  taskId: string;
  storedAt: string;
  og: ReExecSuiteOutcome;
}

function ogCacheFile(cacheRoot: string, ogKey: string): string {
  return path.join(cacheRoot, `${ogKey}.json`);
}

export function readCachedOg(cacheRoot: string, ogKey: string): ReExecSuiteOutcome | null {
  const stored = readJson<StoredOgOutcome>(ogCacheFile(cacheRoot, ogKey));
  if (!stored || stored.schemaVersion !== RE_EXEC_OG_CACHE_SCHEMA) return null;
  if (stored.ogKey !== ogKey || !stored.og?.evaluable) return null;
  return { ...stored.og, reusedFrom: ogKey };
}

/** Nicht auswertbare Ergebnisse (Deckel, Absturz) können beim nächsten Mal anders ausfallen. */
export function writeCachedOg(
  cacheRoot: string,
  ogKey: string,
  entry: { runId: number; taskId: string; storedAt: string; og: ReExecSuiteOutcome },
): boolean {
  if (!entry.og.evaluable || entry.og.reusedFrom) return false;
  const stored: StoredOgOutcome = { schemaVersion: RE_EXEC_OG_CACHE_SCHEMA, ogKey, ...entry };
  writeJsonAtomic(ogCacheFile(cacheRoot, ogKey), stored);
  return true;
}

function suiteLabel(suite: ReExecSuiteOutcome | null): string {
  if (!suite) return "-";
  if (!suite.evaluable) return suite.errorKind ?? "nicht-auswertbar";
  return suite.pass ? "ok" : `${suite.numPassed}/${suite.numTests}`;
}

export function progressLine(done: number, total: number, result: ReExecJobResult): string {
  const suites = result.staticFailure
    ? `static=${result.staticFailure.script}`
    : `og=${suiteLabel(result.suites.og)} syn=${suiteLabel(result.suites.syn)} all=${suiteLabel(result.suites.all)}`;
  const seconds = (result.durationMs / 1000).toFixed(1);
  const reused = result.suites.og?.reusedFrom ? " (og aus Cache)" : "";
  return `[re-exec] ${done}/${total} lauf=${result.runId} ${suites} ${seconds}s${reused}`;
}
