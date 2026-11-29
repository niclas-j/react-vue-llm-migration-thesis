/**
 * Vertrag des Re-Exec-Pfads: Der Host exportiert Modellcode und Zusatztests eines bereits
 * gelaufenen Experiments, der Container führt die Tests ohne Modellaufruf erneut aus. Beide
 * Seiten liegen in getrennten Paketen, deshalb wohnen die Schemata hier im Kern.
 */

export const RE_EXEC_INPUT_SCHEMA = "re-exec-input-v1" as const;
export const RE_EXEC_RESULTS_SCHEMA = "re-exec-results-v1" as const;
export const RE_EXEC_ANNOTATION_KIND = "re-exec/test-suites-v1" as const;

export interface ReExecFileEntry {
  path: string;
  sha256: string;
}

export interface ReExecOriginalOutcome {
  pass: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
}

export interface ReExecJobInput {
  runId: number;
  recordSha256: string;
  experimentId: string;
  taskId: string;
  datasetId: string;
  datasetBundleSha256: string;
  testVisibility: string | null;
  modelFiles: ReExecFileEntry[];
  originalTests: string[];
  extraTests: ReExecFileEntry[];
  originalOutcome: ReExecOriginalOutcome;
}

export interface ReExecInput {
  schemaVersion: typeof RE_EXEC_INPUT_SCHEMA;
  createdAt: string;
  inputSha256: string;
  jobs: ReExecJobInput[];
}

export interface ReExecSuiteOutcome {
  pass: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  evaluable: boolean;
  errorKind: string | null;
  failedTestFiles: string[];
  assertionFailures: string[];
  /** Titel der fehlgeschlagenen Tests, soweit der Runner sie meldet. */
  failedTitles?: string[];
  /** Nur mit `--coverage`; `null`, wenn der Runner keinen Coverage-Report geschrieben hat. */
  coverage?: ReExecSuiteCoverage | null;
  /**
   * Die Suite lief nicht: die genannte Suite endete am Zeit- oder Speicherdeckel, `errorKind` ist
   * von dort übernommen.
   */
  skippedAfter?: "syn";
  /**
   * Die Suite lief in diesem Durchgang nicht: das Ergebnis stammt aus dem `og`-Cache unter dem
   * genannten Schlüssel. Geht nicht in die Identität der Wiederausführung ein.
   */
  reusedFrom?: string;
}

/** Fehlerarten, bei denen eine Suite am Zeit- oder Speicherdeckel endete statt an einem Test. */
export const RE_EXEC_LIMIT_ERROR_KINDS = ["test-timeout", "memory-pressure"] as const;

/** Am Deckel beendete Suiten sind nicht auswertbar und zählen nicht als Testfehlschlag. */
export function reExecSuiteHitLimit(suite: ReExecSuiteOutcome | null): boolean {
  return Boolean(
    suite &&
    !suite.evaluable &&
    (RE_EXEC_LIMIT_ERROR_KINDS as readonly string[]).includes(suite.errorKind ?? ""),
  );
}

/** Deckel je Suite, mit denen ein Re-Exec-Lauf gefahren wurde. */
export interface ReExecLimits {
  /** `null`: je Task das Testzeitlimit des Messlaufs (`tests.timeoutMs`). */
  suiteTimeoutMs: number | null;
  maxHeapMb: number;
}

export interface ReExecCoverageCount {
  covered: number;
  total: number;
}

export interface ReExecFileCoverage {
  statements: ReExecCoverageCount;
  branches: ReExecCoverageCount;
}

/** Zaehlwerte statt Prozenten, damit Suiten und Tasks gepoolt werden koennen. Dateien, die eine
 *  Suite nicht laedt, fehlen je nach Runner in `files` (Vitest mit `coverage.all=false`). */
export interface ReExecSuiteCoverage {
  statements: ReExecCoverageCount;
  branches: ReExecCoverageCount;
  files: Record<string, ReExecFileCoverage>;
}

/** `runs`: Modellcode des Laufs; `reference`: Referenzimplementierung des Datensatzes. */
export type ReExecMode = "runs" | "reference";

/**
 * `full`: `og`, `syn` and `all` run for every job. `lazy`: a job with additional tests runs `syn`
 * first and `og` only when `syn` fails without hitting a limit; `all` never runs.
 */
export type ReExecSuiteMode = "full" | "lazy";
export const RE_EXEC_SUITE_MODES: readonly ReExecSuiteMode[] = ["full", "lazy"];

export interface ReExecStaticFailure {
  script: string;
  message: string;
}

/**
 * Lauf und Image stammen aus verschiedenen Datensatzfassungen (`--allow-dataset-mismatch`). Die
 * Schalter vergleichen die Task-Manifeste, nicht die Dateiinhalte des Gerüsts.
 */
export interface ReExecDatasetMismatch {
  runBundleSha256: string;
  imageBundleSha256: string;
  workspaceChanged: boolean;
  testsChanged: boolean;
}

export interface ReExecJobResult {
  runId: number;
  recordSha256: string;
  taskId: string;
  modelFiles: ReExecFileEntry[];
  extraTests: ReExecFileEntry[];
  originalOutcome: ReExecOriginalOutcome;
  protectedFilesIntact: boolean;
  staticFailure: ReExecStaticFailure | null;
  suites: {
    og: ReExecSuiteOutcome | null;
    syn: ReExecSuiteOutcome | null;
    all: ReExecSuiteOutcome | null;
  };
  synthOnlyFailure: boolean;
  /**
   * Bei gesetztem `datasetMismatch` nur informativ: die Tests können andere sein. `null`: not
   * checked, the suite `og` did not run (suite mode `lazy`).
   */
  reproducesOriginal: boolean | null;
  datasetMismatch?: ReExecDatasetMismatch;
  /** Nur mit `--coverage`: aus `coverage-deps/` ergänzte Workspace-Pfade (oberste neue Einträge). */
  coverageDependencies?: string[];
  durationMs: number;
}

/** Zählung eines Durchgangs; `executed` und `resumed` ergeben zusammen `jobs`. */
export interface ReExecRunSummary {
  executed: number;
  /** Durch `--resume` aus einem früheren Durchgang übernommene Jobs. */
  resumed: number;
  /** Ausgeführte Jobs, deren Suite `og` aus dem Cache kam. */
  ogFromCache: number;
  /** Executed jobs in suite mode `lazy` whose suite `og` did not run; absent in older results. */
  ogSkipped?: number;
  errors: number;
  durationMs: number;
}

export interface ReExecResults {
  schemaVersion: typeof RE_EXEC_RESULTS_SCHEMA;
  executedAt: string;
  durationMs: number;
  harnessGitSha: string;
  harnessSourceDirty: string;
  containerized: boolean;
  inputSha256: string;
  datasetId: string;
  datasetBundleSha256: string;
  /** Fehlt in Ergebnissen vor Einfuehrung des Referenzmodus und bedeutet dann `runs`. */
  mode?: ReExecMode;
  /** Absent in results of a harness without suite modes and then `full`. */
  suiteMode?: ReExecSuiteMode;
  coverage?: boolean;
  datasetMismatchAllowed?: boolean;
  limits?: ReExecLimits;
  summary?: ReExecRunSummary;
  jobs: ReExecJobResult[];
  errors: Array<{ runId: number; error: string }>;
}

/** Eingabedokument strukturell prüfen; der Container darf keinem halben Export vertrauen. */
export function assertReExecInput(value: unknown): asserts value is ReExecInput {
  const input = value as ReExecInput | null;
  if (!input || typeof input !== "object") throw new Error("re-exec-input.json ist kein Objekt");
  if (input.schemaVersion !== RE_EXEC_INPUT_SCHEMA) {
    throw new Error(`Unbekanntes Re-Exec-Eingabeschema: ${String(input.schemaVersion)}`);
  }
  if (typeof input.inputSha256 !== "string" || !input.inputSha256) {
    throw new Error("re-exec-input.json: inputSha256 fehlt");
  }
  if (!Array.isArray(input.jobs) || !input.jobs.length) {
    throw new Error("re-exec-input.json: jobs fehlt oder ist leer");
  }
  for (const job of input.jobs) {
    const label = `Job ${String((job as ReExecJobInput | null)?.runId)}`;
    if (!job || typeof job !== "object") throw new Error("re-exec-input.json: Job ist kein Objekt");
    if (typeof job.runId !== "number") throw new Error("re-exec-input.json: runId fehlt");
    for (const field of ["recordSha256", "taskId", "datasetId", "datasetBundleSha256"] as const) {
      if (typeof job[field] !== "string" || !job[field]) {
        throw new Error(`${label}: ${field} fehlt`);
      }
    }
    if (!Array.isArray(job.modelFiles) || !job.modelFiles.length) {
      throw new Error(`${label}: modelFiles fehlt oder ist leer`);
    }
    if (!Array.isArray(job.originalTests)) throw new Error(`${label}: originalTests fehlt`);
    if (!Array.isArray(job.extraTests)) throw new Error(`${label}: extraTests fehlt`);
    if (!job.originalOutcome || typeof job.originalOutcome.pass !== "boolean") {
      throw new Error(`${label}: originalOutcome fehlt`);
    }
  }
}
