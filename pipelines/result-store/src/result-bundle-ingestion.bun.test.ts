import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  RESULT_BUNDLE_SCHEMA,
  RESULT_BUNDLE_SCHEMA_V3,
  RESULT_SUCCESS_SCHEMA,
  hashFile,
  inventoryFiles,
  resumeSelectionSha256,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { openDatabase } from "./database";
import { resultStorePaths } from "./paths";
import { ingestResultBundle } from "./result-bundle-ingestion";
import { applyRunSupersession } from "./run-supersession";

const roots: string[] = [];

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  roots.push(root);
  return root;
}

/** Artefakt-Snapshot mit einer Rundenantwort, wie ihn der Task-Runner ablegt. */
function makeRoundResponse(runDir: string): string {
  const artifacts = path.join(runDir, "artifacts");
  const response = path.join(artifacts, "rounds", "1", "response.txt");
  fs.mkdirSync(path.dirname(response), { recursive: true });
  fs.writeFileSync(response, "// === EDIT: src/a.ts ===\n");
  const manifestPath = path.join(artifacts, "manifest.json");
  fs.writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        schemaVersion: "migration-run-artifacts-v1",
        createdAt: "2026-07-29T12:00:01.000Z",
        files: [
          {
            path: "rounds/1/response.txt",
            sourcePath: "rounds/1/response.txt",
            category: "response",
            sha256: hashFile(response),
            bytes: fs.statSync(response).size,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  return hashFile(manifestPath);
}

function makeBundle(root: string, options: { mitRunden?: boolean } = {}): void {
  const runDir = path.join(root, "runs", "k1", "symbol");
  fs.mkdirSync(runDir, { recursive: true });
  const manifestSha256 = options.mitRunden ? makeRoundResponse(runDir) : null;
  writeJsonAtomic(path.join(runDir, "run-result.json"), {
    schemaVersion: "framework-run-result-v1",
    experiment: { id: "bundle-ingestion-test" },
    config: { provider: "mock", model: "mock/model" },
    runtime: {
      startedAt: "2026-07-29T12:00:00.000Z",
      finishedAt: "2026-07-29T12:00:01.000Z",
      durationMs: 1000,
    },
    terminal: { resume: "complete", outcome: "pass", reason: "test" },
    outcome: { pass: true },
    ...(manifestSha256
      ? { artifacts: { manifestPath: "artifacts/manifest.json", manifestSha256 } }
      : {}),
    c5: { klasse: "gruen" },
    llm: { calls: [], usage: { calls: 0, totalTokens: 0 } },
  });
  const manifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA,
    experimentId: "bundle-ingestion-test",
    runBundleManifestSha256: "a".repeat(64),
    runBundleContentSha256: "b".repeat(64),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: { provider: "mock" },
    status: "success",
    exitCode: 0,
    startedAt: "2026-07-29T12:00:00.000Z",
    finishedAt: "2026-07-29T12:00:01.000Z",
    durationMs: 1000,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      harnessGitSha: "c".repeat(40),
      sourceSha256: "d".repeat(64),
      sourceDirty: false,
      containerized: true,
    },
    files: inventoryFiles(root),
  };
  const manifestPath = path.join(root, "result-manifest.json");
  writeJsonAtomic(manifestPath, manifest);
  writeJsonAtomic(path.join(root, "_SUCCESS"), {
    schemaVersion: RESULT_SUCCESS_SCHEMA,
    resultManifestSha256: hashFile(manifestPath),
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("validiertes Result-Bundle wird idempotent als eine Herkunft ingestiert", async () => {
  const dataRoot = temporary("result-store");
  const bundleRoot = temporary("result-bundle");
  makeBundle(bundleRoot);
  const paths = resultStorePaths(dataRoot);
  fs.mkdirSync(path.dirname(paths.database), { recursive: true });
  const sqlite = openDatabase(paths.database);
  try {
    const first = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot,
    });
    assert.equal(first.importSummary.importedRuns, 1);
    assert.equal(first.receiptReused, false);
    const second = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot,
    });
    assert.equal(second.importSummary.importedRuns, 0);
    assert.equal(second.receiptReused, true);
    const counts = sqlite.query("SELECT COUNT(*) AS count FROM runs").get() as { count: number };
    assert.equal(counts.count, 1);
  } finally {
    sqlite.close();
  }
});

test("Bundle ohne _SUCCESS wird vor jedem Datenbankimport abgelehnt", async () => {
  const dataRoot = temporary("result-store");
  const bundleRoot = temporary("result-bundle");
  makeBundle(bundleRoot);
  fs.rmSync(path.join(bundleRoot, "_SUCCESS"));
  const paths = resultStorePaths(dataRoot);
  fs.mkdirSync(path.dirname(paths.database), { recursive: true });
  const sqlite = openDatabase(paths.database);
  try {
    await assert.rejects(
      ingestResultBundle({ sqlite, paths, repoRoot: process.cwd(), bundleRoot }),
      /_SUCCESS/,
    );
    const counts = sqlite.query("SELECT COUNT(*) AS count FROM runs").get() as { count: number };
    assert.equal(counts.count, 0);
  } finally {
    sqlite.close();
  }
});

const V3_EXPERIMENT_ID = "bundle-v3-test-0123456789ab";
const DATASET_BUNDLE_SHA = "1".repeat(64);
const CONFIG_SHA = "2".repeat(64);
const PROMPT_SHA = "3".repeat(64);
const CORPUS_SHA = "4".repeat(64);

interface V3Lauf {
  taskId: string;
  replicate: number;
  outcome: "pass" | "not-evaluable";
  startedAt: string;
}

function makeBundleV3(
  root: string,
  startedAt = "2026-08-21T12:00:00.000Z",
  options: {
    laeufe?: V3Lauf[];
    resume?: unknown;
    harnessGitSha?: string;
    finalization?: unknown;
    executionOverride?: unknown;
  } = {},
): void {
  const harnessGitSha = options.harnessGitSha ?? "c".repeat(40);
  const bundle = path.join(root, "bundle");
  writeJsonAtomic(path.join(bundle, "migration-plan.json"), {
    schemaVersion: "migration-plan-v1",
    matrixId: V3_EXPERIMENT_ID,
    createdAt: "2026-08-21T11:00:00.000Z",
    execution: { repetitions: 1, concurrency: 1, ordering: "deterministic", seed: "seed" },
    tasks: [{ taskPath: "tasks/acme__counter__useCounter.json" }],
    cells: [
      {
        id: "treatment",
        experimentId: V3_EXPERIMENT_ID,
        configuration: {
          provider: "mock",
          model: "mock/model",
          experimentConfigName: "bundle-v3-test",
          experimentConfigSha256: CONFIG_SHA,
          promptName: "baseline",
          promptDefinitionSha256: PROMPT_SHA,
        },
      },
    ],
    provenance: {
      lifecycle: "migration-lifecycle-v2",
      datasetId: "fixture-bundle-version",
      datasetBundleSha256: DATASET_BUNDLE_SHA,
      corpusSha256: CORPUS_SHA,
      inventorySha256: "5".repeat(64),
      registrySha256: "6".repeat(64),
      directions: ["vue@2->vue@3"],
      dependencyInputsSource: "dataset-bundle",
      dependencyInputsPath: "dependency-inputs",
      dependencyInputsSha256: "7".repeat(64),
      prompt: {
        name: "baseline",
        description: "Fixture",
        definitionSha256: PROMPT_SHA,
        snapshotPath: "experiment/prompt.json",
      },
      experimentConfig: {
        name: "bundle-v3-test",
        description: "Fixture",
        experimentConfigSha256: CONFIG_SHA,
        promptSha256: PROMPT_SHA,
        snapshotPath: "experiment/experiment.json",
      },
      experimentConfigSha256: CONFIG_SHA,
      promptSha256: PROMPT_SHA,
      harnessGitSha: "c".repeat(40),
      harnessGitDirtyAtPlan: false,
      compiledAt: "2026-08-21T11:00:00.000Z",
    },
  });
  writeJsonAtomic(path.join(bundle, "tasks", "acme__counter__useCounter.json"), {
    schemaVersion: "migration-task-v1",
    taskId: "acme__counter__useCounter",
    workspace: { dependencyKey: "acme__counter" },
  });
  writeJsonAtomic(path.join(bundle, "experiment", "experiment.json"), {
    schemaVersion: "experiment-config-v1",
    name: "bundle-v3-test",
    description: "Fixture",
    dataset: { id: "fixture-bundle-version", bundleSha256: DATASET_BUNDLE_SHA },
  });
  writeJsonAtomic(path.join(bundle, "experiment", "prompt.json"), {
    schemaVersion: "migration-prompt-v1",
    name: "baseline",
  });
  writeJsonAtomic(path.join(bundle, "run-manifest.json"), {
    schemaVersion: "experiment-run-bundle-v3",
    experimentId: V3_EXPERIMENT_ID,
  });
  if (options.laeufe) {
    for (const lauf of options.laeufe) {
      writeJsonAtomic(
        path.join(
          root,
          "runs",
          V3_EXPERIMENT_ID,
          `r${lauf.replicate}`,
          lauf.taskId,
          "run-result.json",
        ),
        {
          schemaVersion: "migration-run-result-v1",
          taskId: lauf.taskId,
          experiment: { id: V3_EXPERIMENT_ID },
          matrix: { id: V3_EXPERIMENT_ID, cellId: "treatment" },
          repetition: lauf.replicate,
          config: { provider: "mock", model: "mock/model" },
          runtime: { startedAt: lauf.startedAt, finishedAt: lauf.startedAt, durationMs: 1000 },
          terminal: {
            state: "finalized",
            resume: lauf.outcome === "pass" ? "complete" : "retryable",
            outcome: lauf.outcome,
            reason: "test",
          },
          outcome: { pass: lauf.outcome === "pass" },
          llm: { calls: [], usage: { calls: 0, totalTokens: 0 } },
        },
      );
    }
  } else {
    const runDir = path.join(root, "runs", "k1", "symbol");
    fs.mkdirSync(runDir, { recursive: true });
    writeJsonAtomic(path.join(runDir, "run-result.json"), {
      schemaVersion: "framework-run-result-v1",
      experiment: { id: V3_EXPERIMENT_ID },
      config: { provider: "mock", model: "mock/model" },
      runtime: { startedAt, finishedAt: startedAt, durationMs: 1000 },
      terminal: { resume: "complete", outcome: "pass", reason: "test" },
      outcome: { pass: true },
      c5: { klasse: "gruen" },
      llm: { calls: [], usage: { calls: 0, totalTokens: 0 } },
    });
  }
  const manifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA_V3,
    experimentId: V3_EXPERIMENT_ID,
    runBundleManifestSha256: "a".repeat(64),
    runBundleContentSha256: "b".repeat(64),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: { provider: "mock" },
    status: "success",
    exitCode: 0,
    startedAt,
    finishedAt: startedAt,
    durationMs: 1000,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      harnessGitSha,
      sourceSha256: "d".repeat(64),
      sourceDirty: false,
      containerized: true,
    },
    datasetId: "fixture-bundle-version",
    datasetBundleSha256: DATASET_BUNDLE_SHA,
    experimentConfigSha256: CONFIG_SHA,
    promptSha256: PROMPT_SHA,
    bundlePlanSha256: hashFile(path.join(bundle, "migration-plan.json")),
    imageDigest: "sha256:" + "e".repeat(64),
    ...(options.resume ? { resume: options.resume } : {}),
    ...(options.finalization ? { finalization: options.finalization } : {}),
    ...(options.executionOverride ? { executionOverride: options.executionOverride } : {}),
    files: inventoryFiles(root),
  };
  const manifestPath = path.join(root, "result-manifest.json");
  writeJsonAtomic(manifestPath, manifest);
  writeJsonAtomic(path.join(root, "_SUCCESS"), {
    schemaVersion: RESULT_SUCCESS_SCHEMA,
    resultManifestSha256: hashFile(manifestPath),
  });
}

function v3Store(): {
  paths: ReturnType<typeof resultStorePaths>;
  sqlite: ReturnType<typeof openDatabase>;
} {
  const paths = resultStorePaths(temporary("result-store"));
  fs.mkdirSync(path.dirname(paths.database), { recursive: true });
  return { paths, sqlite: openDatabase(paths.database) };
}

test("v3-Bundle materialisiert die Outbox und füllt die Provenienzspalten", async () => {
  const bundleRoot = temporary("result-bundle-v3");
  makeBundleV3(bundleRoot);
  const { paths, sqlite } = v3Store();
  try {
    const first = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot,
    });
    assert.equal(first.importSummary.importedRuns, 1);
    const outbox = path.join(paths.outbox, "runs", V3_EXPERIMENT_ID);
    assert.equal(first.experimentOutboxPath, outbox);
    for (const relative of [
      "bundle/migration-plan.json",
      "bundle/tasks/acme__counter__useCounter.json",
      "bundle/experiment/experiment.json",
      "bundle/experiment/prompt.json",
      "bundle/run-manifest.json",
    ]) {
      assert.equal(
        hashFile(path.join(outbox, ...relative.split("/"))),
        hashFile(path.join(bundleRoot, ...relative.split("/"))),
        relative,
      );
    }
    const marker = JSON.parse(fs.readFileSync(path.join(outbox, "experiment.json"), "utf8"));
    assert.equal(marker.schemaVersion, "experiment-ingested-v1");
    assert.equal(marker.experimentId, V3_EXPERIMENT_ID);
    assert.equal(marker.experimentConfigSha256, CONFIG_SHA);
    assert.equal(marker.datasetBundleSha256, DATASET_BUNDLE_SHA);
    assert.equal(marker.harnessGitSha, "c".repeat(40));
    const row = sqlite
      .query(
        `SELECT dataset_id, dataset_bundle_sha256, corpus_sha256, experiment_config_sha256,
                prompt_sha256, bundle_plan_sha256, image_digest FROM runs`,
      )
      .get() as Record<string, string>;
    assert.equal(row.dataset_id, "fixture-bundle-version");
    assert.equal(row.dataset_bundle_sha256, DATASET_BUNDLE_SHA);
    assert.equal(row.corpus_sha256, CORPUS_SHA);
    assert.equal(row.experiment_config_sha256, CONFIG_SHA);
    assert.equal(row.prompt_sha256, PROMPT_SHA);
    assert.equal(row.image_digest, "sha256:" + "e".repeat(64));
    assert.equal(
      row.bundle_plan_sha256,
      hashFile(path.join(bundleRoot, "bundle", "migration-plan.json")),
    );
    const second = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot,
    });
    assert.equal(second.receiptReused, true);
    assert.equal(second.importSummary.importedRuns, 0);
    const counts = sqlite.query("SELECT COUNT(*) AS count FROM runs").get() as { count: number };
    assert.equal(counts.count, 1);
  } finally {
    sqlite.close();
  }
});

test("zweiter Lauf derselben Config wird trotz gleicher Laufidentität eigenständig ingestiert", async () => {
  const erst = temporary("result-bundle-v3-a");
  const zweit = temporary("result-bundle-v3-b");
  makeBundleV3(erst, "2026-08-21T12:00:00.000Z");
  makeBundleV3(zweit, "2026-08-22T12:00:00.000Z");
  const { paths, sqlite } = v3Store();
  try {
    const a = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot: erst,
    });
    const b = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot: zweit,
    });
    assert.notEqual(a.resultManifestSha256, b.resultManifestSha256);
    assert.notEqual(a.receiptPath, b.receiptPath);
    assert.equal(b.receiptReused, false);
    assert.equal(b.importSummary.importedRuns, 1);
    const counts = sqlite.query("SELECT COUNT(*) AS count FROM runs").get() as { count: number };
    assert.equal(counts.count, 2);
  } finally {
    sqlite.close();
  }
});

test("--expect-config mit fremder experiment.json wird abgelehnt", async () => {
  const bundleRoot = temporary("result-bundle-v3-config");
  makeBundleV3(bundleRoot);
  const foreign = path.join(temporary("expect-config"), "experiment.json");
  fs.writeFileSync(foreign, '{"schemaVersion":"experiment-config-v1","name":"fremd"}\n');
  const { paths, sqlite } = v3Store();
  try {
    await assert.rejects(
      ingestResultBundle({
        sqlite,
        paths,
        repoRoot: process.cwd(),
        bundleRoot,
        expectConfigPath: foreign,
      }),
      /experiment.json passt nicht zum Result-Bundle/,
    );
    const counts = sqlite.query("SELECT COUNT(*) AS count FROM runs").get() as { count: number };
    assert.equal(counts.count, 0);
    assert.equal(fs.existsSync(path.join(paths.outbox, "runs", V3_EXPERIMENT_ID)), false);
  } finally {
    sqlite.close();
  }
});

test("abweichender Outbox-Marker blockiert eine widersprüchliche Ingestion", async () => {
  const bundleRoot = temporary("result-bundle-v3-marker");
  makeBundleV3(bundleRoot);
  const { paths, sqlite } = v3Store();
  try {
    writeJsonAtomic(path.join(paths.outbox, "runs", V3_EXPERIMENT_ID, "experiment.json"), {
      schemaVersion: "experiment-ingested-v1",
      experimentId: V3_EXPERIMENT_ID,
      experimentConfigSha256: "9".repeat(64),
      datasetBundleSha256: DATASET_BUNDLE_SHA,
      harnessGitSha: "c".repeat(40),
      ingestedAt: "2026-08-20T00:00:00.000Z",
    });
    await assert.rejects(
      ingestResultBundle({ sqlite, paths, repoRoot: process.cwd(), bundleRoot }),
      /Vorhandener Outbox-Marker widerspricht/,
    );
  } finally {
    sqlite.close();
  }
});

test("Rundenantworten werden als run_files der Kategorie response ingestiert", async () => {
  const dataRoot = temporary("result-store");
  const bundleRoot = temporary("result-bundle");
  makeBundle(bundleRoot, { mitRunden: true });
  const paths = resultStorePaths(dataRoot);
  fs.mkdirSync(path.dirname(paths.database), { recursive: true });
  const sqlite = openDatabase(paths.database);
  try {
    await ingestResultBundle({ sqlite, paths, repoRoot: process.cwd(), bundleRoot });
    const zeilen = sqlite
      .query("SELECT category, side, role, relative_path, byte_len FROM run_files")
      .all() as Array<Record<string, unknown>>;
    assert.deepEqual(zeilen, [
      {
        category: "response",
        side: "after",
        role: "model",
        relative_path: "rounds/1/response.txt",
        byte_len: "// === EDIT: src/a.ts ===\n".length,
      },
    ]);
  } finally {
    sqlite.close();
  }
});

test("Bundle ohne rounds/ bleibt ohne run_files", async () => {
  const dataRoot = temporary("result-store");
  const bundleRoot = temporary("result-bundle");
  makeBundle(bundleRoot);
  const paths = resultStorePaths(dataRoot);
  fs.mkdirSync(path.dirname(paths.database), { recursive: true });
  const sqlite = openDatabase(paths.database);
  try {
    const ingestion = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot,
    });
    assert.equal(ingestion.importSummary.importedRuns, 1);
    const counts = sqlite.query("SELECT COUNT(*) AS count FROM run_files").get() as {
      count: number;
    };
    assert.equal(counts.count, 0);
  } finally {
    sqlite.close();
  }
});

const TASK_A = "acme__counter__useCounter";
const TASK_B = "acme__timer__useTimer";
const VOLLLAUF: V3Lauf[] = [
  { taskId: TASK_A, replicate: 1, outcome: "pass", startedAt: "2026-09-10T12:00:00.000Z" },
  { taskId: TASK_B, replicate: 2, outcome: "not-evaluable", startedAt: "2026-09-10T12:00:01.000Z" },
];

/** Auswahl, wie sie `resume-plan` aus dem Vollauf erzeugt: der abgestürzte Lauf. */
function resumeManifest(
  quelle: { resultManifestSha256: string },
  runs = [{ taskId: TASK_B, replicate: 2 }],
) {
  return {
    sourceExperimentId: V3_EXPERIMENT_ID,
    sourceResultManifestSha256: quelle.resultManifestSha256,
    sourceRunBundleContentSha256: "b".repeat(64),
    selectionSha256: resumeSelectionSha256({ runs }),
    runs,
  };
}

async function ingestVolllauf(
  paths: ReturnType<typeof resultStorePaths>,
  sqlite: ReturnType<typeof openDatabase>,
) {
  const bundleRoot = temporary("result-bundle-v3-voll");
  makeBundleV3(bundleRoot, "2026-09-10T12:00:00.000Z", { laeufe: VOLLLAUF });
  return ingestResultBundle({ sqlite, paths, repoRoot: process.cwd(), bundleRoot });
}

function resumeBundle(
  name: string,
  resume: unknown,
  lauf: V3Lauf,
  executionOverride?: unknown,
): string {
  const root = temporary(name);
  // Fortsetzungsläufe laufen auf einem neueren Harness als der Vollauf.
  makeBundleV3(root, lauf.startedAt, {
    laeufe: [lauf],
    resume,
    harnessGitSha: "f".repeat(40),
    executionOverride,
  });
  return root;
}

test("Fortsetzungsbundle ersetzt den abgestürzten Lauf und bleibt idempotent", async () => {
  const { paths, sqlite } = v3Store();
  try {
    const voll = await ingestVolllauf(paths, sqlite);
    assert.equal(voll.importSummary.importedRuns, 2);
    assert.equal(voll.supersession.totalSuperseded, 0);
    const marker = path.join(paths.outbox, "runs", V3_EXPERIMENT_ID, "experiment.json");
    const markerVorher = fs.readFileSync(marker, "utf8");

    const executionOverride = { concurrency: { configured: 1, effective: 12, source: "env" } };
    const resumeRoot = resumeBundle(
      "result-bundle-v3-resume",
      resumeManifest(voll),
      { taskId: TASK_B, replicate: 2, outcome: "pass", startedAt: "2026-09-11T12:00:00.000Z" },
      executionOverride,
    );
    const fortsetzung = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot: resumeRoot,
    });

    assert.equal(fortsetzung.importSummary.importedRuns, 1);
    assert.equal(fortsetzung.supersession.supersededRuns, 1);
    assert.equal(fortsetzung.supersession.totalSuperseded, 1);
    assert.equal(
      fortsetzung.experimentOutboxPath,
      path.join(
        paths.outbox,
        "runs",
        V3_EXPERIMENT_ID,
        "resume",
        fortsetzung.resultManifestSha256.slice(0, 12),
      ),
    );
    assert.equal(fs.readFileSync(marker, "utf8"), markerVorher);

    const zeilen = sqlite
      .query(
        `SELECT id, artifact_id, replicate, terminal_outcome, superseded_by_run_id
         FROM runs ORDER BY id`,
      )
      .all() as Array<Record<string, unknown>>;
    assert.equal(zeilen.length, 3);
    assert.equal(zeilen[1]!.artifact_id, TASK_B);
    assert.equal(zeilen[1]!.terminal_outcome, "not-evaluable");
    assert.equal(zeilen[1]!.superseded_by_run_id, zeilen[2]!.id);
    assert.equal(zeilen[0]!.superseded_by_run_id, null);
    assert.equal(zeilen[2]!.superseded_by_run_id, null);
    const aktiv = sqlite
      .query("SELECT COUNT(*) AS count FROM runs WHERE superseded_by_run_id IS NULL")
      .get() as { count: number };
    assert.equal(aktiv.count, 2);
    const receipt = JSON.parse(fs.readFileSync(fortsetzung.receiptPath, "utf8"));
    assert.equal(receipt.resume.sourceExperimentId, V3_EXPERIMENT_ID);
    assert.equal(receipt.resume.runs, 1);
    assert.deepEqual(receipt.executionOverride, executionOverride);
    assert.equal(receipt.supersession.supersededRuns, 1);

    const nochmal = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot: resumeRoot,
    });
    assert.equal(nochmal.receiptReused, true);
    assert.equal(nochmal.importSummary.importedRuns, 0);
    assert.equal(nochmal.supersession.supersededRuns, 0);
    assert.equal(nochmal.supersession.totalSuperseded, 1);
  } finally {
    sqlite.close();
  }
});

test("Fortsetzungsbundle ohne eingespielten Quelllauf wird abgelehnt", async () => {
  const { paths, sqlite } = v3Store();
  try {
    const resumeRoot = resumeBundle(
      "result-bundle-v3-resume-ohne-quelle",
      resumeManifest({ resultManifestSha256: "9".repeat(64) }),
      { taskId: TASK_B, replicate: 2, outcome: "pass", startedAt: "2026-09-11T12:00:00.000Z" },
    );
    await assert.rejects(
      ingestResultBundle({ sqlite, paths, repoRoot: process.cwd(), bundleRoot: resumeRoot }),
      /Quelllauf des Fortsetzungsbundles ist nicht eingespielt/,
    );
    const counts = sqlite.query("SELECT COUNT(*) AS count FROM runs").get() as { count: number };
    assert.equal(counts.count, 0);
  } finally {
    sqlite.close();
  }
});

test("Fortsetzungsbundle ohne ersetzbare Zeile wird abgelehnt", async () => {
  const { paths, sqlite } = v3Store();
  try {
    const voll = await ingestVolllauf(paths, sqlite);
    const resumeRoot = resumeBundle(
      "result-bundle-v3-resume-falsch",
      resumeManifest(voll, [{ taskId: TASK_A, replicate: 1 }]),
      { taskId: TASK_A, replicate: 1, outcome: "pass", startedAt: "2026-09-11T12:00:00.000Z" },
    );
    await assert.rejects(
      ingestResultBundle({ sqlite, paths, repoRoot: process.cwd(), bundleRoot: resumeRoot }),
      /Fortsetzungsbundle passt nicht zum Store/,
    );
    const counts = sqlite.query("SELECT COUNT(*) AS count FROM runs").get() as { count: number };
    assert.equal(counts.count, 2);
  } finally {
    sqlite.close();
  }
});

test("applyRunSupersession leitet die Ersetzung aus den Daten ab und ist idempotent", async () => {
  const { paths, sqlite } = v3Store();
  try {
    const voll = await ingestVolllauf(paths, sqlite);
    const resumeRoot = resumeBundle("result-bundle-v3-resume-daten", resumeManifest(voll), {
      taskId: TASK_B,
      replicate: 2,
      outcome: "pass",
      startedAt: "2026-09-11T12:00:00.000Z",
    });
    await ingestResultBundle({ sqlite, paths, repoRoot: process.cwd(), bundleRoot: resumeRoot });
    sqlite.query("UPDATE runs SET superseded_by_run_id = NULL").run();

    const erst = applyRunSupersession(sqlite);
    assert.deepEqual(erst, { supersededRuns: 1, totalSuperseded: 1 });
    const zweit = applyRunSupersession(sqlite, { experimentId: V3_EXPERIMENT_ID });
    assert.deepEqual(zweit, { supersededRuns: 0, totalSuperseded: 1 });
  } finally {
    sqlite.close();
  }
});

test("Kette Ursprung → partiell finalisierte Fortsetzung → Fortsetzung: je Lauf bleibt der jüngste aktiv", async () => {
  const { paths, sqlite } = v3Store();
  try {
    const ursprungRoot = temporary("result-bundle-v3-kette-ursprung");
    makeBundleV3(ursprungRoot, "2026-09-10T12:00:00.000Z", {
      laeufe: [
        ...VOLLLAUF,
        {
          taskId: TASK_A,
          replicate: 2,
          outcome: "not-evaluable",
          startedAt: "2026-09-10T12:00:00.000Z",
        },
      ],
    });
    const ursprung = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot: ursprungRoot,
    });

    // Fortsetzung 1 bricht ab: A#2 ist fertig, B#2 trägt den nachgetragenen retryable-Eintrag.
    const auswahl1 = [
      { taskId: TASK_A, replicate: 2 },
      { taskId: TASK_B, replicate: 2 },
    ];
    const resume1Root = temporary("result-bundle-v3-kette-resume1");
    makeBundleV3(resume1Root, "2026-09-11T12:00:00.000Z", {
      laeufe: [
        { taskId: TASK_A, replicate: 2, outcome: "pass", startedAt: "2026-09-11T12:00:05.000Z" },
        {
          taskId: TASK_B,
          replicate: 2,
          outcome: "not-evaluable",
          startedAt: "2026-09-11T12:00:05.000Z",
        },
      ],
      resume: resumeManifest(ursprung, auswahl1),
      finalization: {
        mode: "partial",
        finalizedAt: "2026-09-11T13:00:00.000Z",
        reason: "cost-cap",
        plannedRuns: 2,
        completedRuns: 1,
        abortedRuns: 1,
        discardedRuns: 0,
      },
    });
    const resume1 = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot: resume1Root,
    });
    assert.equal(resume1.supersession.supersededRuns, 2);

    // Fortsetzung 2 nimmt das partielle Fortsetzungsbundle als Quelle.
    const resume2Root = resumeBundle(
      "result-bundle-v3-kette-resume2",
      resumeManifest(resume1, [{ taskId: TASK_B, replicate: 2 }]),
      { taskId: TASK_B, replicate: 2, outcome: "pass", startedAt: "2026-09-12T12:00:00.000Z" },
    );
    const resume2 = await ingestResultBundle({
      sqlite,
      paths,
      repoRoot: process.cwd(),
      bundleRoot: resume2Root,
    });
    assert.equal(resume2.supersession.supersededRuns, 2);
    assert.equal(resume2.supersession.totalSuperseded, 3);

    const aktiv = sqlite
      .query(
        `SELECT artifact_id AS taskId, replicate, terminal_outcome AS outcome, started_at AS startedAt
         FROM runs WHERE superseded_by_run_id IS NULL ORDER BY artifact_id, replicate`,
      )
      .all() as Array<Record<string, unknown>>;
    assert.deepEqual(
      aktiv.map((row) => `${row.taskId}#${row.replicate} ${row.outcome} ${row.startedAt}`),
      [
        `${TASK_A}#1 pass 2026-09-10T12:00:00.000Z`,
        `${TASK_A}#2 pass 2026-09-11T12:00:05.000Z`,
        `${TASK_B}#2 pass 2026-09-12T12:00:00.000Z`,
      ],
    );
    const b2 = sqlite
      .query(
        `SELECT id, superseded_by_run_id AS ersatz FROM runs
         WHERE artifact_id = ? AND replicate = 2 ORDER BY started_at`,
      )
      .all(TASK_B) as Array<{ id: number; ersatz: number | null }>;
    assert.equal(b2.length, 3);
    assert.equal(b2[0]!.ersatz, b2[2]!.id);
    assert.equal(b2[1]!.ersatz, b2[2]!.id);
    assert.deepEqual(applyRunSupersession(sqlite), { supersededRuns: 0, totalSuperseded: 3 });
  } finally {
    sqlite.close();
  }
});
