import {
  symbolFeaturesSha256,
  type SymbolFeatures,
} from "../../experiment-core/src/symbol-features.js";

export const EXPERIMENT_SIZE_GATE_POLICY = "version-experiment-size-gate-v1";

/**
 * Planungsgrenzen für Versionsmigrationsexperimente [DECISION]. Sie wirken erst zwischen
 * qualifiziertem Korpus und Batchplan; Eligibility und Korpus-Freeze bleiben unverändert.
 */
export const DEFAULT_EXPERIMENT_SIZE_LIMITS = Object.freeze({
  maxSourceFiles: 128,
  maxLocBundle: 10_000,
});

export interface ExperimentSizeFeatures {
  sourceFiles?: number;
  locBundle?: number;
}

export interface ExperimentSizeTask {
  repo: string;
  symbolId: string;
  features?: ExperimentSizeFeatures;
  featureSha256?: string;
}

export interface ExperimentSizeExclusionReason {
  metric: "sourceFiles" | "locBundle";
  actual: number;
  maximum: number;
}

export interface ExperimentSizeExclusion<T> {
  task: T;
  features: { sourceFiles: number; locBundle: number };
  reasons: ExperimentSizeExclusionReason[];
}

export interface ExperimentSizeGateResult<T> {
  policy: typeof EXPERIMENT_SIZE_GATE_POLICY;
  limits: typeof DEFAULT_EXPERIMENT_SIZE_LIMITS;
  included: T[];
  excluded: Array<ExperimentSizeExclusion<T>>;
}

export interface FrozenExperimentSizeGateProvenance {
  policy: typeof EXPERIMENT_SIZE_GATE_POLICY;
  limits: typeof DEFAULT_EXPERIMENT_SIZE_LIMITS;
  sourceTaskCount: number;
  includedTaskCount: number;
  excludedTaskCount: number;
  excludedTasks: Array<{
    repo: string;
    symbolId: string;
    eligibilityStatus: "eligible";
    features: { sourceFiles: number; locBundle: number };
    reasons: ExperimentSizeExclusionReason[];
  }>;
}

export function validMetric(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 0;
}

export function applyExperimentSizeGate<T extends ExperimentSizeTask>(
  tasks: readonly T[],
): ExperimentSizeGateResult<T> {
  const included: T[] = [];
  const excluded: Array<ExperimentSizeExclusion<T>> = [];

  for (const task of tasks) {
    const sourceFiles = task.features?.sourceFiles;
    const locBundle = task.features?.locBundle;
    if (!validMetric(sourceFiles) || !validMetric(locBundle)) {
      throw new Error(`Task besitzt ungültige Größenfeatures: ${task.repo} :: ${task.symbolId}`);
    }
    if (
      typeof task.featureSha256 !== "string" ||
      symbolFeaturesSha256(task.features as SymbolFeatures) !== task.featureSha256
    ) {
      throw new Error(`Feature-Hash stimmt nicht: ${task.repo} :: ${task.symbolId}`);
    }
    const reasons: ExperimentSizeExclusionReason[] = [];
    if (sourceFiles > DEFAULT_EXPERIMENT_SIZE_LIMITS.maxSourceFiles) {
      reasons.push({
        metric: "sourceFiles",
        actual: sourceFiles,
        maximum: DEFAULT_EXPERIMENT_SIZE_LIMITS.maxSourceFiles,
      });
    }
    if (locBundle > DEFAULT_EXPERIMENT_SIZE_LIMITS.maxLocBundle) {
      reasons.push({
        metric: "locBundle",
        actual: locBundle,
        maximum: DEFAULT_EXPERIMENT_SIZE_LIMITS.maxLocBundle,
      });
    }
    if (reasons.length) {
      excluded.push({ task, features: { sourceFiles, locBundle }, reasons });
    } else {
      included.push(task);
    }
  }

  return {
    policy: EXPERIMENT_SIZE_GATE_POLICY,
    limits: DEFAULT_EXPERIMENT_SIZE_LIMITS,
    included,
    excluded,
  };
}

export function freezeExperimentSizeGateProvenance<T extends ExperimentSizeTask>(
  selection: ExperimentSizeGateResult<T>,
): FrozenExperimentSizeGateProvenance {
  return {
    policy: selection.policy,
    limits: selection.limits,
    sourceTaskCount: selection.included.length + selection.excluded.length,
    includedTaskCount: selection.included.length,
    excludedTaskCount: selection.excluded.length,
    excludedTasks: selection.excluded.map(({ task, features, reasons }) => ({
      repo: task.repo,
      symbolId: task.symbolId,
      eligibilityStatus: "eligible",
      features,
      reasons,
    })),
  };
}

export interface ExperimentTaskReference {
  repo: string;
  symbolId: string;
}

export type ExperimentTaskSelection<T> =
  | { source: "size-gate"; tasks: T[]; gate: ExperimentSizeGateResult<T> }
  | { source: "frozen-plan"; tasks: T[]; gate: null };

export function taskKey(task: ExperimentTaskReference): string {
  return `${task.repo}\0${task.symbolId}`;
}

export function record(value: unknown): Record<string, any> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, any>)
    : null;
}

/**
 * Prüft nur die interne Konsistenz eines bereits eingefrorenen Plans. Eine bestehende Auswahl
 * wird nie gegen die aktuelle Größenpolicy neu bewertet.
 */
export function assertFrozenExperimentSizePlan(
  planValue: unknown,
  options: {
    expectedSourceTaskCount?: number;
    expectedPlanKind?: "batch" | "matrix";
  } = {},
): void {
  const plan = record(planValue);
  const schema = plan?.schemaVersion;
  const legacySchemas = new Set(["version-run-batch-plan-v1", "version-experiment-matrix-plan-v1"]);
  const gatedSchemas = new Set(["version-run-batch-plan-v2", "version-experiment-matrix-plan-v2"]);
  if (!legacySchemas.has(schema) && !gatedSchemas.has(schema)) {
    throw new Error(`Nicht unterstütztes eingefrorenes Planschema: ${String(schema)}`);
  }
  if (
    options.expectedPlanKind === "batch" &&
    schema !== "version-run-batch-plan-v1" &&
    schema !== "version-run-batch-plan-v2"
  ) {
    throw new Error(`Nicht unterstütztes Batch-Planschema: ${String(schema)}`);
  }
  if (
    options.expectedPlanKind === "matrix" &&
    schema !== "version-experiment-matrix-plan-v1" &&
    schema !== "version-experiment-matrix-plan-v2"
  ) {
    throw new Error(`Nicht unterstütztes Matrix-Planschema: ${String(schema)}`);
  }
  if (!Array.isArray(plan?.tasks)) {
    throw new Error("Eingefrorener Plan besitzt keine Taskliste");
  }

  const taskKeys = new Set<string>();
  for (const value of plan.tasks) {
    const task = record(value);
    if (!task || typeof task.repo !== "string" || typeof task.symbolId !== "string") {
      throw new Error("Eingefrorener Plan besitzt ungültige Taskreferenzen");
    }
    const key = taskKey(task as ExperimentTaskReference);
    if (taskKeys.has(key)) throw new Error(`Eingefrorener Plan enthält Task doppelt: ${key}`);
    taskKeys.add(key);
  }
  if (legacySchemas.has(schema)) return;

  if (!validMetric(plan.taskCount) || plan.taskCount !== plan.tasks.length) {
    throw new Error("Inkonsistente Taskzählung im eingefrorenen v2-Plan");
  }
  if (!validMetric(plan.sourceTaskCount) || plan.sourceTaskCount < plan.taskCount) {
    throw new Error("Inkonsistente Source-Taskzählung im eingefrorenen v2-Plan");
  }
  if (
    options.expectedSourceTaskCount !== undefined &&
    plan.sourceTaskCount !== options.expectedSourceTaskCount
  ) {
    throw new Error("Inkonsistente Korpus-Taskzählung im eingefrorenen v2-Plan");
  }
  if (
    schema === "version-experiment-matrix-plan-v2" &&
    (!Array.isArray(plan.cells) ||
      !validMetric(plan.taskCellCount) ||
      plan.taskCellCount !== plan.taskCount * plan.cells.length)
  ) {
    throw new Error("Inkonsistente Task-Zellzählung im eingefrorenen Matrix-v2-Plan");
  }
  const gate = record(plan.experimentSizeGate);
  const limits = record(gate?.limits);
  const excludedTasks = gate?.excludedTasks;
  if (
    !gate ||
    gate.policy !== EXPERIMENT_SIZE_GATE_POLICY ||
    !limits ||
    limits.maxSourceFiles !== DEFAULT_EXPERIMENT_SIZE_LIMITS.maxSourceFiles ||
    limits.maxLocBundle !== DEFAULT_EXPERIMENT_SIZE_LIMITS.maxLocBundle ||
    !Array.isArray(excludedTasks) ||
    gate.sourceTaskCount !== plan.sourceTaskCount ||
    gate.includedTaskCount !== plan.taskCount ||
    gate.excludedTaskCount !== excludedTasks.length ||
    gate.includedTaskCount + gate.excludedTaskCount !== gate.sourceTaskCount
  ) {
    throw new Error("Inkonsistente Gate-Provenienz im eingefrorenen v2-Plan");
  }

  const excludedKeys = new Set<string>();
  for (const value of excludedTasks) {
    const exclusion = record(value);
    const features = record(exclusion?.features);
    const reasons = exclusion?.reasons;
    if (
      !exclusion ||
      typeof exclusion.repo !== "string" ||
      typeof exclusion.symbolId !== "string" ||
      exclusion.eligibilityStatus !== "eligible" ||
      !features ||
      !validMetric(features.sourceFiles) ||
      !validMetric(features.locBundle) ||
      !Array.isArray(reasons) ||
      reasons.length === 0
    ) {
      throw new Error("Inkonsistenter Größenausschluss im eingefrorenen v2-Plan");
    }
    const key = taskKey(exclusion as ExperimentTaskReference);
    if (taskKeys.has(key) || excludedKeys.has(key)) {
      throw new Error(`Task ist in v2-Plan nicht eindeutig eingeschlossen/ausgeschlossen: ${key}`);
    }
    excludedKeys.add(key);
    const expectedMetrics = new Set<ExperimentSizeExclusionReason["metric"]>();
    if (features.sourceFiles > DEFAULT_EXPERIMENT_SIZE_LIMITS.maxSourceFiles) {
      expectedMetrics.add("sourceFiles");
    }
    if (features.locBundle > DEFAULT_EXPERIMENT_SIZE_LIMITS.maxLocBundle) {
      expectedMetrics.add("locBundle");
    }
    const observedMetrics = new Set<ExperimentSizeExclusionReason["metric"]>();
    for (const valueReason of reasons) {
      const reason = record(valueReason);
      const metric = reason?.metric;
      const maximum =
        metric === "sourceFiles"
          ? DEFAULT_EXPERIMENT_SIZE_LIMITS.maxSourceFiles
          : metric === "locBundle"
            ? DEFAULT_EXPERIMENT_SIZE_LIMITS.maxLocBundle
            : null;
      if (
        maximum === null ||
        observedMetrics.has(metric) ||
        reason?.maximum !== maximum ||
        reason?.actual !== features[metric] ||
        !validMetric(reason.actual) ||
        reason.actual <= maximum
      ) {
        throw new Error("Inkonsistenter Ausschlussgrund im eingefrorenen v2-Plan");
      }
      observedMetrics.add(metric);
    }
    if (
      observedMetrics.size !== expectedMetrics.size ||
      [...expectedMetrics].some((metric) => !observedMetrics.has(metric))
    ) {
      throw new Error("Unvollständiger Ausschlussgrund im eingefrorenen v2-Plan");
    }
  }
}

/** Neue Pläne werden gegatet; vorhandene Pläne behalten ihre eingefrorene Taskliste und Reihenfolge. */
export function resolveExperimentTaskSelection<T extends ExperimentSizeTask>(
  corpusTasks: readonly T[],
  frozenTaskReferences?: readonly ExperimentTaskReference[] | null,
): ExperimentTaskSelection<T> {
  if (!frozenTaskReferences) {
    const gate = applyExperimentSizeGate(corpusTasks);
    return { source: "size-gate", tasks: gate.included, gate };
  }

  const byKey = new Map(corpusTasks.map((task) => [taskKey(task), task]));
  const seen = new Set<string>();
  const tasks = frozenTaskReferences.map((reference) => {
    const key = taskKey(reference);
    if (seen.has(key)) {
      throw new Error(`Batchplan enthält Task doppelt: ${reference.repo} :: ${reference.symbolId}`);
    }
    seen.add(key);
    const task = byKey.get(key);
    if (!task) {
      throw new Error(
        `Batchplan-Task fehlt im eingefrorenen Korpus: ${reference.repo} :: ${reference.symbolId}`,
      );
    }
    return task;
  });
  return { source: "frozen-plan", tasks, gate: null };
}
