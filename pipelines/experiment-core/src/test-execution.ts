import type { SpawnSyncReturns } from "node:child_process";
import { classifyInfrastructureFailure, type InfrastructureFailureKind } from "./infrastructure.js";

export type TestProcessFailureKind =
  | InfrastructureFailureKind
  | "test-selection-empty"
  | "pretest-failed"
  | "runner-process-error";

export interface TestExecutionTelemetry {
  runner: string;
  scriptName: string | null;
  command: string;
  args: string[];
  cwd: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  spawnErrorCode: string | null;
  timedOut: boolean;
  durationMs: number;
  reportPresent: boolean;
  reportParsed: boolean;
}

export interface TestProcessObservation {
  spawnErrorCode?: string | null;
  signal?: NodeJS.Signals | null;
  reportPresent: boolean;
  reportParsed: boolean;
  stderr?: string;
}

export function classifyTestProcessFailure(input: TestProcessObservation): TestProcessFailureKind {
  const infrastructure = classifyInfrastructureFailure(input);
  if (infrastructure) return infrastructure;
  if (
    /\b(?:No tests found|No test files found|No test files were found)\b/i.test(input.stderr ?? "")
  )
    return "test-selection-empty";
  if (/(?:^|\n)>\s+[^\n]+\s+pretest\s*(?:\r?\n|$)/i.test(input.stderr ?? ""))
    return "pretest-failed";
  return "runner-process-error";
}

export function isInfrastructureTestFailure(
  kind: TestProcessFailureKind | undefined,
): kind is InfrastructureFailureKind {
  return Boolean(
    kind &&
    [
      "filesystem-write-error",
      "memory-pressure",
      "test-timeout",
      "output-overflow",
      "process-signal",
      "process-spawn-error",
      "report-error",
      "thread-exhaustion",
    ].includes(kind),
  );
}

export function testExecutionTelemetry(options: {
  runner: string;
  scriptName?: string | null;
  command: string;
  args: string[];
  cwd: string;
  result: SpawnSyncReturns<string>;
  durationMs: number;
  reportPresent: boolean;
  reportParsed: boolean;
}): TestExecutionTelemetry {
  const spawnErrorCode = (options.result.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  return {
    runner: options.runner,
    scriptName: options.scriptName ?? null,
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    status: options.result.status,
    signal: options.result.signal,
    spawnErrorCode,
    timedOut: spawnErrorCode === "ETIMEDOUT",
    durationMs: options.durationMs,
    reportPresent: options.reportPresent,
    reportParsed: options.reportParsed,
  };
}
