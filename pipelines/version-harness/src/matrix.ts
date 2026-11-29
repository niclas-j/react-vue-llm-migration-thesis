import { finalizedRunDisposition } from "../../experiment-core/src/run-lifecycle.js";
import {
  deterministicMatrixOrder,
  matrixConfigurationSha256,
} from "../../experiment-core/src/matrix.js";
import type { ProviderId, ReasoningEffort } from "../../experiment-core/src/llm.js";

export interface MatrixTask {
  repo: string;
  symbolId: string;
  before?: { sha: string };
  after?: { sha: string };
  languageClass?: string;
  features?: {
    sourceFiles?: number;
    locBundle?: number;
  };
  featureSha256: string;
  eligibility?: {
    status: "eligible";
    artifactPath: string;
    artifactSha256: string;
    inputFingerprintSha256: string;
    qualifiedAt: string;
  };
  synthesis?: {
    artifactPath: string;
    artifactSha256: string;
    visibility: "visible" | "hidden";
  } | null;
}

export interface Corpus<T extends MatrixTask = MatrixTask> {
  schemaVersion: string;
  aggregateSha256: string;
  symbols: T[];
}

export interface MatrixContextSpec {
  id: string;
  placement: "initial-only";
}

export interface MatrixParameters {
  provider: ProviderId;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  thinking: "enabled" | "disabled";
  reasoningEffort: ReasoningEffort;
  budgetN: number;
  budgetM: number;
  requestTimeoutMs: number;
  llmMaxAttempts: number;
  llmBackoffBaseMs: number;
  context: MatrixContextSpec | null;
}

export interface MatrixFactor {
  id: string;
  label: string;
  parameters: Partial<MatrixParameters>;
}

export interface MatrixCell {
  id: string;
  experimentId: string;
  label: string;
  title: string;
  description: string;
  tags: string[];
  factors: Record<string, MatrixFactor>;
  parameters: MatrixParameters;
  configSha256: string;
}

export function assertReplanCellContinuity(
  previousCells: readonly Pick<MatrixCell, "id" | "experimentId">[],
  nextCells: readonly Pick<MatrixCell, "id" | "experimentId">[],
): void {
  if (!Array.isArray(previousCells) || !Array.isArray(nextCells)) {
    throw new Error("Replan benötigt gültige alte und neue Zelllisten");
  }
  const nextById = new Map(nextCells.map((cell) => [cell.id, cell.experimentId]));
  for (const previous of previousCells) {
    if (!nextById.has(previous.id)) {
      throw new Error(`Replan darf bestehende Zelle nicht entfernen: ${previous.id}`);
    }
    if (nextById.get(previous.id) !== previous.experimentId) {
      throw new Error(
        `Replan darf bestehende Zelle nicht auf ein anderes Experiment umhängen: ${previous.id}`,
      );
    }
  }
}

export interface MatrixJob {
  task: MatrixTask;
  cell: MatrixCell;
  taskIndex: number;
}

export function matrixCellConfigSha256(parameters: MatrixParameters): string {
  return matrixConfigurationSha256(parameters);
}

export function isCompleteMatrixResult(
  result: any,
  expected: {
    matrixId: string;
    cell: MatrixCell;
    task: MatrixTask;
    replicate: number;
    corpusSha256: string;
    plannedFromGitSha: string;
  },
): boolean {
  const disposition = finalizedRunDisposition(result);
  return (
    disposition !== "retryable" &&
    result?.schemaVersion === "version-run-result-v5" &&
    result?.matrix?.id === expected.matrixId &&
    result?.matrix?.cellId === expected.cell.id &&
    result?.matrix?.cellConfigSha256 === expected.cell.configSha256 &&
    result?.repo === expected.task.repo &&
    result?.symbol?.id === expected.task.symbolId &&
    result?.config?.replicate === expected.replicate &&
    result?.config?.corpusSha256 === expected.corpusSha256 &&
    result?.provenance?.plannedFromGitSha === expected.plannedFromGitSha
  );
}

export function matrixTaskKey(task: MatrixTask): string {
  return `${task.repo}\0${task.symbolId}`;
}

/**
 * Blockrandomisierung: Tasks werden per Seed geordnet. Innerhalb jedes Tasks rotiert die
 * Zellreihenfolge als lateinisches Rechteck, sodass jede Zelle möglichst gleich oft zuerst läuft.
 */
export function buildMatrixJobs(
  tasks: MatrixTask[],
  cells: MatrixCell[],
  seed: string,
): MatrixJob[] {
  if (!cells.length) throw new Error("Eine Matrix benötigt mindestens eine Zelle");
  const sorted = deterministicMatrixOrder(tasks, seed, matrixTaskKey);
  return sorted.flatMap((task, taskIndex) => {
    const offset = taskIndex % cells.length;
    const order = [...cells.slice(offset), ...cells.slice(0, offset)];
    return order.map((cell) => ({ task, cell, taskIndex }));
  });
}

function duration(result: any): number {
  const start = Date.parse(result?.runtime?.startedAt ?? "");
  const end = Date.parse(result?.runtime?.finishedAt ?? "");
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
}

export function executionWalltimeMs(
  events: Array<{ event?: string; at?: string; mode?: string }>,
  mode: "dry-run" | "run",
): number | null {
  let activeStart: number | null = null;
  let completedIntervals = 0;
  let total = 0;
  for (const event of events) {
    if (event.mode !== mode) continue;
    const at = Date.parse(event.at ?? "");
    if (!Number.isFinite(at)) continue;
    if (event.event === "start") {
      activeStart = at;
    } else if (event.event === "finish" && activeStart !== null) {
      total += Math.max(0, at - activeStart);
      completedIntervals++;
      activeStart = null;
    }
  }
  return completedIntervals ? total : null;
}

export function executionInfrastructureErrors(
  events: Array<{ event?: string; mode?: string; infrastructureErrors?: number }>,
  mode: "dry-run" | "run",
): number {
  return events
    .filter((event) => event.event === "finish" && event.mode === mode)
    .reduce((sum, event) => sum + Math.max(0, event.infrastructureErrors ?? 0), 0);
}

export interface ExecutionInfrastructureFailure {
  repo: string;
  symbolId: string;
  cellId: string;
  exitCode: number;
  kind: string;
  artifactPath: string | null;
  artifactSha256: string | null;
  occurredAt: string | null;
}

/**
 * Liefert nur aktuell offene, joblokale Infrastrukturfehler. Ein späterer erfolgreicher
 * `task-finished`-Event derselben Modell-×-Symbol-Zelle löst den früheren Fehler auf; ein durch
 * einen fremden Fehler abgebrochener Prozess zählt weder als eigener Fehler noch als Auflösung.
 */
export function unresolvedExecutionInfrastructureFailures(
  events: Array<Record<string, any>>,
  mode: "dry-run" | "run",
): ExecutionInfrastructureFailure[] {
  const unresolved = new Map<string, ExecutionInfrastructureFailure>();
  for (const event of events) {
    if (
      event.event !== "task-finished" ||
      event.mode !== mode ||
      typeof event.repo !== "string" ||
      typeof event.symbolId !== "string" ||
      typeof event.cellId !== "string"
    ) {
      continue;
    }
    const key = `${event.repo}\0${event.symbolId}\0${event.cellId}`;
    const exitCode = Number(event.exitCode);
    if (event.aborted === true || exitCode === 130) continue;
    if (exitCode === 0) {
      unresolved.delete(key);
      continue;
    }
    if (!Number.isFinite(exitCode)) continue;
    unresolved.set(key, {
      repo: event.repo,
      symbolId: event.symbolId,
      cellId: event.cellId,
      exitCode,
      kind: event.failure?.kind ?? "unclassified-infrastructure-error",
      artifactPath: event.failure?.artifactPath ?? null,
      artifactSha256: event.failure?.artifactSha256 ?? null,
      occurredAt: event.failure?.occurredAt ?? event.at ?? null,
    });
  }
  return [...unresolved.values()];
}

function passRate(results: any[]): number | null {
  const evaluable = results.filter((result) => result?.triage !== "provider-terminal");
  if (!evaluable.length) return null;
  return evaluable.filter((result) => result?.outcome?.pass === true).length / evaluable.length;
}

function compareCells(
  tasks: MatrixTask[],
  first: MatrixCell,
  second: MatrixCell,
  byKey: Map<string, any>,
): any {
  const comparison = {
    cellA: first.id,
    cellB: second.id,
    bothPass: 0,
    onlyCellAPass: 0,
    onlyCellBPass: 0,
    bothFail: 0,
    incompletePairs: 0,
    providerExcludedPairs: 0,
  };
  for (const task of tasks) {
    const prefix = `${matrixTaskKey(task)}\0`;
    const a = byKey.get(prefix + first.id);
    const b = byKey.get(prefix + second.id);
    if (!a || !b) {
      comparison.incompletePairs++;
      continue;
    }
    if (a?.triage === "provider-terminal" || b?.triage === "provider-terminal") {
      comparison.providerExcludedPairs++;
      continue;
    }
    const aPass = a?.outcome?.pass === true;
    const bPass = b?.outcome?.pass === true;
    if (aPass && bPass) comparison.bothPass++;
    else if (aPass) comparison.onlyCellAPass++;
    else if (bPass) comparison.onlyCellBPass++;
    else comparison.bothFail++;
  }
  return comparison;
}

export function buildMatrixSummary(options: {
  matrixId: string;
  tasks: MatrixTask[];
  cells: MatrixCell[];
  results: any[];
  report: { status: string; disclaimer: string };
  infrastructureErrors?: number;
  infrastructureFailures?: ExecutionInfrastructureFailure[];
  batchStartedAt?: string | null;
  batchFinishedAt?: string | null;
  batchWalltimeMs?: number | null;
}): any {
  const matching = options.results.filter(
    (result) => result?.matrix?.id === options.matrixId && result?.matrix?.cellId,
  );
  const byKey = new Map<string, any>();
  for (const result of matching) {
    byKey.set(`${result.repo}\0${result.symbol?.id}\0${result.matrix.cellId}`, result);
  }
  const perCell = Object.fromEntries(
    options.cells.map((cell) => {
      const results = matching.filter((result) => result.matrix.cellId === cell.id);
      const infrastructureFailures = (options.infrastructureFailures ?? []).filter(
        (failure) => failure.cellId === cell.id,
      );
      const repoRates = new Map<string, any[]>();
      for (const result of results) {
        const group = repoRates.get(result.repo) ?? [];
        group.push(result);
        repoRates.set(result.repo, group);
      }
      const balancedRates = [...repoRates.values()]
        .map(passRate)
        .filter((rate): rate is number => rate !== null);
      const usage = results.reduce(
        (sum, result) => {
          const current = result?.llm?.usage ?? {};
          sum.calls += current.calls ?? 0;
          sum.inputTokens += current.inputTokens ?? 0;
          sum.cachedInputTokens += current.cachedInputTokens ?? 0;
          sum.reasoningTokens += current.reasoningTokens ?? 0;
          sum.visibleOutputTokens += current.visibleOutputTokens ?? current.outputTokens ?? 0;
          return sum;
        },
        {
          calls: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          visibleOutputTokens: 0,
        },
      );
      const phases = results.reduce(
        (sum, result) => {
          const phase = result?.runtime?.phaseDurationsMs ?? {};
          sum.materializationMs += phase.materialization ?? 0;
          sum.llmMs += phase.llm ?? 0;
          sum.testMs += phase.migrationTests ?? 0;
          return sum;
        },
        { materializationMs: 0, llmMs: 0, testMs: 0 },
      );
      return [
        cell.id,
        {
          label: cell.label,
          factors: cell.factors,
          parameters: cell.parameters,
          planned: options.tasks.length,
          completed: results.length,
          providerErrors: results.filter((result) => result?.triage === "provider-terminal").length,
          infrastructureErrors: infrastructureFailures.length,
          symbolWeightedPassRate: passRate(results),
          repoBalancedPassRate: balancedRates.length
            ? balancedRates.reduce((sum, rate) => sum + rate, 0) / balancedRates.length
            : null,
          usage,
          phases,
        },
      ];
    }),
  );

  const comparisons: any[] = [];
  for (let first = 0; first < options.cells.length; first++) {
    for (let second = first + 1; second < options.cells.length; second++) {
      comparisons.push(
        compareCells(options.tasks, options.cells[first], options.cells[second], byKey),
      );
    }
  }

  const start = Date.parse(options.batchStartedAt ?? "");
  const end = Date.parse(options.batchFinishedAt ?? "");
  const infrastructureErrorCount =
    options.infrastructureFailures?.length ?? options.infrastructureErrors ?? 0;
  return {
    schemaVersion: "version-experiment-matrix-summary-v2",
    matrixId: options.matrixId,
    generatedAt: new Date().toISOString(),
    status: options.report.status,
    disclaimer: options.report.disclaimer,
    counts: {
      planned: options.tasks.length * options.cells.length,
      completed: matching.length,
      providerErrors: matching.filter((result) => result?.triage === "provider-terminal").length,
      infrastructureErrors: infrastructureErrorCount,
      open: options.tasks.length * options.cells.length - matching.length,
    },
    infrastructureFailures: options.infrastructureFailures ?? [],
    timing: {
      batchWalltimeMs:
        options.batchWalltimeMs !== undefined
          ? options.batchWalltimeMs
          : Number.isFinite(start) && Number.isFinite(end)
            ? Math.max(0, end - start)
            : null,
      summedWorkerTimeMs: matching.reduce((sum, result) => sum + duration(result), 0),
    },
    comparisons,
    cells: perCell,
  };
}

export function matrixSummaryMarkdown(summary: any): string {
  const cellRows = Object.entries(summary.cells).map(
    ([id, cell]: [string, any]) =>
      `| ${id} | ${cell.completed}/${cell.planned} | ${cell.providerErrors} | ${cell.infrastructureErrors ?? 0} | ${cell.symbolWeightedPassRate ?? "–"} | ${cell.repoBalancedPassRate ?? "–"} |`,
  );
  const comparisonRows = summary.comparisons.map(
    (comparison: any) =>
      `| ${comparison.cellA} | ${comparison.cellB} | ${comparison.bothPass} | ${comparison.onlyCellAPass} | ${comparison.onlyCellBPass} | ${comparison.bothFail} | ${comparison.incompletePairs} |`,
  );
  return (
    `# Matrix-Summary: ${summary.matrixId}\n\n` +
    `> ${summary.disclaimer}\n\n` +
    `Geplant: ${summary.counts.planned}; abgeschlossen: ${summary.counts.completed}; offen: ${summary.counts.open}; Infrastrukturfehler: ${summary.counts.infrastructureErrors}.\n\n` +
    `| Zelle | abgeschlossen | Providerfehler | Infrastrukturfehler | symbolgewichtet | repo-balanciert |\n` +
    `|---|---:|---:|---:|---:|---:|\n${cellRows.join("\n")}\n\n` +
    `| Zelle A | Zelle B | beide PASS | nur A PASS | nur B PASS | beide FAIL | unvollständig |\n` +
    `|---|---|---:|---:|---:|---:|---:|\n${comparisonRows.join("\n")}\n\n` +
    `Batch-Walltime: ${summary.timing.batchWalltimeMs ?? "–"} ms; summierte Workerzeit: ${summary.timing.summedWorkerTimeMs} ms.\n`
  );
}
