import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { researchDataRoot } from "../../../../experiment-core/src/data-paths.js";
import { materializeTree, resetMaterializedTree } from "../../run.js";

const JOBS = 24;
const SOURCE_FILES = 1_200;
const FILE_BYTES = 2_048;
const WORKERS = 3;

function writeFixture(afterDir: string): void {
  const body = "x".repeat(FILE_BYTES - 32);
  for (let index = 0; index < SOURCE_FILES; index++) {
    const file = path.join(afterDir, "src", `module-${String(index).padStart(4, "0")}.ts`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `export const value${index} = "${body}";\n`);
  }
  fs.writeFileSync(path.join(afterDir, "package.json"), '{"scripts":{"test":"jest"}}\n');
  fs.mkdirSync(path.join(afterDir, "node_modules", "fixture"), { recursive: true });
  fs.writeFileSync(
    path.join(afterDir, "node_modules", "fixture", "index.js"),
    "module.exports=1;\n",
  );
}

function mutateAndObserve(treeDir: string, job: number): string {
  const target = path.join(treeDir, "src", `module-${String(job).padStart(4, "0")}.ts`);
  fs.writeFileSync(target, `export const migrated = ${job};\n`);
  return fs.readFileSync(target, "utf8");
}

async function main(): Promise<void> {
  const resultsRoot = path.join(
    researchDataRoot(),
    "benchmarks",
    "version-harness",
    "experiment-runtime",
  );
  fs.mkdirSync(resultsRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(resultsRoot, ".vh-experiment-runtime-perf-"));
  try {
    const afterDir = path.join(root, "after");
    fs.mkdirSync(afterDir, { recursive: true });
    writeFixture(afterDir);

    const beforeOutputs: string[] = [];
    const beforeStarted = performance.now();
    for (let job = 0; job < JOBS; job++) {
      const tree = path.join(root, "legacy", `job-${job}`);
      materializeTree(afterDir, tree);
      beforeOutputs.push(mutateAndObserve(tree, job));
      fs.rmSync(tree, { recursive: true, force: true });
    }
    const beforeMs = performance.now() - beforeStarted;

    const afterOutputs: string[] = [];
    const initialized = new Set<number>();
    const afterStarted = performance.now();
    for (let job = 0; job < JOBS; job++) {
      const worker = job % WORKERS;
      const tree = path.join(root, "pooled", `worker-${worker}`);
      if (initialized.has(worker)) resetMaterializedTree(afterDir, tree);
      else {
        materializeTree(afterDir, tree);
        initialized.add(worker);
      }
      afterOutputs.push(mutateAndObserve(tree, job));
    }
    const afterMs = performance.now() - afterStarted;

    const identical = JSON.stringify(beforeOutputs) === JSON.stringify(afterOutputs);
    const result = {
      schemaVersion: "version-experiment-runtime-performance-v1",
      generatedAt: new Date().toISOString(),
      fixture: {
        jobs: JOBS,
        workers: WORKERS,
        sourceFiles: SOURCE_FILES,
        approximateSourceBytes: SOURCE_FILES * FILE_BYTES,
      },
      environment: {
        node: process.version,
        platform: process.platform,
        architecture: process.arch,
        logicalCpuCount: os.cpus().length,
      },
      equivalence: {
        identical,
        comparedJobs: JOBS,
      },
      before: {
        mode: "ephemerer Vollbaum je Task",
        wallClockMs: Math.round(beforeMs),
        fullMaterializations: JOBS,
        incrementalResets: 0,
      },
      after: {
        mode: "feste Worker-Arbeitsbereiche",
        wallClockMs: Math.round(afterMs),
        fullMaterializations: WORKERS,
        incrementalResets: JOBS - WORKERS,
      },
      improvement: {
        speedup: Number((beforeMs / afterMs).toFixed(2)),
        wallClockReductionPct: Number(((1 - afterMs / beforeMs) * 100).toFixed(1)),
        avoidedFullMaterializations: JOBS - WORKERS,
      },
    };
    if (!identical) throw new Error("Worker-Pool und Legacy-Materialisierung liefern andere Bäume");
    const output = path.join(resultsRoot, "latest.json");
    fs.writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify({ output, ...result }, null, 2));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
