import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { extractSymbolFeatures } from "../../../../experiment-core/src/symbol-features.js";
import { researchDataRoot } from "../../../../experiment-core/src/data-paths.js";
import { writeJsonAtomic } from "../../../../experiment-core/src/fs.js";
import { evaluateEligibilityBatched } from "../../eligibility-batch.js";
import {
  evaluateEligibility,
  hashQualificationTree,
  type EligibilityArtifact,
} from "../../eligibility.js";
import type { SymbolOut } from "../../run.js";

const SYMBOL_COUNT = 8;
const WORKER_COUNT = 4;
const FAKE_RUN_DELAY_MS = 120;

function fixture(root: string): { workDir: string; symbols: SymbolOut[] } {
  const workDir = path.join(root, "work");
  const beforeDir = path.join(workDir, "before");
  const afterDir = path.join(workDir, "after");
  fs.mkdirSync(path.join(beforeDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(afterDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(afterDir, "test"), { recursive: true });
  fs.mkdirSync(path.join(afterDir, "node_modules", ".bin"), { recursive: true });
  writeJsonAtomic(path.join(afterDir, "package.json"), {
    scripts: { test: "vitest" },
    devDependencies: { vitest: "1.0.0" },
  });
  writeJsonAtomic(path.join(afterDir, "node_modules", "vitest", "package.json"), {
    name: "vitest",
    version: "1.0.0",
  });
  const runner = `const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
const report = args.find((arg) => arg.startsWith("--outputFile="))?.slice("--outputFile=".length);
const testFile = args.find((arg) => /symbol-\\d+\\.test\\.ts$/.test(arg));
const index = Number(testFile?.match(/symbol-(\\d+)/)?.[1]);
const source = fs.readFileSync(path.join(process.cwd(), "src", "symbol-" + index + ".ts"), "utf8");
const pass = !source.includes("before");
const coverageDir = args.find((arg) => arg.startsWith("--coverage.reportsDirectory="))?.slice("--coverage.reportsDirectory=".length);
setTimeout(() => {
  fs.appendFileSync(process.env.VH_PERF_RUN_LOG, JSON.stringify({ pid: process.pid, index, pass }) + "\\n");
  if (coverageDir) {
    fs.mkdirSync(coverageDir, { recursive: true });
    fs.writeFileSync(path.join(coverageDir, "coverage-final.json"), JSON.stringify({
      [path.join(process.cwd(), "src", "symbol-" + index + ".ts")]: { s: { 0: 1 }, b: { 0: [1, 0] } }
    }));
  }
  fs.writeFileSync(report, JSON.stringify({
    success: pass,
    numTotalTests: 1,
    numPassedTests: pass ? 1 : 0,
    numFailedTests: pass ? 0 : 1,
    testResults: [{
      name: testFile,
      status: pass ? "passed" : "failed",
      assertionResults: pass ? [{ status: "passed", title: "migration-sensitive" }] : [{
        status: "failed",
        title: "migration-sensitive",
        failureMessages: ["before implementation rejected"]
      }]
    }]
  }));
  process.exit(pass ? 0 : 1);
}, ${FAKE_RUN_DELAY_MS});
`;
  fs.writeFileSync(path.join(afterDir, "fake-runner.cjs"), runner);
  const binary = path.join(afterDir, "node_modules", ".bin", "vitest");
  fs.writeFileSync(binary, '#!/bin/sh\nexec node "$(dirname "$0")/../../fake-runner.cjs" "$@"\n');
  fs.chmodSync(binary, 0o755);

  const symbols: SymbolOut[] = [];
  for (let index = 0; index < SYMBOL_COUNT; index++) {
    const sourcePath = `src/symbol-${index}.ts`;
    const testPath = `test/symbol-${index}.test.ts`;
    const before = `export const symbol${index} = "before";\n`;
    const after = `export const symbol${index} = "after";\n`;
    const test = `test("migration-sensitive", () => expect(symbol${index}).toBe("after"));\n`;
    fs.writeFileSync(path.join(beforeDir, sourcePath), before);
    fs.writeFileSync(path.join(afterDir, sourcePath), after);
    fs.writeFileSync(path.join(afterDir, testPath), test);
    symbols.push({
      id: `S2:${sourcePath}#symbol${index}`,
      stufe: "S2",
      afterFiles: [sourcePath],
      beforeFiles: [sourcePath],
      filePairs: [{ before: sourcePath, after: sourcePath }],
      testFiles: [testPath],
      affected: true,
      neu: false,
      runnable: true,
      languageBefore: "ts",
      languageAfter: "ts",
      languageTransition: "ts->ts",
      languageClass: "ts",
      exportsExpected: [`symbol${index}`],
      features: extractSymbolFeatures({
        entryContent: after,
        sourceFiles: [{ path: sourcePath, content: after }],
        testFiles: [{ path: testPath, content: test }],
        closureDepth: 0,
      }),
    });
  }
  return { workDir, symbols };
}

function comparable(artifact: EligibilityArtifact): unknown {
  const gate = (value: EligibilityArtifact["goldCanary"] | null) =>
    value
      ? {
          pass: value.pass,
          numTests: value.numTests,
          numPassed: value.numPassed,
          numFailed: value.numFailed,
          execError: value.execError,
          failureReason: value.failureReason,
        }
      : null;
  return {
    status: artifact.status,
    eligibility: artifact.eligibility,
    goldCanary: gate(artifact.goldCanary),
    baseline: gate(artifact.baseline),
    features: artifact.features,
    featureSha256: artifact.featureSha256,
  };
}

function runnerInvocations(file: string): number {
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
}

async function main(): Promise<void> {
  const resultsRoot = path.join(researchDataRoot(), "benchmarks", "version-harness", "eligibility");
  fs.mkdirSync(resultsRoot, { recursive: true });
  // /tmp kann auf kleinen tmpfs-Volumes liegen und dadurch den realen Plattenschutz des
  // Qualification-Batchers auslösen. Der Benchmark-Scratch gehört auf dasselbe Dateisystem
  // wie der Harness und wird im finally vollständig entfernt.
  const root = fs.mkdtempSync(path.join(resultsRoot, ".vh-eligibility-perf-"));
  try {
    const sequentialFixture = fixture(path.join(root, "sequential"));
    const batchedFixture = fixture(path.join(root, "batched"));
    const sequentialData = path.join(root, "sequential-data");
    const batchedData = path.join(root, "batched-data");
    const sequentialLog = path.join(root, "sequential-runs.jsonl");
    const batchedLog = path.join(root, "batched-runs.jsonl");
    const git = { sha: "performance-evaluation", dirty: false, dirtyFiles: [] };

    process.env.VH_PERF_RUN_LOG = sequentialLog;
    const sequentialStarted = Date.now();
    const sequentialArtifacts = new Map<string, EligibilityArtifact>();
    const sequentialHash = hashQualificationTree(path.join(sequentialFixture.workDir, "after"));
    const goldCache = new Map();
    for (const symbol of sequentialFixture.symbols) {
      sequentialArtifacts.set(
        symbol.id,
        evaluateEligibility({
          repoRoot: root,
          workDir: sequentialFixture.workDir,
          dataRoot: sequentialData,
          task: { framework: "vue", repo: "internal/performance", symbolId: symbol.id },
          symbol,
          afterTreeSha256: sequentialHash,
          force: true,
          qualificationGit: git,
          goldCache,
        }),
      );
    }
    const sequentialMs = Date.now() - sequentialStarted;

    process.env.VH_PERF_RUN_LOG = batchedLog;
    const batched = await evaluateEligibilityBatched({
      request: {
        repoRoot: root,
        workDir: batchedFixture.workDir,
        dataRoot: batchedData,
        framework: "vue",
        repo: "internal/performance",
        afterTreeSha256: hashQualificationTree(path.join(batchedFixture.workDir, "after")),
        force: true,
        qualificationGit: git,
        progress: false,
      },
      symbols: batchedFixture.symbols,
      workerCount: WORKER_COUNT,
    });

    const mismatches = sequentialFixture.symbols.flatMap((symbol) => {
      const before = sequentialArtifacts.get(symbol.id);
      const after = batched.artifacts.get(symbol.id);
      return before &&
        after &&
        JSON.stringify(comparable(before)) === JSON.stringify(comparable(after))
        ? []
        : [symbol.id];
    });
    const result = {
      schemaVersion: "version-eligibility-performance-v1",
      generatedAt: new Date().toISOString(),
      fixture: {
        symbols: SYMBOL_COUNT,
        workers: WORKER_COUNT,
        fakeRunnerDelayMs: FAKE_RUN_DELAY_MS,
      },
      environment: {
        node: process.version,
        platform: process.platform,
        architecture: process.arch,
        logicalCpuCount: os.cpus().length,
      },
      equivalence: {
        identical: mismatches.length === 0 && batched.errors.size === 0,
        comparedSymbols: SYMBOL_COUNT,
        mismatches,
        batchErrors: Object.fromEntries(batched.errors),
      },
      before: {
        mode: "sequential",
        wallClockMs: sequentialMs,
        symbolsPerSecond: Number((SYMBOL_COUNT / (sequentialMs / 1000)).toFixed(2)),
        runnerInvocations: runnerInvocations(sequentialLog),
        eligibilityWorkers: 1,
        treeMaterializations: SYMBOL_COUNT,
        treeResets: 0,
      },
      after: {
        mode: "batched-isolated",
        wallClockMs: batched.metrics.wallClockMs,
        symbolsPerSecond: Number((SYMBOL_COUNT / (batched.metrics.wallClockMs / 1000)).toFixed(2)),
        runnerInvocations: runnerInvocations(batchedLog),
        eligibilityWorkers: batched.metrics.workerProcesses,
        treeMaterializations: batched.metrics.treeMaterializations,
        treeResets: batched.metrics.treeResets,
      },
      improvement: {
        speedup: Number((sequentialMs / batched.metrics.wallClockMs).toFixed(2)),
        wallClockReductionPct: Number(
          ((100 * (sequentialMs - batched.metrics.wallClockMs)) / sequentialMs).toFixed(1),
        ),
      },
    };
    const output = path.join(resultsRoot, "latest.json");
    writeJsonAtomic(output, result);
    console.log(JSON.stringify(result, null, 2));
    if (!result.equivalence.identical) process.exitCode = 1;
  } finally {
    delete process.env.VH_PERF_RUN_LOG;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await main();
