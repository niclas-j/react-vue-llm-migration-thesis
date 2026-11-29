#!/usr/bin/env node
/**
 * Schichtenmodell des Versuchsaufbaus: Laufzeitbasis → Dependency-Archiv → Datensatz-Bundle →
 * Harness → Experiment-Config. Der Harness liegt ueber dem Datensatz, damit ein Harness-Wechsel nur
 * seine eigenen Schichten neu baut und Archiv wie Bundle per Digest geteilt bleiben.
 *
 * Alles, was einen Lauf bestimmt, liegt im Image (keine Mounts, kein `--env-file`). Der teure Teil
 * (Dependency-Archiv, 224 MB Datensatz-Bundle) haengt allein am eingefrorenen Datensatz und wird von
 * allen Experimenten desselben Datensatzes geteilt; die Experiment-Config kommt als hauchduenne
 * Schicht darueber und kostet Sekunden.
 *
 * Dieses Modul laeuft ausschliesslich auf dem Host und darf deshalb `commands/` verwenden.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXPERIMENT_REPLAY_FILE,
  RESCORE_RECORDING_FILE,
  flag,
  harnessTempBase,
  hasFlag,
  inventoryFiles,
  loadReplayBundleFor,
  positional,
  replayBundlePath,
  replayBundleRoot,
  requiredFlag,
  resumeRunKey,
  stableJsonSha256,
  writeJsonAtomic,
  RE_EXEC_SUITE_MODES,
  type ReExecSuiteMode,
} from "../../experiment-core/src/index.js";
import {
  verifyDatasetBundle,
  type DatasetBundleManifest,
} from "../../experiment-core/src/dataset-bundle.js";
import {
  experimentIdentity,
  loadExperimentConfigFile,
  type ExperimentConfigProfile,
} from "../../experiment-core/src/experiment-config.js";
import { researchDataRoot } from "../../experiment-core/src/data-paths.js";
import { resolveGitProvenance } from "../../experiment-core/src/provenance.js";
import { RELEVANT_PREFIXES } from "../../version-harness/src/provenance.js";
import { runCli, spawnInherit } from "./child-process.js";
import {
  CONCURRENCY_OVERRIDE_ENV,
  DATASET_BUNDLE_SHA256_LABEL,
  DATASET_MOUNT,
  EXPERIMENT_MOUNT,
  GOLD_CHECK_COMMAND,
  OG_CACHE_MOUNT,
  RESULTS_MOUNT,
  REEXEC_MOUNT,
  RE_EXEC_COMMAND,
  RUN_EXPERIMENT_COMMAND,
  WORK_MOUNT,
  baseImageTag,
  datasetBaseImageTag,
  datasetImageTag,
  depsImageTag,
  experimentImageTag,
  resolveConcurrencyOverride,
} from "./container-contract.js";
import { linkDirectory } from "./copy-tree.js";
import {
  type DependencyInputs,
  listDependencyInputs,
  selectDependencyInputs,
} from "./prepare-dependencies.js";
import { applyGoldCheckMerge, readGoldCheckResults } from "./gold-check.js";
import { RE_EXEC_IMAGE_ID_ENV, RE_EXEC_OVERLAY_SHA256_ENV } from "./re-exec-reuse.js";
import { versionWorkspaceLayerId } from "./task-compilers.js";
import {
  PACKAGE_ROOT,
  REPO_ROOT,
  buildBaseImage,
  buildHarnessLayer,
  ensureDepsImage,
  ensureRuntimeImage,
  freshRoot,
  imageExists,
  imageId,
  imageSizeBytes,
  run,
  sandboxDockerArgs,
  verifyPrewarmedStores,
} from "./image-build.js";

/**
 * Provider-Variablen, die `experiment:run` in den Container reicht. Whitelist statt Durchreichen
 * der ganzen Umgebung: ein Messlauf soll an genau den dokumentierten Variablen haengen.
 */
export const PROVIDER_ENV_PREFIXES = [
  "ANTHROPIC_",
  "DEEPSEEK_",
  "OPENCODE_GO_",
  "OPENROUTER_",
  "OPENAI_",
  "VLLM_MANAGER_",
  "VLLM_LEASE_",
  "ZAI_",
] as const;

export interface DatasetDepsContext {
  inputsRoot: string;
  bundleRoot: string;
  /** Datensatz-Hash über die kanonischen Deskriptoren; identisch mit dem Bundle-Manifest. */
  sha256: string;
  /** Tag-Hash des Deps-Images; enthält zusätzlich die Rezeptversion des Prepare-Schritts. */
  imageSha256: string;
  keys: string[];
  runtimeVersions: string[];
  /** True when only a strict subset of the dataset's dependency sets is staged. */
  subset: boolean;
}

/** `KEY=WERT` der durchgereichten Provider-Variablen; `sandboxDockerArgs` setzt `--env=` davor. */
export function providerEnvEntries(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env)
    .filter((key) => PROVIDER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)))
    .filter((key) => typeof env[key] === "string" && env[key] !== "")
    .sort()
    .map((key) => `${key}=${env[key]}`);
}

// ── Host-Seite ────────────────────────────────────────────────────────────────

function capture(command: string, args: string[], options: { cwd?: string } = {}): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? "");
    throw new Error(`${command} endete mit ${result.status ?? result.signal ?? "unbekannt"}`);
  }
  return result.stdout;
}

/** Letztes JSON-Objekt der Ausgabe: die CLIs schreiben davor Fortschrittszeilen. */
function lastJsonObject(stdout: string): Record<string, unknown> {
  const start = stdout.lastIndexOf("\n{");
  const candidate = start >= 0 ? stdout.slice(start + 1) : stdout.slice(stdout.indexOf("{"));
  return JSON.parse(candidate) as Record<string, unknown>;
}

function assertClean(gitSha: string): void {
  const provenance = resolveGitProvenance(REPO_ROOT, RELEVANT_PREFIXES);
  if (!provenance.dirty) return;
  if (hasFlag("allow-dirty")) {
    process.stderr.write(`[warnung] Quellbaum ist dirty, --allow-dirty gesetzt: ${gitSha}\n`);
    return;
  }
  throw new Error(
    `Quellbaum ist dirty, ein Messimage waere nicht reproduzierbar: ${provenance.dirtyFiles.join(", ")}`,
  );
}

/** Tag der Laufzeitbasis ohne Docker; dieselbe Rechnung wie scripts/ensure-runtime-image.sh. */
function runtimeImageTagFromRecipe(): string {
  const recipe = fs.readFileSync(path.join(PACKAGE_ROOT, "Dockerfile.runtime"));
  return `masterarbeit-runtime:${createHash("sha256").update(recipe).digest("hex").slice(0, 12)}`;
}

function imageLabel(image: string, label: string): string {
  return capture("docker", [
    "image",
    "inspect",
    "--format",
    `{{index .Config.Labels ${JSON.stringify(label)}}}`,
    image,
  ]).trim();
}

/**
 * Ersatz für `verifyRunImageStores` in der Datensatz-Schicht: ohne Experiment-Config gibt es
 * keinen Plan zu validieren, also wird geprüft, dass das Bundle im Image lesbar ist, sein
 * `datasetBundleSha256` zum Label passt und das Dependency-Archiv angekommen ist.
 */
async function verifyDatasetImage(image: string, expectedSha256: string): Promise<void> {
  const probe = capture("docker", [
    "run",
    "--rm",
    "--read-only",
    "--network=none",
    "--entrypoint=/usr/local/bin/node",
    image,
    "-e",
    'const fs=require("node:fs");' +
      'const m=JSON.parse(fs.readFileSync("/dataset/manifest.json","utf8"));' +
      "const a=fs.statSync(process.env.MIGRATION_PREWARMED_ARCHIVE);" +
      "process.stdout.write(JSON.stringify({" +
      "schemaVersion:m.schemaVersion,datasetId:m.datasetId," +
      "datasetBundleSha256:m.datasetBundleSha256,files:m.files.length,archiveBytes:a.size}));",
  ]);
  const manifest = JSON.parse(probe) as Record<string, unknown>;
  if (manifest.datasetBundleSha256 !== expectedSha256) {
    throw new Error(
      `Bundle-Hash im Image weicht ab: ${String(manifest.datasetBundleSha256)} != ${expectedSha256}`,
    );
  }
  const label = imageLabel(image, DATASET_BUNDLE_SHA256_LABEL);
  if (label !== expectedSha256) {
    throw new Error(`Label ${DATASET_BUNDLE_SHA256_LABEL} weicht ab: ${label}`);
  }
  if (!Number(manifest.archiveBytes)) throw new Error("Dependency-Archiv im Image ist leer");
  await verifyPrewarmedStores(image, { archive: false, runtimeVersions: [] });
}

/**
 * Baut den Kontext für `Dockerfile.deps` aus einem Datensatz-Bundle. Anders als beim Suite-Weg
 * liegt der Workspace-Layer im Bundle nicht schon unter `workspaceLayerPath` — dieser Pfad ist
 * eine Vorwärtsreferenz auf das erst beim Planbau entstehende Run-Bundle. Hier wird er aus
 * `workspaces/<slug>/after` unter genau diesem Namen materialisiert.
 */
export function stageDepsContext(
  bundlePath: string,
  manifest: DatasetBundleManifest,
  contextRoot: string,
  dependencyKeys?: readonly string[],
): DatasetDepsContext {
  const inputsRoot = path.join(contextRoot, "dependency-inputs");
  const bundleRoot = path.join(contextRoot, "dependency-bundle");
  const sourceInputs = path.join(bundlePath, manifest.dependencyInputs.path);
  fs.mkdirSync(contextRoot, { recursive: true });
  fs.mkdirSync(bundleRoot, { recursive: true });
  let subset: DependencyInputs | null = null;
  if (dependencyKeys) {
    const full = listDependencyInputs(sourceInputs);
    if (full.sha256 !== manifest.dependencyInputs.evidenceSha256) {
      throw new Error(
        `Evidenz-Hash der dependency-inputs weicht ab: ${full.sha256} != ${manifest.dependencyInputs.evidenceSha256}`,
      );
    }
    const selected = selectDependencyInputs(full, dependencyKeys);
    if (selected.descriptors.length < full.descriptors.length) subset = selected;
  }
  if (subset) {
    fs.mkdirSync(inputsRoot);
    for (const { key } of subset.descriptors) {
      linkDirectory(path.join(sourceInputs, key), path.join(inputsRoot, key));
    }
  } else {
    linkDirectory(sourceInputs, inputsRoot);
  }
  const neededLayers = subset
    ? new Set(
        subset.descriptors.flatMap((descriptor) =>
          descriptor.schemaVersion === "migration-dependency-input-v3"
            ? [descriptor.workspaceLayerPath]
            : [],
        ),
      )
    : null;
  const staged = new Set<string>();
  for (const workspace of manifest.workspaces) {
    const layerPath = `workspaces/${versionWorkspaceLayerId(workspace.repo, workspace.afterSha)}/tree`;
    const target = path.join(bundleRoot, layerPath);
    if (staged.has(layerPath) || (neededLayers && !neededLayers.has(layerPath))) continue;
    staged.add(layerPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    linkDirectory(path.join(bundlePath, workspace.afterPath), target);
  }
  const inputs = listDependencyInputs(inputsRoot);
  const runtimeVersions = new Set<string>();
  for (const descriptor of inputs.descriptors) {
    for (const version of descriptor.runtimeVersions) runtimeVersions.add(version);
    if (descriptor.schemaVersion !== "migration-dependency-input-v3") continue;
    if (!staged.has(descriptor.workspaceLayerPath)) {
      throw new Error(
        `Workspace-Layer fehlt im Bundle: ${descriptor.key} erwartet ${descriptor.workspaceLayerPath}`,
      );
    }
  }
  const expectedSha256 = subset ? subset.sha256 : manifest.dependencyInputs.evidenceSha256;
  if (inputs.sha256 !== expectedSha256) {
    throw new Error(
      `Evidenz-Hash der dependency-inputs weicht ab: ${inputs.sha256} != ${expectedSha256}`,
    );
  }
  return {
    inputsRoot,
    bundleRoot,
    sha256: inputs.sha256,
    imageSha256: inputs.imageSha256,
    keys: inputs.descriptors.map((descriptor) => descriptor.key).sort(),
    runtimeVersions: [...runtimeVersions].sort((left, right) => Number(left) - Number(right)),
    subset: subset !== null,
  };
}

/** `--dependency-keys=a,b`: absent = every dependency set of the dataset. */
export function parseDependencyKeysFlag(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const keys = [...new Set(value.split(",").map((key) => key.trim()))].filter(Boolean).sort();
  if (!keys.length) throw new Error("--dependency-keys expects at least one key");
  return keys;
}

async function packageDataset(): Promise<void> {
  const dryRun = hasFlag("dry-run");
  const datasetId = flag("dataset");
  const requestedBundle = flag("bundle");
  if (!datasetId && !requestedBundle) {
    throw new Error("--dataset=<id> oder --bundle=<verzeichnis> ist Pflicht");
  }
  const dependencyKeys = parseDependencyKeysFlag(flag("dependency-keys"));
  const gitSha = resolveGitProvenance(REPO_ROOT, RELEVANT_PREFIXES).sha;
  assertClean(gitSha);
  const root = freshRoot(flag("root"));

  const bundlePath = requestedBundle
    ? path.resolve(requestedBundle)
    : path.join(root, "dataset-bundle");
  if (!requestedBundle) {
    process.stdout.write(`Datensatz-Bundle wird erzeugt: ${bundlePath}\n`);
    // `ma dataset bundle` bleibt die einzige Quelle der Wahrheit fuer die Datenwurzeln; die
    // CLI laeuft unter bun und ist von diesem node/tsx-Paket nicht importierbar.
    await run("bun", [
      path.join(REPO_ROOT, "pipelines", "commands", "ma.ts"),
      "dataset",
      "bundle",
      `--dataset=${datasetId}`,
      `--out=${bundlePath}`,
      "--json",
    ]);
  }
  const manifest = verifyDatasetBundle(bundlePath);
  if (datasetId && manifest.datasetId !== datasetId) {
    throw new Error(`Bundle gehoert zu ${manifest.datasetId}, nicht zu ${datasetId}`);
  }

  const depsContext = path.join(root, "deps-context");
  const union = stageDepsContext(bundlePath, manifest, depsContext, dependencyKeys);
  const baseImage = flag("base-image") ?? baseImageTag(gitSha);
  const depsImage = flag("deps-image") ?? depsImageTag(union.imageSha256);
  const datasetImage =
    flag("image") ??
    datasetImageTag(
      manifest.datasetBundleSha256,
      gitSha,
      union.subset ? union.imageSha256 : undefined,
    );
  let datasetImageSizeBytes: number | null = null;
  let layers: Record<string, unknown> | null = null;

  if (dryRun) {
    process.stdout.write(
      `Dry-Run: Laufzeitbasis ${runtimeImageTagFromRecipe()}, Deps-Image ${depsImage}, ` +
        `Datensatz-Image ${datasetImage} (Harness oben), ` +
        `${union.keys.length} dependency set(s)${union.subset ? " (task subset)" : ""}\n`,
    );
  } else {
    const runtimeImage = ensureRuntimeImage();
    const depsReused = await ensureDepsImage({
      baseImage: async () => {
        // Das Werkzeugimage braucht nur der Deps-Build; mit --skip-base-build genuegt ein vorhandenes.
        if (!(hasFlag("skip-base-build") && imageExists(baseImage)))
          await buildBaseImage(baseImage);
        return baseImage;
      },
      depsImage,
      contextRoot: depsContext,
      dependencyKeyCount: union.keys.length,
      skipBuild: hasFlag("skip-image-build"),
    });
    const datasetBaseImage = datasetBaseImageTag(
      manifest.datasetBundleSha256,
      imageId(depsImage),
      imageId(runtimeImage),
    );
    const baseReused = imageExists(datasetBaseImage);
    if (baseReused) {
      process.stdout.write(`Datensatz-Unterbau wird wiederverwendet: ${datasetBaseImage}\n`);
    } else {
      const baseStarted = Date.now();
      process.stdout.write(`Datensatz-Unterbau wird gebaut: ${datasetBaseImage}\n`);
      await run("docker", [
        "build",
        "--file",
        path.join(PACKAGE_ROOT, "Dockerfile.dataset"),
        "--build-arg",
        `RUNTIME_IMAGE=${runtimeImage}`,
        "--build-arg",
        `DEPS_IMAGE=${depsImage}`,
        "--build-arg",
        `DATASET_BUNDLE_SHA256=${manifest.datasetBundleSha256}`,
        "--tag",
        datasetBaseImage,
        bundlePath,
      ]);
      process.stdout.write(
        `Datensatz-Unterbau gebaut (${((Date.now() - baseStarted) / 1_000).toFixed(1)}s)\n`,
      );
    }
    const started = Date.now();
    await buildHarnessLayer(datasetImage, datasetBaseImage);
    datasetImageSizeBytes = imageSizeBytes(datasetImage);
    const harnessBytes = datasetImageSizeBytes - imageSizeBytes(datasetBaseImage);
    const harnessSeconds = (Date.now() - started) / 1_000;
    process.stdout.write(
      (depsReused && baseReused ? "Nur Harness-Schicht neu gebaut: " : "Harness-Schicht gebaut: ") +
        `${datasetImage} (${harnessSeconds.toFixed(1)}s, Harness ${(harnessBytes / 1_000 ** 2).toFixed(0)} MB, ` +
        `gesamt ${(datasetImageSizeBytes / 1_000 ** 3).toFixed(2)} GB)\n`,
    );
    await verifyDatasetImage(datasetImage, manifest.datasetBundleSha256);
    layers = {
      runtimeImage,
      datasetBaseImage,
      depsReused,
      datasetBaseReused: baseReused,
      harnessLayerSeconds: Number(harnessSeconds.toFixed(1)),
      harnessLayerBytes: harnessBytes,
    };
  }

  writeJsonAtomic(path.join(root, "dataset-package.json"), {
    schemaVersion: "dataset-package-v1",
    preparedAt: new Date().toISOString(),
    harnessGitSha: gitSha,
    datasetId: manifest.datasetId,
    strand: manifest.strand,
    taskCount: manifest.corpus.taskCount,
    datasetBundleSha256: manifest.datasetBundleSha256,
    bundlePath,
    baseImage,
    depsImage,
    datasetImage,
    dryRun,
    imageSizeBytes: datasetImageSizeBytes,
    layers,
    dependencies: {
      evidenceSha256: union.sha256,
      subset: union.subset,
      keys: union.keys,
      runtimeVersions: union.runtimeVersions,
    },
  });
  process.stdout.write(`Datensatz-Paket vorbereitet: ${root}\n`);
}

export interface ExperimentConfigPaths {
  configPath: string;
  configDir: string;
  promptPath: string;
  name: string;
  configSha256: string;
  experimentId: string;
  /** Set when `execution.replay` names a bundle; it enters the experiment image as `replay.json`. */
  replayBundlePath?: string;
}

/**
 * Resolves the bundle of `execution.replay` by its content hash and checks what the host can see:
 * the bytes, the source experiment, the budgets and, with a task subset, the coverage of every
 * planned run. An experiment must not start with a bundle that cannot continue it.
 */
export function resolveReplayBundle(
  profile: ExperimentConfigProfile,
  root = replayBundleRoot(),
): string | undefined {
  const reference = profile.execution.replay;
  if (!reference) return undefined;
  const file = replayBundlePath(reference.bundleSha256, root);
  if (!fs.existsSync(file)) {
    throw new Error(
      `execution.replay names bundle ${reference.bundleSha256}, but ${file} does not exist`,
    );
  }
  const { runs } = loadReplayBundleFor(file, reference);
  const issues: string[] = [];
  for (const [key, run] of runs) {
    if (profile.tuning.budgetN <= run.calls) {
      issues.push(
        `${key}: tuning.budgetN=${profile.tuning.budgetN} is not larger than the ${run.calls} recorded call(s)`,
      );
    }
    if (profile.tuning.budgetM <= run.usedM) {
      issues.push(
        `${key}: tuning.budgetM=${profile.tuning.budgetM} is not larger than the ${run.usedM} recorded test run(s)`,
      );
    }
  }
  for (const taskId of profile.execution.taskSubset ?? []) {
    for (let replicate = 1; replicate <= profile.execution.repetitions; replicate += 1) {
      const key = resumeRunKey(taskId, replicate);
      if (!runs.has(key)) issues.push(`${key}: no recorded run in the replay bundle`);
    }
  }
  if (issues.length) {
    throw new Error(`replay bundle ${file} cannot continue the experiment:\n${issues.join("\n")}`);
  }
  return file;
}

export function loadExperimentPaths(requested: string): ExperimentConfigPaths {
  const configPath = path.resolve(process.cwd(), requested);
  const profile = loadExperimentConfigFile(configPath);
  const identity = experimentIdentity(profile);
  const replayBundle = resolveReplayBundle(profile);
  return {
    ...(replayBundle ? { replayBundlePath: replayBundle } : {}),
    configPath,
    configDir: path.dirname(configPath),
    promptPath: path.resolve(path.dirname(configPath), profile.prompt.path),
    name: profile.name,
    configSha256: identity.configSha256,
    experimentId: identity.experimentId,
  };
}

export function validateInDatasetImage(
  datasetImage: string,
  configDir: string,
  allowDirty: boolean,
): Record<string, unknown> {
  const stdout = capture("docker", [
    ...sandboxDockerArgs({
      work: { tmpfsSize: "4096m" },
      volumes: [`${configDir}:/experiment:ro`],
    }),
    datasetImage,
    "validate-experiment",
    `--experiment=${EXPERIMENT_MOUNT}`,
    `--dataset=${DATASET_MOUNT}`,
    `--work=${WORK_MOUNT}`,
    // Nur fuer lokale Proben: ein Messimage muss aus einem sauberen Baum stammen.
    ...(allowDirty ? ["--allow-dirty"] : []),
  ]);
  return lastJsonObject(stdout);
}

/**
 * Baut die Experiment-Schicht lokal, damit `/experiment` eine Image-Schicht ist und nicht als
 * read-only Volume neben `/results` und `/work` haengt.
 */
export async function buildExperimentImageLocally(options: {
  datasetImage: string;
  experiment: ExperimentConfigPaths;
  root: string;
  dryRun: boolean;
  resumePlanPath?: string;
  /** Recording of a rescoring replay; enters the image as `replay-recording.json`. */
  rescoreRecordingPath?: string;
}): Promise<{ experimentImage: string; context: string; buildArgs: string[] }> {
  const { datasetImage, experiment, root, dryRun, resumePlanPath, rescoreRecordingPath } = options;
  // Der Suffix ist nicht Teil der Identität; er hält das Fortsetzungs-Image vom Vollauf getrennt.
  const experimentImage =
    experimentImageTag(experiment.name, experiment.configSha256) +
    (resumePlanPath ? "-resume" : "") +
    (rescoreRecordingPath ? "-replay" : "");
  const context = path.join(root, "experiment-context");
  fs.mkdirSync(path.join(context, "experiment"), { recursive: true });
  fs.copyFileSync(
    path.join(PACKAGE_ROOT, "Dockerfile.experiment"),
    path.join(context, "Dockerfile"),
  );
  fs.copyFileSync(experiment.configPath, path.join(context, "experiment", "experiment.json"));
  fs.copyFileSync(
    experiment.promptPath,
    path.join(context, "experiment", path.basename(experiment.promptPath)),
  );
  if (resumePlanPath) {
    fs.copyFileSync(path.resolve(resumePlanPath), path.join(context, "experiment", "resume.json"));
  }
  if (experiment.replayBundlePath) {
    fs.copyFileSync(
      experiment.replayBundlePath,
      path.join(context, "experiment", EXPERIMENT_REPLAY_FILE),
    );
  }
  if (rescoreRecordingPath) {
    fs.copyFileSync(
      path.resolve(rescoreRecordingPath),
      path.join(context, "experiment", RESCORE_RECORDING_FILE),
    );
  }
  const buildArgs = [
    "build",
    "--file",
    path.join(context, "Dockerfile"),
    "--build-arg",
    `DATASET_IMAGE=${datasetImage}`,
    "--build-arg",
    `EXPERIMENT_CONFIG_SHA256=${experiment.configSha256}`,
    "--tag",
    experimentImage,
    context,
  ];
  if (dryRun) {
    process.stdout.write(`Dry-Run: docker ${buildArgs.join(" ")}\n`);
  } else {
    await run("docker", buildArgs);
    process.stdout.write(`Experiment-Image gebaut: ${experimentImage}\n`);
  }
  return { experimentImage, context, buildArgs };
}

/**
 * Argumente des lokalen Laufs. Ohne `--allow-dirty` bleibt das Kommando leer, damit das `CMD` des
 * Experiment-Images greift; ein einziges Argument wuerde das ganze `CMD` ersetzen.
 */
export function localRunDockerArgs(options: {
  experimentImage: string;
  results: string;
  work: string;
  env: string[];
  allowDirty: boolean;
  detach?: { name: string };
}): string[] {
  return [
    ...sandboxDockerArgs({
      work: { volume: options.work },
      volumes: [`${options.results}:${RESULTS_MOUNT}:rw`],
      env: options.env,
      ...(options.detach ? { detach: options.detach } : {}),
      // Ein zaehlender Lauf laeuft Stunden; das voreingestellte 128-MiB-/tmp der kurzen
      // Proben ist dafuer knapp (tmpfs belegt nur, was tatsaechlich geschrieben wird).
      tmpSize: "2048m",
    }),
    options.experimentImage,
    // Nur fuer lokale Proben: ein Messlauf muss aus einem sauberen Baum stammen.
    ...(options.allowDirty ? [...RUN_EXPERIMENT_COMMAND, "--allow-dirty"] : []),
  ];
}

/** `verify-result` im Datensatz-Image gegen ein finalisiertes Ergebnisverzeichnis. */
export async function verifyResultInImage(datasetImage: string, results: string): Promise<void> {
  await run("docker", [
    // tsx legt seinen IPC-Socket unter /tmp an; ohne beschreibbares /tmp startet der Entrypoint
    // im --read-only-Container nicht.
    ...sandboxDockerArgs({
      work: { tmpfsSize: "64m" },
      volumes: [`${results}:${RESULTS_MOUNT}:ro`],
      network: "none",
      tmpSize: "64m",
    }),
    datasetImage,
    "verify-result",
    `--result=${RESULTS_MOUNT}`,
  ]);
}

async function runExperiment(): Promise<void> {
  const datasetImage = flag("dataset-image");
  if (!datasetImage) throw new Error("--dataset-image=<tag> ist Pflicht");
  const experiment = loadExperimentPaths(requiredFlag("config"));
  const results = path.resolve(requiredFlag("results"));
  fs.mkdirSync(results, { recursive: true });
  const work = path.resolve(
    flag("work") ?? fs.mkdtempSync(path.join(harnessTempBase(), "masterarbeit-experiment-work-")),
  );
  fs.mkdirSync(work, { recursive: true });

  const allowDirty = hasFlag("allow-dirty");
  const rescoreRecordingPath = flag("replay-recording");
  if (rescoreRecordingPath && !fs.existsSync(rescoreRecordingPath)) {
    throw new Error(`--replay-recording: ${rescoreRecordingPath} does not exist`);
  }
  const validation = validateInDatasetImage(datasetImage, experiment.configDir, allowDirty);
  process.stdout.write(
    `validate-experiment im Container: ${String(validation.experimentId)}, ` +
      `${String(validation.taskCount)} Tasks\n`,
  );
  const { experimentImage } = await buildExperimentImageLocally({
    datasetImage,
    experiment,
    root: work,
    dryRun: false,
    resumePlanPath: flag("resume"),
    rescoreRecordingPath,
  });

  const concurrency = flag("concurrency");
  const override =
    concurrency === undefined ? undefined : resolveConcurrencyOverride({}, concurrency);
  // A rescoring replay answers every call from the recording; no provider variable enters it.
  const env = [
    ...(rescoreRecordingPath ? [] : providerEnvEntries(process.env)),
    ...(override ? [`${CONCURRENCY_OVERRIDE_ENV}=${override.value}`] : []),
  ];
  process.stdout.write(
    `Lokaler Lauf ${experiment.experimentId} auf ${experimentImage}: ` +
      `${env.length} Variablen durchgereicht` +
      (override ? `, concurrency zur Laufzeit ${override.value}` : "") +
      "\n",
  );
  const { code, signal } = await spawnInherit(
    "docker",
    localRunDockerArgs({ experimentImage, results, work, env, allowDirty }),
    { cwd: REPO_ROOT, env: process.env },
  );
  process.stdout.write(`Lauf beendet mit ${code ?? signal ?? "unbekannt"}\n`);
  if (code === 0) {
    await verifyResultInImage(datasetImage, results);
  } else {
    process.stderr.write(
      "[hinweis] Lauf nicht erfolgreich, verify-result uebersprungen: ein _FAILED-Bundle traegt kein Result-Manifest\n",
    );
  }
  process.exitCode = code ?? 1;
}

/** Quellverzeichnisse, die `--source-overlay` read-only ueber den Image-Stand legt. */
export const RE_EXEC_OVERLAY_PACKAGES = [
  "experiment-container",
  "version-harness",
  "experiment-core",
] as const;

/**
 * Docker-Argumente der Aktion `re-exec`. Der Lauf ruft kein Modell, braucht also weder Netz noch
 * Provider-Variablen; `--source-overlay` schiebt den Arbeitsbaum-Harness ueber den Image-Stand,
 * damit neuer Harness-Code ohne Image-Rebuild messbar wird.
 */
export function reExecDockerArgs(options: {
  datasetImage: string;
  input: string;
  results: string;
  work: string;
  concurrency?: number;
  keepWork?: boolean;
  reference?: boolean;
  coverage?: boolean;
  allowDatasetMismatch?: boolean;
  suiteTimeoutMs?: number;
  maxHeapMb?: number;
  resume?: boolean;
  suites?: ReExecSuiteMode;
  ogCache?: string;
  /** Image-Id für Jobschlüssel und `og`-Cache: der Git-SHA nennt unter Overlay nicht das Image. */
  imageId?: string;
  sourceOverlay?: { repoRoot: string; gitSha: string; sha256?: string };
}): string[] {
  const overlay = options.sourceOverlay;
  return [
    ...sandboxDockerArgs({
      work: { volume: options.work },
      volumes: [
        `${options.input}:${REEXEC_MOUNT}:ro`,
        `${options.results}:${RESULTS_MOUNT}:rw`,
        ...(options.ogCache ? [`${options.ogCache}:${OG_CACHE_MOUNT}:rw`] : []),
        ...(overlay
          ? RE_EXEC_OVERLAY_PACKAGES.map(
              (pkg) =>
                `${path.join(overlay.repoRoot, "pipelines", pkg, "src")}:/app/pipelines/${pkg}/src:ro`,
            )
          : []),
      ],
      network: "none",
      env: [
        ...(overlay ? ["HARNESS_SOURCE_DIRTY=true", `HARNESS_GIT_SHA=${overlay.gitSha}`] : []),
        ...(overlay?.sha256 ? [`${RE_EXEC_OVERLAY_SHA256_ENV}=${overlay.sha256}`] : []),
        ...(options.imageId ? [`${RE_EXEC_IMAGE_ID_ENV}=${options.imageId}`] : []),
      ],
      // Ein Re-Exec-Lauf faehrt dieselben Testsuiten wie ein Messlauf; 128 MiB /tmp sind knapp.
      tmpSize: "2048m",
      // Der Host schreibt Speicherabbilder als `core.<pid>` ins Arbeitsverzeichnis des Prozesses,
      // also in den Arbeitsbaum unter /work; ein abgestuerzter Testrunner kostete mehrere GB.
      ulimits: ["core=0"],
    }),
    options.datasetImage,
    ...RE_EXEC_COMMAND,
    ...(options.concurrency ? [`--concurrency=${options.concurrency}`] : []),
    ...(options.keepWork ? ["--keep-work"] : []),
    ...(options.reference ? ["--reference"] : []),
    ...(options.coverage ? ["--coverage"] : []),
    ...(options.allowDatasetMismatch ? ["--allow-dataset-mismatch"] : []),
    ...(options.suiteTimeoutMs ? [`--suite-timeout-ms=${options.suiteTimeoutMs}`] : []),
    ...(options.maxHeapMb ? [`--max-heap-mb=${options.maxHeapMb}`] : []),
    ...(options.resume ? ["--resume"] : []),
    ...(options.suites ? [`--suites=${options.suites}`] : []),
    ...(options.ogCache ? [`--og-cache=${OG_CACHE_MOUNT}`] : []),
  ];
}

/** Derselbe Commit mit geändertem Arbeitsbaum zählt als anderer Harness-Stand. */
export function sourceOverlaySha256(repoRoot: string): string {
  return stableJsonSha256(
    RE_EXEC_OVERLAY_PACKAGES.map((pkg) => ({
      pkg,
      files: inventoryFiles(path.join(repoRoot, "pipelines", pkg, "src")).map((file) => ({
        path: file.path,
        sha256: file.sha256,
      })),
    })),
  );
}

/**
 * Das Overlay gilt unabhaengig vom Arbeitsbaum als dirty: `harness/shared` und die Abhaengigkeiten
 * stammen weiter aus dem Image, der gemessene Stand ist also nie genau ein Commit.
 */
export function sourceOverlayNotice(gitSha: string, dirtyFiles: readonly string[]): string {
  const worktree = dirtyFiles.length
    ? `Arbeitsbaum mit ${dirtyFiles.length} geaenderten Datei(en)`
    : "Arbeitsbaum sauber";
  return (
    `Quell-Overlay aktiv: Harness aus dem Arbeitsbaum (${gitSha.slice(0, 12)}, ${worktree}); ` +
    "der Lauf wird als dirty gefuehrt, weil der Stand vom Image abweicht\n"
  );
}

async function reExec(): Promise<void> {
  const datasetImage = flag("dataset-image");
  if (!datasetImage) throw new Error("--dataset-image=<tag> ist Pflicht");
  const input = path.resolve(requiredFlag("input"));
  if (!fs.existsSync(path.join(input, "re-exec-input.json"))) {
    throw new Error(`Eingabeverzeichnis ohne re-exec-input.json: ${input}`);
  }
  const results = path.resolve(requiredFlag("results"));
  fs.mkdirSync(results, { recursive: true });
  const work = path.resolve(
    flag("work") ?? fs.mkdtempSync(path.join(harnessTempBase(), "masterarbeit-re-exec-work-")),
  );
  fs.mkdirSync(work, { recursive: true });
  const concurrency = flag("concurrency");
  const suiteTimeoutMs = flag("suite-timeout-ms");
  const maxHeapMb = flag("max-heap-mb");
  const resume = hasFlag("resume");
  const suites = flag("suites");
  if (suites && !(RE_EXEC_SUITE_MODES as readonly string[]).includes(suites)) {
    throw new Error(`--suites must be one of ${RE_EXEC_SUITE_MODES.join(", ")}: ${suites}`);
  }
  if (suites === "lazy" && hasFlag("coverage")) {
    throw new Error("--suites=lazy cannot be combined with --coverage: coverage needs every suite");
  }
  const ogCache = flag("og-cache");
  if (ogCache) fs.mkdirSync(path.resolve(ogCache), { recursive: true });
  const reuse = resume || Boolean(ogCache);
  const sourceOverlay = hasFlag("source-overlay")
    ? {
        repoRoot: REPO_ROOT,
        gitSha: capture("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT }).trim(),
        ...(reuse ? { sha256: sourceOverlaySha256(REPO_ROOT) } : {}),
      }
    : undefined;
  if (sourceOverlay) {
    process.stdout.write(
      sourceOverlayNotice(
        sourceOverlay.gitSha,
        resolveGitProvenance(
          REPO_ROOT,
          RE_EXEC_OVERLAY_PACKAGES.map((pkg) => `pipelines/${pkg}/src/`),
        ).dirtyFiles,
      ),
    );
  }
  const { code, signal } = await spawnInherit(
    "docker",
    reExecDockerArgs({
      datasetImage,
      input,
      results,
      work,
      ...(concurrency ? { concurrency: Number(concurrency) } : {}),
      keepWork: hasFlag("keep-work"),
      reference: hasFlag("reference"),
      coverage: hasFlag("coverage"),
      allowDatasetMismatch: hasFlag("allow-dataset-mismatch"),
      ...(suiteTimeoutMs ? { suiteTimeoutMs: Number(suiteTimeoutMs) } : {}),
      ...(maxHeapMb ? { maxHeapMb: Number(maxHeapMb) } : {}),
      resume,
      ...(suites ? { suites: suites as ReExecSuiteMode } : {}),
      ...(ogCache ? { ogCache: path.resolve(ogCache) } : {}),
      ...(reuse ? { imageId: imageId(datasetImage) } : {}),
      ...(sourceOverlay ? { sourceOverlay } : {}),
    }),
    { cwd: REPO_ROOT, env: process.env },
  );
  process.stdout.write(`Re-Exec beendet mit ${code ?? signal ?? "unbekannt"}\n`);
  process.exitCode = code ?? 1;
}

/** Docker arguments of the `gold-check` action: no network, no store, results under `results`. */
export function goldCheckDockerArgs(options: {
  datasetImage: string;
  datasetId: string;
  results: string;
  work: string;
  tasks?: readonly string[];
  repeats?: number;
  baseline?: boolean;
  testRunTimeoutMs?: number;
  testRunStallMs?: number;
  concurrency?: number;
  keepWork?: boolean;
  allowErrors?: boolean;
  imageId?: string;
  sourceOverlay?: { repoRoot: string; gitSha: string };
}): string[] {
  const overlay = options.sourceOverlay;
  return [
    ...sandboxDockerArgs({
      work: { volume: options.work },
      volumes: [
        `${options.results}:${RESULTS_MOUNT}:rw`,
        ...(overlay
          ? RE_EXEC_OVERLAY_PACKAGES.map(
              (pkg) =>
                `${path.join(overlay.repoRoot, "pipelines", pkg, "src")}:/app/pipelines/${pkg}/src:ro`,
            )
          : []),
      ],
      network: "none",
      env: [
        ...(overlay ? ["HARNESS_SOURCE_DIRTY=true", `HARNESS_GIT_SHA=${overlay.gitSha}`] : []),
        ...(options.imageId ? [`${RE_EXEC_IMAGE_ID_ENV}=${options.imageId}`] : []),
      ],
      tmpSize: "2048m",
      ulimits: ["core=0"],
    }),
    options.datasetImage,
    ...GOLD_CHECK_COMMAND,
    `--dataset-id=${options.datasetId}`,
    ...(options.tasks?.length ? [`--tasks=${options.tasks.join(",")}`] : []),
    ...(options.repeats ? [`--repeats=${options.repeats}`] : []),
    ...(options.baseline === false ? ["--no-baseline"] : []),
    ...(options.testRunTimeoutMs ? [`--test-run-timeout-ms=${options.testRunTimeoutMs}`] : []),
    ...(options.testRunStallMs ? [`--test-run-stall-ms=${options.testRunStallMs}`] : []),
    ...(options.concurrency ? [`--concurrency=${options.concurrency}`] : []),
    ...(options.keepWork ? ["--keep-work"] : []),
    ...(options.allowErrors ? ["--allow-errors"] : []),
  ];
}

/** Refuses `/tmp`: a quota-limited tmpfs that a gold check of a whole dataset would fill. */
export function assertGoldCheckPath(label: string, dir: string): string {
  const resolved = path.resolve(dir);
  if (resolved === "/tmp" || resolved.startsWith("/tmp/")) {
    throw new Error(`${label} must not lie under /tmp: ${resolved}`);
  }
  return resolved;
}

export function defaultGoldCheckOut(datasetId: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return path.join(researchDataRoot(), "outbox", "datasets", datasetId, "gold-check", stamp);
}

function positiveIntegerFlag(name: string): number | undefined {
  const value = flag(name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!(Number.isInteger(parsed) && parsed > 0)) {
    throw new Error(`--${name} expects a positive integer: ${value}`);
  }
  return parsed;
}

async function goldCheck(): Promise<void> {
  const datasetImage = flag("dataset-image");
  if (!datasetImage) throw new Error("--dataset-image=<tag> is required");
  const datasetId = requiredFlag("dataset");
  const results = assertGoldCheckPath("--out", flag("out") ?? defaultGoldCheckOut(datasetId));
  const work = assertGoldCheckPath(
    "--work",
    flag("work") ?? fs.mkdtempSync(path.join(harnessTempBase(), "masterarbeit-gold-check-work-")),
  );
  fs.mkdirSync(results, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const tasks = flag("tasks");
  const sourceOverlay = hasFlag("source-overlay")
    ? {
        repoRoot: REPO_ROOT,
        gitSha: capture("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT }).trim(),
      }
    : undefined;
  if (sourceOverlay) {
    process.stdout.write(
      sourceOverlayNotice(
        sourceOverlay.gitSha,
        resolveGitProvenance(
          REPO_ROOT,
          RE_EXEC_OVERLAY_PACKAGES.map((pkg) => `pipelines/${pkg}/src/`),
        ).dirtyFiles,
      ),
    );
  }
  const repeats = positiveIntegerFlag("repeats");
  const testRunTimeoutMs = positiveIntegerFlag("test-run-timeout-ms");
  const testRunStallMs = positiveIntegerFlag("test-run-stall-ms");
  const concurrency = positiveIntegerFlag("concurrency");
  const mergeFrom = flag("merge-from");
  if (mergeFrom) {
    // Fail before the container run: the prior result must exist and belong to this dataset.
    const prior = readGoldCheckResults(path.resolve(mergeFrom));
    if (prior.results.datasetId !== datasetId) {
      throw new Error(
        `--merge-from belongs to dataset ${prior.results.datasetId}, not ${datasetId}: ${prior.file}`,
      );
    }
  }
  const { code, signal } = await spawnInherit(
    "docker",
    goldCheckDockerArgs({
      datasetImage,
      datasetId,
      results,
      work,
      ...(tasks ? { tasks: tasks.split(",").filter(Boolean) } : {}),
      ...(repeats ? { repeats } : {}),
      baseline: !hasFlag("no-baseline"),
      ...(testRunTimeoutMs ? { testRunTimeoutMs } : {}),
      ...(testRunStallMs ? { testRunStallMs } : {}),
      ...(concurrency ? { concurrency } : {}),
      keepWork: hasFlag("keep-work"),
      allowErrors: hasFlag("allow-errors"),
      imageId: imageId(datasetImage),
      ...(sourceOverlay ? { sourceOverlay } : {}),
    }),
    { cwd: REPO_ROOT, env: process.env },
  );
  process.stdout.write(
    `Gold check finished with ${code ?? signal ?? "unknown"}; results under ${results}\n`,
  );
  process.exitCode = code ?? 1;
  if (mergeFrom && (code === 0 || code === 2)) {
    process.exitCode = applyGoldCheckMerge(results, path.resolve(mergeFrom), (line) =>
      process.stdout.write(`${line}\n`),
    );
  }
}

async function main(): Promise<void> {
  const action = positional() ?? "package";
  if (action === "package") return packageDataset();
  if (action === "run") return runExperiment();
  if (action === "re-exec") return reExec();
  if (action === "gold-check") return goldCheck();
  throw new Error(`Erlaubte Aktionen: package, run, re-exec, gold-check — nicht ${action}`);
}

// Nur als CLI ausfuehren: die Tests importieren die reinen Funktionen dieses Moduls.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(main);
}
