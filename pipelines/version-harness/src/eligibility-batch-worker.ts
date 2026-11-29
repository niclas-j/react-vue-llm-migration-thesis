import * as fs from "node:fs";
import * as path from "node:path";
import { writeJsonAtomic } from "../../experiment-core/src/fs.js";
import {
  eligibilityTask,
  type EligibilityBatchRequest,
  type EligibilityBatchResponse,
} from "./eligibility-batch.js";
import { evaluateEligibility, type QualificationWorkspace } from "./eligibility.js";
import type { ScopedRun } from "./run.js";

function main(): void {
  const [requestPath, responsePath] = process.argv.slice(2);
  if (!requestPath || !responsePath) {
    throw new Error("Usage: eligibility-batch-worker.ts <request.json> <response.json>");
  }
  const request = JSON.parse(fs.readFileSync(requestPath, "utf8")) as EligibilityBatchRequest;
  const startedAt = new Date().toISOString();
  const goldCache = new Map<string, ScopedRun>();
  const forcedSymbols = new Set(request.forceSymbolIds ?? []);
  const progressEnabled = request.progress !== false;
  const workerLabel = request.worker
    ? `w${request.worker.index}/${request.worker.total}`
    : `pid=${process.pid}`;
  const prefix = `[eligibility ${request.repo} ${workerLabel}]`;
  const reportEvery = Math.max(1, Math.ceil(request.symbols.length / 5));
  const counts = { eligible: 0, excluded: 0, retry: 0 };
  const started = Date.now();
  const workspaceRoot = path.join(request.workDir, "qualification-workers", `${process.pid}`);
  const assertDiskReserve = (additionalBytes: number): void => {
    if (!request.disk) return;
    const stat = fs.statfsSync(request.workDir, { bigint: true });
    const availableBytes = Number(stat.bavail * stat.bsize);
    const requiredBytes = additionalBytes + request.disk.reserveBytes;
    if (availableBytes < requiredBytes) {
      throw new Error(
        `Plattenschutz: frei=${(availableBytes / 1024 ** 3).toFixed(1)} GiB, benötigt≈${(requiredBytes / 1024 ** 3).toFixed(1)} GiB`,
      );
    }
  };
  const workspace: QualificationWorkspace = {
    treeDir: path.join(workspaceRoot, "tree"),
    initialized: false,
    dirtyFiles: new Set<string>(),
    beforeInitialize: () => assertDiskReserve(request.disk?.materializedTreeBytes ?? 0),
    beforeReset: () => assertDiskReserve(0),
  };
  const cleanupWorkspace = (): void => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  };
  for (const [signal, exitCode] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    process.once(signal, () => {
      cleanupWorkspace();
      process.exit(exitCode);
    });
  }
  if (progressEnabled) {
    console.error(`${prefix} START: ${request.symbols.length} Symbole`);
  }
  const entries = [];
  try {
    for (const [index, symbol] of request.symbols.entries()) {
      try {
        const artifact = evaluateEligibility({
          repoRoot: request.repoRoot,
          workDir: request.workDir,
          dataRoot: request.dataRoot,
          task: eligibilityTask(request, symbol),
          symbol,
          runnerFallback: request.runnerFallback as any,
          timeoutMs: request.timeoutMs,
          afterTreeSha256: request.afterTreeSha256,
          force: request.force || forcedSymbols.has(symbol.id),
          qualificationGit: request.qualificationGit,
          goldCache,
          workspace,
          collectCoverage: request.collectCoverage,
        });
        if (artifact.status === "eligible") counts.eligible++;
        else if (artifact.status === "setup-error") counts.retry++;
        else counts.excluded++;
        entries.push({
          symbolId: symbol.id,
          artifact,
        });
        if (progressEnabled && artifact.status === "setup-error") {
          console.error(`${prefix} RETRY: ${symbol.id}`);
        }
      } catch (error) {
        counts.retry++;
        entries.push({
          symbolId: symbol.id,
          error: error instanceof Error ? error.message : String(error),
        });
        if (progressEnabled) {
          console.error(`${prefix} RETRY: ${symbol.id}`);
        }
      }
      const completed = index + 1;
      if (progressEnabled && completed < request.symbols.length && completed % reportEvery === 0) {
        console.error(
          `${prefix} ${completed}/${request.symbols.length} | eligible=${counts.eligible} excluded=${counts.excluded} retry=${counts.retry} | ${Math.round((Date.now() - started) / 1000)}s`,
        );
      }
    }
  } finally {
    cleanupWorkspace();
  }
  if (progressEnabled) {
    console.error(
      `${prefix} DONE: ${request.symbols.length}/${request.symbols.length} | eligible=${counts.eligible} excluded=${counts.excluded} retry=${counts.retry} | ${Math.round((Date.now() - started) / 1000)}s`,
    );
  }
  const response: EligibilityBatchResponse = {
    schemaVersion: "version-eligibility-batch-response-v1",
    workerPid: process.pid,
    startedAt,
    finishedAt: new Date().toISOString(),
    entries,
    workspace: {
      materializations: workspace.materializations ?? 0,
      resets: workspace.resets ?? 0,
    },
  };
  writeJsonAtomic(responsePath, response);
}

main();
