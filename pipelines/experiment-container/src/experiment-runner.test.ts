import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  EXPERIMENT_RESUME_SCHEMA,
  RESULT_BUNDLE_SCHEMA_V3,
  RUN_BUNDLE_SCHEMA_V3,
  parseResultBundleManifest,
  validateRunBundle,
} from "../../experiment-core/src/index.js";
import { catalogPath, datasetBundle, experimentConfig } from "./experiment-fixtures.js";
import { loadExperimentConfigFile } from "../../experiment-core/src/experiment-config.js";
import {
  experimentPlanSummary,
  experimentSolverSummary,
  prepareExperimentRun,
  runExperimentContainer,
} from "./experiment-runner.js";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  roots.push(root);
  return root;
}

const CLEAN_ENV = {
  HARNESS_GIT_SHA: "0".repeat(40),
  HARNESS_SOURCE_DIRTY: "false",
  MODEL_PARAMETER_CATALOG: catalogPath,
  MIGRATION_PREWARMED_ARCHIVE: undefined,
  MIGRATION_DEPENDENCY_ROOT: undefined,
  VLLM_MANAGER_LEASE: undefined,
};

function fixture(
  name: string,
  overrides: { bundleSha256?: string | null; repetitions?: number } = {},
) {
  const root = temporary(name);
  datasetBundle(path.join(root, "dataset"));
  experimentConfig(path.join(root, "experiment"), overrides);
  return {
    root,
    experimentRoot: path.join(root, "experiment"),
    datasetRoot: path.join(root, "dataset"),
  };
}

function compiledTaskId(bundleRoot: string): string {
  const plan = JSON.parse(
    fs.readFileSync(path.join(bundleRoot, "migration-plan.json"), "utf8"),
  ) as { tasks: Array<{ taskPath: string }> };
  const task = JSON.parse(
    fs.readFileSync(path.join(bundleRoot, plan.tasks[0].taskPath), "utf8"),
  ) as { taskId: string };
  return task.taskId;
}

test("validate-experiment kompiliert, versiegelt und liefert eine Zusammenfassung", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-validate");
  const workRoot = path.join(root, "work");
  const prepared = await prepareExperimentRun({
    experimentRoot,
    datasetRoot,
    workRoot,
    env: CLEAN_ENV,
    now: "2026-08-21T11:00:00.000Z",
    progress: () => {},
  });
  expect(prepared.taskCount).toBe(1);
  expect(prepared.manifest.schemaVersion).toBe(RUN_BUNDLE_SCHEMA_V3);
  expect(prepared.manifest.seedPath).toBe("seed");
  expect(fs.existsSync(path.join(prepared.bundleRoot, "seed"))).toBe(true);
  const checked = validateRunBundle(prepared.bundleRoot);
  expect(checked.contentSha256).toBe(prepared.contentSha256);
  const summary = experimentPlanSummary(prepared);
  expect(summary.datasetBundleSha256).toBe(prepared.datasetBundleSha256);
  expect(summary.experimentId).toBe(prepared.manifest.experimentId);
});

test("dirty gebautes Image ist ohne allowDirty gesperrt", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-dirty");
  await expect(
    prepareExperimentRun({
      experimentRoot,
      datasetRoot,
      workRoot: path.join(root, "work"),
      env: { ...CLEAN_ENV, HARNESS_SOURCE_DIRTY: "true" },
      progress: () => {},
    }),
  ).rejects.toThrow(/dirty/);
});

test("HARNESS_GIT_SHA muss ein 40-stelliger Commit-Hash sein", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-sha");
  await expect(
    prepareExperimentRun({
      experimentRoot,
      datasetRoot,
      workRoot: path.join(root, "work"),
      env: { ...CLEAN_ENV, HARNESS_GIT_SHA: "abc" },
      progress: () => {},
    }),
  ).rejects.toThrow(/HARNESS_GIT_SHA/);
});

test("abweichender dataset.bundleSha256 bricht ab", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-bindung", {
    bundleSha256: "9".repeat(64),
  });
  await expect(
    prepareExperimentRun({
      experimentRoot,
      datasetRoot,
      workRoot: path.join(root, "work"),
      env: CLEAN_ENV,
      progress: () => {},
    }),
  ).rejects.toThrow(/dataset.bundleSha256 passt nicht/);
});

test("zwei Läufe mit verschiedener Uhr ergeben denselben runBundleContentSha256", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-determinismus");
  const erst = await prepareExperimentRun({
    experimentRoot,
    datasetRoot,
    workRoot: path.join(root, "work-1"),
    env: CLEAN_ENV,
    now: "2026-08-21T11:00:00.000Z",
    progress: () => {},
  });
  const zweit = await prepareExperimentRun({
    experimentRoot,
    datasetRoot,
    workRoot: path.join(root, "work-2"),
    env: CLEAN_ENV,
    now: "2026-08-22T23:45:00.000Z",
    progress: () => {},
  });
  expect(zweit.contentSha256).toBe(erst.contentSha256);
  expect(zweit.manifest.createdAt).not.toBe(erst.manifest.createdAt);
  expect(zweit.manifestSha256).not.toBe(erst.manifestSha256);
});

test("gescheiterter Lauf schreibt ein gültiges _FAILED-Result-Bundle v3 mit bundle/", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-lauf");
  const outputRoot = path.join(root, "results");
  const exitCode = await runExperimentContainer({
    experimentRoot,
    datasetRoot,
    outputRoot,
    workRoot: path.join(root, "work"),
    // Ohne Dependency-Root kann der Lauf keine node_modules anhängen: provozierter Fehlschlag.
    env: CLEAN_ENV,
    now: "2026-08-21T11:00:00.000Z",
    progress: () => {},
  });
  expect(exitCode).not.toBe(0);
  expect(fs.existsSync(path.join(outputRoot, "_FAILED"))).toBe(true);
  const manifest = parseResultBundleManifest(
    JSON.parse(fs.readFileSync(path.join(outputRoot, "result-manifest.json"), "utf8")),
  );
  expect(manifest.schemaVersion).toBe(RESULT_BUNDLE_SCHEMA_V3);
  expect(manifest.status).toBe("failed");
  expect(manifest.datasetId).toBe("fixture-bundle-version");
  expect(manifest.imageDigest).toBe(null);
  const paths = manifest.files.map((entry) => entry.path);
  expect(paths).toContain("bundle/run-manifest.json");
  expect(paths).toContain("bundle/migration-plan.json");
  expect(paths.some((entry) => entry.startsWith("bundle/tasks/"))).toBe(true);
  expect(paths.some((entry) => entry.startsWith("bundle/experiment/"))).toBe(true);
  expect(paths.some((entry) => entry.startsWith("bundle/workspaces/"))).toBe(false);
  expect(paths.some((entry) => entry.startsWith("bundle/seed/"))).toBe(false);
});

test("concurrency-Override per Env landet im Result-Manifest, die Identität bleibt", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-override");
  const ohne = await prepareExperimentRun({
    experimentRoot,
    datasetRoot,
    workRoot: path.join(root, "work-ohne"),
    env: CLEAN_ENV,
    now: "2026-10-03T11:00:00.000Z",
    progress: () => {},
  });
  const outputRoot = path.join(root, "results");
  await runExperimentContainer({
    experimentRoot,
    datasetRoot,
    outputRoot,
    workRoot: path.join(root, "work"),
    env: { ...CLEAN_ENV, EXPERIMENT_CONCURRENCY_OVERRIDE: "7" },
    now: "2026-10-03T12:00:00.000Z",
    progress: () => {},
  });
  const manifest = parseResultBundleManifest(
    JSON.parse(fs.readFileSync(path.join(outputRoot, "result-manifest.json"), "utf8")),
  );
  expect(manifest.experimentId).toBe(ohne.manifest.experimentId);
  expect(manifest.runBundleContentSha256).toBe(ohne.contentSha256);
  expect(manifest.experimentConfigSha256).toBe(ohne.experiment.configSha256);
  expect(manifest.execution).toEqual(ohne.manifest.execution);
  expect(manifest.executionOverride).toEqual({
    concurrency: { configured: ohne.manifest.execution.concurrency, effective: 7, source: "env" },
  });
  expect(manifest.files.map((entry) => entry.path)).toContain("execution-override.json");
});

test("ungültiger concurrency-Override bricht vor jeder Vorbereitung ab", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-override-ungueltig");
  const outputRoot = path.join(root, "results");
  await expect(
    runExperimentContainer({
      experimentRoot,
      datasetRoot,
      outputRoot,
      workRoot: path.join(root, "work"),
      env: CLEAN_ENV,
      concurrencyOverride: "0",
      progress: () => {},
    }),
  ).rejects.toThrow(/--concurrency muss eine positive Ganzzahl sein/);
  expect(fs.existsSync(outputRoot)).toBe(false);
});

const RESUME_QUELLE = {
  sourceResultManifestSha256: "a".repeat(64),
  sourceRunBundleContentSha256: "b".repeat(64),
};

/** Kompiliert einmal ohne Auswahl und liefert experimentId, taskId und die Wurzeln zurück. */
async function resumeFixture(name: string) {
  const gefixt = fixture(name, { repetitions: 2 });
  const prepared = await prepareExperimentRun({
    experimentRoot: gefixt.experimentRoot,
    datasetRoot: gefixt.datasetRoot,
    workRoot: path.join(gefixt.root, "work-voll"),
    env: CLEAN_ENV,
    now: "2026-09-11T11:00:00.000Z",
    progress: () => {},
  });
  return {
    ...gefixt,
    experimentId: prepared.manifest.experimentId,
    taskId: compiledTaskId(prepared.bundleRoot),
    resumePath: path.join(gefixt.experimentRoot, "resume.json"),
  };
}

function writeResume(
  file: string,
  sourceExperimentId: string,
  runs: Array<{ taskId: string; replicate: number }>,
): void {
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      schemaVersion: EXPERIMENT_RESUME_SCHEMA,
      sourceExperimentId,
      ...RESUME_QUELLE,
      runs,
    })}\n`,
  );
}

test("resume.json beschränkt Plan und Seed auf die ausgewählten Läufe", async () => {
  const { root, experimentRoot, datasetRoot, experimentId, taskId, resumePath } =
    await resumeFixture("experiment-resume");
  writeResume(resumePath, experimentId, [{ taskId, replicate: 2 }]);

  const prepared = await prepareExperimentRun({
    experimentRoot,
    datasetRoot,
    workRoot: path.join(root, "work-resume"),
    env: CLEAN_ENV,
    now: "2026-09-11T11:00:00.000Z",
    progress: () => {},
  });

  expect(prepared.resume?.runs).toBe(1);
  expect(prepared.resume?.sourceExperimentId).toBe(experimentId);
  const summary = experimentPlanSummary(prepared);
  expect(summary.resume?.runs).toBe(1);
  expect(summary.resume?.selectionSha256).toBe(prepared.resume?.selectionSha256);
  // Die Identität des Laufs hängt an Config, Prompt und Plan — nicht an der Auswahl.
  expect(summary.experimentId).toBe(experimentId);
  const seedRuns = path.join(prepared.bundleRoot, "seed", "runs", experimentId);
  expect(fs.readdirSync(seedRuns)).toEqual(["r2"]);
  expect(fs.readdirSync(path.join(seedRuns, "r2"))).toEqual([taskId]);
});

test("resume.json eines fremden Experiments bricht den Lauf ab", async () => {
  const { root, experimentRoot, datasetRoot, taskId, resumePath } =
    await resumeFixture("experiment-resume-fremd");
  writeResume(resumePath, "fremdes-experiment-0123456789ab", [{ taskId, replicate: 1 }]);

  await expect(
    prepareExperimentRun({
      experimentRoot,
      datasetRoot,
      workRoot: path.join(root, "work-resume"),
      env: CLEAN_ENV,
      progress: () => {},
    }),
  ).rejects.toThrow(/gehört zu einem anderen Experiment/);
});

test("resume.json mit unbekannter Aufgabe oder zu hohem Replikat bricht den Lauf ab", async () => {
  const { root, experimentRoot, datasetRoot, experimentId, taskId, resumePath } =
    await resumeFixture("experiment-resume-unbekannt");
  const laufe = (suffix: string) =>
    prepareExperimentRun({
      experimentRoot,
      datasetRoot,
      workRoot: path.join(root, `work-${suffix}`),
      env: CLEAN_ENV,
      progress: () => {},
    });

  writeResume(resumePath, experimentId, [{ taskId: "unbekannte-aufgabe", replicate: 1 }]);
  await expect(laufe("unbekannt")).rejects.toThrow(/unbekannte Aufgaben/);

  writeResume(resumePath, experimentId, [{ taskId, replicate: 3 }]);
  await expect(laufe("replikat")).rejects.toThrow(/execution.repetitions=2/);
});

test("Plan-Zusammenfassung nennt Löser, Budget und ignorierte Faktoren nur im Agentenmodus", () => {
  const standard = fixture("solver-summary-standard");
  expect(
    experimentSolverSummary(
      loadExperimentConfigFile(path.join(standard.experimentRoot, "experiment.json")),
    ),
  ).toBeUndefined();

  const root = temporary("solver-summary-agent");
  const configPath = experimentConfig(root, {
    schemaVersion: "experiment-config-v2",
    harness: { testVisibility: "none", solverMode: "tool-loop" },
  });
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const promptPath = path.join(root, "prompt.json");
  fs.copyFileSync(
    path.resolve(
      import.meta.dirname,
      "../../harness/migration/prompts/framework-agent-tool-loop.json",
    ),
    promptPath,
  );
  config.prompt.sha256 = createHash("sha256").update(fs.readFileSync(promptPath)).digest("hex");
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  expect(experimentSolverSummary(loadExperimentConfigFile(configPath))).toEqual({
    mode: "tool-loop",
    budgetN: 2,
    budgetM: 3,
    agentToolOutputMaxChars: 20_000,
    ignored: ["editMatching", "resolutionFeedback"],
  });
});

test("plan summary marks an agent experiment without the finish tool", () => {
  const root = temporary("solver-summary-agent-auto-stop");
  const configPath = experimentConfig(root, {
    schemaVersion: "experiment-config-v2",
    harness: {
      testVisibility: "none",
      solverMode: "tool-loop",
      agentCheckBudget: "rounds",
      agentFinishTool: "off",
    },
  });
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const promptPath = path.join(root, "prompt.json");
  fs.copyFileSync(
    path.resolve(
      import.meta.dirname,
      "../../harness/migration/prompts/framework-agent-tool-loop-v3.json",
    ),
    promptPath,
  );
  config.prompt.sha256 = createHash("sha256").update(fs.readFileSync(promptPath)).digest("hex");
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  expect(experimentSolverSummary(loadExperimentConfigFile(configPath))).toEqual({
    mode: "tool-loop",
    budgetN: 2,
    budgetM: 3,
    agentToolOutputMaxChars: 20_000,
    checkBudget: "rounds",
    maxTurns: 50,
    finishTool: "off",
    ignored: ["editMatching", "resolutionFeedback"],
  });
});

test("plan summary lists the environment factors of an agent experiment as active", () => {
  const root = temporary("solver-summary-agent-environment");
  const configPath = experimentConfig(root, {
    schemaVersion: "experiment-config-v2",
    harness: {
      testVisibility: "none",
      solverMode: "tool-loop",
      agentCheckBudget: "rounds",
      agentMaxTurns: 200,
      agentFinishGuard: "on",
      typecheckScope: "solution-linked",
      testRunTimeoutMs: 120_000,
      testRunStallMs: 30_000,
      failureStackFrames: "workspace",
      workspaceFidelity: "on",
      installedPackages: "prompt",
      environmentStubs: "prompt",
      importExtensionRewrite: "on",
      jsxExtensionRename: "on",
      moduleClosureFeedback: "on",
    },
  });
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const promptPath = path.join(root, "prompt.json");
  fs.copyFileSync(
    path.resolve(
      import.meta.dirname,
      "../../harness/migration/prompts/framework-agent-tool-loop-v2.json",
    ),
    promptPath,
  );
  config.prompt.sha256 = createHash("sha256").update(fs.readFileSync(promptPath)).digest("hex");
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  expect(experimentSolverSummary(loadExperimentConfigFile(configPath))).toEqual({
    mode: "tool-loop",
    budgetN: 2,
    budgetM: 3,
    agentToolOutputMaxChars: 20_000,
    checkBudget: "rounds",
    maxTurns: 200,
    finishGuard: "on",
    ignored: ["editMatching", "resolutionFeedback"],
    active: [
      "testRunTimeoutMs=120000",
      "testRunStallMs=30000",
      "failureStackFrames=workspace",
      "workspaceFidelity=on",
      "installedPackages=prompt",
      "environmentStubs=prompt",
      "importExtensionRewrite=on",
      "jsxExtensionRename=on",
      "moduleClosureFeedback=on",
    ],
  });
});

test("replay.json without execution.replay aborts the preparation", async () => {
  const { root, experimentRoot, datasetRoot } = fixture("experiment-replay-stray");
  fs.writeFileSync(path.join(experimentRoot, "replay.json"), "{}\n");
  await expect(
    prepareExperimentRun({
      experimentRoot,
      datasetRoot,
      workRoot: path.join(root, "work"),
      env: CLEAN_ENV,
      now: "2026-10-10T11:00:00.000Z",
      progress: () => {},
    }),
  ).rejects.toThrow(/replay\.json is present, but execution\.replay is not set/);
});
