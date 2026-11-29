import * as path from "node:path";
import { hashFile, sha256Bytes, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import type { MatrixCell, MatrixTask } from "./matrix.js";

export const MATRIX_CHILD_OUTPUT_TAIL_CHARS = 64 * 1024;

export interface CapturedOutput {
  text: string;
  truncated: boolean;
}

export interface MatrixChildExecution {
  code: number;
  signal: NodeJS.Signals | null;
  spawnError: string | null;
  aborted: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  stdout: CapturedOutput;
  stderr: CapturedOutput;
}

export type MatrixInfrastructureFailureKind =
  | "provider-response-error"
  | "provider-transport-error"
  | "process-spawn-error"
  | "process-signal"
  | "child-process-error";

export interface MatrixInfrastructureFailureRef {
  repo: string;
  symbolId: string;
  cellId: string;
  kind: MatrixInfrastructureFailureKind;
  exitCode: number;
  artifactPath: string;
  artifactSha256: string;
  occurredAt: string;
}

export function appendCapturedOutput(
  current: CapturedOutput,
  chunk: Buffer | string,
  limit = MATRIX_CHILD_OUTPUT_TAIL_CHARS,
): CapturedOutput {
  const combined = current.text + chunk.toString();
  if (combined.length <= limit) return { text: combined, truncated: current.truncated };
  return {
    text: combined.slice(-limit),
    truncated: true,
  };
}

export function classifyMatrixInfrastructureFailure(
  execution: Pick<MatrixChildExecution, "spawnError" | "signal" | "stderr">,
): MatrixInfrastructureFailureKind {
  if (execution.spawnError) return "process-spawn-error";
  if (execution.signal) return "process-signal";
  const diagnostic = execution.stderr.text;
  if (
    /Provider-Antwort ohne choices|Unexpected end of JSON input|error code:\s*(?:5\\d\\d|429)\\b/i.test(
      diagnostic,
    )
  ) {
    return "provider-response-error";
  }
  if (
    /\\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN)\\b|fetch failed|request timed out|network error/i.test(
      diagnostic,
    )
  ) {
    return "provider-transport-error";
  }
  return "child-process-error";
}

export function writeMatrixInfrastructureFailure(options: {
  matrixDir: string;
  matrixId: string;
  planningRevision: number;
  plannedFromGitSha: string;
  executionGitSha: string;
  corpusSha256: string;
  replicate: number;
  jobIndex: number;
  workerIndex: number;
  task: MatrixTask;
  cell: MatrixCell;
  execution: MatrixChildExecution;
}): MatrixInfrastructureFailureRef {
  const kind = classifyMatrixInfrastructureFailure(options.execution);
  const failureId = sha256Bytes(
    [
      options.matrixId,
      options.task.repo,
      options.task.symbolId,
      options.cell.id,
      options.execution.finishedAt,
      options.execution.code,
    ].join("\0"),
  ).slice(0, 20);
  const stamp = options.execution.finishedAt.replace(/[:.]/g, "-");
  const artifactPath = path.join(
    options.matrixDir,
    "infrastructure-failures",
    `${stamp}--${failureId}.json`,
  );
  writeJsonAtomic(artifactPath, {
    schemaVersion: "version-matrix-infrastructure-failure-v1",
    failureId,
    status: "retryable",
    kind,
    occurredAt: options.execution.finishedAt,
    matrix: {
      id: options.matrixId,
      planningRevision: options.planningRevision,
      plannedFromGitSha: options.plannedFromGitSha,
      executionGitSha: options.executionGitSha,
      corpusSha256: options.corpusSha256,
      replicate: options.replicate,
    },
    task: {
      repo: options.task.repo,
      symbolId: options.task.symbolId,
      featureSha256: options.task.featureSha256,
      jobIndex: options.jobIndex,
      workerIndex: options.workerIndex,
    },
    cell: {
      id: options.cell.id,
      experimentId: options.cell.experimentId,
      configSha256: options.cell.configSha256,
      parameters: options.cell.parameters,
    },
    process: {
      exitCode: options.execution.code,
      signal: options.execution.signal,
      spawnError: options.execution.spawnError,
      aborted: options.execution.aborted,
      startedAt: options.execution.startedAt,
      finishedAt: options.execution.finishedAt,
      durationMs: options.execution.durationMs,
    },
    output: {
      stdoutTail: options.execution.stdout.text,
      stdoutTruncated: options.execution.stdout.truncated,
      stderrTail: options.execution.stderr.text,
      stderrTruncated: options.execution.stderr.truncated,
    },
  });
  return {
    repo: options.task.repo,
    symbolId: options.task.symbolId,
    cellId: options.cell.id,
    kind,
    exitCode: options.execution.code,
    artifactPath,
    artifactSha256: hashFile(artifactPath),
    occurredAt: options.execution.finishedAt,
  };
}
