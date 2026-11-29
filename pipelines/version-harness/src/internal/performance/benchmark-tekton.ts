import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  researchCandidatesRoot,
  researchDataRoot,
  versionWorkRoot,
} from "../../../../experiment-core/src/data-paths.js";
import { readJsonFile } from "../../../../experiment-core/src/fs.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..", "..", "..");
const DATA_ROOT = path.join(researchCandidatesRoot(), "version-migrations", "react-17-to-18");
const WORK_ROOT = path.join(versionWorkRoot(), "react-17-to-18");
const STATE_FILE = path.join(DATA_ROOT, "pipeline-state/tektoncd__dashboard.json");
const RESULTS_ROOT = path.join(researchDataRoot(), "benchmarks", "version-harness", "tekton");
const OUTPUT_FILE = path.join(RESULTS_ROOT, "tekton-latest.json");
const LOG_FILE = path.join(RESULTS_ROOT, "tekton-latest.log");
const HISTORICAL_BASELINE = {
  eligibilityWallMs: 3_865_350,
  repositoryStatus: "qualified",
  symbolsTotal: 110,
  symbolsEvaluated: 30,
  eligible: 10,
  sensitivityExcluded: 20,
  structuralExcluded: 80,
  uniqueGoldTestSelections: 29,
  goldPassed: 30,
  expectedRunnerInvocations: 89,
  coverageMeasured: 0,
} as const;

interface PipelineState {
  repositoryStatus: string;
  symbols: Array<{
    status: string;
    exclusionReasons: string[];
    poolEntry: {
      symbolId: string;
      testFiles: string[];
    };
    eligibility: {
      status: string;
      eligible: boolean | null;
      artifactPath: string;
    } | null;
  }>;
}

function availableBytes(directory: string): number {
  const stat = fs.statfsSync(directory, { bigint: true });
  return Number(stat.bavail * stat.bsize);
}

function stateSnapshot(state: PipelineState): unknown[] {
  return state.symbols
    .map((symbol) => {
      const artifact = symbol.eligibility
        ? readJsonFile<any>(path.join(DATA_ROOT, symbol.eligibility.artifactPath))
        : null;
      return {
        symbolId: symbol.poolEntry.symbolId,
        status: symbol.status,
        exclusionReasons: [...symbol.exclusionReasons].sort(),
        eligibility: symbol.eligibility
          ? {
              status: symbol.eligibility.status,
              eligible: symbol.eligibility.eligible,
              goldPass: artifact?.goldCanary?.pass ?? null,
              baselinePass: artifact?.baseline?.pass ?? null,
              baselineExecError: artifact?.baseline?.execError ?? null,
            }
          : null,
      };
    })
    .sort((a, b) => a.symbolId.localeCompare(b.symbolId));
}

function stateMetrics(state: PipelineState) {
  const evaluated = state.symbols.filter((symbol) => symbol.eligibility);
  const artifacts = evaluated.map((symbol) =>
    readJsonFile<any>(path.join(DATA_ROOT, symbol.eligibility!.artifactPath)),
  );
  const goldGroups = new Set(
    evaluated.map((symbol) => JSON.stringify([...symbol.poolEntry.testFiles].sort())),
  ).size;
  const goldPassed = artifacts.filter((artifact) => artifact.goldCanary?.pass === true).length;
  const gateDurationMs = artifacts.reduce(
    (sum, artifact) =>
      sum +
      Number(artifact.goldCanary?.testExecution?.durationMs ?? 0) +
      Number(artifact.baseline?.testExecution?.durationMs ?? 0),
    0,
  );
  return {
    repositoryStatus: state.repositoryStatus,
    symbolsTotal: state.symbols.length,
    symbolsEvaluated: evaluated.length,
    eligible: state.symbols.filter((symbol) => symbol.status === "eligible").length,
    sensitivityExcluded: state.symbols.filter((symbol) => symbol.status === "sensitivity-excluded")
      .length,
    structuralExcluded: state.symbols.filter((symbol) => symbol.status === "structural-excluded")
      .length,
    uniqueGoldTestSelections: goldGroups,
    goldPassed,
    expectedRunnerInvocations: goldGroups + goldPassed,
    recordedGoldAndBaselineDurationMs: gateDurationMs,
    coverageMeasured: artifacts.filter(
      (artifact) => artifact.features?.coverageStatus === "measured",
    ).length,
  };
}

function runBatch(): Promise<{ code: number; output: string; wallClockMs: number }> {
  const args = [
    "run",
    "batch",
    "--",
    "--stage=all",
    "--pipeline",
    "--force",
    "--dispose-worktrees",
    "--filter=tektoncd/dashboard",
    "--limit=1",
    "--concurrency=2",
    `--data=${DATA_ROOT}`,
    `--work=${WORK_ROOT}`,
    `--candidates=${path.join(DATA_ROOT, "candidates.json")}`,
  ];
  const started = Date.now();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const child = spawn("npm", args, {
      cwd: PKG_ROOT,
      env: { ...process.env, CI: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        process.stderr.write(chunk);
      });
    }
    child.on("error", (error) => {
      chunks.push(Buffer.from(`\n${error.stack ?? error.message}\n`));
      resolve({
        code: 1,
        output: Buffer.concat(chunks).toString(),
        wallClockMs: Date.now() - started,
      });
    });
    child.on("exit", (code) => {
      resolve({
        code: code ?? 1,
        output: Buffer.concat(chunks).toString(),
        wallClockMs: Date.now() - started,
      });
    });
  });
}

async function main(): Promise<void> {
  fs.mkdirSync(RESULTS_ROOT, { recursive: true });
  const beforeState = readJsonFile<PipelineState>(STATE_FILE);
  const beforeSnapshot = stateSnapshot(beforeState);
  const diskBeforeBytes = availableBytes(researchDataRoot());
  const run = await runBatch();
  fs.writeFileSync(LOG_FILE, run.output);

  const afterState = readJsonFile<PipelineState>(STATE_FILE);
  const afterSnapshot = stateSnapshot(afterState);
  const eligibilityMatch = run.output.match(
    /Eligibility-Batch: \d+ Symbole, \d+ Worker, \d+ Vollmaterialisierungen, \d+ inkrementelle Resets, (\d+) ms/,
  );
  const afterEligibilityWallMs = eligibilityMatch ? Number(eligibilityMatch[1]) : null;
  const identicalClassifications = JSON.stringify(beforeSnapshot) === JSON.stringify(afterSnapshot);
  const result = {
    schemaVersion: "version-tekton-performance-v1",
    generatedAt: new Date().toISOString(),
    repository: "tektoncd/dashboard",
    equivalence: {
      identicalClassifications,
      comparedSymbols: beforeSnapshot.length,
    },
    before: {
      ...HISTORICAL_BASELINE,
    },
    after: {
      batchExitCode: run.code,
      repositoryWallMs: run.wallClockMs,
      eligibilityWallMs: afterEligibilityWallMs,
      ...stateMetrics(afterState),
    },
    improvement: {
      eligibilitySpeedup:
        afterEligibilityWallMs && afterEligibilityWallMs > 0
          ? Number((HISTORICAL_BASELINE.eligibilityWallMs / afterEligibilityWallMs).toFixed(2))
          : null,
      eligibilityWallReductionPct:
        afterEligibilityWallMs && afterEligibilityWallMs > 0
          ? Number(
              (
                (100 * (HISTORICAL_BASELINE.eligibilityWallMs - afterEligibilityWallMs)) /
                HISTORICAL_BASELINE.eligibilityWallMs
              ).toFixed(1),
            )
          : null,
      diskDeltaBytes: availableBytes(researchDataRoot()) - diskBeforeBytes,
    },
  };
  fs.writeFileSync(OUTPUT_FILE, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  if (!identicalClassifications || afterEligibilityWallMs == null) process.exitCode = 1;
}

await main();
