import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createLinePrefixer, runChildProcess } from "../../experiment-core/src/child-process.js";
import { flag, hasFlag } from "../../experiment-core/src/cli-args.js";
import { hashFile, sha256Bytes, walkFiles, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import {
  assertFrozenInputs,
  freezeInputFiles,
  type FrozenInput,
} from "../../experiment-core/src/input-freeze.js";
import { assertProviderEnvironment } from "../../experiment-core/src/llm.js";
import type { LlmRunConfig } from "../../experiment-core/src/config.js";
import { matrixConfigurationSha256 } from "../../experiment-core/src/matrix.js";
import {
  provenancePath,
  researchCandidatesRoot,
  resolveResearchDataPath,
  resultOutboxRoot,
} from "../../experiment-core/src/data-paths.js";
import { llmRunConfigArgs, llmRunConfigOf, loadMigrationConfig } from "../shared/config.js";
import { gitState } from "../shared/git.js";
import { isSealedBundle } from "../shared/bundle.js";
import { resolveFrameworkMatrixSpec } from "./matrix.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(HARNESS_ROOT, "..", "..");
const RUNS_ROOT = path.join(resultOutboxRoot(), "runs");

interface ResolvedCell {
  id: string;
  experimentId: string;
  title: string;
  description: string;
  status: "spike" | "pilot" | "hauptlauf";
  tags: string[];
  parameters: LlmRunConfig;
  configSha256: string;
}

interface MatrixPlan {
  schemaVersion: "framework-experiment-matrix-plan-v1";
  createdAt: string;
  plannedFromGitSha: string;
  planSha256: string;
  matrixId: string;
  specPath: string;
  specSha256: string;
  sealedRoot: string;
  sealIds: string[];
  execution: { repetitions: number; taskConcurrency: number };
  cells: ResolvedCell[];
  inputs: FrozenInput[];
}

function discoverSealIds(sealedRoot: string, requested?: string[]): string[] {
  const ids =
    requested ??
    fs
      .readdirSync(sealedRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  const unique = [...new Set(ids)].sort();
  for (const id of unique) {
    const root = path.join(sealedRoot, id);
    if (!isSealedBundle(root)) throw new Error(`Ungültiges versiegeltes Bündel: ${root}`);
  }
  if (unique.length === 0) throw new Error("Matrix enthält keine versiegelten Bündel");
  return unique;
}

function matrixInputFiles(
  specPath: string,
  configPath: string,
  sealedRoot: string,
  sealIds: string[],
): string[] {
  const roots = [
    path.join(HARNESS_ROOT, "migration"),
    path.join(HARNESS_ROOT, "shared"),
    path.join(REPO_ROOT, "pipelines", "experiment-core", "src"),
    ...sealIds.map((id) => path.join(sealedRoot, id)),
  ];
  const files = [specPath, configPath];
  for (const root of roots)
    files.push(...walkFiles(root).map((relative) => path.join(root, relative)));
  return [...new Set(files)].sort();
}

async function main(): Promise<void> {
  const specFlag = flag("spec");
  if (!specFlag) throw new Error("--spec=<matrix.json> ist Pflicht");
  const dryRun = hasFlag("dry-run");
  const cacheRoot = flag("cache");
  const specPath = path.resolve(process.cwd(), specFlag);
  const spec = resolveFrameworkMatrixSpec(JSON.parse(fs.readFileSync(specPath, "utf8")));
  const sealedRoot = spec.sealedRoot
    ? resolveResearchDataPath(REPO_ROOT, spec.sealedRoot)
    : path.join(researchCandidatesRoot(), "sealed");
  const sealIds = discoverSealIds(sealedRoot, spec.sealIds);
  const configPath = path.resolve(
    REPO_ROOT,
    spec.configPath ?? "pipelines/harness/migration/config.json",
  );
  const cells: ResolvedCell[] = spec.cells.map((cell) => {
    const parameters = llmRunConfigOf(loadMigrationConfig(cell.parameters, configPath));
    return {
      id: cell.id,
      experimentId: cell.experimentId,
      title: cell.title,
      description: cell.description,
      status: cell.status ?? "pilot",
      tags: cell.tags ?? [],
      parameters,
      configSha256: matrixConfigurationSha256(parameters),
    };
  });
  const git = gitState();
  const matrixDir = path.join(RUNS_ROOT, spec.matrixId);
  const planPath = path.join(matrixDir, "matrix-plan.json");
  if (!dryRun && !fs.existsSync(planPath)) {
    throw new Error("matrix-plan.json fehlt; zuerst --dry-run ausführen und Planartefakte prüfen");
  }
  const storedPlan = dryRun ? null : (JSON.parse(fs.readFileSync(planPath, "utf8")) as MatrixPlan);
  if (storedPlan && storedPlan.schemaVersion !== "framework-experiment-matrix-plan-v1") {
    throw new Error(`Unbekanntes Matrixplan-Schema: ${String(storedPlan.schemaVersion)}`);
  }
  const inputs = dryRun
    ? freezeInputFiles(REPO_ROOT, matrixInputFiles(specPath, configPath, sealedRoot, sealIds))
    : storedPlan!.inputs;
  const plannedFromGitSha = dryRun ? git.head : storedPlan!.plannedFromGitSha;
  const core = {
    schemaVersion: "framework-experiment-matrix-plan-v1" as const,
    plannedFromGitSha,
    matrixId: spec.matrixId,
    specPath: path.relative(REPO_ROOT, specPath).split(path.sep).join("/"),
    specSha256: hashFile(specPath),
    sealedRoot: provenancePath(REPO_ROOT, sealedRoot),
    sealIds,
    execution: spec.execution,
    cells,
    inputs,
  };
  const planSha256 = sha256Bytes(JSON.stringify(core));
  let plan: MatrixPlan;
  if (dryRun) {
    plan = { ...core, createdAt: new Date().toISOString(), planSha256 };
    writeJsonAtomic(planPath, plan);
  } else {
    plan = storedPlan!;
    assertFrozenInputs(REPO_ROOT, plan.inputs);
    if (plan.planSha256 !== planSha256)
      throw new Error("Matrix-Spec oder aufgelöste Zellen weichen vom Plan ab");
    assertProviderEnvironment(cells.map((cell) => cell.parameters.provider));
  }

  const results: Array<{ cellId: string; experimentId: string; exitCode: number }> = [];
  for (const cell of cells) {
    const args = [
      "tsx",
      "migration/batch.ts",
      `--runs=${path.join(RUNS_ROOT, cell.experimentId)}`,
      `--sealed=${sealedRoot}`,
      ...(cacheRoot ? [`--cache=${path.resolve(cacheRoot)}`] : []),
      `--k=${spec.execution.repetitions}`,
      `--concurrency=${spec.execution.taskConcurrency}`,
      `--title=${cell.title}`,
      `--description=${cell.description}`,
      `--status=${cell.status}`,
      `--tags=${cell.tags.join(",")}`,
      `--matrix-id=${spec.matrixId}`,
      `--cell-id=${cell.id}`,
      `--cell-config-sha256=${cell.configSha256}`,
      `--parent-planned-from-git-sha=${plan.plannedFromGitSha}`,
      `--parent-execution-git-sha=${git.head}`,
      ...(dryRun ? ["--dry-run"] : []),
      ...llmRunConfigArgs(cell.parameters),
      ...sealIds,
    ];
    const label = `[matrix ${cell.id}] `;
    const stdout = createLinePrefixer(label, process.stdout);
    const stderr = createLinePrefixer(label, process.stderr);
    const result = await runChildProcess({
      command: "npx",
      args,
      cwd: HARNESS_ROOT,
      env: { ...process.env, CI: "true" },
      onStdout: (chunk) => stdout.write(chunk),
      onStderr: (chunk) => stderr.write(chunk),
    });
    stdout.end();
    stderr.end();
    results.push({ cellId: cell.id, experimentId: cell.experimentId, exitCode: result.code });
    if (result.code !== 0) break;
  }
  writeJsonAtomic(path.join(matrixDir, "matrix-summary.json"), {
    schemaVersion: "framework-experiment-matrix-summary-v1",
    matrixId: spec.matrixId,
    mode: dryRun ? "dry-run" : "run",
    plannedFromGitSha: plan.plannedFromGitSha,
    executionGitSha: git.head,
    results,
    notStarted: cells.length - results.length,
  });
  if (results.some((result) => result.exitCode !== 0)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
