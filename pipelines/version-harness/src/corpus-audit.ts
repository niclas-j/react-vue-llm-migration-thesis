import * as path from "node:path";
import {
  applyExperimentSizeGate,
  DEFAULT_EXPERIMENT_SIZE_LIMITS,
  record,
  taskKey,
  validMetric,
  type ExperimentSizeGateResult,
  type ExperimentSizeTask,
} from "./experiment-size-gate.js";
import { seededRandom } from "./seeded-random.js";
import {
  symbolFeaturesSha256,
  type SymbolFeatures,
} from "../../experiment-core/src/symbol-features.js";

export interface CorpusAuditTask extends ExperimentSizeTask {
  languageClass?: "ts" | "js" | "mixed";
  eligibility?: { status?: string };
}

export interface CorpusAuditDocument {
  schemaVersion?: string;
  aggregateSha256?: string;
  sampling?: { seed?: string; target?: number };
  migration?: { framework?: string; from?: string; to?: string };
  symbols?: unknown[];
}

export interface CorpusAuditReport {
  path: string;
  schemaVersion: string | null;
  aggregateSha256: string | null;
  sampling: { seed: string | null; target: number | null };
  sourceTaskCount: number;
  repositories: number;
  eligibility: Record<string, number>;
  languages: Record<string, number>;
  duplicates: number;
  invalidTasks: number;
  featureHashes: { valid: number; missing: number; invalid: number };
  sizeGate: {
    status: "ok" | "blocked";
    limits: typeof DEFAULT_EXPERIMENT_SIZE_LIMITS;
    sizeSafe: number | null;
    oversized: number | null;
    excludedBySourceFiles: number | null;
    excludedByLocBundle: number | null;
  };
  status: "ok" | "blocked";
}

export interface CorpusDrawPreview {
  path: string;
  seed: string;
  target: number;
  available: number;
  selected: number;
  sizeSafe: number;
  oversized: number;
  sizeGate: {
    limits: typeof DEFAULT_EXPERIMENT_SIZE_LIMITS;
    excludedBySourceFiles: number;
    excludedByLocBundle: number;
  };
  symbols: Array<{
    repo: string;
    symbolId: string;
    sourceFiles: number;
    locBundle: number;
    sizeSafe: boolean;
  }>;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function integerValue(value: unknown): number | null {
  return validMetric(value) ? value : null;
}

function taskFrom(value: unknown): CorpusAuditTask | null {
  const task = record(value);
  if (!task) return null;
  const repo = stringValue(task.repo);
  const symbolId = stringValue(task.symbolId);
  if (!repo || !symbolId) return null;
  return {
    repo,
    symbolId,
    features: task.features as CorpusAuditTask["features"],
    featureSha256: stringValue(task.featureSha256) ?? undefined,
    languageClass:
      task.languageClass === "ts" || task.languageClass === "js" || task.languageClass === "mixed"
        ? task.languageClass
        : undefined,
    eligibility: record(task.eligibility)
      ? { status: stringValue(record(task.eligibility)?.status) ?? undefined }
      : undefined,
  };
}

function completeFeatures(task: CorpusAuditTask): task is CorpusAuditTask & {
  features: SymbolFeatures;
  featureSha256: string;
} {
  const features = record(task.features);
  return (
    features !== null &&
    integerValue(features.sourceFiles) !== null &&
    integerValue(features.locBundle) !== null &&
    typeof task.featureSha256 === "string" &&
    symbolFeaturesSha256(features as unknown as SymbolFeatures) === task.featureSha256
  );
}

function exclusionCounts<T>(gate: ExperimentSizeGateResult<T>): {
  excludedBySourceFiles: number;
  excludedByLocBundle: number;
} {
  let excludedBySourceFiles = 0;
  let excludedByLocBundle = 0;
  for (const entry of gate.excluded) {
    if (entry.reasons.some((reason) => reason.metric === "sourceFiles")) excludedBySourceFiles += 1;
    if (entry.reasons.some((reason) => reason.metric === "locBundle")) excludedByLocBundle += 1;
  }
  return { excludedBySourceFiles, excludedByLocBundle };
}

export async function readCorpusAuditDocument(file: string): Promise<CorpusAuditDocument> {
  const handle = Bun.file(file);
  if (!(await handle.exists())) throw new Error("Korpus fehlt: " + file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await handle.text());
  } catch (error) {
    throw new Error(file + ": JSON konnte nicht gelesen werden: " + (error as Error).message);
  }
  const document = record(parsed);
  if (!document || !Array.isArray(document.symbols)) {
    throw new Error(file + ": kein version-corpus-Dokument mit symbols[]");
  }
  return document as CorpusAuditDocument;
}

export function auditCorpusDocument(
  document: CorpusAuditDocument,
  file: string,
): CorpusAuditReport {
  const rawSymbols = document.symbols ?? [];
  const tasks = rawSymbols.map(taskFrom);
  const validTasks = tasks.filter((task): task is CorpusAuditTask => task !== null);
  const duplicates = validTasks.length - new Set(validTasks.map(taskKey)).size;
  const invalidTasks = tasks.length - validTasks.length;
  const eligibility: Record<string, number> = {};
  const languages: Record<string, number> = {};
  let featureValid = 0;
  let featureMissing = 0;
  let featureInvalid = 0;
  const gateTasks: Array<CorpusAuditTask & { features: SymbolFeatures; featureSha256: string }> =
    [];

  for (const task of validTasks) {
    const eligibilityStatus = task.eligibility?.status ?? "missing";
    eligibility[eligibilityStatus] = (eligibility[eligibilityStatus] ?? 0) + 1;
    const language = task.languageClass ?? "missing";
    languages[language] = (languages[language] ?? 0) + 1;
    const features = record(task.features);
    if (
      !features ||
      integerValue(features.sourceFiles) === null ||
      integerValue(features.locBundle) === null ||
      typeof task.featureSha256 !== "string"
    ) {
      featureMissing += 1;
    } else if (!completeFeatures(task)) {
      featureInvalid += 1;
    } else {
      featureValid += 1;
      gateTasks.push(task);
    }
  }

  let sizeSafe: number | null = null;
  let oversized: number | null = null;
  let excludedBySourceFiles: number | null = null;
  let excludedByLocBundle: number | null = null;
  if (featureMissing === 0 && featureInvalid === 0 && invalidTasks === 0) {
    const gate = applyExperimentSizeGate(gateTasks);
    sizeSafe = gate.included.length;
    oversized = gate.excluded.length;
    ({ excludedBySourceFiles, excludedByLocBundle } = exclusionCounts(gate));
  }
  const status =
    document.schemaVersion === "version-corpus-v4" &&
    invalidTasks === 0 &&
    duplicates === 0 &&
    (eligibility.missing ?? 0) === 0 &&
    featureMissing === 0 &&
    featureInvalid === 0 &&
    typeof document.aggregateSha256 === "string"
      ? "ok"
      : "blocked";

  return {
    path: path.resolve(file),
    schemaVersion: stringValue(document.schemaVersion),
    aggregateSha256: stringValue(document.aggregateSha256),
    sampling: {
      seed: stringValue(document.sampling?.seed),
      target: integerValue(document.sampling?.target),
    },
    sourceTaskCount: rawSymbols.length,
    repositories: new Set(validTasks.map((task) => task.repo)).size,
    eligibility,
    languages,
    duplicates,
    invalidTasks,
    featureHashes: { valid: featureValid, missing: featureMissing, invalid: featureInvalid },
    sizeGate: {
      status: sizeSafe === null ? "blocked" : "ok",
      limits: DEFAULT_EXPERIMENT_SIZE_LIMITS,
      sizeSafe,
      oversized,
      excludedBySourceFiles,
      excludedByLocBundle,
    },
    status,
  };
}

export async function auditCorpusFile(file: string): Promise<CorpusAuditReport> {
  return auditCorpusDocument(await readCorpusAuditDocument(file), file);
}

export function previewCorpusDraw(
  document: CorpusAuditDocument,
  file: string,
  target: number,
  seed: string,
): CorpusDrawPreview {
  if (!Number.isInteger(target) || target < 1) {
    throw new Error("--n erwartet eine ganze Zahl >= 1");
  }
  const tasks = (document.symbols ?? []).map(taskFrom);
  if (tasks.some((task) => !task || !completeFeatures(task))) {
    throw new Error(file + ": Preview benötigt vollständige, hashgebundene Größenfeatures");
  }
  const validTasks = tasks as Array<
    CorpusAuditTask & { features: SymbolFeatures; featureSha256: string }
  >;
  const random = seededRandom(seed);
  const shuffled = validTasks
    .map((task) => ({ task, random: random() }))
    .sort(
      (left, right) =>
        left.random - right.random || taskKey(left.task).localeCompare(taskKey(right.task)),
    )
    .map(({ task }) => task);
  const selected = shuffled.slice(0, target);
  const gate = applyExperimentSizeGate(selected);
  const safeKeys = new Set(gate.included.map(taskKey));
  return {
    path: path.resolve(file),
    seed,
    target,
    available: validTasks.length,
    selected: selected.length,
    sizeSafe: gate.included.length,
    oversized: gate.excluded.length,
    sizeGate: {
      limits: DEFAULT_EXPERIMENT_SIZE_LIMITS,
      ...exclusionCounts(gate),
    },
    symbols: selected.map((task) => ({
      repo: task.repo,
      symbolId: task.symbolId,
      sourceFiles: task.features.sourceFiles,
      locBundle: task.features.locBundle,
      sizeSafe: safeKeys.has(taskKey(task)),
    })),
  };
}
