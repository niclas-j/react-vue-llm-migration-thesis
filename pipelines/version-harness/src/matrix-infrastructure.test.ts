import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  appendCapturedOutput,
  classifyMatrixInfrastructureFailure,
  writeMatrixInfrastructureFailure,
  type MatrixChildExecution,
} from "./matrix-infrastructure.js";
import { matrixCellConfigSha256, type MatrixCell } from "./matrix.js";

const parameters = {
  provider: "openrouter" as const,
  model: "cohere/north-mini-code:free",
  temperature: 0,
  maxOutputTokens: 32_768,
  thinking: "disabled" as const,
  reasoningEffort: "high" as const,
  budgetN: 10,
  budgetM: 3,
  requestTimeoutMs: 600_000,
  llmMaxAttempts: 6,
  llmBackoffBaseMs: 5_000,
  context: null,
};

const cell: MatrixCell = {
  id: "north-no-reasoning",
  experimentId: "north-no-reasoning",
  label: "North ohne Reasoning",
  title: "North ohne Reasoning",
  description: "Test",
  tags: ["test"],
  factors: {},
  parameters,
  configSha256: matrixCellConfigSha256(parameters),
};

test("Ausgabetail bleibt begrenzt und kennzeichnet abgeschnittene Präfixe", () => {
  const first = appendCapturedOutput({ text: "", truncated: false }, "abcdef", 5);
  assert.deepEqual(first, { text: "bcdef", truncated: true });
  const second = appendCapturedOutput(first, "gh", 5);
  assert.deepEqual(second, { text: "defgh", truncated: true });
});

test("HTTP 524 ohne choices wird als Provider-Antwortfehler klassifiziert", () => {
  assert.equal(
    classifyMatrixInfrastructureFailure({
      spawnError: null,
      signal: null,
      stderr: {
        text: "Provider-Antwort ohne choices: error code: 524",
        truncated: false,
      },
    }),
    "provider-response-error",
  );
});

test("persistiert einen retryfähigen Infrastrukturfehler mit Prozess- und Zellkontext", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-infrastructure-"));
  try {
    const execution: MatrixChildExecution = {
      code: 1,
      signal: null,
      spawnError: null,
      aborted: false,
      startedAt: "2026-07-28T21:51:13.000Z",
      finishedAt: "2026-07-28T22:23:51.000Z",
      durationMs: 1_958_000,
      stdout: { text: "Runde 1", truncated: false },
      stderr: {
        text: "Provider-Antwort ohne choices: error code: 524",
        truncated: false,
      },
    };
    const ref = writeMatrixInfrastructureFailure({
      matrixDir: root,
      matrixId: "matrix",
      planningRevision: 3,
      plannedFromGitSha: "a".repeat(40),
      executionGitSha: "b".repeat(40),
      corpusSha256: "c".repeat(64),
      replicate: 1,
      jobIndex: 7,
      workerIndex: 1,
      task: {
        repo: "rancher/dashboard",
        symbolId: "S2:shell/edit/workload/Job.vue#Job",
        featureSha256: "d".repeat(64),
      },
      cell,
      execution,
    });

    const artifact = JSON.parse(fs.readFileSync(ref.artifactPath, "utf8"));
    assert.equal(ref.kind, "provider-response-error");
    assert.equal(ref.artifactSha256.length, 64);
    assert.equal(artifact.status, "retryable");
    assert.equal(artifact.task.repo, "rancher/dashboard");
    assert.equal(artifact.cell.parameters.model, "cohere/north-mini-code:free");
    assert.equal(artifact.process.exitCode, 1);
    assert.match(artifact.output.stderrTail, /524/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
