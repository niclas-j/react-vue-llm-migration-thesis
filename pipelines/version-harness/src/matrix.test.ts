import assert from "node:assert/strict";
import { test } from "vitest";
import {
  assertReplanCellContinuity,
  buildMatrixJobs,
  buildMatrixSummary,
  executionInfrastructureErrors,
  executionWalltimeMs,
  isCompleteMatrixResult,
  matrixCellConfigSha256,
  unresolvedExecutionInfrastructureFailures,
  type MatrixCell,
  type MatrixParameters,
} from "./matrix.js";

const parameters: MatrixParameters = {
  provider: "deepseek",
  model: "model-a",
  temperature: 0,
  maxOutputTokens: 100,
  thinking: "enabled",
  reasoningEffort: "high",
  budgetN: 2,
  budgetM: 1,
  requestTimeoutMs: 1000,
  llmMaxAttempts: 2,
  llmBackoffBaseMs: 10,
  context: null,
};

function cell(id: string, overrides: Partial<MatrixParameters> = {}): MatrixCell {
  const resolved = { ...parameters, ...overrides };
  return {
    id,
    experimentId: id,
    label: id,
    title: id,
    description: "Vergleich",
    tags: ["test"],
    factors: {},
    parameters: resolved,
    configSha256: matrixCellConfigSha256(resolved),
  };
}

test("Replan behält bestehende Zellidentitäten bei und darf nur addieren", () => {
  const existing = [cell("a")];
  assert.doesNotThrow(() => assertReplanCellContinuity(existing, [cell("a"), cell("b")]));
  assert.throws(() => assertReplanCellContinuity(existing, [cell("b")]), /entfernen/);
  assert.throws(
    () =>
      assertReplanCellContinuity(existing, [{ ...cell("a"), experimentId: "anderes-experiment" }]),
    /umhängen/,
  );
});

const cells = [cell("a"), cell("b", { temperature: 1 }), cell("c", { model: "model-c" })];

test("Zellreihenfolge ist deterministisch und über beliebig viele Zellen rotiert", () => {
  const tasks = Array.from({ length: 6 }, (_, index) => ({
    repo: `o/r${index}`,
    symbolId: `s${index}`,
    featureSha256: "f".repeat(64),
  }));
  const first = buildMatrixJobs(tasks, cells, "seed");
  const second = buildMatrixJobs(tasks, cells, "seed");
  assert.deepEqual(first, second);
  assert.equal(first.length, 18);

  const firstCellCounts = new Map<string, number>();
  for (let index = 0; index < first.length; index += cells.length) {
    const block = first.slice(index, index + cells.length);
    assert.equal(new Set(block.map((job) => `${job.task.repo}:${job.task.symbolId}`)).size, 1);
    assert.deepEqual(new Set(block.map((job) => job.cell.id)), new Set(["a", "b", "c"]));
    firstCellCounts.set(block[0].cell.id, (firstCellCounts.get(block[0].cell.id) ?? 0) + 1);
  }
  assert.deepEqual(Object.fromEntries(firstCellCounts), { a: 2, b: 2, c: 2 });
});

test("Summary trennt Walltime, Workerzeit und generische Zellvergleiche", () => {
  const tasks = [
    { repo: "o/a", symbolId: "s1", featureSha256: "a".repeat(64) },
    { repo: "o/b", symbolId: "s2", featureSha256: "b".repeat(64) },
  ];
  const result = (task: (typeof tasks)[number], cellId: string, pass: boolean) => ({
    matrix: { id: "m", cellId },
    repo: task.repo,
    symbol: { id: task.symbolId },
    eligibility: { eligible: true, source: "corpus-qualification" },
    outcome: { pass },
    triage: pass ? "gruen" : "assertion-fail",
    runtime: {
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:02.000Z",
      phaseDurationsMs: {},
    },
    llm: { usage: { calls: 1, inputTokens: 10 } },
  });
  const summary = buildMatrixSummary({
    matrixId: "m",
    tasks,
    cells: cells.slice(0, 2),
    results: [
      result(tasks[0], "a", true),
      result(tasks[0], "b", false),
      result(tasks[1], "a", false),
      result(tasks[1], "b", false),
    ],
    report: { status: "pilot", disclaimer: "deskriptiv" },
    infrastructureFailures: [
      {
        repo: "o/b",
        symbolId: "s2",
        cellId: "b",
        exitCode: 1,
        kind: "provider-response-error",
        artifactPath: "/tmp/failure.json",
        artifactSha256: "c".repeat(64),
        occurredAt: "2026-01-01T00:00:03.000Z",
      },
    ],
    batchStartedAt: "2026-01-01T00:00:00.000Z",
    batchFinishedAt: "2026-01-01T00:00:03.000Z",
  });
  assert.equal(summary.schemaVersion, "version-experiment-matrix-summary-v2");
  assert.equal(summary.comparisons[0].onlyCellAPass, 1);
  assert.equal(summary.comparisons[0].bothFail, 1);
  assert.equal(summary.counts.infrastructureErrors, 1);
  assert.equal(summary.cells.b.infrastructureErrors, 1);
  assert.equal(summary.infrastructureFailures[0].symbolId, "s2");
  assert.equal(summary.timing.batchWalltimeMs, 3000);
  assert.equal(summary.timing.summedWorkerTimeMs, 8000);
});

test("Walltime summiert abgeschlossene Resume-Intervalle derselben Laufart", () => {
  const events = [
    { event: "start", mode: "dry-run", at: "2026-01-01T00:00:00.000Z" },
    { event: "finish", mode: "dry-run", at: "2026-01-01T00:00:09.000Z" },
    { event: "start", mode: "run", at: "2026-01-01T00:01:00.000Z" },
    {
      event: "finish",
      mode: "run",
      at: "2026-01-01T00:01:03.000Z",
      infrastructureErrors: 2,
    },
    { event: "start", mode: "run", at: "2026-01-01T00:02:00.000Z" },
    { event: "task-finished", mode: "run", at: "2026-01-01T00:02:01.000Z" },
    { event: "finish", mode: "run", at: "2026-01-01T00:02:05.000Z" },
  ];

  assert.equal(executionWalltimeMs(events, "run"), 8000);
  assert.equal(executionWalltimeMs(events, "dry-run"), 9000);
  assert.equal(executionInfrastructureErrors(events, "run"), 2);
  assert.equal(executionInfrastructureErrors(events, "dry-run"), 0);
});

test("offene Infrastrukturfehler werden pro Modell-×-Symbol-Zelle geführt und durch Resume aufgelöst", () => {
  const events = [
    {
      event: "task-finished",
      mode: "run",
      at: "2026-01-01T00:00:01.000Z",
      repo: "o/r",
      symbolId: "s1",
      cellId: "a",
      exitCode: 1,
      failure: {
        kind: "provider-response-error",
        artifactPath: "/tmp/failure.json",
        artifactSha256: "a".repeat(64),
        occurredAt: "2026-01-01T00:00:01.000Z",
      },
    },
    {
      event: "task-finished",
      mode: "run",
      at: "2026-01-01T00:00:02.000Z",
      repo: "o/r",
      symbolId: "s2",
      cellId: "a",
      exitCode: 1,
    },
    {
      event: "task-finished",
      mode: "run",
      at: "2026-01-01T00:00:03.000Z",
      repo: "o/r",
      symbolId: "s1",
      cellId: "a",
      exitCode: 0,
    },
    {
      event: "task-finished",
      mode: "run",
      at: "2026-01-01T00:00:04.000Z",
      repo: "o/r",
      symbolId: "s3",
      cellId: "b",
      exitCode: 130,
      aborted: true,
    },
  ];

  assert.deepEqual(unresolvedExecutionInfrastructureFailures(events, "run"), [
    {
      repo: "o/r",
      symbolId: "s2",
      cellId: "a",
      exitCode: 1,
      kind: "unclassified-infrastructure-error",
      artifactPath: null,
      artifactSha256: null,
      occurredAt: "2026-01-01T00:00:02.000Z",
    },
  ]);
});

test("Resume bindet ein Resultat an den vollständigen Zellkonfigurationshash", () => {
  const task = { repo: "o/r", symbolId: "s", featureSha256: "f".repeat(64) };
  const result = {
    schemaVersion: "version-run-result-v5",
    matrix: { id: "m", cellId: "a", cellConfigSha256: cells[0].configSha256 },
    repo: task.repo,
    symbol: { id: task.symbolId },
    config: { replicate: 1, corpusSha256: "corpus" },
    provenance: { plannedFromGitSha: "plan" },
  };
  const expected = {
    matrixId: "m",
    cell: cells[0],
    task,
    replicate: 1,
    corpusSha256: "corpus",
    plannedFromGitSha: "plan",
  };
  assert.equal(isCompleteMatrixResult(result, expected), true);
  assert.equal(
    isCompleteMatrixResult(
      { ...result, matrix: { ...result.matrix, cellConfigSha256: "anderer-hash" } },
      expected,
    ),
    false,
  );
  assert.equal(
    isCompleteMatrixResult({ ...result, schemaVersion: "version-run-result-v2" }, expected),
    false,
  );
});
