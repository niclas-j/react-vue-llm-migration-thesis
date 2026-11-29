#!/usr/bin/env node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  flag as optionalFlag,
  type ReExecSuiteMode,
  writeJsonAtomic,
  sealRunBundle,
  validateResultBundle,
  validateRunBundle,
} from "../../experiment-core/src/index.js";
import { runCli } from "./child-process.js";
import {
  experimentPlanSummary,
  prepareExperimentRun,
  runExperimentContainer,
} from "./experiment-runner.js";
import { finalizePartialResult } from "./finalize-partial.js";
import { runGoldCheck } from "./gold-check.js";
import { runReExec } from "./re-exec.js";
import { refinalizeResult } from "./refinalize-result.js";
import { planResume } from "./resume-plan.js";
import { runContainerExperiment } from "./runner.js";

const [command = "run", ...args] = process.argv.slice(2);

function hasFlag(name: string): boolean {
  return args.includes(`--${name}`) || optionalFlag(name, args) === "true";
}

function flag(name: string, fallback?: string): string {
  const value = optionalFlag(name, args) ?? fallback;
  if (value === undefined) throw new Error(`--${name}=<pfad> ist Pflicht`);
  return value;
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(): Promise<void> {
  if (command === "seal") {
    const bundle = path.resolve(flag("bundle"));
    const draft = JSON.parse(fs.readFileSync(path.resolve(flag("draft")), "utf8"));
    print(sealRunBundle(bundle, draft));
    return;
  }
  if (command === "validate") {
    const checked = validateRunBundle(path.resolve(flag("bundle", "/run")));
    print({
      valid: true,
      experimentId: checked.manifest.experimentId,
      manifestSha256: checked.manifestSha256,
      contentSha256: checked.contentSha256,
      files: checked.manifest.files.length,
    });
    return;
  }
  if (command === "inspect") {
    print(validateRunBundle(path.resolve(flag("bundle", "/run"))));
    return;
  }
  if (command === "verify-result") {
    const checked = validateResultBundle(path.resolve(flag("result", "/results")));
    print({
      valid: true,
      experimentId: checked.manifest.experimentId,
      manifestSha256: checked.manifestSha256,
      files: checked.manifest.files.length,
    });
    return;
  }
  if (command === "refinalize-result") {
    const report = refinalizeResult({ root: path.resolve(flag("root", "/results")) });
    print({ refinalized: true, ...report });
    return;
  }
  if (command === "finalize-partial") {
    const results = path.resolve(flag("results"));
    const reason = optionalFlag("reason", args);
    const resumePath = optionalFlag("resume", args);
    const report = finalizePartialResult({
      resultsRoot: results,
      bundleRoot: path.resolve(flag("bundle")),
      outputRoot: path.resolve(flag("output", `${results}-partial`)),
      ...(reason ? { reason } : {}),
      ...(resumePath ? { resumePath: path.resolve(resumePath) } : {}),
    });
    print({
      finalized: !report.alreadyFinalized,
      ...report,
      abortedRuns: report.abortedRuns.map((run) => `${run.taskId}#${run.replicate}`),
    });
    return;
  }
  if (command === "resume-plan") {
    const report = planResume({
      bundleRoot: path.resolve(flag("bundle")),
      outputPath: path.resolve(flag("output")),
    });
    print({
      written: report.outputPath,
      sourceExperimentId: report.selection.sourceExperimentId,
      sourceResultManifestSha256: report.selection.sourceResultManifestSha256,
      runs: report.selection.runs.length,
      totalRuns: report.totalRuns,
    });
    return;
  }
  if (command === "validate-experiment") {
    const workRoot = path.resolve(
      optionalFlag("work", args) ?? fs.mkdtempSync(path.join(os.tmpdir(), "experiment-validate-")),
    );
    const prepared = await prepareExperimentRun({
      experimentRoot: path.resolve(flag("experiment", "/experiment")),
      datasetRoot: path.resolve(flag("dataset", "/dataset")),
      workRoot,
      allowDirty: hasFlag("allow-dirty"),
    });
    const summary = experimentPlanSummary(prepared);
    writeJsonAtomic(path.join(workRoot, "migration-plan-summary.json"), summary);
    print({
      valid: true,
      experimentId: summary.experimentId,
      planSha256: summary.planSha256,
      taskCount: summary.taskCount,
      datasetBundleSha256: summary.datasetBundleSha256,
      runBundleContentSha256: summary.runBundleContentSha256,
      ...(summary.resume ? { resume: summary.resume } : {}),
      summaryPath: path.join(workRoot, "migration-plan-summary.json"),
    });
    return;
  }
  if (command === "run-experiment") {
    const concurrency = optionalFlag("concurrency", args);
    process.exitCode = await runExperimentContainer({
      experimentRoot: path.resolve(flag("experiment", "/experiment")),
      datasetRoot: path.resolve(flag("dataset", "/dataset")),
      outputRoot: path.resolve(flag("output", "/results")),
      workRoot: path.resolve(flag("work", "/work")),
      allowDirty: hasFlag("allow-dirty"),
      ...(concurrency !== undefined ? { concurrencyOverride: concurrency } : {}),
    });
    return;
  }
  if (command === "re-exec") {
    const concurrency = optionalFlag("concurrency", args);
    const suiteTimeoutMs = optionalFlag("suite-timeout-ms", args);
    const maxHeapMb = optionalFlag("max-heap-mb", args);
    const ogCache = optionalFlag("og-cache", args);
    const suites = optionalFlag("suites", args);
    process.exitCode = await runReExec({
      inputRoot: path.resolve(flag("input", "/reexec")),
      datasetRoot: path.resolve(flag("dataset", "/dataset")),
      outputRoot: path.resolve(flag("output", "/results")),
      workRoot: path.resolve(flag("work", "/work")),
      ...(concurrency ? { concurrency: Number(concurrency) } : {}),
      keepWork: hasFlag("keep-work"),
      reference: hasFlag("reference"),
      coverage: hasFlag("coverage"),
      allowDatasetMismatch: hasFlag("allow-dataset-mismatch"),
      ...(suiteTimeoutMs ? { suiteTimeoutMs: Number(suiteTimeoutMs) } : {}),
      ...(maxHeapMb ? { maxHeapMb: Number(maxHeapMb) } : {}),
      resume: hasFlag("resume"),
      ...(suites ? { suiteMode: suites as ReExecSuiteMode } : {}),
      ...(ogCache ? { ogCacheRoot: path.resolve(ogCache) } : {}),
    });
    return;
  }
  if (command === "gold-check") {
    const number = (name: string): number | undefined => {
      const value = optionalFlag(name, args);
      return value === undefined ? undefined : Number(value);
    };
    const tasks = optionalFlag("tasks", args);
    const datasetId = optionalFlag("dataset-id", args);
    const repeats = number("repeats");
    const testRunTimeoutMs = number("test-run-timeout-ms");
    const testRunStallMs = number("test-run-stall-ms");
    const maxHeapMb = number("max-heap-mb");
    const concurrency = number("concurrency");
    process.exitCode = await runGoldCheck({
      datasetRoot: path.resolve(flag("dataset", "/dataset")),
      outputRoot: path.resolve(flag("output", "/results")),
      workRoot: path.resolve(flag("work", "/work")),
      ...(datasetId ? { datasetId } : {}),
      ...(tasks ? { tasks: tasks.split(",").filter(Boolean) } : {}),
      ...(repeats !== undefined ? { repeats } : {}),
      baseline: !hasFlag("no-baseline"),
      ...(testRunTimeoutMs !== undefined ? { testRunTimeoutMs } : {}),
      ...(testRunStallMs !== undefined ? { testRunStallMs } : {}),
      ...(maxHeapMb !== undefined ? { maxHeapMb } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      keepWork: hasFlag("keep-work"),
      allowErrors: hasFlag("allow-errors"),
    });
    return;
  }
  if (command === "run") {
    const exitCode = await runContainerExperiment({
      bundleRoot: path.resolve(flag("bundle", "/run")),
      outputRoot: path.resolve(flag("output", "/results")),
      workRoot: path.resolve(flag("work", "/work")),
    });
    process.exitCode = exitCode;
    return;
  }
  throw new Error(
    `Unbekannter Befehl ${command}; erlaubt: seal, validate, validate-experiment, inspect, ` +
      "finalize-partial, gold-check, re-exec, refinalize-result, resume-plan, run, run-experiment, " +
      "verify-result",
  );
}

runCli(main);
