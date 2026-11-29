// Builds a re-exec input that runs the sealed target tests of framework tasks against the
// untouched target scaffold (the stubs the model starts from), without any model call. Framework
// datasets carry no reference implementation in the target framework, so this baseline is the
// model-free check run.sh offers for them: every task is expected to fail its tests.
// Usage: tsx framework-baseline.mts --config=<experiment.json> --dataset=<bundle dir>
//          --out=<new dir> [--tasks=a,b,c]
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadExperimentConfigFile } from "../pipelines/experiment-core/src/experiment-config.js";
import { verifyDatasetBundle } from "../pipelines/experiment-core/src/dataset-bundle.js";
import {
  RE_EXEC_INPUT_SCHEMA,
  sha256,
  sha256Bytes,
  stableJsonSha256,
  type ReExecJobInput,
} from "../pipelines/experiment-core/src/index.js";
import { compileExperimentPlan } from "../pipelines/experiment-container/src/experiment-plan.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const configPath = option("config");
const datasetRoot = option("dataset");
const outRoot = option("out");
if (!configPath || !datasetRoot || !outRoot) {
  process.stderr.write(
    "usage: framework-baseline.mts --config=<experiment.json> --dataset=<bundle dir> --out=<dir> [--tasks=a,b]\n",
  );
  process.exit(2);
}
const out = path.resolve(outRoot);
if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`not empty: ${out}`);

const profile = loadExperimentConfigFile(path.resolve(configPath));
const tasks = option("tasks")?.split(",").filter(Boolean);
const experiment = tasks?.length
  ? {
      ...profile,
      execution: { ...profile.execution, taskSubset: tasks, excludedTasks: undefined },
    }
  : profile;
const manifest = verifyDatasetBundle(path.resolve(datasetRoot));
if (manifest.strand !== "framework") {
  throw new Error(`${manifest.datasetId} is a ${manifest.strand} dataset, not a framework dataset`);
}
const gitSha = spawnSync("git", ["rev-parse", "HEAD"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
}).stdout.trim();
const planRoot = path.join(out, "plan");
const compiled = compileExperimentPlan({
  dataset: { root: path.resolve(datasetRoot), manifest },
  experiment,
  harness: { gitSha, dirty: false },
  modelParameterCatalogPath: path.join(REPO_ROOT, "pipelines", "config", "model-parameters.json"),
  bundleRoot: planRoot,
  createdAt: "1970-01-01T00:00:00.000Z",
  progress: () => {},
});

const jobs: ReExecJobInput[] = compiled.plan.tasks.map((entry, index) => {
  const runId = index + 1;
  const task = JSON.parse(fs.readFileSync(path.join(planRoot, entry.taskPath), "utf8"));
  const jobRoot = path.join(out, "jobs", String(runId));
  fs.mkdirSync(jobRoot, { recursive: true });
  fs.copyFileSync(path.join(planRoot, entry.taskPath), path.join(jobRoot, "task.json"));
  // Re-exec writes the model files over the initialized workspace; the scaffold stubs themselves
  // (from the workspace layer, or an initialization file that overrides it) keep it unchanged.
  const initialization = new Map(
    (task.workspace.initialization as { sourcePath: string; targetPath: string }[]).map((init) => [
      init.targetPath,
      init.sourcePath,
    ]),
  );
  const layerRoot = path.join(planRoot, task.workspace.layerPath, task.workspace.packageRoot);
  const modelFiles = (task.allowedFiles as string[]).flatMap((file) => {
    const source = initialization.has(file)
      ? path.join(planRoot, initialization.get(file)!)
      : path.join(layerRoot, file);
    if (!fs.existsSync(source)) return [];
    const content = fs.readFileSync(source);
    const target = path.join(jobRoot, "files", file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return [{ path: file, sha256: sha256Bytes(content) }];
  });
  if (!modelFiles.length) throw new Error(`${task.taskId}: no scaffold file among allowedFiles`);
  return {
    runId,
    recordSha256: sha256(`scaffold-baseline:${compiled.experimentId}:${task.taskId}`),
    experimentId: compiled.experimentId,
    taskId: task.taskId,
    datasetId: manifest.datasetId,
    datasetBundleSha256: manifest.datasetBundleSha256,
    testVisibility: experiment.testVisibility ?? null,
    modelFiles,
    originalTests: task.tests.files,
    extraTests: [],
    originalOutcome: { pass: false, numTests: 0, numPassed: 0, numFailed: 0 },
  };
});
fs.writeFileSync(
  path.join(out, "re-exec-input.json"),
  JSON.stringify(
    {
      schemaVersion: RE_EXEC_INPUT_SCHEMA,
      createdAt: new Date().toISOString(),
      inputSha256: stableJsonSha256(jobs),
      jobs,
    },
    null,
    2,
  ) + "\n",
);
fs.rmSync(planRoot, { recursive: true, force: true });
process.stdout.write(`scaffold baseline input: ${jobs.length} task(s) in ${out}\n`);
