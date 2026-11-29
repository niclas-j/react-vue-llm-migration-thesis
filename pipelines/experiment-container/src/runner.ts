import * as fs from "node:fs";
import * as path from "node:path";
import {
  RESULT_BUNDLE_SCHEMA,
  RESULT_CONTROL_FILE_NAMES,
  type ExperimentResultBundleManifest,
  type ExperimentRunBundleManifest,
  inventoryFiles,
  isResultControlFile,
  readHarnessEnvironment,
  resolveInside,
  validateRunBundle,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { copySeedTree } from "./copy-tree.js";
import { assertOutputStartsClean, finalizeResult } from "./run-support.js";

const CONTROL_FILES = new Set<string>(RESULT_CONTROL_FILE_NAMES);

/**
 * `run --bundle=` traegt nur noch die Betriebsprobe `smoke`: sie braucht weder Datensatz noch
 * Dependencies und prueft den Container-, Result- und Ingestionsvertrag.
 * Migrationen laufen ueber `run-experiment` aus `experiment.json` + Datensatz-Bundle.
 */
export interface RunContainerOptions {
  bundleRoot: string;
  outputRoot: string;
  workRoot: string;
  env?: NodeJS.ProcessEnv;
}

function writeSmokeResult(outputRoot: string, experimentId: string): void {
  writeJsonAtomic(path.join(outputRoot, "smoke.json"), {
    schemaVersion: "experiment-container-smoke-v1",
    experimentId,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  });
}

export async function runContainerExperiment(options: RunContainerOptions): Promise<number> {
  const bundleRoot = path.resolve(options.bundleRoot);
  const outputRoot = path.resolve(options.outputRoot);
  const workRoot = path.resolve(options.workRoot);
  const env = { ...process.env, ...options.env };
  const checked = validateRunBundle(bundleRoot);
  if (checked.manifest.operation.kind === "migration") {
    throw new Error(
      "Migrationslaeufe gehen ueber run-experiment --experiment=/experiment --dataset=/dataset; " +
        "vorbereitete Migrations-Run-Bundles gibt es nicht mehr",
    );
  }
  assertOutputStartsClean(outputRoot);
  fs.mkdirSync(workRoot, { recursive: true });

  const harness = readHarnessEnvironment(env);
  const buildGitSha = harness.gitSha;
  if (buildGitSha && buildGitSha !== checked.manifest.harnessGitSha) {
    throw new Error(
      `Run-Bundle erwartet Harness ${checked.manifest.harnessGitSha}, ` +
        `Image enthält ${buildGitSha}`,
    );
  }

  if (checked.manifest.seedPath) {
    const seed = resolveInside(bundleRoot, checked.manifest.seedPath, "Seed-Artefakte");
    for (const reserved of CONTROL_FILES) {
      if (fs.existsSync(path.join(seed, reserved))) {
        throw new Error(`Seed-Artefakte dürfen ${reserved} nicht vorgeben`);
      }
    }
    copySeedTree(seed, outputRoot);
  }

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  let exitCode = 0;
  try {
    writeSmokeResult(outputRoot, checked.manifest.experimentId);
  } catch (error) {
    exitCode = 1;
    writeJsonAtomic(path.join(outputRoot, "runner-error.json"), {
      schemaVersion: "experiment-container-error-v1",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const finishedMs = Date.now();
  const result: ExperimentResultBundleManifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA,
    experimentId: checked.manifest.experimentId,
    runBundleManifestSha256: checked.manifestSha256,
    runBundleContentSha256: checked.contentSha256,
    operation: checked.manifest.operation,
    execution: checked.manifest.execution,
    configuration: checked.manifest.configuration,
    status: exitCode === 0 ? "success" : "failed",
    exitCode,
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      harnessGitSha: buildGitSha ?? checked.manifest.harnessGitSha,
      sourceSha256: harness.sourceSha256,
      // Smoke laeuft ausschliesslich im Modus dry-run; das Dirty-Gate fuer
      // zaehlende Laeufe sitzt im Experimentpfad (experiment-runner.ts).
      sourceDirty: harness.dirty,
      containerized: fs.existsSync("/.dockerenv"),
    },
    files: inventoryFiles(outputRoot, isResultControlFile),
  };
  finalizeResult(outputRoot, result);
  return exitCode;
}
