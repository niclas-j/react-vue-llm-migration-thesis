import * as fs from "node:fs";
import * as path from "node:path";
import {
  EXPERIMENT_RESUME_SCHEMA,
  parseExperimentResume,
  resumeSelectionSha256,
  type ExperimentResumeRun,
} from "./experiment-resume.js";
import { hashFile, resolveInside, sha256Bytes } from "./fs.js";
import { stableJsonSha256 } from "./matrix.js";
import {
  loadMigrationPlan,
  parseMigrationRunResult,
  type MigrationPlan,
} from "./migration-task.js";
import {
  integer,
  isoDate,
  jsonValue as validateJsonValue,
  record,
  relativePath,
  sha256Hex,
  string,
  type JsonValue,
} from "./schema.js";

export const RUN_BUNDLE_SCHEMA = "experiment-run-bundle-v2" as const;
export const RUN_BUNDLE_SCHEMA_V3 = "experiment-run-bundle-v3" as const;
export const RESULT_BUNDLE_SCHEMA = "experiment-result-bundle-v2" as const;
export const RESULT_BUNDLE_SCHEMA_V3 = "experiment-result-bundle-v3" as const;
export const RESULT_SUCCESS_SCHEMA = "experiment-result-success-v1" as const;
/**
 * Dateien, die der Queue-Runner im Ergebnisverzeichnis selbst verwaltet: Er legt sie vor dem
 * Containerstart an und schreibt sie während des Laufs und danach fort, mit eigenen Rechten. Der
 * Harness liest und inventarisiert sie deshalb nie.
 */
export const QUEUE_RUNNER_LIVE_FILE_NAMES = [
  "job.log",
  "job-status.json",
  "job-events.jsonl",
] as const;
/** Abschlussmarker, die erst der Archivierer nach dem Lauf in die archivierte Kopie legt. */
export const QUEUE_ARCHIVE_MARKER_FILE_NAMES = [
  ".vllm-archive-complete.json",
  ".vllm-legacy-archive-complete.json",
] as const;
export const RESULT_CONTROL_FILE_NAMES = [
  ...QUEUE_RUNNER_LIVE_FILE_NAMES,
  ...QUEUE_ARCHIVE_MARKER_FILE_NAMES,
  "result-manifest.json",
  "_SUCCESS",
  "_FAILED",
] as const;

const SHA256 = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESULT_CONTROL_FILES = new Set<string>(RESULT_CONTROL_FILE_NAMES);
const QUEUE_RUNNER_LIVE_FILES = new Set<string>(QUEUE_RUNNER_LIVE_FILE_NAMES);
// job-status.json ersetzt der Runner atomar über eine kurzlebige Nachbardatei dieses Namensmusters.
const QUEUE_RUNNER_TEMPORARY_FILE = /^\.job-status-[A-Za-z0-9_]+$/;

/** Oberste Einträge, die der Queue-Runner schon vor und während des Laufs im Ergebnisverzeichnis hält. */
export function isQueueRunnerLiveFile(name: string): boolean {
  return QUEUE_RUNNER_LIVE_FILES.has(name) || QUEUE_RUNNER_TEMPORARY_FILE.test(name);
}

/** Oberste Einträge eines Ergebnisverzeichnisses, die nicht ins Result-Manifest gehören. */
export function isResultControlFile(name: string): boolean {
  return RESULT_CONTROL_FILES.has(name) || QUEUE_RUNNER_TEMPORARY_FILE.test(name);
}

export interface BundleFile {
  path: string;
  sha256: string;
  bytes: number;
}

export type ExperimentOperation =
  | {
      kind: "smoke";
      mode: "dry-run";
    }
  | {
      kind: "migration";
      mode: "dry-run" | "run";
      planPath: string;
    };

/**
 * Provenienz eines im Container kompilierten Laufs (nur v3). `planIdentitySha256` ist der
 * Planhash ohne Zeitstempel und trägt deshalb den zeitunabhängigen Content-Hash des Bundles.
 */
export interface ExperimentRunProvenance {
  datasetId: string;
  datasetBundleSha256: string;
  experimentConfigSha256: string;
  promptSha256: string;
  planIdentitySha256: string;
}

export interface ExperimentRunBundleManifest {
  schemaVersion: typeof RUN_BUNDLE_SCHEMA | typeof RUN_BUNDLE_SCHEMA_V3;
  experimentId: string;
  createdAt: string;
  harnessGitSha: string;
  operation: ExperimentOperation;
  execution: {
    concurrency: number;
    replicate: number;
    shardId?: string;
  };
  configuration: Record<string, JsonValue>;
  seedPath?: string;
  /** Pflicht ab v3, in v2 verboten. */
  datasetId?: string;
  datasetBundleSha256?: string;
  experimentConfigSha256?: string;
  promptSha256?: string;
  planIdentitySha256?: string;
  files: BundleFile[];
}

export interface ExperimentResultBundleManifest {
  schemaVersion: typeof RESULT_BUNDLE_SCHEMA | typeof RESULT_BUNDLE_SCHEMA_V3;
  experimentId: string;
  runBundleManifestSha256: string;
  runBundleContentSha256: string;
  operation: ExperimentOperation;
  execution: ExperimentRunBundleManifest["execution"];
  configuration: Record<string, JsonValue>;
  status: "success" | "failed";
  exitCode: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  runtime: {
    node: string;
    platform: NodeJS.Platform;
    arch: string;
    harnessGitSha: string;
    sourceSha256: string | null;
    sourceDirty: boolean | null;
    containerized: boolean;
  };
  /** Pflicht ab v3, in v2 verboten. */
  datasetId?: string;
  datasetBundleSha256?: string;
  experimentConfigSha256?: string;
  promptSha256?: string;
  /** Hash von `bundle/migration-plan.json`; bindet die mitgelieferte Provenienz ans Inventar. */
  bundlePlanSha256?: string;
  imageDigest?: string | null;
  /** Anzahl Einzelläufe mit `terminal.outcome === "not-evaluable"` (Infrastrukturfehler). */
  notEvaluableRuns?: number;
  /**
   * Gesetzt, wenn das Bundle nicht vom Lauf selbst finalisiert wurde: entweder ein vollständig
   * gelaufenes Bundle nachträglich auf success gehoben (`refinalize-result`) oder ein als Ganzes
   * abgebrochener Lauf partiell finalisiert (`finalize-partial`, `mode = "partial"`).
   */
  finalization?: ResultRefinalization | ResultPartialFinalization;
  /**
   * Nur im Fortsetzungslauf (v3): welche Läufe eines Quellbundles wiederholt wurden. Die
   * `execution`-Zähler und das Inventar beziehen sich dann auf diese Auswahl.
   */
  resume?: {
    sourceExperimentId: string;
    sourceResultManifestSha256: string;
    sourceRunBundleContentSha256: string;
    selectionSha256: string;
    runs: ExperimentResumeRun[];
  };
  /**
   * Nur v3, nur wenn zur Laufzeit überschrieben: Ausführungsparameter, die weder Treatment noch
   * Identität sind. `execution` bleibt der versiegelte Wert aus `experiment.json`.
   */
  executionOverride?: ResultExecutionOverride;
  files: BundleFile[];
}

export interface ResultExecutionOverride {
  concurrency: { configured: number; effective: number; source: "env" | "flag" };
}

export interface ResultRefinalization {
  refinalizedAt: string;
  originalExitCode: number;
  reason: string;
}

/**
 * Partielle Finalisierung eines abgebrochenen Gesamtlaufs: `completedRuns` stammen unverändert
 * aus dem Lauf, `abortedRuns` sind geplante, aber nicht abgeschlossene Läufe, die als
 * `not-evaluable`/`retryable` eingetragen wurden; `discardedRuns` zählt davon die halbfertigen
 * Laufverzeichnisse, deren Reste verworfen wurden.
 */
export interface ResultPartialFinalization {
  mode: "partial";
  finalizedAt: string;
  reason: string;
  plannedRuns: number;
  completedRuns: number;
  abortedRuns: number;
  discardedRuns: number;
}

function parseFinalization(
  value: unknown,
): ExperimentResultBundleManifest["finalization"] | undefined {
  if (value === undefined) return undefined;
  const source = record(value, "finalization");
  const partial = source.mode !== undefined;
  const keys = partial
    ? [
        "mode",
        "finalizedAt",
        "reason",
        "plannedRuns",
        "completedRuns",
        "abortedRuns",
        "discardedRuns",
      ]
    : ["refinalizedAt", "originalExitCode", "reason"];
  const unknown = Object.keys(source).filter((key) => !keys.includes(key));
  if (unknown.length) {
    throw new Error(`finalization enthält unbekannte Felder: ${unknown.join(", ")}`);
  }
  if (!partial) {
    return {
      refinalizedAt: isoDate(source.refinalizedAt, "finalization.refinalizedAt"),
      originalExitCode: integer(source.originalExitCode, "finalization.originalExitCode", 0),
      reason: string(source.reason, "finalization.reason"),
    };
  }
  if (source.mode !== "partial") throw new Error("finalization.mode muss partial sein");
  const parsed: ResultPartialFinalization = {
    mode: "partial",
    finalizedAt: isoDate(source.finalizedAt, "finalization.finalizedAt"),
    reason: string(source.reason, "finalization.reason"),
    plannedRuns: integer(source.plannedRuns, "finalization.plannedRuns", 1),
    completedRuns: integer(source.completedRuns, "finalization.completedRuns", 0),
    abortedRuns: integer(source.abortedRuns, "finalization.abortedRuns", 0),
    discardedRuns: integer(source.discardedRuns, "finalization.discardedRuns", 0),
  };
  if (parsed.completedRuns + parsed.abortedRuns !== parsed.plannedRuns) {
    throw new Error("finalization: completedRuns + abortedRuns muss plannedRuns ergeben");
  }
  if (parsed.discardedRuns > parsed.abortedRuns) {
    throw new Error("finalization: discardedRuns darf abortedRuns nicht übersteigen");
  }
  return parsed;
}

function parseResume(
  value: unknown,
  isV3: boolean,
): ExperimentResultBundleManifest["resume"] | undefined {
  if (value === undefined) return undefined;
  if (!isV3) throw new Error("resume ist erst im Result-Manifest v3 zulässig");
  const source = record(value, "resume");
  const allowed = [
    "sourceExperimentId",
    "sourceResultManifestSha256",
    "sourceRunBundleContentSha256",
    "selectionSha256",
    "runs",
  ];
  const unknown = Object.keys(source).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`resume enthält unbekannte Felder: ${unknown.join(", ")}`);
  const selection = parseExperimentResume({
    schemaVersion: EXPERIMENT_RESUME_SCHEMA,
    sourceExperimentId: source.sourceExperimentId,
    sourceResultManifestSha256: source.sourceResultManifestSha256,
    sourceRunBundleContentSha256: source.sourceRunBundleContentSha256,
    runs: source.runs,
  });
  const selectionSha256 = sha256Hex(source.selectionSha256, "resume.selectionSha256");
  const expected = resumeSelectionSha256(selection);
  if (selectionSha256 !== expected) {
    throw new Error(
      `resume.selectionSha256 passt nicht zur Auswahl: erwartet ${expected}, gelesen ${selectionSha256}`,
    );
  }
  return {
    sourceExperimentId: selection.sourceExperimentId,
    sourceResultManifestSha256: selection.sourceResultManifestSha256,
    sourceRunBundleContentSha256: selection.sourceRunBundleContentSha256,
    selectionSha256,
    runs: selection.runs,
  };
}

export function parseExecutionOverride(
  value: unknown,
  isV3: boolean,
): ResultExecutionOverride | undefined {
  if (value === undefined) return undefined;
  if (!isV3) throw new Error("executionOverride ist erst im Result-Manifest v3 zulässig");
  const source = record(value, "executionOverride");
  const unknown = Object.keys(source).filter((key) => key !== "concurrency");
  if (unknown.length) {
    throw new Error(`executionOverride enthält unbekannte Felder: ${unknown.join(", ")}`);
  }
  const concurrency = record(source.concurrency, "executionOverride.concurrency");
  const unknownConcurrency = Object.keys(concurrency).filter(
    (key) => !["configured", "effective", "source"].includes(key),
  );
  if (unknownConcurrency.length) {
    throw new Error(
      `executionOverride.concurrency enthält unbekannte Felder: ${unknownConcurrency.join(", ")}`,
    );
  }
  if (concurrency.source !== "env" && concurrency.source !== "flag") {
    throw new Error("executionOverride.concurrency.source muss env oder flag sein");
  }
  return {
    concurrency: {
      configured: integer(concurrency.configured, "executionOverride.concurrency.configured", 1),
      effective: integer(concurrency.effective, "executionOverride.concurrency.effective", 1),
      source: concurrency.source,
    },
  };
}

function validateOperation(value: unknown): ExperimentOperation {
  const operation = record(value, "operation");
  const kind = string(operation.kind, "operation.kind");
  const mode = string(operation.mode, "operation.mode");
  if (kind === "smoke") {
    if (mode !== "dry-run") {
      throw new Error(`operation ${kind} ist ausschließlich als dry-run zulässig`);
    }
    if (Object.keys(operation).some((key) => !["kind", "mode"].includes(key))) {
      throw new Error(`operation ${kind} enthält unbekannte Felder`);
    }
    return { kind, mode };
  }
  if (kind !== "migration") {
    throw new Error(`Unbekannter operation.kind: ${kind}`);
  }
  if (mode !== "dry-run" && mode !== "run") throw new Error(`Ungültiger operation.mode: ${mode}`);
  const planPath = relativePath(operation.planPath, "operation.planPath");
  if (Object.keys(operation).some((key) => !["kind", "mode", "planPath"].includes(key))) {
    throw new Error(`${kind}-Operation enthält unbekannte Felder`);
  }
  return { kind, mode, planPath };
}

function validateFiles(value: unknown, label: string): BundleFile[] {
  if (!Array.isArray(value)) throw new Error(`${label} muss eine Liste sein`);
  const seen = new Set<string>();
  const files = value.map((entry, index) => {
    const item = record(entry, `${label}[${index}]`);
    if (Object.keys(item).some((key) => !["path", "sha256", "bytes"].includes(key))) {
      throw new Error(`${label}[${index}] enthält unbekannte Felder`);
    }
    const filePath = relativePath(item.path, `${label}[${index}].path`);
    const sha256 = string(item.sha256, `${label}[${index}].sha256`);
    if (!SHA256.test(sha256)) throw new Error(`${label}[${index}].sha256 ist ungültig`);
    const bytes = integer(item.bytes, `${label}[${index}].bytes`, 0);
    if (seen.has(filePath)) throw new Error(`${label} enthält ${filePath} doppelt`);
    seen.add(filePath);
    return { path: filePath, sha256, bytes };
  });
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

function parseExecution(value: unknown): ExperimentRunBundleManifest["execution"] {
  const execution = record(value, "execution");
  const concurrency = integer(execution.concurrency, "execution.concurrency", 1);
  const replicate = integer(execution.replicate, "execution.replicate", 1);
  const shardId =
    execution.shardId === undefined ? undefined : string(execution.shardId, "execution.shardId");
  if (shardId && !ID.test(shardId)) throw new Error("execution.shardId ist ungültig");
  const unknown = Object.keys(execution).filter(
    (key) => !["concurrency", "replicate", "shardId"].includes(key),
  );
  if (unknown.length) {
    throw new Error(`execution enthält unbekannte Felder: ${unknown.join(", ")}`);
  }
  return { concurrency, replicate, ...(shardId ? { shardId } : {}) };
}

/**
 * Planhash ohne jeden Zeitstempel. `createdAt`/`provenance.compiledAt` sind Betriebsdaten und
 * dürfen die Identität desselben Experiments nicht verändern (Ingestion-Idempotenz).
 */
export function planIdentitySha256(plan: MigrationPlan): string {
  const provenance = (plan as { provenance?: Record<string, unknown> }).provenance;
  return stableJsonSha256({
    ...plan,
    createdAt: null,
    ...(provenance ? { provenance: { ...provenance, compiledAt: null } } : {}),
  });
}

/**
 * Identität eines Containerlaufs: Datensatz, Config, Prompt, Harness und zeitfreier Plan.
 * Zwei Läufe derselben `experiment.json` gegen dasselbe Datensatz-Bundle sind damit gleich.
 */
export function experimentRunIdentitySha256(input: {
  datasetBundleSha256: string;
  experimentConfigSha256: string;
  promptSha256: string;
  harnessGitSha: string;
  planIdentitySha256: string;
}): string {
  return stableJsonSha256({
    schemaVersion: RUN_BUNDLE_SCHEMA_V3,
    datasetBundleSha256: input.datasetBundleSha256,
    experimentConfigSha256: input.experimentConfigSha256,
    promptSha256: input.promptSha256,
    harnessGitSha: input.harnessGitSha,
    planIdentitySha256: input.planIdentitySha256,
  });
}

const V3_PROVENANCE_KEYS = [
  "datasetId",
  "datasetBundleSha256",
  "experimentConfigSha256",
  "promptSha256",
] as const;

function parseRunProvenance(
  source: Record<string, unknown>,
  isV3: boolean,
): Partial<ExperimentRunProvenance> {
  const keys = [...V3_PROVENANCE_KEYS, "planIdentitySha256"] as const;
  if (!isV3) {
    const present = keys.filter((key) => source[key] !== undefined);
    if (present.length) {
      throw new Error(`Run-Manifest v2 erlaubt keine v3-Felder: ${present.join(", ")}`);
    }
    return {};
  }
  const datasetId = string(source.datasetId, "datasetId");
  if (!ID.test(datasetId)) throw new Error("datasetId ist ungültig");
  return {
    datasetId,
    datasetBundleSha256: sha256Hex(source.datasetBundleSha256, "datasetBundleSha256"),
    experimentConfigSha256: sha256Hex(source.experimentConfigSha256, "experimentConfigSha256"),
    promptSha256: sha256Hex(source.promptSha256, "promptSha256"),
    planIdentitySha256: sha256Hex(source.planIdentitySha256, "planIdentitySha256"),
  };
}

export function parseRunBundleManifest(value: unknown): ExperimentRunBundleManifest {
  const source = record(value, "Run-Manifest");
  const isV3 = source.schemaVersion === RUN_BUNDLE_SCHEMA_V3;
  if (!isV3 && source.schemaVersion !== RUN_BUNDLE_SCHEMA) {
    throw new Error(
      `Run-Manifest benötigt schemaVersion=${RUN_BUNDLE_SCHEMA} oder ${RUN_BUNDLE_SCHEMA_V3}`,
    );
  }
  const provenance = parseRunProvenance(source, isV3);
  const experimentId = string(source.experimentId, "experimentId");
  if (!ID.test(experimentId)) throw new Error("experimentId ist ungültig");
  const createdAt = isoDate(source.createdAt, "createdAt");
  const harnessGitSha = string(source.harnessGitSha, "harnessGitSha");
  if (!/^[a-f0-9]{40}$/.test(harnessGitSha)) throw new Error("harnessGitSha ist ungültig");
  const operation = validateOperation(source.operation);
  const execution = parseExecution(source.execution);
  const configuration = record(source.configuration, "configuration");
  validateJsonValue(configuration, "configuration");
  const seedPath =
    source.seedPath === undefined ? undefined : relativePath(source.seedPath, "seedPath");
  const files = validateFiles(source.files, "files");
  const allowed = new Set([
    "schemaVersion",
    "experimentId",
    "createdAt",
    "harnessGitSha",
    "operation",
    "execution",
    "configuration",
    "seedPath",
    "files",
    ...(isV3 ? [...V3_PROVENANCE_KEYS, "planIdentitySha256"] : []),
  ]);
  const unknown = Object.keys(source).filter((key) => !allowed.has(key));
  if (unknown.length)
    throw new Error(`Run-Manifest enthält unbekannte Felder: ${unknown.join(", ")}`);
  if (operation.mode === "run" && !seedPath) {
    throw new Error(
      "Ein echter Containerlauf benötigt seedPath mit den lokal geprüften Planartefakten",
    );
  }
  return {
    schemaVersion: isV3 ? RUN_BUNDLE_SCHEMA_V3 : RUN_BUNDLE_SCHEMA,
    experimentId,
    createdAt,
    harnessGitSha,
    operation,
    execution,
    configuration: configuration as Record<string, JsonValue>,
    ...(seedPath ? { seedPath } : {}),
    ...provenance,
    files,
  };
}

export type TopLevelExclusion = ReadonlySet<string> | ((name: string) => boolean);

function listRegularFiles(root: string, excludedTopLevel: TopLevelExclusion = new Set()): string[] {
  const excluded =
    typeof excludedTopLevel === "function"
      ? excludedTopLevel
      : (name: string) => excludedTopLevel.has(name);
  const output: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isSymbolicLink())
        throw new Error(`Symlinks sind im Bundle nicht zulässig: ${relative}`);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && !excluded(relative)) output.push(relative);
      else if (!entry.isFile()) throw new Error(`Unzulässiger Dateityp im Bundle: ${relative}`);
    }
  };
  visit(root);
  return output.sort();
}

export function inventoryFiles(
  root: string,
  excludedTopLevel: TopLevelExclusion = new Set(),
): BundleFile[] {
  return listRegularFiles(root, excludedTopLevel).map((relative) => {
    const absolute = resolveInside(root, relative, "Inventarpfad");
    return {
      path: relative,
      sha256: hashFile(absolute),
      bytes: fs.statSync(absolute).size,
    };
  });
}

function assertInventory(root: string, expected: BundleFile[], ignored: TopLevelExclusion): void {
  const actual = inventoryFiles(root, ignored);
  const expectedByPath = new Map(expected.map((entry) => [entry.path, entry]));
  const actualByPath = new Map(actual.map((entry) => [entry.path, entry]));
  const unexpected = actual.filter((entry) => !expectedByPath.has(entry.path));
  const missing = expected.filter((entry) => !actualByPath.has(entry.path));
  const changed = expected.filter((entry) => {
    const observed = actualByPath.get(entry.path);
    return observed && (observed.sha256 !== entry.sha256 || observed.bytes !== entry.bytes);
  });
  if (unexpected.length || missing.length || changed.length) {
    throw new Error(
      [
        unexpected.length
          ? `Unerwartete Dateien: ${unexpected.map((entry) => entry.path).join(", ")}`
          : "",
        missing.length ? `Fehlende Dateien: ${missing.map((entry) => entry.path).join(", ")}` : "",
        changed.length
          ? `Veränderte Dateien: ${changed.map((entry) => entry.path).join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
}

export function runBundleContentSha256(manifest: ExperimentRunBundleManifest): string {
  if (manifest.schemaVersion === RUN_BUNDLE_SCHEMA_V3) {
    return experimentRunIdentitySha256({
      datasetBundleSha256: manifest.datasetBundleSha256 as string,
      experimentConfigSha256: manifest.experimentConfigSha256 as string,
      promptSha256: manifest.promptSha256 as string,
      harnessGitSha: manifest.harnessGitSha,
      planIdentitySha256: manifest.planIdentitySha256 as string,
    });
  }
  return sha256Bytes(
    JSON.stringify({
      manifest: { ...manifest, files: undefined },
      files: manifest.files,
    }),
  );
}

export function validateRunBundle(root: string): {
  manifest: ExperimentRunBundleManifest;
  manifestSha256: string;
  contentSha256: string;
} {
  const resolvedRoot = path.resolve(root);
  const manifestPath = path.join(resolvedRoot, "run-manifest.json");
  const manifest = parseRunBundleManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  assertInventory(resolvedRoot, manifest.files, new Set(["run-manifest.json"]));
  if (manifest.operation.kind === "migration") {
    const planPath = manifest.operation.planPath;
    resolveInside(resolvedRoot, planPath, "operation.planPath");
    if (!manifest.files.some((entry) => entry.path === planPath)) {
      throw new Error(`operation.planPath fehlt im Dateiinventar: ${planPath}`);
    }
    const { plan } = loadMigrationPlan(resolvedRoot, planPath);
    if (manifest.schemaVersion === RUN_BUNDLE_SCHEMA_V3) {
      const identity = planIdentitySha256(plan);
      if (identity !== manifest.planIdentitySha256) {
        throw new Error(
          `planIdentitySha256 passt nicht zum Plan: erwartet ${manifest.planIdentitySha256}, gelesen ${identity}`,
        );
      }
    }
  }
  if (manifest.seedPath) {
    const seed = resolveInside(resolvedRoot, manifest.seedPath, "seedPath");
    if (!fs.statSync(seed).isDirectory()) throw new Error("seedPath muss ein Verzeichnis sein");
  }
  return {
    manifest,
    manifestSha256: hashFile(manifestPath),
    contentSha256: runBundleContentSha256(manifest),
  };
}

export function sealRunBundle(root: string, draft: unknown): ExperimentRunBundleManifest {
  const resolvedRoot = path.resolve(root);
  fs.mkdirSync(resolvedRoot, { recursive: true });
  const withInventory = {
    ...record(draft, "Run-Manifest-Entwurf"),
    files: inventoryFiles(resolvedRoot, new Set(["run-manifest.json"])),
  };
  const manifest = parseRunBundleManifest(withInventory);
  fs.writeFileSync(
    path.join(resolvedRoot, "run-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  validateRunBundle(resolvedRoot);
  return manifest;
}

export function parseResultBundleManifest(value: unknown): ExperimentResultBundleManifest {
  const source = record(value, "Result-Manifest");
  const isV3 = source.schemaVersion === RESULT_BUNDLE_SCHEMA_V3;
  if (!isV3 && source.schemaVersion !== RESULT_BUNDLE_SCHEMA) {
    throw new Error(
      `Result-Manifest benötigt schemaVersion=${RESULT_BUNDLE_SCHEMA} oder ${RESULT_BUNDLE_SCHEMA_V3}`,
    );
  }
  const v3Keys = [...V3_PROVENANCE_KEYS, "bundlePlanSha256", "imageDigest"] as const;
  if (!isV3) {
    const present = v3Keys.filter((key) => source[key] !== undefined);
    if (present.length) {
      throw new Error(`Result-Manifest v2 erlaubt keine v3-Felder: ${present.join(", ")}`);
    }
  }
  let provenance: Record<string, unknown> = {};
  if (isV3) {
    const datasetId = string(source.datasetId, "datasetId");
    if (!ID.test(datasetId)) throw new Error("datasetId ist ungültig");
    provenance = {
      datasetId,
      datasetBundleSha256: sha256Hex(source.datasetBundleSha256, "datasetBundleSha256"),
      experimentConfigSha256: sha256Hex(source.experimentConfigSha256, "experimentConfigSha256"),
      promptSha256: sha256Hex(source.promptSha256, "promptSha256"),
      bundlePlanSha256: sha256Hex(source.bundlePlanSha256, "bundlePlanSha256"),
      imageDigest:
        source.imageDigest === null || source.imageDigest === undefined
          ? null
          : string(source.imageDigest, "imageDigest"),
    };
  }
  const experimentId = string(source.experimentId, "experimentId");
  if (!ID.test(experimentId)) throw new Error("experimentId ist ungültig");
  const runBundleManifestSha256 = string(source.runBundleManifestSha256, "runBundleManifestSha256");
  const runBundleContentSha256 = string(source.runBundleContentSha256, "runBundleContentSha256");
  if (!SHA256.test(runBundleManifestSha256) || !SHA256.test(runBundleContentSha256)) {
    throw new Error("Run-Bundle-Hashes sind ungültig");
  }
  const operation = validateOperation(source.operation);
  const execution = parseExecution(source.execution);
  const configuration = record(source.configuration, "configuration");
  validateJsonValue(configuration, "configuration");
  if (source.status !== "success" && source.status !== "failed") {
    throw new Error("status muss success oder failed sein");
  }
  const exitCode = integer(source.exitCode, "exitCode", 0);
  const runtime = record(source.runtime, "runtime");
  const unknownRuntime = Object.keys(runtime).filter(
    (key) =>
      ![
        "node",
        "platform",
        "arch",
        "harnessGitSha",
        "sourceSha256",
        "sourceDirty",
        "containerized",
      ].includes(key),
  );
  if (unknownRuntime.length) {
    throw new Error(`runtime enthält unbekannte Felder: ${unknownRuntime.join(", ")}`);
  }
  const harnessGitSha = string(runtime.harnessGitSha, "runtime.harnessGitSha");
  if (!/^[a-f0-9]{40}$/.test(harnessGitSha)) {
    throw new Error("runtime.harnessGitSha ist ungültig");
  }
  const sourceSha256 =
    runtime.sourceSha256 === null ? null : string(runtime.sourceSha256, "runtime.sourceSha256");
  if (sourceSha256 !== null && !SHA256.test(sourceSha256)) {
    throw new Error("runtime.sourceSha256 ist ungültig");
  }
  const sourceDirty = runtime.sourceDirty;
  if (sourceDirty !== null && typeof sourceDirty !== "boolean") {
    throw new Error("runtime.sourceDirty muss boolean oder null sein");
  }
  const startedAt = isoDate(source.startedAt, "startedAt");
  const finishedAt = isoDate(source.finishedAt, "finishedAt");
  const durationMs = integer(source.durationMs, "durationMs", 0);
  const node = string(runtime.node, "runtime.node");
  const platform = string(runtime.platform, "runtime.platform") as NodeJS.Platform;
  const arch = string(runtime.arch, "runtime.arch");
  const containerized = runtime.containerized;
  if (typeof containerized !== "boolean") {
    throw new Error("runtime.containerized muss boolean sein");
  }
  const files = validateFiles(source.files, "files");
  const notEvaluableRuns =
    source.notEvaluableRuns === undefined
      ? undefined
      : integer(source.notEvaluableRuns, "notEvaluableRuns", 0);
  const finalization = parseFinalization(source.finalization);
  const resume = parseResume(source.resume, isV3);
  const executionOverride = parseExecutionOverride(source.executionOverride, isV3);
  if (executionOverride && executionOverride.concurrency.configured !== execution.concurrency) {
    throw new Error(
      `executionOverride.concurrency.configured=${executionOverride.concurrency.configured} ` +
        `widerspricht execution.concurrency=${execution.concurrency}`,
    );
  }
  const parsed: ExperimentResultBundleManifest = {
    schemaVersion: isV3 ? RESULT_BUNDLE_SCHEMA_V3 : RESULT_BUNDLE_SCHEMA,
    experimentId,
    runBundleManifestSha256,
    runBundleContentSha256,
    operation,
    execution,
    configuration: configuration as Record<string, JsonValue>,
    status: source.status,
    exitCode,
    startedAt,
    finishedAt,
    durationMs,
    runtime: {
      node,
      platform,
      arch,
      harnessGitSha,
      sourceSha256,
      sourceDirty,
      containerized,
    },
    ...provenance,
    ...(notEvaluableRuns === undefined ? {} : { notEvaluableRuns }),
    ...(finalization === undefined ? {} : { finalization }),
    ...(resume === undefined ? {} : { resume }),
    ...(executionOverride === undefined ? {} : { executionOverride }),
    files,
  };
  if (parsed.status === "success" && parsed.exitCode !== 0) {
    throw new Error("Ein erfolgreiches Result-Bundle benötigt exitCode=0");
  }
  const allowed = new Set([
    "schemaVersion",
    "experimentId",
    "runBundleManifestSha256",
    "runBundleContentSha256",
    "operation",
    "execution",
    "configuration",
    "status",
    "exitCode",
    "startedAt",
    "finishedAt",
    "durationMs",
    "runtime",
    "notEvaluableRuns",
    "finalization",
    "files",
    ...(isV3 ? [...v3Keys, "resume", "executionOverride"] : []),
  ]);
  const unknown = Object.keys(source).filter((key) => !allowed.has(key));
  if (unknown.length) {
    throw new Error(`Result-Manifest enthält unbekannte Felder: ${unknown.join(", ")}`);
  }
  return parsed;
}

/**
 * v3 liefert die Provenienz des Laufs unter `bundle/` mit: Plan, Tasks, Experiment-Snapshot und
 * Run-Manifest. Workspaces und Seed bleiben draußen — sie machen den Löwenanteil der Bytes aus
 * und stehen bereits im Datensatz-Bundle bzw. in den Ergebnisläufen.
 */
function assertResultProvenanceBundle(manifest: ExperimentResultBundleManifest): void {
  const byPath = new Map(manifest.files.map((entry) => [entry.path, entry]));
  for (const required of ["bundle/run-manifest.json", "bundle/migration-plan.json"]) {
    if (!byPath.has(required)) {
      throw new Error(`Result-Bundle v3 benötigt ${required}`);
    }
  }
  const plan = byPath.get("bundle/migration-plan.json")!;
  if (plan.sha256 !== manifest.bundlePlanSha256) {
    throw new Error("bundlePlanSha256 passt nicht zu bundle/migration-plan.json");
  }
  if (manifest.files.some((entry) => entry.path.startsWith("bundle/workspaces/"))) {
    throw new Error("Result-Bundle v3 darf bundle/workspaces/ nicht enthalten");
  }
  if (manifest.files.some((entry) => entry.path.startsWith("bundle/seed/"))) {
    throw new Error("Result-Bundle v3 darf bundle/seed/ nicht enthalten");
  }
}

/**
 * Prüft einen finalisierten Einzellauf: Schema des `run-result.json` und — falls vorhanden — die
 * Bindung des Artefaktmanifests über dessen Hash.
 */
export function validateMigrationRunResultFile(
  root: string,
  resultFile: string,
): Record<string, any> {
  const resultPath = resolveInside(root, resultFile, "Migration-Run-Result");
  const result = parseMigrationRunResult(JSON.parse(fs.readFileSync(resultPath, "utf8"))) as Record<
    string,
    any
  >;
  if (result.artifacts) {
    const artifactManifest = resolveInside(
      path.dirname(resultPath),
      result.artifacts.manifestPath,
      "Migration-Artefaktmanifest",
    );
    if (hashFile(artifactManifest) !== result.artifacts.manifestSha256) {
      throw new Error(`Migration-Artefaktmanifest-Hash weicht ab: ${resultFile}`);
    }
  }
  return result;
}

export function validateResultBundle(root: string): {
  manifest: ExperimentResultBundleManifest;
  manifestSha256: string;
} {
  const resolvedRoot = path.resolve(root);
  const manifestPath = path.join(resolvedRoot, "result-manifest.json");
  const successPath = path.join(resolvedRoot, "_SUCCESS");
  if (!fs.existsSync(successPath))
    throw new Error("Result-Bundle ist nicht mit _SUCCESS finalisiert");
  if (fs.existsSync(path.join(resolvedRoot, "_FAILED"))) {
    throw new Error("Result-Bundle enthält zugleich _SUCCESS und _FAILED");
  }
  const manifest = parseResultBundleManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  if (manifest.status !== "success")
    throw new Error("Nur erfolgreiche Result-Bundles sind ingestierbar");
  const marker = record(JSON.parse(fs.readFileSync(successPath, "utf8")), "_SUCCESS");
  if (marker.schemaVersion !== RESULT_SUCCESS_SCHEMA) {
    throw new Error(`_SUCCESS benötigt schemaVersion=${RESULT_SUCCESS_SCHEMA}`);
  }
  const unknownMarker = Object.keys(marker).filter(
    (key) => !["schemaVersion", "resultManifestSha256"].includes(key),
  );
  if (unknownMarker.length) {
    throw new Error(`_SUCCESS enthält unbekannte Felder: ${unknownMarker.join(", ")}`);
  }
  if (
    typeof marker.resultManifestSha256 !== "string" ||
    !SHA256.test(marker.resultManifestSha256)
  ) {
    throw new Error("_SUCCESS enthält keinen gültigen resultManifestSha256");
  }
  const manifestSha256 = hashFile(manifestPath);
  if (marker.resultManifestSha256 !== manifestSha256) {
    throw new Error("_SUCCESS ist nicht an das aktuelle Result-Manifest gebunden");
  }
  assertInventory(resolvedRoot, manifest.files, isResultControlFile);
  if (manifest.schemaVersion === RESULT_BUNDLE_SCHEMA_V3) assertResultProvenanceBundle(manifest);
  if (manifest.operation.kind === "migration" && manifest.operation.mode === "run") {
    const resultFiles = manifest.files
      .map((entry) => entry.path)
      .filter((file) => file.endsWith("/run-result.json"));
    if (!resultFiles.length) {
      throw new Error("Migration-Result-Bundle enthält keinen Einzellauf");
    }
    for (const resultFile of resultFiles) validateMigrationRunResultFile(resolvedRoot, resultFile);
  }
  return { manifest, manifestSha256 };
}
