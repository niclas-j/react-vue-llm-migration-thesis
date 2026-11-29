// Prints what run.sh needs to know about an experiment config as JSON: identity, dataset,
// provider and, with a dataset bundle, the ordered task list the config selects and the dependency
// sets (keys of the bundle's dependency-inputs) a --tasks selection installs.
// Usage: tsx experiment-info.mts <experiment.json> [<dataset bundle dir> [--tasks=a,b,c]]
import * as fs from "node:fs";
import * as path from "node:path";
import {
  experimentIdentity,
  loadExperimentConfigFile,
} from "../pipelines/experiment-core/src/experiment-config.js";
import {
  verifyDatasetBundle,
  type DatasetBundleManifest,
} from "../pipelines/experiment-core/src/dataset-bundle.js";
import { goldCheckTasks } from "../pipelines/experiment-container/src/gold-check.js";
import {
  frameworkDependencyKey,
  safeId,
} from "../pipelines/experiment-container/src/task-compilers.js";
import {
  listDependencyInputs,
  selectDependencyInputs,
} from "../pipelines/experiment-container/src/prepare-dependencies.js";
import { hashFile, parseMigrationCorpus } from "../pipelines/experiment-core/src/index.js";

const args = process.argv.slice(2);
const selection = args.find((arg) => arg.startsWith("--tasks="))?.slice("--tasks=".length);
const [configPath, bundleDir] = args.filter((arg) => !arg.startsWith("--"));
if (!configPath || (selection !== undefined && !bundleDir)) {
  process.stderr.write(
    "usage: experiment-info.mts <experiment.json> [<dataset bundle dir> [--tasks=a,b,c]]\n",
  );
  process.exit(2);
}
const profile = loadExperimentConfigFile(path.resolve(configPath));
const identity = experimentIdentity(profile);

const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, "utf8"));

/**
 * Corpus tasks in corpus order with the dependency set each installs, keyed the way the plan
 * compiler keys them: version tasks by the after commit (`workspace-<sha>`), framework tasks by
 * the target framework and the scaffold lockfile hash.
 */
function corpusTasks(root: string, manifest: DatasetBundleManifest) {
  if (manifest.strand === "version") {
    const afterSha = new Map<string, string>();
    for (const corpus of manifest.versionCorpora) {
      for (const symbol of readJson(path.join(root, corpus.path)).symbols ?? []) {
        const key = `${corpus.datasetId} ${symbol.repo} ${symbol.symbolId}`;
        if (!afterSha.has(key)) afterSha.set(key, symbol.after.sha);
      }
    }
    return goldCheckTasks(root, manifest).map((task) => {
      const sha = afterSha.get(`${task.datasetId} ${task.repo} ${task.rawSymbolId}`);
      if (!sha) throw new Error(`${task.taskId}: missing from the version corpus`);
      return { taskId: task.taskId, aliases: [task.symbolId], dependencyKey: `workspace-${sha}` };
    });
  }
  const corpus = parseMigrationCorpus(readJson(path.join(root, manifest.corpus.corpusPath)));
  const sealBySymbol = new Map(manifest.seals.map((seal) => [seal.symbolId, seal]));
  return corpus.selected.map((entry) => {
    const seal = sealBySymbol.get(entry.symbolId);
    if (!seal) throw new Error(`no sealed bundle for ${entry.symbolId}`);
    const sealDir = path.join(root, seal.path);
    const freeze = readJson(path.join(sealDir, "freeze.json"));
    const lockfile = path.join(sealDir, "target_scaffold", "package-lock.json");
    const lockSha256 = fs.existsSync(lockfile) ? hashFile(lockfile) : seal.packageLockSha256;
    const targetFw = readJson(path.join(sealDir, "meta.json")).targetFramework;
    return {
      taskId: safeId(freeze.sealId ?? path.basename(seal.path)),
      aliases: [entry.symbolId],
      dependencyKey: frameworkDependencyKey(targetFw, lockSha256),
    };
  });
}

const subset = profile.execution.taskSubset;
const excluded = new Set(profile.execution.excludedTasks ?? []);
let tasks: string[] | null = subset ? [...subset] : null;
let dependencyKeys: string[] | null = null;
let dependencyKeyCount: number | null = null;
// Deps-image hash of the selected sets when they are fewer than the dataset's; null = full set.
let dependencySubsetSha256: string | null = null;
let root = "";
let manifest: DatasetBundleManifest | null = null;
let known: ReturnType<typeof corpusTasks> = [];
if (bundleDir) {
  root = path.resolve(bundleDir);
  manifest = verifyDatasetBundle(root);
  known = corpusTasks(root, manifest);
  tasks ??= known.map((task) => task.taskId).filter((taskId) => !excluded.has(taskId));
}
if (bundleDir && selection !== undefined) {
  const wanted = selection.split(",").filter(Boolean);
  const byId = new Map(
    known.flatMap((task) => [task.taskId, ...task.aliases].map((id) => [id, task])),
  );
  const unknown = wanted.filter((id) => !byId.has(id));
  if (unknown.length)
    throw new Error(`tasks not in dataset ${manifest!.datasetId}: ${unknown.join(", ")}`);
  const inputs = listDependencyInputs(path.join(root, manifest!.dependencyInputs.path));
  const selected = selectDependencyInputs(
    inputs,
    wanted.map((id) => byId.get(id)!.dependencyKey),
  );
  dependencyKeys = selected.descriptors.map((descriptor) => descriptor.key).sort();
  dependencyKeyCount = inputs.descriptors.length;
  if (dependencyKeys.length < dependencyKeyCount) dependencySubsetSha256 = selected.imageSha256;
}

process.stdout.write(
  JSON.stringify({
    name: profile.name,
    experimentId: identity.experimentId,
    configSha256: identity.configSha256,
    datasetId: profile.dataset.id,
    bundleSha256: profile.dataset.bundleSha256,
    provider: profile.treatment.provider,
    model: profile.treatment.model,
    taskSubset: subset !== undefined,
    tasks,
    dependencyKeys,
    dependencyKeyCount,
    dependencySubsetSha256,
  }) + "\n",
);
