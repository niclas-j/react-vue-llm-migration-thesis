import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import { loadMigrationPlan, sha256, writeJsonAtomic } from "../../experiment-core/src/index.js";
import { verifyDatasetBundle } from "../../experiment-core/src/dataset-bundle.js";
import { loadExperimentConfigFile } from "../../experiment-core/src/experiment-config.js";
import {
  compileExperimentPlan,
  excludeTasks,
  selectTaskSubset,
  stagePlanSummary,
} from "./experiment-plan.js";
import {
  AFTER_SHA,
  DATASET_ID,
  catalogPath,
  datasetBundle,
  experimentConfig,
  repoRoot,
} from "./experiment-fixtures.js";
import { versionHarnessSummary } from "./experiment-runner.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  roots.push(root);
  return root;
}

function compile(root: string, bundleName: string, configPath: string) {
  const datasetRoot = path.join(root, "dataset");
  return compileExperimentPlan({
    dataset: { root: datasetRoot, manifest: verifyDatasetBundle(datasetRoot) },
    experiment: loadExperimentConfigFile(configPath),
    harness: { gitSha: "0".repeat(40), dirty: false },
    modelParameterCatalogPath: catalogPath,
    bundleRoot: path.join(root, bundleName),
    createdAt: "2026-08-21T11:00:00.000Z",
    progress: () => {},
  });
}

test("kompiliert einen Versionsplan allein aus Datensatz-Bundle und experiment.json", () => {
  const root = temporary("container-plan");
  const manifest = datasetBundle(path.join(root, "dataset"));
  const result = compile(root, "bundle", experimentConfig(path.join(root, "experiment")));

  expect(result.taskCount).toBe(1);
  expect(result.experimentId).toMatch(/^fixture-container-plan-[0-9a-f]{12}$/);
  const { plan, tasks } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
  expect(plan.matrixId).toBe(result.experimentId);
  expect(plan.execution).toEqual({
    repetitions: 1,
    concurrency: 4,
    ordering: "task-major-rotating",
    seed: DATASET_ID,
    stopOnFailure: true,
  });
  expect(plan.cells).toHaveLength(1);
  const [cell] = plan.cells;
  expect(cell.id).toBe("treatment");
  expect(cell.configuration.model).toBe("Qwen/Qwen3.6-27B:256k");
  expect(cell.configuration.testVisibility).toBe("none");
  expect(cell.configuration.experimentConfigSha256).toBe(plan.provenance.experimentConfigSha256);
  expect(plan.provenance).toMatchObject({
    datasetId: DATASET_ID,
    datasetBundleSha256: manifest.datasetBundleSha256,
    corpusSha256: manifest.corpus.corpusSha256,
    dependencyInputsSha256: manifest.dependencyInputs.evidenceSha256,
    dependencyInputsPath: "dependency-inputs",
    harnessGitSha: "0".repeat(40),
    harnessGitDirtyAtPlan: false,
    compiledAt: "2026-08-21T11:00:00.000Z",
  });
  expect(tasks).toHaveLength(1);
  expect(tasks[0].manifest.workspace.dependencyKey).toBe(`workspace-${AFTER_SHA}`);
  expect(tasks[0].manifest.tests.files).toEqual(["src/useCounter.test.ts"]);
  expect(fs.existsSync(path.join(root, "bundle", "experiment", "experiment.json"))).toBe(true);
  expect(fs.existsSync(path.join(root, "bundle", "experiment", "prompt.json"))).toBe(true);

  // Kein absoluter Pfad im Plan: der Container kennt nur bundle-relative Referenzen.
  const planText = fs.readFileSync(path.join(root, "bundle", "migration-plan.json"), "utf8");
  expect(planText).not.toContain(root);
  expect(planText).not.toContain(os.tmpdir());
});

test("harness.degenerationReroll erreicht die task.json des Versionsstrangs", () => {
  const root = temporary("container-plan-degeneration");
  datasetBundle(path.join(root, "dataset"));

  compile(root, "bundle-default", experimentConfig(path.join(root, "default")));
  const { tasks: referenzTasks } = loadMigrationPlan(
    path.join(root, "bundle-default"),
    "migration-plan.json",
  );
  expect(referenzTasks[0].manifest.response).not.toHaveProperty("degenerationReroll");

  compile(
    root,
    "bundle-reroll",
    experimentConfig(path.join(root, "reroll"), {
      harness: { testVisibility: "none", degenerationReroll: "once" },
    }),
  );
  const { tasks } = loadMigrationPlan(path.join(root, "bundle-reroll"), "migration-plan.json");
  expect(tasks).not.toHaveLength(0);
  for (const task of tasks) {
    expect(task.manifest.response.degenerationReroll).toBe("once");
  }
});

test("bricht bei einem nur im Framework-Strang gebauten Faktor ab", () => {
  const root = temporary("container-plan-nur-framework");
  datasetBundle(path.join(root, "dataset"));

  expect(() =>
    compile(
      root,
      "bundle-import",
      experimentConfig(path.join(root, "import"), {
        harness: { testVisibility: "none", importExtensionRewrite: "on" },
      }),
    ),
  ).toThrow("harness.importExtensionRewrite=on wird im Versionsstrang nicht unterstützt");
});

test("harness.repairResponseFormat=search-replace needs a v2 version prompt profile", () => {
  const root = temporary("container-plan-repair-edits-version");
  datasetBundle(path.join(root, "dataset"));

  expect(() =>
    compile(
      root,
      "bundle-edits",
      experimentConfig(path.join(root, "edits"), {
        harness: { testVisibility: "none", repairResponseFormat: "search-replace" },
      }),
    ),
  ).toThrow(
    "harness.repairResponseFormat=search-replace wird im Versionsstrang nur mit einem Promptprofil version-migration-prompt-v2 unterstützt",
  );

  const standard = kompilierteFaktoren(root, "standard", {});
  const explizit = kompilierteFaktoren(root, "explizit", {
    harness: { testVisibility: "none", repairResponseFormat: "full-files" },
  });
  expect(explizit).toEqual(standard);
  expect(standard.configuration).not.toHaveProperty("repairResponseFormat");
  for (const response of standard.responses) {
    expect(response).not.toHaveProperty("repairResponseFormat");
  }
});

test("harness.helperFiles ist im Versionsstrang unzulässig", () => {
  const root = temporary("container-plan-helperfiles-version");
  datasetBundle(path.join(root, "dataset"));

  expect(() =>
    compile(
      root,
      "bundle-import",
      experimentConfig(path.join(root, "helper"), {
        harness: { testVisibility: "none", helperFiles: "on" },
      }),
    ),
  ).toThrow("harness.helperFiles=on wird im Versionsstrang nicht unterstützt");
});

test("zweimal kompiliert mit gleichem createdAt ergibt denselben planSha256", () => {
  const root = temporary("container-plan-deterministisch");
  datasetBundle(path.join(root, "dataset"));
  const configPath = experimentConfig(path.join(root, "experiment"));
  const erst = compile(root, "bundle-1", configPath);
  const zweit = compile(root, "bundle-2", configPath);
  expect(zweit.planSha256).toBe(erst.planSha256);
  expect(zweit.experimentId).toBe(erst.experimentId);
});

test("weist falsche Datensatz-ID und abweichenden Bundle-Hash ab", () => {
  const root = temporary("container-plan-bindung");
  datasetBundle(path.join(root, "dataset"));
  expect(() =>
    compile(
      root,
      "bundle-1",
      experimentConfig(path.join(root, "fremd"), { datasetId: "anderer-datensatz" }),
    ),
  ).toThrow(/Experiment bindet Datensatz anderer-datensatz/);
  expect(() =>
    compile(
      root,
      "bundle-2",
      experimentConfig(path.join(root, "hash"), { bundleSha256: "9".repeat(64) }),
    ),
  ).toThrow(/dataset.bundleSha256 passt nicht/);
});

test("weist einen Framework-Prompt auf einem Versionsdatensatz ab", () => {
  const root = temporary("container-plan-strang");
  datasetBundle(path.join(root, "dataset"));
  const configRoot = path.join(root, "experiment");
  const configPath = experimentConfig(configRoot);
  fs.copyFileSync(
    path.join(
      repoRoot,
      "pipelines",
      "experiment-configs",
      "_archiv",
      "framework-migration-baseline-v1",
      "prompt.json",
    ),
    path.join(configRoot, "prompt.json"),
  );
  const definition = JSON.parse(fs.readFileSync(configPath, "utf8"));
  definition.prompt.sha256 = sha256(fs.readFileSync(path.join(configRoot, "prompt.json"), "utf8"));
  writeJsonAtomic(configPath, definition);
  expect(() => compile(root, "bundle", configPath)).toThrow(/Versionsmigrationsprompt/);
});

const FIXTURE_TASK_ID = "acme_counter__S1_src_useCounter.ts_useCounter";

test("postPassWorkspace und snapshotFeedback fehlen im Default und sind additiv", () => {
  const standard = temporary("container-plan-postpass-default");
  datasetBundle(path.join(standard, "dataset"));
  compile(standard, "bundle", experimentConfig(path.join(standard, "experiment")));
  const { plan: standardPlan, tasks: standardTasks } = loadMigrationPlan(
    path.join(standard, "bundle"),
    "migration-plan.json",
  );
  for (const key of ["postPassWorkspace", "closureImportContext", "snapshotFeedback"]) {
    expect(key in standardPlan.cells[0].configuration).toBe(false);
    expect(key in standardTasks[0].manifest.response).toBe(false);
  }

  const root = temporary("container-plan-postpass");
  datasetBundle(path.join(root, "dataset"));
  compile(
    root,
    "bundle",
    experimentConfig(path.join(root, "experiment"), {
      harness: { testVisibility: "none", postPassWorkspace: "fresh", snapshotFeedback: "diff" },
    }),
  );
  const { plan, tasks } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
  expect(plan.cells[0].configuration).toMatchObject({
    postPassWorkspace: "fresh",
    snapshotFeedback: "diff",
  });
  // Der Runner liest die Faktoren aus dem Task-Manifest, nicht aus der Plan-Zelle.
  expect(tasks[0].manifest.response).toMatchObject({
    postPassWorkspace: "fresh",
    snapshotFeedback: "diff",
  });
});

test("tuning.reasoningMaxTokens fehlt im Default und landet sonst in der Plan-Zelle", () => {
  const standard = temporary("container-plan-reasoning-default");
  datasetBundle(path.join(standard, "dataset"));
  compile(standard, "bundle", experimentConfig(path.join(standard, "experiment")));
  const { plan: standardPlan } = loadMigrationPlan(
    path.join(standard, "bundle"),
    "migration-plan.json",
  );
  expect("reasoningMaxTokens" in standardPlan.cells[0].configuration).toBe(false);

  const root = temporary("container-plan-reasoning-budget");
  datasetBundle(path.join(root, "dataset"));
  const configPath = experimentConfig(path.join(root, "experiment"));
  const definition = JSON.parse(fs.readFileSync(configPath, "utf8"));
  definition.treatment = { provider: "openrouter", model: "z-ai/glm-5.3-flash:free" };
  definition.tuning = { ...definition.tuning, reasoningMaxTokens: 8192 };
  writeJsonAtomic(configPath, definition);
  compile(root, "bundle", configPath);
  const { plan } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");

  expect(plan.cells[0].configuration).toMatchObject({ reasoningMaxTokens: 8192 });
});

test("OpenRouter-Opt-ins und providerRouting fehlen im Default und landen sonst in der Plan-Zelle", () => {
  const standard = temporary("container-plan-openrouter-default");
  datasetBundle(path.join(standard, "dataset"));
  compile(standard, "bundle", experimentConfig(path.join(standard, "experiment")));
  const { plan: standardPlan } = loadMigrationPlan(
    path.join(standard, "bundle"),
    "migration-plan.json",
  );
  for (const key of ["sendSamplingWithThinking", "reasoningMode", "providerRouting"])
    expect(key in standardPlan.cells[0].configuration).toBe(false);

  const root = temporary("container-plan-openrouter-optin");
  datasetBundle(path.join(root, "dataset"));
  const configPath = experimentConfig(path.join(root, "experiment"));
  const definition = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const routing = { sort: "price", quantizations: ["bf16", "fp8"] };
  definition.treatment = { provider: "openrouter", model: "google/gemma-4-31b-it" };
  definition.tuning = {
    ...definition.tuning,
    thinking: "enabled",
    sendSamplingWithThinking: true,
    reasoningMode: "enabled",
    providerRouting: routing,
  };
  writeJsonAtomic(configPath, definition);
  compile(root, "bundle", configPath);
  const { plan } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");

  expect(plan.cells[0].configuration).toMatchObject({
    sendSamplingWithThinking: true,
    reasoningMode: "enabled",
    providerRouting: routing,
  });
});

test("Z.ai: sendSamplingWithThinking fehlt ohne Opt-in in der Plan-Zelle und landet sonst darin", () => {
  for (const optIn of [false, true]) {
    const root = temporary(`container-plan-zai-${optIn ? "optin" : "default"}`);
    datasetBundle(path.join(root, "dataset"));
    const configPath = experimentConfig(path.join(root, "experiment"));
    const definition = JSON.parse(fs.readFileSync(configPath, "utf8"));
    definition.treatment = { provider: "zai", model: "glm-5.3-flash" };
    definition.tuning = {
      ...definition.tuning,
      thinking: "enabled",
      reasoningEffort: "low",
      topP: 0.95,
      ...(optIn ? { sendSamplingWithThinking: true } : {}),
    };
    writeJsonAtomic(configPath, definition);
    compile(root, "bundle", configPath);
    const { plan } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
    expect("sendSamplingWithThinking" in plan.cells[0].configuration).toBe(optIn);
    expect(plan.cells[0].configuration).toMatchObject({ provider: "zai", topP: 0.95 });
  }
});

test("vLLM: chatTemplateReasoningEffort fehlt ohne Opt-in in der Plan-Zelle und landet sonst darin", () => {
  const zellen: Array<Record<string, unknown>> = [];
  for (const optIn of [false, true]) {
    const root = temporary(`container-plan-vllm-effort-${optIn ? "optin" : "default"}`);
    datasetBundle(path.join(root, "dataset"));
    const configPath = experimentConfig(path.join(root, "experiment"));
    if (optIn) {
      const definition = JSON.parse(fs.readFileSync(configPath, "utf8"));
      definition.tuning = { ...definition.tuning, chatTemplateReasoningEffort: "medium" };
      writeJsonAtomic(configPath, definition);
    }
    compile(root, "bundle", configPath);
    const { plan } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
    expect("chatTemplateReasoningEffort" in plan.cells[0].configuration).toBe(optIn);
    zellen.push(plan.cells[0].configuration);
  }
  const [ohne, mit] = zellen;
  expect(mit).toMatchObject({
    provider: "openai-compatible",
    reasoningEffort: "low",
    chatTemplateReasoningEffort: "medium",
  });
  const { chatTemplateReasoningEffort: _, experimentConfigSha256: shaMit, ...restMit } = mit;
  const { experimentConfigSha256: shaOhne, ...restOhne } = ohne;
  expect(restMit).toEqual(restOhne);
  expect(shaMit).not.toBe(shaOhne);
});

test("closureImportContext=missing-exports landet in Plan-Zelle und Task-Manifest", () => {
  const root = temporary("container-plan-closure-missing");
  datasetBundle(path.join(root, "dataset"));
  compile(
    root,
    "bundle",
    experimentConfig(path.join(root, "experiment"), {
      harness: { testVisibility: "none", closureImportContext: "missing-exports" },
      promptInitialSuffix: "\n\n{{CLOSURE_IMPORTS_BLOCK}}",
    }),
  );
  const { plan, tasks } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");

  expect(plan.cells[0].configuration).toMatchObject({ closureImportContext: "missing-exports" });
  expect(tasks[0].manifest.response).toMatchObject({ closureImportContext: "missing-exports" });
});

test("execution.taskSubset filtert die Auswahl auf die genannten Task-IDs", () => {
  const root = temporary("container-plan-subset");
  datasetBundle(path.join(root, "dataset"));
  const meldungen: string[] = [];
  const result = compileExperimentPlan({
    dataset: {
      root: path.join(root, "dataset"),
      manifest: verifyDatasetBundle(path.join(root, "dataset")),
    },
    experiment: loadExperimentConfigFile(
      experimentConfig(path.join(root, "experiment"), { taskSubset: [FIXTURE_TASK_ID] }),
    ),
    harness: { gitSha: "0".repeat(40), dirty: false },
    modelParameterCatalogPath: catalogPath,
    bundleRoot: path.join(root, "bundle"),
    createdAt: "2026-08-21T11:00:00.000Z",
    progress: (message) => meldungen.push(message),
  });

  expect(result.taskCount).toBe(1);
  const { plan, tasks } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
  expect(plan.tasks).toHaveLength(1);
  expect(tasks[0].manifest.taskId).toBe(FIXTURE_TASK_ID);
  expect(meldungen.some((message) => message.includes("1 von 1 Tasks (Subset, version)"))).toBe(
    true,
  );
});

test("execution.taskSubset weist unbekannte Task-IDs ab, bevor gestaged wird", () => {
  const root = temporary("container-plan-subset-unbekannt");
  datasetBundle(path.join(root, "dataset"));
  const configPath = experimentConfig(path.join(root, "experiment"), {
    taskSubset: [FIXTURE_TASK_ID, "erfunden_a", "erfunden_b"],
  });
  expect(() => compile(root, "bundle", configPath)).toThrow(
    "execution.taskSubset: unbekannte Task-IDs: erfunden_a, erfunden_b",
  );
  expect(fs.existsSync(path.join(root, "bundle"))).toBe(false);
});

test("selectTaskSubset behält die Korpusreihenfolge und meldet mehrdeutige IDs", () => {
  const kandidaten = [
    { taskId: "a", entry: 1 },
    { taskId: "b", entry: 2 },
    { taskId: "c", entry: 3 },
  ];
  expect(selectTaskSubset(kandidaten, ["c", "a"])).toEqual([1, 3]);
  expect(() => selectTaskSubset(kandidaten, ["a", "z"])).toThrow(
    "execution.taskSubset: unbekannte Task-IDs: z",
  );
  expect(() => selectTaskSubset([...kandidaten, { taskId: "a", entry: 4 }], ["a"])).toThrow(
    "execution.taskSubset: mehrdeutige Task-IDs: a",
  );
});

test("excludeTasks entfernt genau die genannten IDs und meldet unbekannte", () => {
  const kandidaten = [
    { taskId: "a", entry: 1 },
    { taskId: "b", entry: 2 },
    { taskId: "c", entry: 3 },
  ];
  expect(excludeTasks(kandidaten, ["b"])).toEqual([1, 3]);
  expect(excludeTasks(kandidaten, ["c", "a"])).toEqual([2]);
  expect(() => excludeTasks(kandidaten, ["z"])).toThrow(
    "execution.excludedTasks: unbekannte Task-IDs: z",
  );
  expect(() => excludeTasks([...kandidaten, { taskId: "a", entry: 4 }], ["a"])).toThrow(
    "execution.excludedTasks: mehrdeutige Task-IDs: a",
  );

  const subset = selectTaskSubset(
    kandidaten.map((kandidat) => ({ taskId: kandidat.taskId, entry: kandidat })),
    ["a", "b"],
  );
  expect(
    excludeTasks(
      subset.map((kandidat) => ({ taskId: kandidat.taskId, entry: kandidat })),
      ["a"],
    ),
  ).toEqual([{ taskId: "b", entry: 2 }]);
});

test("execution.excludedTasks nimmt Tasks schon beim Planen aus dem Korpus", () => {
  const root = temporary("container-plan-excluded");
  datasetBundle(path.join(root, "dataset"));
  const alleAusgeschlossen = experimentConfig(path.join(root, "experiment"), {
    excludedTasks: [FIXTURE_TASK_ID],
  });
  expect(() => compile(root, "bundle", alleAusgeschlossen)).toThrow(
    "execution.excludedTasks schließt alle Tasks des Experiments aus",
  );

  const unbekannt = experimentConfig(path.join(root, "experiment-unbekannt"), {
    excludedTasks: ["erfunden_a"],
  });
  expect(() => compile(root, "bundle-unbekannt", unbekannt)).toThrow(
    "execution.excludedTasks: unbekannte Task-IDs: erfunden_a",
  );
  expect(fs.existsSync(path.join(root, "bundle-unbekannt"))).toBe(false);
});

function kompilierteFaktoren(root: string, name: string, overrides: Record<string, unknown>) {
  compile(root, `bundle-${name}`, experimentConfig(path.join(root, name), overrides));
  const { plan, tasks } = loadMigrationPlan(
    path.join(root, `bundle-${name}`),
    "migration-plan.json",
  );
  const { experimentConfigSha256: _sha, ...configuration } = plan.cells[0].configuration;
  return { configuration, responses: tasks.map((task) => task.manifest.response) };
}

test("experiment-config-v1 behält exact und off als Default und schreibt beide nicht ins Manifest", () => {
  const root = temporary("container-plan-schema-v1");
  datasetBundle(path.join(root, "dataset"));

  const v1 = kompilierteFaktoren(root, "v1", {});
  expect(v1.configuration).not.toHaveProperty("editMatching");
  expect(v1.configuration).not.toHaveProperty("resolutionFeedback");
  for (const response of v1.responses) {
    expect(response).not.toHaveProperty("editMatching");
    expect(response).not.toHaveProperty("resolutionFeedback");
  }

  const v1Explizit = kompilierteFaktoren(root, "v1-explizit", {
    harness: { testVisibility: "none", editMatching: "exact", resolutionFeedback: "off" },
  });
  expect(v1Explizit).toEqual(v1);
});

test("experiment-config-v2 setzt tolerant und on als Default und schreibt beide ausdrücklich", () => {
  const root = temporary("container-plan-schema-v2");
  datasetBundle(path.join(root, "dataset"));

  const v2 = kompilierteFaktoren(root, "v2", { schemaVersion: "experiment-config-v2" });
  expect(v2.configuration).toMatchObject({ editMatching: "tolerant", resolutionFeedback: "on" });
  expect(v2.responses).not.toHaveLength(0);
  for (const response of v2.responses) {
    expect(response).toMatchObject({ editMatching: "tolerant", resolutionFeedback: "on" });
  }

  const v1Gesetzt = kompilierteFaktoren(root, "v1-gesetzt", {
    harness: { testVisibility: "none", editMatching: "tolerant", resolutionFeedback: "on" },
  });
  expect(v2).toEqual(v1Gesetzt);
});

test("experiment-config-v2 lässt beide Faktoren je Experiment überschreiben", () => {
  const root = temporary("container-plan-schema-v2-override");
  datasetBundle(path.join(root, "dataset"));

  const v1 = kompilierteFaktoren(root, "v1", {});
  const v2Alt = kompilierteFaktoren(root, "v2-alt", {
    schemaVersion: "experiment-config-v2",
    harness: { testVisibility: "none", editMatching: "exact", resolutionFeedback: "off" },
  });
  expect(v2Alt).toEqual(v1);

  const v2Gemischt = kompilierteFaktoren(root, "v2-gemischt", {
    schemaVersion: "experiment-config-v2",
    harness: { testVisibility: "none", resolutionFeedback: "off" },
  });
  expect(v2Gemischt.configuration).toMatchObject({ editMatching: "tolerant" });
  expect(v2Gemischt.configuration).not.toHaveProperty("resolutionFeedback");
});

test("eine unbekannte schemaVersion wird abgelehnt", () => {
  const root = temporary("container-plan-schema-unbekannt");
  const configPath = experimentConfig(path.join(root, "v3"), {
    schemaVersion: "experiment-config-v3",
  });
  expect(() => loadExperimentConfigFile(configPath)).toThrow("unbekannte schemaVersion");
});

test("execution.scheduling fehlt im Default und landet sonst im Plan", () => {
  const standard = temporary("container-plan-scheduling-default");
  datasetBundle(path.join(standard, "dataset"));
  compile(standard, "bundle", experimentConfig(path.join(standard, "experiment")));
  const { plan: standardPlan } = loadMigrationPlan(
    path.join(standard, "bundle"),
    "migration-plan.json",
  );
  expect("scheduling" in standardPlan.execution).toBe(false);

  const root = temporary("container-plan-scheduling");
  datasetBundle(path.join(root, "dataset"));
  compile(
    root,
    "bundle",
    experimentConfig(path.join(root, "experiment"), { scheduling: "largest-first" }),
  );
  const { plan } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
  expect(plan.execution.scheduling).toBe("largest-first");

  const invalid = temporary("container-plan-scheduling-invalid");
  expect(() =>
    loadExperimentConfigFile(
      experimentConfig(path.join(invalid, "experiment"), { scheduling: "shortest-first" }),
    ),
  ).toThrow(/execution.scheduling/);
});

test("stagnationTermination, editErrorFeedback and installedPackages are absent by default and additive", () => {
  const keys = ["stagnationTermination", "editErrorFeedback", "installedPackages"];
  const root = temporary("container-plan-feedback-realism");
  datasetBundle(path.join(root, "dataset"));
  const standard = kompilierteFaktoren(root, "default", {});
  for (const key of keys) {
    expect(key in standard.configuration).toBe(false);
    for (const response of standard.responses) expect(key in response).toBe(false);
  }
  const explicit = kompilierteFaktoren(root, "explicit", {
    harness: {
      testVisibility: "none",
      stagnationTermination: "on",
      editErrorFeedback: "minimal",
      installedPackages: "off",
    },
  });
  expect(explicit).toEqual(standard);

  // Same prompt without the switches: the placeholder alone adds no key.
  const promptInitialSuffix = "\n\n{{INSTALLED_PACKAGES_BLOCK}}";
  const reference = kompilierteFaktoren(root, "reference", { promptInitialSuffix });
  for (const key of keys) expect(key in reference.configuration).toBe(false);
  const active = kompilierteFaktoren(root, "active", {
    harness: { testVisibility: "none", stagnationTermination: "off", installedPackages: "prompt" },
    promptInitialSuffix,
  });
  const added = { stagnationTermination: "off", installedPackages: "prompt" };
  expect(active.configuration).toEqual({ ...reference.configuration, ...added });
  expect(active.responses).toEqual(
    reference.responses.map((response) => ({ ...response, ...added })),
  );

  expect(() =>
    kompilierteFaktoren(root, "no-placeholder", {
      harness: { testVisibility: "none", installedPackages: "prompt" },
    }),
  ).toThrow(
    "harness.installedPackages=prompt benötigt den Platzhalter {{INSTALLED_PACKAGES_BLOCK}}",
  );
});

test("environmentStubs is absent by default and additive in plan cell and tasks", () => {
  const root = temporary("container-plan-environment-stubs");
  datasetBundle(path.join(root, "dataset"));
  const promptInitialSuffix = "\n\n{{INSTALLED_PACKAGES_BLOCK}}";
  const packages = { testVisibility: "none", installedPackages: "prompt" };
  const standard = kompilierteFaktoren(root, "default", { harness: packages, promptInitialSuffix });
  expect("environmentStubs" in standard.configuration).toBe(false);
  for (const response of standard.responses) expect("environmentStubs" in response).toBe(false);
  expect(
    kompilierteFaktoren(root, "explicit", {
      harness: { ...packages, environmentStubs: "off" },
      promptInitialSuffix,
    }),
  ).toEqual(standard);

  const active = kompilierteFaktoren(root, "active", {
    harness: { ...packages, environmentStubs: "prompt" },
    promptInitialSuffix,
  });
  expect(active.configuration).toEqual({ ...standard.configuration, environmentStubs: "prompt" });
  expect(active.responses).toEqual(
    standard.responses.map((response) => ({ ...response, environmentStubs: "prompt" })),
  );

  expect(() =>
    kompilierteFaktoren(root, "no-packages", {
      harness: { testVisibility: "none", environmentStubs: "prompt" },
      promptInitialSuffix,
    }),
  ).toThrow("harness.environmentStubs=prompt setzt harness.installedPackages=prompt voraus");
});

test("testRunTimeoutMs is absent by default and additive in plan cell and tasks", () => {
  const root = temporary("container-plan-test-run-timeout");
  datasetBundle(path.join(root, "dataset"));
  const standard = kompilierteFaktoren(root, "default", {});
  expect("testRunTimeoutMs" in standard.configuration).toBe(false);
  expect(standard.responses).not.toHaveLength(0);
  for (const response of standard.responses) expect("testRunTimeoutMs" in response).toBe(false);

  const limited = kompilierteFaktoren(root, "limited", {
    harness: { testVisibility: "none", testRunTimeoutMs: 120_000 },
  });
  const added = { testRunTimeoutMs: 120_000 };
  expect(limited.configuration).toEqual({ ...standard.configuration, ...added });
  expect(limited.responses).toEqual(
    standard.responses.map((response) => ({ ...response, ...added })),
  );

  expect(() =>
    kompilierteFaktoren(root, "too-small", {
      harness: { testVisibility: "none", testRunTimeoutMs: 999 },
    }),
  ).toThrow("harness.testRunTimeoutMs must be an integer between 1000 and 600000");
});

test("testRunStallMs is absent by default and additive in plan cell and tasks", () => {
  const root = temporary("container-plan-test-run-stall");
  datasetBundle(path.join(root, "dataset"));
  const standard = kompilierteFaktoren(root, "default", {});
  expect("testRunStallMs" in standard.configuration).toBe(false);
  expect(standard.responses).not.toHaveLength(0);
  for (const response of standard.responses) expect("testRunStallMs" in response).toBe(false);

  const watched = kompilierteFaktoren(root, "watched", {
    harness: { testVisibility: "none", testRunTimeoutMs: 120_000, testRunStallMs: 30_000 },
  });
  const added = { testRunTimeoutMs: 120_000, testRunStallMs: 30_000 };
  expect(watched.configuration).toEqual({ ...standard.configuration, ...added });
  expect(watched.responses).toEqual(
    standard.responses.map((response) => ({ ...response, ...added })),
  );

  expect(() =>
    kompilierteFaktoren(root, "too-small", {
      harness: { testVisibility: "none", testRunStallMs: 4_999 },
    }),
  ).toThrow("harness.testRunStallMs must be an integer between 5000 and 600000");
});

test("stagePlanSummary counts tasks per stage count and takes the median stage size", () => {
  const plan = (...sizes: number[]) => ({
    stages: sizes.map((size, index) => ({
      index: index + 1,
      sourceFiles: [],
      files: Array.from({ length: size }, (_, file) => `s${index}-${file}.ts`),
      migratedFiles: [],
      userFiles: [],
    })),
  });
  expect(stagePlanSummary([plan(3, 1), plan(1), plan(2, 2), plan(4, 1, 1)])).toBe(
    "stages: 1×1, 2×2, 3×1 · median files per stage: 1.5",
  );
});

const VERSION_PROFILE = path.join(
  repoRoot,
  "pipelines",
  "harness",
  "migration",
  "prompts",
  "version-baseline-vis-repair-edits-gespraech.json",
);

/** Harness block of the cross main study, minus the two keys that cannot apply to version tasks,
 *  plus the two version-only keys. */
function versionMainStudyHarness(): Record<string, unknown> {
  const cross = JSON.parse(
    fs.readFileSync(
      path.join(
        repoRoot,
        "pipelines",
        "experiments",
        "framework130x2v47s243-sonnet55-main-29",
        "experiment.json",
      ),
      "utf8",
    ),
  ) as { harness: Record<string, unknown> };
  const { importExtensionRewrite, jsxExtensionRename, ...harness } = cross.harness;
  expect([importExtensionRewrite, jsxExtensionRename]).toEqual(["on", "on"]);
  return { ...harness, versionTypecheck: "per-round", versionBuild: "record" };
}

test("the cross main-study harness block compiles a version task with conversation repair", () => {
  const root = temporary("container-plan-version-main-study");
  datasetBundle(path.join(root, "dataset"), { typescript: true });
  const configPath = experimentConfig(path.join(root, "main"), {
    schemaVersion: "experiment-config-v2",
    promptPath: VERSION_PROFILE,
    harness: versionMainStudyHarness(),
  });
  compile(root, "bundle", configPath);
  const { plan, tasks } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
  expect(plan.cells[0].configuration).toMatchObject({
    repairResponseFormat: "search-replace",
    repairContext: "conversation",
    editErrorFeedback: "detailed",
    versionTypecheck: "per-round",
    versionBuild: "record",
  });
  const [task] = tasks;
  const profile = JSON.parse(fs.readFileSync(VERSION_PROFILE, "utf8")) as Record<string, string>;
  expect(task.manifest.response).toEqual({
    format: "search-replace",
    allowFullFileFallback: true,
    allowAdditionalStyleFiles: false,
    importRewrite: null,
    editMatching: "tolerant",
    resolutionFeedback: "on",
    degenerationReroll: "once",
    moduleClosureFeedback: "on",
    typecheckScope: "solution-linked",
    workspaceFidelity: "on",
    failureStackFrames: "workspace",
    stagnationTermination: "off",
    installedPackages: "prompt",
    testRunTimeoutMs: 120000,
    testRunStallMs: 30000,
    environmentStubs: "prompt",
    repairResponseFormat: "search-replace",
    repairContext: "conversation",
    editErrorFeedback: "detailed",
    versionBuild: "record",
  });
  const prompt = task.manifest.prompt;
  expect(prompt.system).toContain(
    "Du migrierst eine vue-2-Einheit samt First-Party-Closure auf vue 3.",
  );
  expect(prompt.system).not.toMatch(/\{\{/);
  expect(prompt.retrySystem).toContain("Du reparierst eine von vue 2 auf vue 3 migrierte Einheit");
  expect(prompt.retrySystem).not.toMatch(/\{\{/);
  expect(prompt.initial).toContain("Migriere diese Dateien von vue 2 auf vue 3;");
  expect(prompt.initial).toContain("### ENTRY: src/useCounter.ts");
  expect(prompt.initial.startsWith("Relevanter package.json-Diff")).toBe(true);
  expect(prompt.initial).toContain("{{INSTALLED_PACKAGES_BLOCK}}");
  expect(prompt.initial).toContain("{{VISIBLE_TESTS_BLOCK}}");
  for (const field of [
    "retryStatic",
    "retryAssertion",
    "retryConversationStatic",
    "retryConversationAssertion",
    "conversationEditFormat",
  ] as const) {
    expect(prompt[field]).toBe(profile[field]);
  }
  expect(task.manifest.tests).toMatchObject({
    preScripts: ["typecheck"],
    typecheck: {
      checker: "tsc",
      tsconfig: "tsconfig.json",
      command: ["tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
    },
    languageClass: "ts",
    postPass: true,
  });
  expect(task.manifest.qualification.kind).toBe("eligibility");

  const summary = versionHarnessSummary(loadExperimentConfigFile(configPath))!;
  expect(summary.noEffect.map((entry) => entry.key)).toEqual(["environmentStubs"]);
  expect(summary.unchecked).toEqual([]);
  expect(summary.active).toContain("testfileStallTermination=off");
  expect(summary.active).toContain("versionBuild=record");
  expect(summary.active).toHaveLength(Object.keys(versionMainStudyHarness()).length - 1);
});

test("harness.advisorModel compiles a version plan with the advisor in cell and task", () => {
  const root = temporary("container-plan-version-advisor");
  datasetBundle(path.join(root, "dataset"), { typescript: true });
  const harness = { ...versionMainStudyHarness(), advisorModel: "gpt-6-luna", advisorTrigger: 3 };
  const configPath = experimentConfig(path.join(root, "main"), {
    schemaVersion: "experiment-config-v2",
    promptPath: path.join(
      path.dirname(VERSION_PROFILE),
      "version-baseline-vis-repair-edits-gespraech-advisor.json",
    ),
    harness,
  });
  compile(root, "bundle", configPath);
  const { plan, tasks } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
  expect(plan.cells[0].configuration).toMatchObject({
    advisorModel: "gpt-6-luna",
    advisorTrigger: 3,
  });
  const [task] = tasks;
  expect(task.manifest.response).toMatchObject({ advisorModel: "gpt-6-luna", advisorTrigger: 3 });
  expect(task.manifest.prompt.advisorSystem).toContain("Migration einer vue-2-Einheit auf vue 3.");
  expect(task.manifest.prompt.advisorRequest).toContain("### ENTRY: src/useCounter.ts");
  expect(task.manifest.prompt.advisorRequest).toContain("{{CHECK_OUTPUT}}");
  expect(task.manifest.prompt.advisorHandover).toContain("{{ADVICE}}");

  const summary = versionHarnessSummary(loadExperimentConfigFile(configPath))!;
  expect(summary.active).toContain("advisorModel=gpt-6-luna");
  expect(summary.active).toContain("advisorTrigger=3");
  expect(summary.unchecked).toEqual([]);
});

test("the version summary names testfileStallTermination a no-op without the per-round typecheck", () => {
  const root = temporary("container-plan-version-summary");
  const {
    versionTypecheck: _round,
    typecheckScope: _scope,
    ...harness
  } = versionMainStudyHarness();
  const summary = versionHarnessSummary(
    loadExperimentConfigFile(
      experimentConfig(path.join(root, "main"), {
        schemaVersion: "experiment-config-v2",
        promptPath: VERSION_PROFILE,
        harness,
      }),
    ),
  )!;
  expect(summary.noEffect.map((entry) => entry.key).sort()).toEqual([
    "environmentStubs",
    "testfileStallTermination",
  ]);
});

test("a v2 edit profile with repairResponseFormat=full-files is rejected", () => {
  const root = temporary("container-plan-version-full-files");
  expect(() =>
    loadExperimentConfigFile(
      experimentConfig(path.join(root, "main"), {
        schemaVersion: "experiment-config-v2",
        promptPath: VERSION_PROFILE,
        harness: { testVisibility: "always", repairResponseFormat: "full-files" },
      }),
    ),
  ).toThrow("ist eine Edit-Vorlage (retrySystem)");
});

test("a v1 version profile keeps its task.json without the repair keys", () => {
  const root = temporary("container-plan-version-v1");
  datasetBundle(path.join(root, "dataset"));
  compile(
    root,
    "bundle",
    experimentConfig(path.join(root, "v1"), {
      harness: { testVisibility: "always" },
      promptInitialSuffix: "{{VISIBLE_TESTS_BLOCK}}",
    }),
  );
  const { tasks } = loadMigrationPlan(path.join(root, "bundle"), "migration-plan.json");
  for (const key of [
    "repairResponseFormat",
    "repairContext",
    "editErrorFeedback",
    "failureContextFiles",
    "versionBuild",
  ]) {
    expect(tasks[0].manifest.response).not.toHaveProperty(key);
  }
  expect(Object.keys(tasks[0].manifest.prompt).sort()).toEqual(
    ["initial", "retryAssertion", "retryStatic", "system"].sort(),
  );
});

test("versionBuild is rejected outside the version strand and with a v1 search-replace profile", () => {
  const root = temporary("container-plan-version-build");
  datasetBundle(path.join(root, "dataset"));
  expect(() =>
    loadExperimentConfigFile(
      experimentConfig(path.join(root, "v1-edits"), {
        harness: {
          testVisibility: "none",
          repairResponseFormat: "search-replace",
          repairContext: "conversation",
        },
      }),
    ),
  ).toThrow("version-migration-prompt-v2");
});
