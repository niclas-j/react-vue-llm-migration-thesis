import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  MIGRATION_PLAN_SCHEMA,
  MIGRATION_TASK_SCHEMA,
  RUN_BUNDLE_SCHEMA,
  VllmManagerClient,
  VllmWarmupFailed,
  hashFile,
  replayRunFrom,
  resumeRunKey,
  sealRunBundle,
  validateResultBundle,
  vllmStartupFailures,
} from "../../experiment-core/src/index.js";
import { startMockVllmManager } from "./mock-vllm-manager.js";
import { assertOutputStartsClean, executeMigrationRun } from "./run-support.js";
import { writePrewarmedStoreState } from "./prewarmed-stores.js";
import { runContainerExperiment } from "./runner.js";
import { NO_EDIT_NUDGE, NO_EDIT_OUTPUT_MESSAGE } from "./edit-error-feedback.js";

const roots: string[] = [];
/** Ein Lauf setzt `process.env.TMPDIR` prozessweit auf ein Verzeichnis unter seinem workRoot; ohne
 *  die früh gemerkte Basis legten Folgetests ihre Wurzeln in bereits gelöschten Bäumen an. */
const TEMPORARY_BASE = os.tmpdir();

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(TEMPORARY_BASE, `${name}-`));
  roots.push(root);
  return root;
}

function smokeBundle(root: string): void {
  sealRunBundle(root, {
    schemaVersion: RUN_BUNDLE_SCHEMA,
    experimentId: "container-smoke",
    createdAt: "2026-07-29T12:00:00.000Z",
    harnessGitSha: "a".repeat(40),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1, shardId: "smoke-1" },
    configuration: { provider: "mock", externalCalls: false },
  });
}

/** Voranalyse-Promptfelder wie sie der Task-Compiler ablegt: Framework-Mustaches bereits ersetzt. */
const PRE_ANALYSIS_SYSTEM =
  "Du bist ein erfahrener vue-Entwickler und planst die Migration einer vue-Einheit nach vue. " +
  "Du schreibst einen knappen, konkreten Migrationsplan für einen anderen Entwickler.";
const PRE_ANALYSIS_INSTRUCTION =
  "Schreibe auf Basis der obigen Aufgabe einen knappen Migrationsplan (maximal 40 Zeilen).";
const PRE_ANALYSIS_PLACEBO =
  "Allgemeiner Leitfaden für die Migration von vue nach vue:\n" +
  "- Beginne bei den Blättern des Import-Graphen.\n" +
  "- Öffentliche API und Verhalten bleiben unverändert.";
const PRE_ANALYSIS_PLAN = "1. unit.ts zuerst.\n2. State bleibt lokal.";

/**
 * Ein Planbaum fuer `executeMigrationRun` — den Ablauf, den beide Containerpfade teilen. Ein
 * Run-Manifest braucht er nicht: Migrationen werden nicht mehr als Run-Bundle angeliefert,
 * sondern im Container aus `experiment.json` + Datensatz-Bundle kompiliert.
 */
function migrationBundle(
  root: string,
  options: {
    mixedObjectives?: boolean;
    fixpack?: boolean;
    preAnalysis?: { mode: "brief" | "placebo"; testVisibility?: "none" | "always" };
    llmMaxAttempts?: number;
  } = {},
): void {
  fs.mkdirSync(path.join(root, "tasks", "unit"), { recursive: true });
  fs.mkdirSync(path.join(root, "workspaces", "unit"), { recursive: true });
  fs.mkdirSync(path.join(root, "sources"), { recursive: true });
  fs.mkdirSync(path.join(root, "qualification"), { recursive: true });
  fs.writeFileSync(path.join(root, "sources", "unit.ts"), "export const unit = 1;\n");
  fs.writeFileSync(path.join(root, "workspaces", "unit", "unit.ts"), "export const unit = 0;\n");
  fs.writeFileSync(
    path.join(root, "workspaces", "unit", "unit.test.ts"),
    "export const contract = true;\n",
  );
  fs.writeFileSync(path.join(root, "qualification", "unit.json"), "{}\n");
  fs.writeFileSync(
    path.join(root, "tasks", "unit", "task.json"),
    `${JSON.stringify(
      {
        schemaVersion: MIGRATION_TASK_SCHEMA,
        taskId: "unit",
        stage: "S1",
        objective: {
          source: { name: "vue", version: "2" },
          target: { name: "vue", version: "3" },
        },
        entry: { sourcePath: "sources/unit.ts", targetPath: "unit.ts", symbol: "unit" },
        workspace: {
          layerPath: "workspaces/unit",
          dependencyKey: "unit",
          packageRoot: ".",
          initialization: [{ sourcePath: "sources/unit.ts", targetPath: "unit.ts" }],
        },
        sourceFiles: [{ path: "sources/unit.ts", targetPath: "unit.ts", role: "entry" }],
        allowedFiles: ["unit.ts"],
        response: {
          format: "search-replace",
          allowFullFileFallback: false,
          allowAdditionalStyleFiles: false,
          importRewrite: null,
        },
        prompt: {
          system: "System",
          initial: "Initial",
          retryStatic: "{{ERROR}} {{CURRENT_FILES}}",
          retryAssertion: "{{FAILURES}} {{CURRENT_FILES}}",
        },
        tests: {
          runner: "vitest",
          files: ["unit.test.ts"],
          timeoutMs: 1000,
          packageRoot: ".",
          plan: { runner: "vitest" },
          preScripts: [],
          postPass: false,
        },
        qualification: {
          kind: "eligibility",
          artifactPath: "qualification/unit.json",
          artifactSha256: hashFile(path.join(root, "qualification", "unit.json")),
          protectedFiles: [
            {
              path: "unit.test.ts",
              sha256: hashFile(path.join(root, "workspaces", "unit", "unit.test.ts")),
              normalization: "bytes",
            },
          ],
        },
        provenance: {},
      },
      null,
      2,
    )}\n`,
  );
  if (options.fixpack) {
    const taskPath = path.join(root, "tasks", "unit", "task.json");
    const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
    task.objective.target = { name: "react", version: null };
    task.response = {
      ...task.response,
      format: "full-files",
      moduleClosureFeedback: "on",
      jsxExtensionRename: "on",
    };
    fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  }
  if (options.preAnalysis) {
    const taskPath = path.join(root, "tasks", "unit", "task.json");
    const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
    task.response = {
      ...task.response,
      preAnalysis: options.preAnalysis.mode,
      ...(options.preAnalysis.testVisibility === undefined
        ? {}
        : { preAnalysisTestVisibility: options.preAnalysis.testVisibility }),
    };
    task.prompt = {
      ...task.prompt,
      initial: "Initial\n\n{{PRE_ANALYSIS_BLOCK}}{{VISIBLE_TESTS_BLOCK}}",
      preAnalysisSystem: PRE_ANALYSIS_SYSTEM,
      preAnalysisInstruction: PRE_ANALYSIS_INSTRUCTION,
      preAnalysisPlacebo: PRE_ANALYSIS_PLACEBO,
    };
    fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  }
  if (options.mixedObjectives) {
    fs.mkdirSync(path.join(root, "tasks", "cross"), { recursive: true });
    fs.mkdirSync(path.join(root, "workspaces", "cross"), { recursive: true });
    fs.writeFileSync(path.join(root, "sources", "cross.tsx"), "export const cross = 1;\n");
    fs.writeFileSync(
      path.join(root, "workspaces", "cross", "cross.tsx"),
      "export const cross = 0;\n",
    );
    fs.writeFileSync(
      path.join(root, "workspaces", "cross", "cross.test.ts"),
      "export const contract = true;\n",
    );
    fs.writeFileSync(path.join(root, "qualification", "cross.json"), "{}\n");
    const cross = JSON.parse(
      fs.readFileSync(path.join(root, "tasks", "unit", "task.json"), "utf8"),
    );
    cross.taskId = "cross";
    cross.objective = {
      source: { name: "react", version: null },
      target: { name: "vue", version: null },
    };
    cross.entry = { sourcePath: "sources/cross.tsx", targetPath: "cross.tsx", symbol: "cross" };
    cross.workspace = {
      layerPath: "workspaces/cross",
      dependencyKey: "cross",
      packageRoot: ".",
      initialization: [{ sourcePath: "sources/cross.tsx", targetPath: "cross.tsx" }],
    };
    cross.sourceFiles = [{ path: "sources/cross.tsx", targetPath: "cross.tsx", role: "entry" }];
    cross.allowedFiles = ["cross.tsx"];
    cross.qualification = {
      kind: "freeze",
      artifactPath: "qualification/cross.json",
      artifactSha256: hashFile(path.join(root, "qualification", "cross.json")),
      protectedFiles: [
        {
          path: "cross.test.ts",
          sha256: hashFile(path.join(root, "workspaces", "cross", "cross.test.ts")),
          normalization: "bytes",
        },
      ],
    };
    fs.writeFileSync(
      path.join(root, "tasks", "cross", "task.json"),
      `${JSON.stringify(cross, null, 2)}\n`,
    );
  }
  fs.writeFileSync(
    path.join(root, "migration-plan.json"),
    `${JSON.stringify(
      {
        schemaVersion: MIGRATION_PLAN_SCHEMA,
        matrixId: "migration-test",
        createdAt: "2026-07-29T12:00:00.000Z",
        execution: {
          repetitions: 1,
          concurrency: 1,
          ordering: "task-major-rotating",
          seed: "test",
        },
        tasks: [
          { taskPath: "tasks/unit/task.json" },
          ...(options.mixedObjectives ? [{ taskPath: "tasks/cross/task.json" }] : []),
        ],
        cells: [
          {
            id: "default",
            experimentId: "migration-test",
            title: "Test",
            description: "Lokaler Vertragstest",
            tags: [],
            promptPrefix: null,
            configuration: {
              provider: "openai-compatible",
              model: "mock/Qwen-Test",
              temperature: 0,
              maxOutputTokens: 100,
              thinking: "disabled",
              reasoningEffort: "high",
              budgetN: 1,
              budgetM: 1,
              requestTimeoutMs: 1000,
              llmMaxAttempts: options.llmMaxAttempts ?? 1,
              llmBackoffBaseMs: 0,
            },
          },
        ],
        provenance: { datasetId: "dataset-test-v1", corpusSha256: "c".repeat(64) },
      },
      null,
      2,
    )}\n`,
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vllmStartupFailures.reset();
});

test("Smoke-Operation erzeugt ein vollständig validierbares Result-Bundle", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  smokeBundle(bundle);
  const code = await runContainerExperiment({
    bundleRoot: bundle,
    outputRoot: output,
    workRoot: work,
    env: {
      HARNESS_GIT_SHA: "a".repeat(40),
      HARNESS_SOURCE_DIRTY: "true",
      HARNESS_SOURCE_SHA256: "b".repeat(64),
    },
  });
  assert.equal(code, 0);
  const checked = validateResultBundle(output);
  assert.equal(checked.manifest.status, "success");
  assert.equal(checked.manifest.execution.shardId, "smoke-1");
  assert.equal(fs.existsSync(path.join(output, "_SUCCESS")), true);
});

test("Vorhandene Ergebnisse werden nie überschrieben", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  smokeBundle(bundle);
  fs.writeFileSync(path.join(output, "fremd.txt"), "bestehend");
  await assert.rejects(
    async () =>
      runContainerExperiment({
        bundleRoot: bundle,
        outputRoot: output,
        workRoot: work,
      }),
    /Ausgabeverzeichnis muss neu sein/,
  );
});

test("Dateien des Queue-Runners zählen weder als vorhandene Ergebnisse noch ins Result-Manifest", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  smokeBundle(bundle);
  const runnerFiles = ["job.log", "job-status.json", "job-events.jsonl", ".job-status-k3_x9a1b"];
  for (const name of runnerFiles) {
    fs.writeFileSync(path.join(output, name), '{"phase":"unguarded"}\n');
    // Der Runner schreibt mit eigener UID und Modus 0600: Der Container darf sie nicht lesen müssen.
    fs.chmodSync(path.join(output, name), 0o000);
  }
  const code = await runContainerExperiment({
    bundleRoot: bundle,
    outputRoot: output,
    workRoot: work,
    env: {
      HARNESS_GIT_SHA: "a".repeat(40),
      HARNESS_SOURCE_DIRTY: "true",
      RUNNING_IN_CONTAINER: "true",
    },
  });
  assert.equal(code, 0);
  const inventoried = validateResultBundle(output).manifest.files.map((entry) => entry.path);
  for (const name of runnerFiles) assert.equal(inventoried.includes(name), false, name);

  // Nach Containerende schreibt der Runner den Status fort, der Archivierer ergänzt seinen Marker.
  fs.chmodSync(path.join(output, "job-status.json"), 0o600);
  fs.writeFileSync(path.join(output, "job-status.json"), '{"phase":"finished"}\n');
  fs.rmSync(path.join(output, ".job-status-k3_x9a1b"));
  fs.writeFileSync(path.join(output, ".vllm-archive-complete.json"), "{}\n");
  assert.equal(validateResultBundle(output).manifest.status, "success");
});

test("Archivmarker und ähnlich benannte Dateien gelten weiter als vorhandene Ergebnisse", () => {
  for (const name of [
    ".vllm-archive-complete.json",
    "job-status.json.bak",
    ".job-status-",
    "_SUCCESS",
  ]) {
    const output = temporary("result-bundle");
    fs.writeFileSync(path.join(output, name), "{}\n");
    assert.throws(() => assertOutputStartsClean(output), /Ausgabeverzeichnis muss neu sein/, name);
  }
  const output = temporary("result-bundle");
  fs.mkdirSync(path.join(output, "job-status.json.d"));
  assert.throws(() => assertOutputStartsClean(output), /Ausgabeverzeichnis muss neu sein/);
});

test("Image- und Run-Bundle-Git-SHA müssen übereinstimmen", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  smokeBundle(bundle);
  await assert.rejects(
    async () =>
      runContainerExperiment({
        bundleRoot: bundle,
        outputRoot: output,
        workRoot: work,
        env: { HARNESS_GIT_SHA: "c".repeat(40) },
      }),
    /Image enthält/,
  );
});

test("derselbe Runner dry-runnt Versions- und Framework-Tasks in einem Plan", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  migrationBundle(bundle, { mixedObjectives: true });
  const code = await executeMigrationRun({
    bundleRoot: bundle,
    planPath: "migration-plan.json",
    outputRoot: output,
    workRoot: work,
    mode: "dry-run",
    env: {},
    lease: null,
  });
  assert.equal(code, 0);
  const summary = JSON.parse(
    fs.readFileSync(path.join(output, "migration-plan-summary.json"), "utf8"),
  );
  assert.equal(summary.taskCount, 2);
  assert.equal(summary.jobCount, 2);
});

test("Runner entfernt die entpackten Stores am Laufende, auch nach einem Fehler", async () => {
  for (const scheitert of [false, true]) {
    const bundle = temporary("run-bundle");
    const output = temporary("result-bundle");
    const work = temporary("container-work");
    migrationBundle(bundle);
    const prewarmed = path.join(work, "prewarmed");
    const dependencyRoot = path.join(prewarmed, "migration-dependencies");
    fs.mkdirSync(path.join(dependencyRoot, "unit", "tree"), { recursive: true });
    fs.mkdirSync(path.join(prewarmed, "migration-runtimes"), { recursive: true });
    // Manifest und Zustandsdatei gelten als schon entpackt; das Archiv muss nur existieren.
    fs.writeFileSync(path.join(dependencyRoot, "manifest.json"), "{}\n");
    const archive = path.join(work, "prewarmed-stores.tar.zst");
    fs.writeFileSync(archive, "");
    writePrewarmedStoreState(dependencyRoot, archive, ["unit"]);
    const run = executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "dry-run",
      env: { MIGRATION_PREWARMED_ARCHIVE: archive, MIGRATION_DEPENDENCY_ROOT: dependencyRoot },
      // Ohne Manager-URL scheitert eine geforderte Lease nach dem Entpacken.
      lease: scheitert ? { ttlSeconds: 60, required: true } : null,
    });
    if (scheitert) await assert.rejects(run, /vLLM-Lease ist gefordert/);
    else assert.equal(await run, 0);
    assert.equal(fs.existsSync(prewarmed), false);
    assert.equal(fs.existsSync(archive), true);
  }
});

test("Echter Manager-Lauf hält und protokolliert die Modell-Lease", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  migrationBundle(bundle);
  const manager = await startMockVllmManager();
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "dry-run",
      env: { VLLM_MANAGER_URL: manager.url, VLLM_MANAGER_TOKEN: manager.token },
      lease: { ttlSeconds: 60, required: true },
    });
    assert.equal(code, 0);
    const managerClient = new VllmManagerClient({
      baseUrl: manager.url,
      token: manager.token,
    });
    assert.equal((await managerClient.leaseStatus()).locked, false);
    const lease = JSON.parse(fs.readFileSync(path.join(output, "vllm-lease.json"), "utf8"));
    assert.equal(lease.acquired, true);
    assert.equal(lease.ttlSeconds, 60);
  } finally {
    await manager.close();
  }
});

test("universeller Runner führt einen lokalen Mock-Lauf mit Artefakten aus", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  const blockedTempRoot = temporary("blocked-temp");
  const blockedTemp = path.join(blockedTempRoot, "kein-verzeichnis");
  fs.writeFileSync(blockedTemp, "");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), {
    recursive: true,
  });
  migrationBundle(bundle);
  fs.chmodSync(path.join(bundle, "workspaces", "unit", "unit.ts"), 0o444);
  fs.chmodSync(path.join(bundle, "workspaces", "unit"), 0o555);
  const previousHarnessTmpdir = process.env.HARNESS_TMPDIR;
  process.env.HARNESS_TMPDIR = blockedTemp;
  const manager = await startMockVllmManager();
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 0);
    const runDir = path.join(output, "runs", "migration-test", "r1", "unit");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    assert.equal(result.schemaVersion, "migration-run-result-v1");
    assert.equal(result.matrix.id, "migration-test");
    assert.equal(result.dataset.id, "dataset-test-v1");
    assert.equal(result.dataset.corpusSha256, "c".repeat(64));
    assert.equal(result.llm.usage.calls, 1);
    assert.equal(result.runtime.harnessGitSha, "e".repeat(40));
    // Im Default aller Fixpack-Mechanismen trägt das run-result keine zusätzlichen Felder.
    for (const key of [
      "moduleClosureHints",
      "jsxRenames",
      "earlyTermination",
      "importRewrites",
      "llmRetries",
    ]) {
      assert.equal(key in result, false, key);
    }
    assert.equal(fs.existsSync(path.join(runDir, "artifacts", "code", "source", "unit.ts")), true);
    assert.equal(fs.existsSync(path.join(runDir, "artifacts", "code", "result", "unit.ts")), true);
    assert.equal(fs.existsSync(path.join(output, "vllm-lease.json")), false);
  } finally {
    await manager.close();
    fs.chmodSync(path.join(bundle, "workspaces", "unit"), 0o755);
    if (previousHarnessTmpdir === undefined) delete process.env.HARNESS_TMPDIR;
    else process.env.HARNESS_TMPDIR = previousHarnessTmpdir;
  }
});

test("Laufzeit-Override der concurrency wirkt auf den Pool und steht in der Zusammenfassung", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), { recursive: true });
  migrationBundle(bundle);
  const planBefore = fs.readFileSync(path.join(bundle, "migration-plan.json"), "utf8");
  const manager = await startMockVllmManager();
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
      concurrencyOverride: 4,
    });
    assert.equal(code, 0);
    const summary = JSON.parse(
      fs.readFileSync(path.join(output, "migration-plan-summary.json"), "utf8"),
    );
    assert.deepEqual(summary.concurrency, { configured: 1, effective: 4 });
    assert.ok(logs.some((line) => line.includes("concurrency zur Laufzeit überschrieben: 1 → 4")));
    assert.ok(logs.some((line) => line.includes("concurrency=4")));
    assert.equal(fs.readFileSync(path.join(bundle, "migration-plan.json"), "utf8"), planBefore);
  } finally {
    console.error = originalError;
    await manager.close();
  }
});

test("aktivierte Fixpack-Mechanismen greifen im Rundenlauf und landen im run-result", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), { recursive: true });
  migrationBundle(bundle, { fixpack: true });
  const manager = await startMockVllmManager({
    chatContent:
      'import { Inner } from "./Inner";\n\nexport const unit = () => <div>{Inner}</div>;\n',
  });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 0);
    const runDir = path.join(output, "runs", "migration-test", "r1", "unit");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    assert.deepEqual(result.jsxRenames, [{ round: 1, from: "unit.ts", to: "unit.tsx" }]);
    assert.deepEqual(result.moduleClosureHints, [
      {
        round: 1,
        message:
          "unit.tsx: `./Inner` importiert, aber im Workspace nicht vorhanden und nicht " +
          "ausgebbar — Import entfernen oder auf gelieferte Module beschränken.",
      },
    ]);
    assert.equal(fs.existsSync(path.join(runDir, "artifacts", "code", "result", "unit.tsx")), true);
  } finally {
    await manager.close();
  }
});

/** Rendert den Prompt des Arms framework50x2-qwen27b-always-15 im Rundenlauf des Framework-Tasks. */
async function crossRetryPrompts(testVisibility: "none" | "always"): Promise<string[]> {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  for (const key of ["unit", "cross"]) {
    fs.mkdirSync(path.join(dependencies, key, "tree", "node_modules"), { recursive: true });
  }
  migrationBundle(bundle, { mixedObjectives: true });
  const prompt = JSON.parse(
    fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../experiments/framework50x2-qwen27b-always-15/prompt.json",
      ),
      "utf8",
    ),
  );
  const taskPath = path.join(bundle, "tasks", "cross", "task.json");
  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  task.tests = { ...task.tests, files: ["cross.test.ts"] };
  task.prompt = {
    system: prompt.system,
    initial: prompt.initial,
    retryStatic: prompt.retryStatic,
    retryAssertion: prompt.retryAssertion,
  };
  fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  const planPath = path.join(bundle, "migration-plan.json");
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  plan.tasks = [{ taskPath: "tasks/cross/task.json" }];
  plan.cells[0].configuration = { ...plan.cells[0].configuration, budgetN: 2, testVisibility };
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const manager = await startMockVllmManager();
  try {
    await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    return manager.chatRequests.map((request) => String((request as any).messages[1].content));
  } finally {
    await manager.close();
  }
}

test("always zeigt die Zieltests im Framework-Strang auch in der Reparaturrunde", async () => {
  const zieltest = "### cross.test.ts\n```\nexport const contract = true;\n\n```";
  const sichtbar = await crossRetryPrompts("always");
  const verborgen = await crossRetryPrompts("none");
  assert.equal(sichtbar.length, 2);
  assert.equal(verborgen.length, 2);
  for (const runde of sichtbar) assert.ok(runde.includes(zieltest));
  for (const runde of verborgen) assert.equal(runde.includes("cross.test.ts"), false);
});

/** Ersatz für das Vitest-Binary der Abhängigkeitsschicht: besteht, sobald cross.tsx den Wert 2 trägt. */
const FAKE_VITEST = `#!/usr/bin/env node
const fs = require("node:fs");
const report = process.argv.find((arg) => arg.startsWith("--outputFile=")).slice("--outputFile=".length);
const pass = fs.readFileSync("cross.tsx", "utf8").includes("cross = 2");
fs.writeFileSync(
  report,
  JSON.stringify({
    numTotalTests: 1,
    numPassedTests: pass ? 1 : 0,
    numFailedTests: pass ? 0 : 1,
    success: pass,
    testResults: [
      {
        name: "cross.test.ts",
        status: pass ? "passed" : "failed",
        assertionResults: [
          {
            fullName: "cross ist 2",
            title: "cross ist 2",
            status: pass ? "passed" : "failed",
            failureMessages: pass ? [] : ["expected 1 to be 2"],
          },
        ],
      },
    ],
  }),
);
process.exit(pass ? 0 : 1);
`;

test("repairResponseFormat=search-replace: Runde 1 Vollausgabe, Runde 2 Edit, danach PASS", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  for (const key of ["unit", "cross"]) {
    fs.mkdirSync(path.join(dependencies, key, "tree", "node_modules", ".bin"), { recursive: true });
  }
  fs.writeFileSync(
    path.join(dependencies, "cross", "tree", "node_modules", ".bin", "vitest"),
    FAKE_VITEST,
    { mode: 0o755 },
  );
  migrationBundle(bundle, { mixedObjectives: true });
  const taskPath = path.join(bundle, "tasks", "cross", "task.json");
  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  task.tests = { ...task.tests, files: ["cross.test.ts"], timeoutMs: 20_000 };
  task.response = {
    ...task.response,
    format: "full-files",
    repairResponseFormat: "search-replace",
  };
  task.prompt = {
    ...task.prompt,
    system: "System Runde 1",
    retrySystem: "System Reparatur",
  };
  fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  const planPath = path.join(bundle, "migration-plan.json");
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  plan.tasks = [{ taskPath: "tasks/cross/task.json" }];
  plan.cells[0].configuration = {
    ...plan.cells[0].configuration,
    budgetN: 3,
    budgetM: 3,
    repairResponseFormat: "search-replace",
  };
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const manager = await startMockVllmManager({
    chatContents: [
      "// === FILE: cross.tsx ===\nexport const cross = 1;\nexport const rest = true;\n",
      "// === EDIT: cross.tsx ===\n<<<<<<< SEARCH\nexport const cross = 1;\n=======\n" +
        "export const cross = 2;\n>>>>>>> REPLACE\n",
    ],
  });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 0);
    const runDir = path.join(output, "runs", "migration-test", "r1", "cross");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    assert.equal(result.outcome.pass, true);
    assert.equal(result.rounds.length, 2);
    assert.equal(result.rounds[0].details.mode, "full-files");
    assert.equal(result.rounds[1].details.mode, "search-replace");
    assert.equal(result.rounds[1].details.angewendeteBloecke, 1);
    assert.equal(result.config.repairResponseFormat, "search-replace");
    assert.equal(result.response.repairResponseFormat, "search-replace");
    assert.equal(typeof result.prompt.retrySystemSha256, "string");
    assert.equal(
      fs.readFileSync(path.join(runDir, "artifacts", "code", "result", "cross.tsx"), "utf8"),
      "export const cross = 2;\nexport const rest = true;\n",
    );
    const systeme = manager.chatRequests.map((request) =>
      String((request as any).messages[0].content),
    );
    assert.deepEqual(systeme, ["System Runde 1", "System Reparatur"]);
  } finally {
    await manager.close();
  }
});

test("repairContext=conversation: append-only-Verlauf, nur geänderte Dateien, Formatanweisung einmal", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  for (const key of ["unit", "cross"]) {
    fs.mkdirSync(path.join(dependencies, key, "tree", "node_modules", ".bin"), { recursive: true });
  }
  fs.writeFileSync(
    path.join(dependencies, "cross", "tree", "node_modules", ".bin", "vitest"),
    FAKE_VITEST,
    { mode: 0o755 },
  );
  migrationBundle(bundle, { mixedObjectives: true });
  const taskPath = path.join(bundle, "tasks", "cross", "task.json");
  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  task.tests = { ...task.tests, files: ["cross.test.ts"], timeoutMs: 20_000 };
  task.response = {
    ...task.response,
    format: "full-files",
    repairResponseFormat: "search-replace",
    repairContext: "conversation",
  };
  task.prompt = {
    ...task.prompt,
    system: "System Runde 1",
    retrySystem: "System Reparatur",
    retryConversationStatic:
      "{{EDIT_FORMAT_BLOCK}}{{ERROR_KIND}}\n{{ERROR}}\n{{CONTEXT_FILES_BLOCK}}{{CHANGED_FILES_BLOCK}}Ende",
    retryConversationAssertion:
      "{{EDIT_FORMAT_BLOCK}}Fehlschläge:\n{{FAILURES}}\n{{FAILING_TEST_SOURCES}}{{CONTEXT_FILES_BLOCK}}{{CHANGED_FILES_BLOCK}}Ende",
    conversationEditFormat: "FORMAT: // === EDIT: <<<<<<< SEARCH ======= >>>>>>> REPLACE",
  };
  fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  const planPath = path.join(bundle, "migration-plan.json");
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  plan.tasks = [{ taskPath: "tasks/cross/task.json" }];
  plan.cells[0].configuration = {
    ...plan.cells[0].configuration,
    budgetN: 4,
    budgetM: 4,
    repairResponseFormat: "search-replace",
  };
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const edit = (from: number, to: number) =>
    `// === EDIT: cross.tsx ===\n<<<<<<< SEARCH\nexport const cross = ${from};\n=======\n` +
    `export const cross = ${to};\n>>>>>>> REPLACE\n`;
  const manager = await startMockVllmManager({
    chatContents: [
      "// === FILE: cross.tsx ===\nexport const cross = 1;\nexport const rest = true;\n",
      edit(1, 3),
      edit(3, 2),
    ],
  });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 0);
    const runDir = path.join(output, "runs", "migration-test", "r1", "cross");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    assert.equal(result.outcome.pass, true);
    assert.equal(result.rounds.length, 3);
    assert.equal(result.response.repairContext, "conversation");
    const requests = manager.chatRequests as Array<{
      messages: Array<{ role: string; content: string }>;
      prompt_cache_key?: string;
    }>;
    assert.deepEqual(
      requests.map((request) => request.messages.length),
      [2, 4, 6],
    );
    for (let i = 1; i < requests.length; i += 1) {
      assert.deepEqual(
        requests[i].messages.slice(0, requests[i - 1].messages.length),
        requests[i - 1].messages,
      );
    }
    assert.equal(requests[0].messages[0].content, "System Runde 1");
    const keys = new Set(requests.map((request) => request.prompt_cache_key));
    assert.equal(keys.size, 1);
    assert.match(String([...keys][0]), /^[0-9a-f]{32}$/);
    const [first, second] = [requests[1].messages[3].content, requests[2].messages[5].content];
    assert.ok(first.startsWith("FORMAT: "));
    assert.ok(!second.includes("FORMAT: "));
    assert.ok(first.includes("expected 1 to be 2"));
    // Runde 1 lieferte cross.tsx vollständig: unverändert, also nicht wiederholt.
    assert.ok(!first.includes("### ENTRY: cross.tsx"));
    // Nach dem Edit weicht der Arbeitsbaum vom zuletzt gezeigten Stand ab.
    assert.ok(
      second.includes(
        "### ENTRY: cross.tsx\n```\nexport const cross = 3;\nexport const rest = true;\n",
      ),
    );
    assert.ok(!second.includes("sources/"));
    const transcript = JSON.parse(
      fs.readFileSync(path.join(runDir, "artifacts", "conversation-transcript.json"), "utf8"),
    );
    assert.equal(transcript.messages.length, 7);
    assert.deepEqual(transcript.messages.slice(0, 6), requests[2].messages);
    assert.equal(result.repairConversation.messages, 7);
    assert.deepEqual(
      result.repairConversation.feedbacks.map((feedback: Record<string, unknown>) => [
        feedback.afterRound,
        feedback.changedFiles,
        feedback.editFormat ?? false,
      ]),
      [
        [1, [], true],
        [2, ["cross.tsx"], false],
      ],
    );
  } finally {
    await manager.close();
  }
});

async function toolLoopRun(
  toolCalls: Array<Array<{ name: string; arguments: Record<string, unknown> }> | null>,
  editTask: (task: Record<string, any>, bundle: string, dependencies: string) => void = () => {},
  managerOptions: { transientChatFailures?: number } = {},
  expectedCode = 0,
  budgetN = 8,
  fakeVitest: string = FAKE_VITEST,
) {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  for (const key of ["unit", "cross"]) {
    fs.mkdirSync(path.join(dependencies, key, "tree", "node_modules", ".bin"), { recursive: true });
  }
  fs.writeFileSync(
    path.join(dependencies, "cross", "tree", "node_modules", ".bin", "vitest"),
    fakeVitest,
    { mode: 0o755 },
  );
  migrationBundle(bundle, { mixedObjectives: true });
  const taskPath = path.join(bundle, "tasks", "cross", "task.json");
  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  task.tests = { ...task.tests, files: ["cross.test.ts"], timeoutMs: 20_000 };
  task.response = {
    ...task.response,
    format: "full-files",
    solverMode: "tool-loop",
    agentToolOutputMaxChars: 4000,
  };
  task.prompt = {
    system: "Agent-System",
    initial: "Agent-Initial\n\n{{AGENT_ENVIRONMENT_BLOCK}}",
  };
  editTask(task, bundle, path.join(dependencies, "cross", "tree"));
  fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  const planPath = path.join(bundle, "migration-plan.json");
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  plan.tasks = [{ taskPath: "tasks/cross/task.json" }];
  plan.cells[0].configuration = {
    ...plan.cells[0].configuration,
    budgetN,
    budgetM: 2,
    solverMode: "tool-loop",
    agentToolOutputMaxChars: 4000,
  };
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const manager = await startMockVllmManager({
    chatToolCalls: toolCalls,
    chatCachedTokens: 3,
    ...managerOptions,
  });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, expectedCode);
    const runDir = path.join(output, "runs", "migration-test", "r1", "cross");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    return { result, runDir, requests: manager.chatRequests as Array<Record<string, any>> };
  } finally {
    await manager.close();
  }
}

test("tool-loop: lesen, schreiben, grüne Tests mit Harness-Typecheck beenden (Grün-Stopp), Abschlussbewertung besteht", async () => {
  const { result, runDir, requests } = await toolLoopRun([
    [{ name: "read_file", arguments: { path: "cross.tsx" } }],
    [
      {
        name: "write_file",
        arguments: { path: "cross.tsx", content: "export const cross = 2;\n" },
      },
    ],
    [{ name: "run_tests", arguments: {} }],
    [{ name: "finish", arguments: { summary: "fertig" } }],
  ]);
  assert.equal(result.outcome.pass, true);
  // Tests grün, Typecheck auf dem Stand noch nicht gelaufen: der Harness prüft selbst und beendet;
  // der vorbereitete finish-Turn wird nicht mehr angefragt.
  assert.equal(result.agentLoop.endReason, "green");
  assert.equal(result.agentLoop.turns, 3);
  assert.equal(result.agentLoop.usedM, 1);
  assert.equal(result.agentLoop.autoTypechecks, 1);
  assert.deepEqual(result.agentLoop.greenStop, { turn: 3, usedM: 1 });
  assert.equal(result.agentLoop.integrity.ok, true);
  assert.deepEqual(result.agentLoop.writtenFiles, ["cross.tsx"]);
  assert.equal(result.agentLoop.tokens.cachedInput, 9);
  assert.equal(result.budget.usedN, 3);
  assert.equal(result.budget.usedM, 1);
  assert.equal(result.budget.nSaturated, false);
  assert.deepEqual(result.diagnostics.agentLoop, {
    endReason: "green",
    turns: 3,
    usedN: 3,
    usedM: 1,
    greenStop: { turn: 3, usedM: 1 },
    autoTypechecks: 1,
    toolCalls: { read_file: 1, write_file: 1, run_tests: 1 },
    rejectedWrites: 0,
    cachedInputTokens: 9,
    integrityRestored: [],
  });
  assert.equal(fs.existsSync(path.join(runDir, "agent-transcript.json")), false);
  assert.equal(
    fs.readFileSync(path.join(runDir, "artifacts", "code", "result", "cross.tsx"), "utf8"),
    "export const cross = 2;\n",
  );
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  assert.equal(transcript.schemaVersion, "agent-transcript-v1");
  assert.equal(transcript.turns.length, 3);
  assert.match(transcript.turns[2].toolCalls[0].output, /^Testlauf 1\/2: bestanden/);
  assert.equal(transcript.turns[2].toolCalls[0].autoTypecheck.ok, true);

  assert.equal(requests.length, 3);
  assert.equal(requests[0].tools.length, 8);
  assert.equal(requests[0].tool_choice, "auto");
  assert.match(requests[0].prompt_cache_key, /^[0-9a-f]{32}$/);
  assert.ok(requests.every((request) => request.prompt_cache_key === requests[0].prompt_cache_key));
  assert.equal(requests[0].messages[0].content, "Agent-System");
  assert.match(requests[0].messages[1].content, /Agent-Initial/);
  assert.match(requests[0].messages[1].content, /cross\.tsx/);
  assert.doesNotMatch(requests[0].messages[1].content, /\{\{AGENT_ENVIRONMENT_BLOCK\}\}/);
  for (let index = 1; index < requests.length; index += 1) {
    const previous = requests[index - 1].messages.map((message: unknown) =>
      JSON.stringify(message),
    );
    const current = requests[index].messages.map((message: unknown) => JSON.stringify(message));
    assert.deepEqual(current.slice(0, previous.length), previous);
    assert.equal(JSON.stringify(requests[index].tools), JSON.stringify(requests[0].tools));
  }
});

test("tool-loop mit agentCheckBudget=rounds: Prüfrunde = geprüfter Stand, Restbudget sichtbar, Grün-Stopp", async () => {
  const rounds = (task: Record<string, any>) => {
    task.response.agentCheckBudget = "rounds";
    task.response.agentMaxTurns = 8;
  };
  const write = (content: string) => ({
    name: "write_file",
    arguments: { path: "cross.tsx", content },
  });
  const { result, runDir, requests } = await toolLoopRun(
    [
      [write("export const cross = 1;\n")],
      [{ name: "run_typecheck", arguments: {} }],
      [{ name: "run_tests", arguments: {} }],
      [write("export const cross = 2;\n"), { name: "run_tests", arguments: {} }],
      [write("export const cross = 3;\n")],
      [{ name: "finish", arguments: {} }],
    ],
    rounds,
    {},
    0,
    2,
  );
  assert.equal(result.outcome.pass, true);
  // Der zweite Testlauf ist grün, der Harness-Typecheck ok: Ende in Turn 4 (Grün-Stopp).
  assert.equal(result.agentLoop.endReason, "green");
  assert.equal(result.agentLoop.turns, 4);
  assert.equal(result.agentLoop.usedN, 2);
  assert.equal(result.budget.usedN, 2);
  assert.equal(result.budget.usedM, 2);
  assert.equal(result.budget.nSaturated, true);
  assert.deepEqual(result.diagnostics.agentLoop, {
    endReason: "green",
    turns: 4,
    usedN: 2,
    usedM: 2,
    checkBudget: "rounds",
    usedChecks: 2,
    maxTurns: 8,
    checkBudgetExhausted: true,
    writesAfterCheckBudget: 0,
    greenStop: { turn: 4, usedChecks: 2, usedM: 2 },
    autoTypechecks: 1,
    toolCalls: { write_file: 2, run_typecheck: 1, run_tests: 2 },
    rejectedWrites: 0,
    cachedInputTokens: 12,
    integrityRestored: [],
  });
  assert.equal(
    fs.readFileSync(path.join(runDir, "artifacts", "code", "result", "cross.tsx"), "utf8"),
    "export const cross = 2;\n",
  );
  assert.match(
    requests[0].messages[1].content,
    /Budget: höchstens 2 Prüfrunden, 2 Testläufe \(run_tests\) und 8 Modell-Turns\. Eine Prüfrunde ist ein geprüfter Lösungsstand/,
  );
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  assert.match(
    transcript.turns[1].toolCalls[0].output,
    /^Prüfrunde 1\/2 · verbleibende Prüfrunden 1\nTypecheck/,
  );
  assert.match(
    transcript.turns[2].toolCalls[0].output,
    /^Prüfrunde 1\/2 \(gleicher Stand\) · verbleibende Prüfrunden 1\nTestlauf 1\/2: nicht bestanden/,
  );
  assert.match(
    transcript.turns[3].toolCalls[1].output,
    /^Prüfrunde 2\/2 · verbleibende Prüfrunden 0\nTestlauf 2\/2: bestanden/,
  );
  assert.equal(transcript.turns.length, 4);
});

test("tool-loop: grüne Tests ohne geschriebene Zieldatei beenden nicht (missing-output)", async () => {
  const { result, runDir } = await toolLoopRun(
    [
      [
        {
          name: "write_file",
          arguments: { path: "cross.tsx", content: "export const cross = 2;\n" },
        },
      ],
      [{ name: "run_tests", arguments: {} }],
      [{ name: "finish", arguments: {} }],
    ],
    (task) => {
      task.allowedFiles = [...task.allowedFiles, "extra.ts"];
    },
  );
  assert.equal(result.agentLoop.endReason, "finished");
  assert.equal(result.agentLoop.autoTypechecks, 1);
  assert.equal(result.failure.reason, "missing-output");
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  assert.match(
    transcript.turns[1].toolCalls[0].output,
    /^Testlauf 1\/2: bestanden.*\nHinweis: Tests und Typecheck grün, es fehlen noch Zieldateien \(ohne sie ist die Lösung unvollständig\): extra\.ts$/,
  );
});

test("tool-loop with agentFinishGuard=on: finish on an incomplete state is refused, the run ends green", async () => {
  const { result, runDir, requests } = await toolLoopRun(
    [
      [
        {
          name: "write_file",
          arguments: { path: "cross.tsx", content: "export const cross = 2;\n" },
        },
      ],
      [{ name: "finish", arguments: { summary: "fertig" } }],
      [{ name: "write_file", arguments: { path: "extra.ts", content: "export {};\n" } }],
      [{ name: "run_tests", arguments: {} }],
    ],
    (task) => {
      task.allowedFiles = [...task.allowedFiles, "extra.ts"];
      task.response.agentCheckBudget = "rounds";
      task.response.agentMaxTurns = 8;
      task.response.agentFinishGuard = "on";
    },
    {},
    0,
    3,
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.agentLoop.endReason, "green");
  assert.equal(result.agentLoop.turns, 4);
  assert.equal(result.agentLoop.rejectedFinishes, 1);
  assert.equal(result.agentLoop.summary, null);
  assert.deepEqual(result.diagnostics.agentLoop, {
    endReason: "green",
    turns: 4,
    usedN: 1,
    usedM: 1,
    checkBudget: "rounds",
    usedChecks: 1,
    maxTurns: 8,
    checkBudgetExhausted: false,
    writesAfterCheckBudget: 0,
    rejectedFinishes: 1,
    greenStop: { turn: 4, usedChecks: 1, usedM: 1 },
    autoTypechecks: 1,
    toolCalls: { write_file: 2, finish: 1, run_tests: 1 },
    rejectedWrites: 0,
    cachedInputTokens: 12,
    integrityRestored: [],
  });
  assert.match(
    requests[0].messages[1].content,
    /dann rufe finish auf\. Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind; finish wird vorher nur angenommen, wenn keine Prüfrunde oder kein Testlauf mehr übrig ist\.\n/,
  );
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  assert.equal(
    transcript.turns[1].toolCalls[0].output,
    "Fehler: finish abgelehnt, es fehlen noch Zieldateien: extra.ts. Schreibe sie und prüfe den Stand mit run_typecheck und run_tests. Verbleibend: 3 Prüfrunden, 2 Testläufe.",
  );
});

test("tool-loop with agentCheckBudget=rounds and without agentFinishGuard: finish ends the run, no counter", async () => {
  const { result, requests } = await toolLoopRun(
    [
      [
        {
          name: "write_file",
          arguments: { path: "cross.tsx", content: "export const cross = 1;\n" },
        },
      ],
      [{ name: "finish", arguments: {} }],
    ],
    (task) => {
      task.response.agentCheckBudget = "rounds";
      task.response.agentMaxTurns = 8;
    },
    {},
    0,
    3,
  );
  assert.equal(result.agentLoop.endReason, "finished");
  assert.equal(result.outcome.pass, false);
  assert.equal("rejectedFinishes" in result.agentLoop, false);
  assert.equal("rejectedFinishes" in result.diagnostics.agentLoop, false);
  assert.match(requests[0].messages[1].content, /dann rufe finish auf\.\n/);
});

test("tool-loop with agentFinishTool=off: no finish tool, the run ends green", async () => {
  const { result, requests } = await toolLoopRun(
    [
      [
        {
          name: "write_file",
          arguments: { path: "cross.tsx", content: "export const cross = 2;\n" },
        },
      ],
      [{ name: "run_tests", arguments: {} }],
    ],
    (task) => {
      task.response.agentCheckBudget = "rounds";
      task.response.agentMaxTurns = 8;
      task.response.agentFinishTool = "off";
    },
    {},
    0,
    3,
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.agentLoop.endReason, "green");
  assert.equal(result.agentLoop.finishTool, "off");
  assert.deepEqual(result.diagnostics.agentLoop, {
    endReason: "green",
    turns: 2,
    usedN: 1,
    usedM: 1,
    checkBudget: "rounds",
    usedChecks: 1,
    maxTurns: 8,
    checkBudgetExhausted: false,
    writesAfterCheckBudget: 0,
    finishTool: "off",
    greenStop: { turn: 2, usedChecks: 1, usedM: 1 },
    autoTypechecks: 1,
    toolCalls: { write_file: 1, run_tests: 1 },
    rejectedWrites: 0,
    cachedInputTokens: 6,
    integrityRestored: [],
  });
  assert.deepEqual(
    requests[0].tools.map((tool: { function: { name: string } }) => tool.function.name),
    ["list_files", "read_file", "grep", "write_file", "edit_file", "run_typecheck", "run_tests"],
  );
  const initial: string = requests[0].messages[1].content;
  assert.doesNotMatch(initial, /finish/);
  assert.match(initial, /Werkzeuge auf: list_files, .*, run_typecheck, run_tests\.\n/);
  assert.match(
    initial,
    /einen Testlauf\. Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind, oder wenn die Prüfrunden oder die Testläufe verbraucht sind\.\nAm Ende bewertet der Harness den Arbeitsbaum mit dem Typecheck und allen Bewertungstests\.$/,
  );
});

test("tool-loop with agentFinishTool=off: the run ends budget-n after the last check round, the final evaluation fails", async () => {
  const write = (content: string) => ({
    name: "write_file",
    arguments: { path: "cross.tsx", content },
  });
  const { result, requests } = await toolLoopRun(
    [
      [write("export const cross = 1;\n")],
      [{ name: "run_tests", arguments: {} }],
      [write("export const cross = 3;\n"), { name: "run_typecheck", arguments: {} }],
      [{ name: "run_tests", arguments: {} }],
    ],
    (task) => {
      task.response.agentCheckBudget = "rounds";
      task.response.agentMaxTurns = 8;
      task.response.agentFinishTool = "off";
    },
    {},
    0,
    2,
  );
  assert.equal(requests.length, 3);
  assert.equal(result.outcome.pass, false);
  assert.equal(result.outcome.note, "Budget n nach Assertion-Fail erschöpft");
  assert.equal(result.failure.reason, "assertion-fail");
  assert.equal(result.agentLoop.endReason, "budget-n");
  assert.equal(result.agentLoop.turns, 3);
  assert.equal(result.agentLoop.finishTool, "off");
  assert.equal(result.agentLoop.checkBudgetExhausted, true);
  assert.deepEqual(result.budget, { usedN: 2, usedM: 1, nSaturated: true, mSaturated: false });
  assert.equal(result.diagnostics.agentLoop.endReason, "budget-n");
  assert.equal(result.diagnostics.agentLoop.finishTool, "off");
});

test("tool-loop ohne agentCheckBudget: Umgebungsblock und Bericht wie bisher", async () => {
  const { result, requests } = await toolLoopRun([
    [{ name: "run_typecheck", arguments: {} }],
    [{ name: "finish", arguments: {} }],
  ]);
  assert.equal("checkBudget" in result.agentLoop, false);
  assert.equal("usedChecks" in result.agentLoop, false);
  assert.equal("maxTurns" in result.agentLoop, false);
  assert.match(
    requests[0].messages[1].content,
    /Budget: höchstens 8 Modell-Turns und 2 Testläufe \(run_tests\)\. run_typecheck und die Datei-Werkzeuge verbrauchen keine Testläufe\./,
  );
  assert.doesNotMatch(requests[0].messages[1].content, /Prüfrunde/);
});

test("tool-loop: Schreibversuch auf die Testdatei wird abgelehnt, Integrität bleibt intakt", async () => {
  const { result, runDir } = await toolLoopRun([
    [
      {
        name: "write_file",
        arguments: { path: "cross.test.ts", content: "export const contract = false;\n" },
      },
    ],
    [
      {
        name: "write_file",
        arguments: { path: "cross.tsx", content: "export const cross = 2;\n" },
      },
    ],
    [{ name: "finish", arguments: {} }],
  ]);
  assert.equal(result.outcome.pass, true);
  assert.equal(result.agentLoop.rejectedWrites, 1);
  assert.equal(result.agentLoop.usedM, 0);
  assert.deepEqual(result.agentLoop.integrity, { ok: true, restored: [] });
  assert.deepEqual(result.agentLoop.writtenFiles, ["cross.tsx"]);
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  assert.match(
    transcript.turns[0].toolCalls[0].output,
    /^Fehler: Schreiben abgelehnt: cross\.test\.ts ist geschützt/,
  );
});

test("tool-loop: Importpfade werden wie im Einzelschuss normalisiert (.vue-Import auf React-Ziel)", async () => {
  const { result, runDir } = await toolLoopRun(
    [
      [
        {
          name: "write_file",
          arguments: {
            path: "cross.tsx",
            content: 'import Other from "./Other.vue";\nexport const cross = 1;\n',
          },
        },
      ],
      [
        {
          name: "edit_file",
          arguments: {
            path: "cross.tsx",
            search: "export const cross = 1;",
            replace: 'export { default as Second } from "./Second.vue";\nexport const cross = 2;',
          },
        },
      ],
      [{ name: "finish", arguments: {} }],
    ],
    (task) => {
      task.objective.target = { name: "react", version: null };
      task.response.importRewrite = {
        aliases: [],
        modulePaths: ["cross.tsx"],
        preservedExtensions: [".vue"],
        fallbackExtensions: [{ from: ".vue", to: "" }],
      };
    },
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(
    fs.readFileSync(path.join(runDir, "artifacts", "code", "result", "cross.tsx"), "utf8"),
    'import Other from "./Other";\nexport { default as Second } from "./Second";\nexport const cross = 2;\n',
  );
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  assert.equal(
    transcript.turns[0].toolCalls[0].output,
    "Geschrieben: cross.tsx (3 Zeilen)\nImportpfade normalisiert: ./Other.vue → ./Other",
  );
  assert.match(
    transcript.turns[1].toolCalls[0].output,
    /Importpfade normalisiert: \.\/Second\.vue → \.\/Second$/,
  );
});

/** Typecheck-Attrappe: meldet immer einen Fehler in der Testdatei, in der Lösungsdatei nur, solange
 *  sie `bad` enthält. */
const FAKE_TYPECHECK = `const fs = require("node:fs");
console.log("cross.test.ts(1,1): error TS2304: Cannot find name 'x'.");
if (fs.readFileSync("cross.tsx", "utf8").includes("bad")) {
  console.log("cross.tsx(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
}
process.exit(1);
`;

test("tool-loop + typecheckScope solution-files: Filter in run_typecheck und Abschlussbewertung", async () => {
  const { result, runDir } = await toolLoopRun(
    [
      [
        {
          name: "write_file",
          arguments: { path: "cross.tsx", content: 'export const cross: number = "bad";\n' },
        },
      ],
      [{ name: "run_typecheck", arguments: {} }],
      [
        {
          name: "write_file",
          arguments: { path: "cross.tsx", content: "export const cross = 2;\n" },
        },
      ],
      [{ name: "run_typecheck", arguments: {} }],
      [{ name: "finish", arguments: {} }],
    ],
    (task, bundle) => {
      const layer = path.join(bundle, "workspaces", "cross");
      fs.writeFileSync(
        path.join(layer, "package.json"),
        `${JSON.stringify({ name: "cross", private: true, scripts: { typecheck: "node typecheck.cjs" } })}\n`,
      );
      fs.writeFileSync(path.join(layer, "typecheck.cjs"), FAKE_TYPECHECK);
      task.tests.preScripts = ["typecheck"];
      task.response.typecheckScope = "solution-files";
    },
  );
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  const first = transcript.turns[1].toolCalls[0].output;
  assert.match(first, /^Typecheck mit Fehlern/);
  assert.match(first, /cross\.tsx\(1,14\): error TS2322/);
  assert.doesNotMatch(first, /cross\.test\.ts/);
  assert.match(transcript.turns[3].toolCalls[0].output, /^Typecheck ohne Fehler/);
  assert.equal(result.outcome.pass, true);
  assert.deepEqual(result.tests.typecheckIgnoredDiagnostics, [
    {
      round: 5,
      script: "typecheck",
      total: 1,
      diagnostics: [
        {
          file: "cross.test.ts",
          line: 1,
          column: 1,
          code: "TS2304",
          message: "Cannot find name 'x'.",
        },
      ],
    },
  ]);
});

/** Typecheck-Attrappe für typecheckScope=solution-linked: die feste Datei `index.ts` re-exportiert
 *  `named` aus der Lösungsdatei; fehlt der Export, meldet sie TS2724 an der Export-Deklaration.
 *  Die Testdatei trägt immer eine nicht lösungsbezogene Diagnose. */
const FAKE_TYPECHECK_LINKED = `const fs = require("node:fs");
console.log("cross.test.ts(1,1): error TS2304: Cannot find name 'x'.");
if (!fs.readFileSync("cross.tsx", "utf8").includes("export const named")) {
  console.log("index.ts(1,10): error TS2724: '\\"./cross\\"' has no exported member named 'named'.");
}
process.exit(1);
`;

function withLinkedTypecheck(task: Record<string, any>, bundle: string): void {
  const layer = path.join(bundle, "workspaces", "cross");
  fs.writeFileSync(
    path.join(layer, "package.json"),
    `${JSON.stringify({ name: "cross", private: true, scripts: { typecheck: "node typecheck.cjs" } })}\n`,
  );
  fs.writeFileSync(path.join(layer, "typecheck.cjs"), FAKE_TYPECHECK_LINKED);
  fs.writeFileSync(path.join(layer, "index.ts"), 'export { named } from "./cross";\n');
  task.tests.preScripts = ["typecheck"];
}

/** Rundenlauf des Framework-Tasks `cross` (Vollausgabe) mit vorgegebenen Modellantworten. */
async function roundRun(
  chatContents: string[],
  editTask: (task: Record<string, any>, bundle: string, dependencies: string) => void,
  fakeVitest: string = FAKE_VITEST,
  budget = 3,
  extra: {
    replay?: NonNullable<Parameters<typeof executeMigrationRun>[0]["replay"]>;
    testVisibility?: string;
    exitCode?: number;
  } = {},
) {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  for (const key of ["unit", "cross"]) {
    fs.mkdirSync(path.join(dependencies, key, "tree", "node_modules", ".bin"), { recursive: true });
  }
  fs.writeFileSync(
    path.join(dependencies, "cross", "tree", "node_modules", ".bin", "vitest"),
    fakeVitest,
    { mode: 0o755 },
  );
  migrationBundle(bundle, { mixedObjectives: true });
  const taskPath = path.join(bundle, "tasks", "cross", "task.json");
  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  task.tests = { ...task.tests, files: ["cross.test.ts"], timeoutMs: 20_000 };
  task.response = { ...task.response, format: "full-files" };
  editTask(task, bundle, path.join(dependencies, "cross", "tree"));
  fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  const planPath = path.join(bundle, "migration-plan.json");
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  plan.tasks = [{ taskPath: "tasks/cross/task.json" }];
  plan.cells[0].configuration = {
    ...plan.cells[0].configuration,
    budgetN: budget,
    budgetM: budget,
    ...(extra.testVisibility ? { testVisibility: extra.testVisibility } : {}),
  };
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const manager = await startMockVllmManager({ chatContents });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
      ...(extra.replay ? { replay: extra.replay } : {}),
    });
    assert.equal(code, extra.exitCode ?? 0);
    const runDir = path.join(output, "runs", "migration-test", "r1", "cross");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    const prompts = manager.chatRequests.map((request) =>
      String((request as any).messages[1].content),
    );
    /** Last message of each request: the initial prompt, then the feedback of each round. */
    const lastMessages = manager.chatRequests.map((request) =>
      String((request as any).messages.at(-1).content),
    );
    /** Full message list of each request the model endpoint received. */
    const requests = manager.chatRequests.map(
      (request) => (request as any).messages as Array<{ role: string; content: string }>,
    );
    return { result, prompts, lastMessages, runDir, requests };
  } finally {
    await manager.close();
  }
}

const LINKED_ANSWERS = [
  "// === FILE: cross.tsx ===\nexport const cross = 2;\n",
  "// === FILE: cross.tsx ===\nexport const cross = 2;\nexport const named = 1;\n",
];

test("Einzelschuss + typecheckScope solution-linked: lösungsbezogene Diagnose in fester Datei wird gewertet und gemeldet", async () => {
  const { result, prompts } = await roundRun(LINKED_ANSWERS, (task, bundle) => {
    withLinkedTypecheck(task, bundle);
    task.response.typecheckScope = "solution-linked";
  });
  assert.equal(result.outcome.pass, true);
  assert.equal(result.rounds.length, 2);
  assert.equal(result.rounds[0].errorKind, "typecheck-failed");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /index\.ts\(1,10\): error TS2724/);
  assert.doesNotMatch(prompts[1], /cross\.test\.ts\(1,1\)/);
  assert.deepEqual(
    result.tests.typecheckIgnoredDiagnostics.map((entry: any) => [
      entry.round,
      entry.diagnostics.map((d: any) => d.file),
    ]),
    [
      [1, ["cross.test.ts"]],
      [2, ["cross.test.ts"]],
    ],
  );
});

test("Einzelschuss + typecheckScope solution-files: dieselbe Diagnose bleibt wie bisher unbewertet", async () => {
  const { result, prompts } = await roundRun(LINKED_ANSWERS, (task, bundle) => {
    withLinkedTypecheck(task, bundle);
    task.response.typecheckScope = "solution-files";
  });
  assert.equal(result.outcome.pass, true);
  assert.equal(result.rounds.length, 1);
  assert.equal(prompts.length, 1);
  assert.deepEqual(
    result.tests.typecheckIgnoredDiagnostics[0].diagnostics.map((d: any) => d.file).sort(),
    ["cross.test.ts", "index.ts"],
  );
});

const REJECTED_ANSWERS = [
  "// === FILE: cross.tsx ===\nexport const cross = 1;\n\n// === FILE: bridge.ts ===\nexport const bridge = true;\n",
  "// === FILE: cross.tsx ===\nexport const cross = 2;\n",
];

test("workspaceFidelity=on: verworfene Datei steht im nächsten Rundenfeedback", async () => {
  const { result, prompts } = await roundRun(REJECTED_ANSWERS, (task) => {
    task.response.workspaceFidelity = "on";
  });
  assert.equal(result.outcome.pass, true);
  assert.deepEqual(result.rounds[0].details.unexpectedFiles, ["bridge.ts"]);
  assert.equal(prompts.length, 2);
  assert.ok(
    prompts[1].includes(
      "Verworfene Dateien der letzten Antwort:\n- Datei `bridge.ts` verworfen: nicht unter den erlaubten Zieldateien, Inhalt nicht übernommen.",
    ),
  );
});

test("workspaceFidelity fehlt: verworfene Datei bleibt wie bisher ohne Rückmeldung", async () => {
  const { result, prompts } = await roundRun(REJECTED_ANSWERS, () => {});
  assert.deepEqual(result.rounds[0].details.unexpectedFiles, ["bridge.ts"]);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /verworfen/);
});

/** Like FAKE_VITEST, but the failure carries a V8 stack as vitest writes it to the JSON report. */
const FAKE_VITEST_WITH_STACK = FAKE_VITEST.replace(
  'failureMessages: pass ? [] : ["expected 1 to be 2"]',
  `failureMessages: pass ? [] : [[
              "TypeError: Cannot read properties of undefined (reading 'length')",
              "    at countItems (" + process.cwd() + "/lib/count.ts:6:21)",
              "    at " + process.cwd() + "/cross.tsx:1:14",
              "    at helper (" + process.cwd() + "/test-utils/render.ts:3:3)",
              "    at " + process.cwd() + "/cross.test.ts:6:10",
              "    at file://" + process.cwd() + "/node_modules/@vitest/runner/dist/chunk-artifact.js:302:11",
              "    at new Promise (<anonymous>)",
            ].join("\\n")]`,
);
const STACK_ANSWERS = [
  "// === FILE: cross.tsx ===\nexport const cross = 1;\n",
  "// === FILE: cross.tsx ===\nexport const cross = 2;\n",
];
const STACK_FAILURE =
  "cross ist 2: TypeError: Cannot read properties of undefined (reading 'length')";
const STACK_FRAMES = ["    at countItems (lib/count.ts:6:21)", "    at cross.tsx:1:14"];

function withSealedHelper(task: Record<string, any>, bundle: string): void {
  const helper = path.join(bundle, "workspaces", "cross", "test-utils", "render.ts");
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, "export const render = true;\n");
  task.qualification.protectedFiles.push({
    path: "test-utils/render.ts",
    sha256: hashFile(helper),
    normalization: "bytes",
  });
}

test("failureStackFrames=workspace: working-tree frames reach {{FAILURES}}, never test or sealed files", async () => {
  assert.notEqual(FAKE_VITEST_WITH_STACK, FAKE_VITEST);
  const { result, prompts } = await roundRun(
    STACK_ANSWERS,
    (task, bundle) => {
      withSealedHelper(task, bundle);
      task.response.failureStackFrames = "workspace";
    },
    FAKE_VITEST_WITH_STACK,
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.response.failureStackFrames, "workspace");
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].startsWith(`${STACK_FAILURE}\n${STACK_FRAMES.join("\n")} `));
  assert.doesNotMatch(prompts[1], /cross\.test\.ts:6|test-utils|node_modules|Promise/);
  // The stored run keeps the runner's message and carries the frames in their own field.
  assert.deepEqual(result.tests.executions[0].assertionFailures, [STACK_FAILURE]);
  assert.deepEqual(result.tests.executions[0].failureStackFrames, [STACK_FRAMES]);
  assert.deepEqual(result.tests.executions[1].failureStackFrames, []);
});

test("failureStackFrames missing or off: prompt and result as before, without frames", async () => {
  const standard = await roundRun(STACK_ANSWERS, withSealedHelper, FAKE_VITEST_WITH_STACK);
  const off = await roundRun(
    STACK_ANSWERS,
    (task, bundle) => {
      withSealedHelper(task, bundle);
      task.response.failureStackFrames = "off";
    },
    FAKE_VITEST_WITH_STACK,
  );
  for (const { result, prompts } of [standard, off]) {
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].startsWith(`${STACK_FAILURE} `));
    assert.doesNotMatch(prompts[1], /\n\s+at /);
    assert.equal("failureStackFrames" in result.response, false);
    for (const execution of result.tests.executions) {
      assert.equal("failureStackFrames" in execution, false);
    }
  }
  assert.deepEqual(off.prompts, standard.prompts);
});

const CONVERSATION_STATIC =
  "{{EDIT_FORMAT_BLOCK}}{{ERROR_KIND}}\n{{ERROR}}\n{{CONTEXT_FILES_BLOCK}}{{CHANGED_FILES_BLOCK}}Ende";

function withConversation(
  task: Record<string, any>,
  retryConversationStatic = CONVERSATION_STATIC,
) {
  task.response = {
    ...task.response,
    repairResponseFormat: "search-replace",
    repairContext: "conversation",
  };
  task.prompt = {
    ...task.prompt,
    retrySystem: "System Reparatur",
    retryConversationStatic,
    retryConversationAssertion:
      "{{EDIT_FORMAT_BLOCK}}Fehlschläge:\n{{FAILURES}}\n{{FAILING_TEST_SOURCES}}{{CONTEXT_FILES_BLOCK}}{{CHANGED_FILES_BLOCK}}Ende",
    conversationEditFormat: "FORMAT: // === EDIT: <<<<<<< SEARCH ======= >>>>>>> REPLACE",
  };
}

const FIRST_ANSWER =
  "// === FILE: cross.tsx ===\nexport const cross = 1;\nexport const rest = true;\n";
const crossEdit = (from: number, to: number) =>
  `// === EDIT: cross.tsx ===\n<<<<<<< SEARCH\nexport const cross = ${from};\n=======\n` +
  `export const cross = ${to};\n>>>>>>> REPLACE\n`;
const MISSED_EDIT_MESSAGE = "SEARCH-Block nicht gefunden: cross.tsx";
const MISSED_EDIT_PROTOCOL = {
  klasse: "search-nicht-gefunden",
  stage: "apply",
  datei: "cross.tsx",
  tolerantHaetteGetroffen: false,
};

test("stagnationTermination default: two identical rejected edits in a row end the run", async () => {
  const answers = [FIRST_ANSWER, ...Array.from({ length: 4 }, () => crossEdit(7, 2))];
  for (const value of [undefined, "on"]) {
    const { result, prompts } = await roundRun(
      answers,
      (task) => {
        withConversation(task);
        if (value) task.response.stagnationTermination = value;
      },
      FAKE_VITEST,
      5,
    );
    assert.equal(prompts.length, 3);
    assert.deepEqual(
      result.rounds.map((round: any) => round.errorKind ?? "assertion"),
      ["assertion", "invalid-edit", "invalid-edit"],
    );
    assert.equal(result.failure.reason, "stagnation");
    assert.equal(result.budget.nSaturated, false);
    assert.equal("stagnationTermination" in result.response, false);
  }
});

test("stagnationTermination=off: identical rejected edits run until the budget", async () => {
  const answers = [FIRST_ANSWER, ...Array.from({ length: 4 }, () => crossEdit(7, 2))];
  const { result, prompts } = await roundRun(
    answers,
    (task) => {
      withConversation(task);
      task.response.stagnationTermination = "off";
    },
    FAKE_VITEST,
    5,
  );
  assert.equal(prompts.length, 5);
  assert.deepEqual(
    result.rounds.map((round: any) => round.errorKind ?? "assertion"),
    ["assertion", "invalid-edit", "invalid-edit", "invalid-edit", "invalid-edit"],
  );
  assert.equal(result.failure.reason, "invalid-edit");
  assert.equal(result.budget.nSaturated, true);
  assert.equal(result.outcome.pass, false);
  assert.equal(result.response.stagnationTermination, "off");
});

test("stagnationTermination=off: a later valid edit still passes", async () => {
  const { result } = await roundRun(
    [FIRST_ANSWER, crossEdit(7, 2), crossEdit(7, 2), crossEdit(1, 2)],
    (task) => {
      withConversation(task);
      task.response.stagnationTermination = "off";
    },
    FAKE_VITEST,
    5,
  );
  assert.equal(result.rounds.length, 4);
  assert.equal(result.outcome.pass, true);
});

/** Like FAKE_VITEST, but a solution that carries `hang` and does not pass blocks the event loop. */
const FAKE_VITEST_HANGING = FAKE_VITEST.replace(
  'const pass = fs.readFileSync("cross.tsx", "utf8").includes("cross = 2");',
  'const source = fs.readFileSync("cross.tsx", "utf8");\n' +
    'const pass = source.includes("cross = 2");\n' +
    'if (!pass && source.includes("hang")) for (;;) {}',
);
/** Longer than the test-run limit of the tests below, far shorter than their `tests.timeoutMs`. */
const SLOW_SCRIPT = "setTimeout(() => process.exit(0), 1300);\n";
const TEST_RUN_LIMIT_MS = 1_000;
const HANGING_ANSWER =
  "// === FILE: cross.tsx ===\nexport const cross = 1;\nexport const hang = true;\n";

function withSlowChecks(task: Record<string, any>, bundle: string): void {
  const layer = path.join(bundle, "workspaces", "cross");
  fs.writeFileSync(
    path.join(layer, "package.json"),
    `${JSON.stringify({ name: "cross", private: true, scripts: { typecheck: "node slow.cjs", build: "node slow.cjs" } })}\n`,
  );
  fs.writeFileSync(path.join(layer, "slow.cjs"), SLOW_SCRIPT);
  task.tests.preScripts = ["typecheck"];
  task.tests.postPass = true;
}

test(
  "testRunTimeoutMs limits only the test run of the solution, stateless and conversation",
  { timeout: 120_000 },
  async () => {
    assert.notEqual(FAKE_VITEST_HANGING, FAKE_VITEST);
    const modes = [
      {
        answers: [HANGING_ANSWER, "// === FILE: cross.tsx ===\nexport const cross = 2;\n"],
        edit: (_task: Record<string, any>) => {},
      },
      { answers: [HANGING_ANSWER, crossEdit(1, 2)], edit: withConversation },
    ];
    for (const mode of modes) {
      const { result } = await roundRun(
        mode.answers,
        (task, bundle) => {
          mode.edit(task);
          withSlowChecks(task, bundle);
          task.response.testRunTimeoutMs = TEST_RUN_LIMIT_MS;
        },
        FAKE_VITEST_HANGING,
      );
      assert.equal(result.tests.plan.timeoutMs, 20_000);
      assert.equal(result.response.testRunTimeoutMs, TEST_RUN_LIMIT_MS);
      // Round 1: the slow typecheck survives the 1 s limit, the hanging test run does not.
      assert.equal(result.rounds[0].errorKind, "test-timeout");
      assert.equal(result.tests.executions.length, 2);
      const [hanging, passing] = result.tests.executions;
      assert.equal(hanging.timedOut, true);
      assert.ok(hanging.durationMs >= TEST_RUN_LIMIT_MS, String(hanging.durationMs));
      assert.ok(hanging.durationMs < 10_000, String(hanging.durationMs));
      assert.equal(passing.timedOut, false);
      for (const execution of result.tests.executions) {
        assert.equal(execution.timeoutMs, TEST_RUN_LIMIT_MS);
      }
      // Round 2: post-pass typecheck and build each run longer than the limit and still pass.
      assert.equal(result.outcome.pass, true);
      assert.deepEqual(
        result.tests.postPassChecks.map((check: any) => check.stage),
        ["typecheck", "build"],
      );
      for (const check of result.tests.postPassChecks) {
        assert.ok(check.durationMs > TEST_RUN_LIMIT_MS, String(check.durationMs));
        assert.equal(check.timedOut, false);
      }
    }
  },
);

test("testRunTimeoutMs absent: executions carry no timeoutMs", async () => {
  const { result } = await roundRun(
    ["// === FILE: cross.tsx ===\nexport const cross = 1;\n", crossEdit(1, 2)],
    (task) => withConversation(task),
  );
  assert.equal(result.outcome.pass, true);
  assert.equal("testRunTimeoutMs" in result.response, false);
  assert.equal(result.tests.executions.length, 2);
  for (const execution of result.tests.executions) {
    assert.equal("timeoutMs" in execution, false);
  }
});

/** Fails as soon as a check other than the solution's test run is started with the heartbeat. */
const UNWATCHED_SCRIPT =
  'process.exit(process.env.VH_HEARTBEAT_DIR || /heartbeat-preload/.test(process.env.NODE_OPTIONS ?? "") ? 1 : 0);\n';
const TEST_RUN_STALL_MS = 5_000;

test(
  "testRunStallMs ends a blocked test run of the solution early, other checks are not watched",
  { timeout: 120_000 },
  async () => {
    const { result } = await roundRun(
      [HANGING_ANSWER, "// === FILE: cross.tsx ===\nexport const cross = 2;\n"],
      (task, bundle) => {
        withSlowChecks(task, bundle);
        fs.writeFileSync(path.join(bundle, "workspaces", "cross", "slow.cjs"), UNWATCHED_SCRIPT);
        task.response.testRunStallMs = TEST_RUN_STALL_MS;
      },
      // The runner needs its heartbeat directory, and that outside the workspace.
      FAKE_VITEST_HANGING.replace(
        'const fs = require("node:fs");',
        'const fs = require("node:fs");\n' +
          'const beats = require("node:path").relative(process.cwd(), process.env.VH_HEARTBEAT_DIR ?? ".");\n' +
          'if (!beats.startsWith("..")) process.exit(4);',
      ),
    );
    assert.equal(result.response.testRunStallMs, TEST_RUN_STALL_MS);
    assert.equal("testRunTimeoutMs" in result.response, false);
    // Round 1: the blocked test run ends long before `tests.timeoutMs` (20 s) and reads as timeout.
    assert.equal(result.rounds[0].errorKind, "test-timeout");
    assert.equal(result.tests.executions.length, 2);
    const [hanging, passing] = result.tests.executions;
    assert.equal(hanging.timedOut, true);
    assert.equal(hanging.execErrorKind, "test-timeout");
    assert.ok(hanging.durationMs > TEST_RUN_STALL_MS, String(hanging.durationMs));
    assert.ok(hanging.durationMs < 15_000, String(hanging.durationMs));
    assert.equal(typeof hanging.stall.pid, "number");
    assert.ok(hanging.stall.silentMs > TEST_RUN_STALL_MS, String(hanging.stall.silentMs));
    assert.equal(hanging.maxHeartbeatGapMs, hanging.stall.silentMs);
    assert.equal(passing.timedOut, false);
    assert.equal("stall" in passing, false);
    assert.ok(passing.maxHeartbeatGapMs < TEST_RUN_STALL_MS, String(passing.maxHeartbeatGapMs));
    for (const execution of result.tests.executions) {
      assert.equal(execution.stallMs, TEST_RUN_STALL_MS);
      assert.equal("timeoutMs" in execution, false);
    }
    // Round 2: typecheck and the post-pass checks ran without preload and heartbeat directory.
    assert.equal(result.outcome.pass, true);
    assert.deepEqual(
      result.tests.postPassChecks.map((check: any) => [check.stage, check.timedOut]),
      [
        ["typecheck", false],
        ["build", false],
      ],
    );
  },
);

test("testRunStallMs absent: executions carry no stall telemetry, the runner no preload", async () => {
  const { result } = await roundRun(
    ["// === FILE: cross.tsx ===\nexport const cross = 1;\n", crossEdit(1, 2)],
    (task, bundle) => {
      withConversation(task);
      withSlowChecks(task, bundle);
      fs.writeFileSync(path.join(bundle, "workspaces", "cross", "slow.cjs"), UNWATCHED_SCRIPT);
    },
    FAKE_VITEST.replace(
      'const fs = require("node:fs");',
      'const fs = require("node:fs");\n' +
        'if (process.env.VH_HEARTBEAT_DIR || /heartbeat-preload/.test(process.env.NODE_OPTIONS ?? "")) process.exit(3);',
    ),
  );
  assert.equal(result.outcome.pass, true);
  assert.equal("testRunStallMs" in result.response, false);
  assert.equal(result.tests.executions.length, 2);
  for (const execution of result.tests.executions) {
    for (const key of ["stallMs", "maxHeartbeatGapMs", "stall", "timeoutMs"]) {
      assert.equal(key in execution, false, key);
    }
  }
});

const REJECTED_EDIT_ANSWERS = [FIRST_ANSWER, crossEdit(7, 2), crossEdit(1, 2)];

test("editErrorFeedback missing or minimal: feedback after a failing SEARCH as before", async () => {
  const standard = await roundRun(REJECTED_EDIT_ANSWERS, (task) => withConversation(task));
  const minimal = await roundRun(REJECTED_EDIT_ANSWERS, (task) => {
    withConversation(task);
    task.response.editErrorFeedback = "minimal";
  });
  for (const { result, lastMessages } of [standard, minimal]) {
    assert.equal(result.outcome.pass, true);
    assert.equal(lastMessages.length, 3);
    assert.equal(lastMessages[2], `invalid-edit\n${MISSED_EDIT_MESSAGE}\nEnde`);
    assert.deepEqual(result.rounds[1].details, {
      unexpectedFiles: [],
      editFehler: MISSED_EDIT_PROTOCOL,
    });
    assert.equal("editErrorFeedback" in result.response, false);
    assert.deepEqual(result.repairConversation.feedbacks[1], {
      afterRound: 2,
      kind: "static",
      chars: lastMessages[2].length,
      changedFiles: [],
    });
  }
  assert.deepEqual(minimal.lastMessages, standard.lastMessages);
});

test("editErrorFeedback=detailed: failing SEARCH, working-tree note, target file and open diagnosis", async () => {
  const { result, lastMessages } = await roundRun(REJECTED_EDIT_ANSWERS, (task) => {
    withConversation(task, CONVERSATION_STATIC.replace("{{ERROR_KIND}}", "{{ERROR_SUMMARY}}"));
    task.response.editErrorFeedback = "detailed";
  });
  assert.equal(result.outcome.pass, true);
  assert.equal(result.response.editErrorFeedback, "detailed");
  assert.equal(
    lastMessages[2],
    [
      "Mindestens ein SEARCH/REPLACE-Edit deiner letzten Antwort ließ sich nicht anwenden.",
      MISSED_EDIT_MESSAGE,
      "",
      "Dieser SEARCH-Text wurde in `cross.tsx` nicht gefunden:",
      "--- SEARCH-Text ---",
      "export const cross = 7;",
      "--- Ende SEARCH-Text ---",
      "",
      "Von deiner letzten Antwort wurde nichts übernommen: Es wurde kein Edit angewendet und keine Datei geschrieben, der Arbeitsbaum ist unverändert.",
      "",
      "Weiterhin offen aus der letzten ausgeführten Prüfung: Die migrierten Module sind ausführbar, aber Tests schlagen fehl.",
      "--- Diagnose ---",
      "cross ist 2: expected 1 to be 2",
      "--- Ende Diagnose ---",
      "Unveränderter aktueller Stand der Zieldatei(en) des fehlgeschlagenen Edits (Ausgangstext für SEARCH):",
      "### ENTRY: cross.tsx",
      "```",
      "export const cross = 1;",
      "export const rest = true;",
      "",
      "```",
      "",
      "Ende",
    ].join("\n"),
  );
  // The SEARCH text reaches the model only; the round protocol is the one of `minimal`.
  assert.deepEqual(result.rounds[1].details, {
    unexpectedFiles: [],
    editFehler: MISSED_EDIT_PROTOCOL,
  });
  assert.deepEqual(result.repairConversation.feedbacks[1].editErrorFeedback, {
    klasse: "search-nicht-gefunden",
    reshownFiles: ["cross.tsx"],
    openDiagnosis: true,
  });
  assert.deepEqual(result.repairConversation.feedbacks[1].changedFiles, ["cross.tsx"]);
  assert.equal("editErrorFeedback" in result.repairConversation.feedbacks[0], false);
});

test("editErrorFeedback=detailed: missing output repeats the open diagnosis, no earlier check omits it", async () => {
  const noOutput = "Ich bin mir nicht sicher.";
  const afterCheck = await roundRun([FIRST_ANSWER, noOutput, crossEdit(1, 2)], (task) => {
    withConversation(task);
    task.response.editErrorFeedback = "detailed";
  });
  assert.equal(afterCheck.result.rounds[1].errorKind, "missing-output");
  assert.match(afterCheck.lastMessages[2], /^missing-output\n/);
  assert.ok(
    afterCheck.lastMessages[2].includes("Von deiner letzten Antwort wurde nichts übernommen"),
  );
  assert.ok(
    afterCheck.lastMessages[2].includes(
      "Weiterhin offen aus der letzten ausgeführten Prüfung: Die migrierten Module sind ausführbar, aber Tests schlagen fehl.\n--- Diagnose ---\ncross ist 2: expected 1 to be 2\n--- Ende Diagnose ---",
    ),
  );
  assert.doesNotMatch(afterCheck.lastMessages[2], /SEARCH-Text/);
  assert.deepEqual(afterCheck.result.repairConversation.feedbacks[1].editErrorFeedback, {
    reshownFiles: [],
    openDiagnosis: true,
  });

  const firstRound = await roundRun(
    ["// === FILE: other.tsx ===\nexport const other = 1;\n", FIRST_ANSWER, crossEdit(1, 2)],
    (task) => {
      withConversation(task);
      task.response.editErrorFeedback = "detailed";
    },
  );
  assert.equal(firstRound.result.rounds[0].errorKind, "missing-output");
  assert.ok(
    firstRound.lastMessages[1].includes("Von deiner letzten Antwort wurde nichts übernommen"),
  );
  assert.doesNotMatch(firstRound.lastMessages[1], /Weiterhin offen/);
});

const NO_EDIT_ANSWER = "Ich bin mir nicht sicher, woran es liegt.";

test("noEditFeedback=nudge: an answer without any edit gets the nudge after the rejection note", async () => {
  const { result, lastMessages } = await roundRun(
    [FIRST_ANSWER, NO_EDIT_ANSWER, crossEdit(1, 2)],
    (task) => {
      withConversation(task);
      task.response.editErrorFeedback = "detailed";
      task.response.noEditFeedback = "nudge";
    },
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.response.noEditFeedback, "nudge");
  assert.equal(result.rounds[1].errorKind, "missing-output");
  const feedback = lastMessages[2];
  const note = feedback.indexOf("Von deiner letzten Antwort wurde nichts übernommen");
  const nudge = feedback.indexOf(NO_EDIT_NUDGE);
  const open = feedback.indexOf("Weiterhin offen aus der letzten ausgeführten Prüfung");
  assert.ok(note >= 0 && nudge > note && open > nudge, feedback);
  assert.equal(result.repairConversation.feedbacks[1].noEditNudge, true);
  assert.equal("noEditNudge" in result.repairConversation.feedbacks[0], false);
  // The budget accounting is that of the plain missing-output round.
  const plain = await roundRun([FIRST_ANSWER, NO_EDIT_ANSWER, crossEdit(1, 2)], (task) => {
    withConversation(task);
    task.response.editErrorFeedback = "detailed";
  });
  assert.deepEqual(result.budget, plain.result.budget);
  assert.equal(lastMessages[2].replace(`${NO_EDIT_NUDGE}\n\n`, ""), plain.lastMessages[2]);
});

test("noEditFeedback=nudge without detailed edit errors: the nudge follows the error text", async () => {
  const { lastMessages } = await roundRun(
    [FIRST_ANSWER, NO_EDIT_ANSWER, crossEdit(1, 2)],
    (task) => {
      withConversation(task);
      task.response.noEditFeedback = "nudge";
    },
  );
  assert.equal(
    lastMessages[2],
    `missing-output\n${NO_EDIT_OUTPUT_MESSAGE}\n\n${NO_EDIT_NUDGE}\nEnde`,
  );
});

test("noEditFeedback: no nudge when off or when the answer named only unexpected files", async () => {
  const off = await roundRun([FIRST_ANSWER, NO_EDIT_ANSWER, crossEdit(1, 2)], (task) =>
    withConversation(task),
  );
  assert.equal(off.result.rounds[1].errorKind, "missing-output");
  assert.ok(!off.lastMessages[2].includes(NO_EDIT_NUDGE));
  assert.equal("noEditFeedback" in off.result.response, false);
  assert.equal("noEditNudge" in off.result.repairConversation.feedbacks[1], false);

  const nudged = (task: Record<string, any>) => {
    withConversation(task);
    task.response.noEditFeedback = "nudge";
  };
  const otherFile = "// === FILE: other.tsx ===\nexport const other = 1;\n";
  const unexpected = await roundRun([FIRST_ANSWER, otherFile, crossEdit(1, 2)], nudged);
  assert.equal(unexpected.result.rounds[1].errorKind, "missing-output");
  assert.match(unexpected.lastMessages[2], /Unerwartet: other\.tsx/);
  assert.ok(!unexpected.lastMessages[2].includes(NO_EDIT_NUDGE));

  const omitted = await roundRun([otherFile, FIRST_ANSWER, crossEdit(1, 2)], nudged);
  assert.equal(omitted.result.rounds[0].errorKind, "missing-output");
  assert.match(omitted.lastMessages[1], /lässt erwartete Dateien aus/);
  assert.ok(!omitted.lastMessages[1].includes(NO_EDIT_NUDGE));
});

const V2_PROFILE = JSON.parse(
  fs.readFileSync(
    path.join(
      import.meta.dirname,
      "..",
      "..",
      "harness",
      "migration",
      "prompts",
      "framework-baseline-vis-retry-repair-edits-gespraech-v2.json",
    ),
    "utf8",
  ),
) as Record<string, string>;

test("editErrorFeedback=detailed in the v2 profile: only the template's own fence surrounds the error part", async () => {
  const { result, lastMessages } = await roundRun(REJECTED_EDIT_ANSWERS, (task) => {
    withConversation(task);
    task.prompt.retryConversationStatic = V2_PROFILE.retryConversationStatic;
    task.prompt.retryConversationAssertion = V2_PROFILE.retryConversationAssertion;
    task.response.editErrorFeedback = "detailed";
  });
  assert.equal(result.outcome.pass, true);
  const feedback = lastMessages[2];
  const filesAt = feedback.indexOf("Unveränderter aktueller Stand der Zieldatei(en)");
  assert.ok(filesAt > 0);
  const errorPart = feedback.slice(0, filesAt).split("\n");
  const fences = errorPart.flatMap((line, index) => (line.startsWith("```") ? [index] : []));
  assert.equal(fences.length, 2);
  // Everything the harness adds lies between the template's fence pair.
  const inside = errorPart.slice(fences[0] + 1, fences[1]).join("\n");
  assert.equal(
    inside,
    [
      MISSED_EDIT_MESSAGE,
      "",
      "Dieser SEARCH-Text wurde in `cross.tsx` nicht gefunden:",
      "--- SEARCH-Text ---",
      "export const cross = 7;",
      "--- Ende SEARCH-Text ---",
      "",
      "Von deiner letzten Antwort wurde nichts übernommen: Es wurde kein Edit angewendet und keine Datei geschrieben, der Arbeitsbaum ist unverändert.",
      "",
      "Weiterhin offen aus der letzten ausgeführten Prüfung: Die migrierten Module sind ausführbar, aber Tests schlagen fehl.",
      "--- Diagnose ---",
      "cross ist 2: expected 1 to be 2",
      "--- Ende Diagnose ---",
    ].join("\n"),
  );
  assert.ok(
    feedback.startsWith(
      "Mindestens ein SEARCH/REPLACE-Edit deiner letzten Antwort ließ sich nicht anwenden.",
    ),
  );
  assert.doesNotMatch(feedback, /seit ihrer letzten Darstellung im Gespräch geändert/);
  assert.ok(
    feedback
      .slice(filesAt)
      .startsWith(
        "Unveränderter aktueller Stand der Zieldatei(en) des fehlgeschlagenen Edits (Ausgangstext für SEARCH):\n### ENTRY: cross.tsx\n```\nexport const cross = 1;\nexport const rest = true;\n\n```\n",
      ),
  );
});

const PACKAGES_INITIAL = "Initial\n\n{{INSTALLED_PACKAGES_BLOCK}}Ende";
const PACKAGES_BLOCK =
  "Im Paket installierte Abhängigkeiten (aus package.json, im Arbeitsbaum auflösbar):\n- vitest 1.6.0\n- vue 3.4.0\n\n";

function withPackages(task: Record<string, any>, bundle: string, dependencies: string): void {
  fs.writeFileSync(
    path.join(bundle, "workspaces", "cross", "package.json"),
    `${JSON.stringify({
      name: "cross",
      private: true,
      dependencies: { vue: "^3.4.0", "not-installed": "^1.0.0" },
      devDependencies: { vitest: "^1.6.0" },
    })}\n`,
  );
  for (const [name, version] of [
    ["vue", "3.4.0"],
    ["vitest", "1.6.0"],
    ["transitive-only", "9.9.9"],
  ]) {
    fs.mkdirSync(path.join(dependencies, "node_modules", name), { recursive: true });
    fs.writeFileSync(
      path.join(dependencies, "node_modules", name, "package.json"),
      `${JSON.stringify({ name, version })}\n`,
    );
  }
  task.prompt.initial = PACKAGES_INITIAL;
}

test("installedPackages=prompt: the initial prompt and prompt.txt list the installed packages", async () => {
  const { result, prompts, runDir } = await roundRun(
    ["// === FILE: cross.tsx ===\nexport const cross = 2;\n"],
    (task, bundle, dependencies) => {
      withPackages(task, bundle, dependencies);
      task.response.installedPackages = "prompt";
    },
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(prompts[0], `Initial\n\n${PACKAGES_BLOCK}Ende`);
  assert.equal(
    fs.readFileSync(path.join(runDir, "prompt.txt"), "utf8"),
    `=== SYSTEM ===\nSystem\n\n=== USER ===\nInitial\n\n${PACKAGES_BLOCK}Ende\n`,
  );
  assert.equal(result.response.installedPackages, "prompt");
  assert.deepEqual(result.installedPackagesPrompt, { packages: 2 });
});

test("environmentStubs=prompt: the installed-packages block names stubbed imports and placeholder modules", async () => {
  const run = (stubs: { packages: string[]; modules: string[] } | undefined) =>
    roundRun(
      ["// === FILE: cross.tsx ===\nexport const cross = 2;\n"],
      (task, bundle, dependencies) => {
        withPackages(task, bundle, dependencies);
        task.response.installedPackages = "prompt";
        task.response.environmentStubs = "prompt";
        if (stubs) task.workspace.environmentStubs = stubs;
      },
    );
  const { result, prompts } = await run({ packages: ["@mantine/core"], modules: ["src/api.ts"] });
  assert.equal(
    prompts[0],
    `Initial\n\n${PACKAGES_BLOCK.trimEnd()}\n\n` +
      "In der Testumgebung werden diese Importe durch Stubs ersetzt (sie lassen sich auflösen, ihre Exporte sind aber Platzhalter ohne echtes Verhalten): @mantine/core\n\n" +
      "Diese Module im Arbeitsbaum sind Platzhalter (sie existieren und lassen sich importieren, ihre Exporte haben aber kein echtes Verhalten): src/api.ts\n\nEnde",
  );
  assert.equal(result.response.environmentStubs, "prompt");
  assert.deepEqual(result.environmentStubsPrompt, { packages: 1, modules: 1 });

  // Without stubs the prompt is the one of installedPackages=prompt alone.
  for (const stubs of [{ packages: [], modules: [] }, undefined]) {
    const empty = await run(stubs);
    assert.equal(empty.prompts[0], `Initial\n\n${PACKAGES_BLOCK}Ende`);
    assert.deepEqual(empty.result.environmentStubsPrompt, { packages: 0, modules: 0 });
  }
});

test("installedPackages missing or off: the placeholder renders empty", async () => {
  for (const value of [undefined, "off"]) {
    const { result, prompts, runDir } = await roundRun(
      ["// === FILE: cross.tsx ===\nexport const cross = 2;\n"],
      (task, bundle, dependencies) => {
        withPackages(task, bundle, dependencies);
        if (value) task.response.installedPackages = value;
      },
    );
    assert.equal(prompts[0], "Initial\n\nEnde");
    assert.equal(
      fs.readFileSync(path.join(runDir, "prompt.txt"), "utf8"),
      "=== SYSTEM ===\nSystem\n\n=== USER ===\nInitial\n\nEnde\n",
    );
    assert.equal("installedPackages" in result.response, false);
    assert.equal("installedPackagesPrompt" in result, false);
    assert.equal("environmentStubsPrompt" in result, false);
  }
});

test("installedPackages=prompt without a resolvable package renders nothing", async () => {
  const { prompts, result } = await roundRun(
    ["// === FILE: cross.tsx ===\nexport const cross = 2;\n"],
    (task) => {
      task.prompt.initial = PACKAGES_INITIAL;
      task.response.installedPackages = "prompt";
    },
  );
  assert.equal(prompts[0], "Initial\n\nEnde");
  assert.deepEqual(result.installedPackagesPrompt, { packages: 0 });
});

const FAKE_VITEST_MODULE_NOT_FOUND = FAKE_VITEST.replace(
  '["expected 1 to be 2"]',
  `["Error: Cannot find module 'left-pad'"]`,
);

test("installedPackages=prompt: failureContextFiles does not repeat the package list", async () => {
  assert.notEqual(FAKE_VITEST_MODULE_NOT_FOUND, FAKE_VITEST);
  const run = (installed: boolean) =>
    roundRun(
      [FIRST_ANSWER, crossEdit(1, 2)],
      (task, bundle, dependencies) => {
        withConversation(task);
        withPackages(task, bundle, dependencies);
        task.response.failureContextFiles = "on";
        if (installed) task.response.installedPackages = "prompt";
      },
      FAKE_VITEST_MODULE_NOT_FOUND,
    );
  const once = await run(true);
  assert.ok(once.prompts[0].includes(PACKAGES_BLOCK));
  assert.ok(once.lastMessages[1].includes("Cannot find module 'left-pad'"));
  assert.doesNotMatch(once.lastMessages[1], /Im Paket installierte Abhängigkeiten/);
  assert.equal("packageList" in once.result.repairConversation.feedbacks[0], false);

  const onDemand = await run(false);
  assert.doesNotMatch(onDemand.prompts[0], /Im Paket installierte Abhängigkeiten/);
  assert.ok(onDemand.lastMessages[1].includes(PACKAGES_BLOCK));
  assert.equal(onDemand.result.repairConversation.feedbacks[0].packageList, true);
});

test("{{ERROR_SUMMARY}} names the error kind as a sentence in the stateless repair prompt", async () => {
  const { result, prompts } = await roundRun(LINKED_ANSWERS, (task, bundle) => {
    withLinkedTypecheck(task, bundle);
    task.response.typecheckScope = "solution-linked";
    task.prompt.retryStatic = "{{ERROR_SUMMARY}}|{{ERROR_KIND}}\n{{ERROR}} {{CURRENT_FILES}}";
  });
  assert.equal(result.rounds[0].errorKind, "typecheck-failed");
  assert.ok(
    prompts[1].startsWith(
      "Die migrierten Module bestehen die Typprüfung nicht.|typecheck-failed\n",
    ),
  );
});

test("tool-loop + typecheckScope solution-linked: run_typecheck zeigt die lösungsbezogene Diagnose", async () => {
  const { result, runDir } = await toolLoopRun(
    [
      [
        {
          name: "write_file",
          arguments: { path: "cross.tsx", content: "export const cross = 2;\n" },
        },
      ],
      [{ name: "run_typecheck", arguments: {} }],
      [
        {
          name: "write_file",
          arguments: {
            path: "cross.tsx",
            content: "export const cross = 2;\nexport const named = 1;\n",
          },
        },
      ],
      [{ name: "run_typecheck", arguments: {} }],
      [{ name: "finish", arguments: {} }],
    ],
    (task, bundle) => {
      withLinkedTypecheck(task, bundle);
      task.response.typecheckScope = "solution-linked";
    },
  );
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  const first = transcript.turns[1].toolCalls[0].output;
  assert.match(first, /^Typecheck mit Fehlern/);
  assert.match(first, /index\.ts\(1,10\): error TS2724/);
  assert.doesNotMatch(first, /cross\.test\.ts/);
  assert.match(transcript.turns[3].toolCalls[0].output, /^Typecheck ohne Fehler/);
  assert.equal(result.outcome.pass, true);
});

test("tool-loop: Abbruch per Exception schreibt Agentenbericht und Transkript trotzdem", async () => {
  const { result, runDir } = await toolLoopRun(
    [[{ name: "finish", arguments: {} }]],
    () => {},
    { transientChatFailures: 1 },
    1,
  );
  assert.equal(result.terminal.reason, "harness-exception");
  assert.equal(result.agentLoop.endReason, "error");
  assert.equal(result.agentLoop.turns, 1);
  assert.equal(result.diagnostics.agentLoop.endReason, "error");
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "agent-transcript.json"), "utf8"),
  );
  assert.equal(transcript.schemaVersion, "agent-transcript-v1");
});

test("tool-loop: nie geschriebene Zieldatei endet wie im Einzelschuss als missing-output", async () => {
  const { result } = await toolLoopRun([[{ name: "finish", arguments: {} }]]);
  assert.equal(result.outcome.pass, false);
  assert.equal(result.failure.reason, "missing-output");
  assert.equal(result.rounds[0].errorKind, "missing-output");
  assert.equal(result.tests.executions.length, 0);
});

const write = (file: string, content: string) => ({
  name: "write_file",
  arguments: { path: file, content },
});

function agentOutputs(runDir: string): string[][] {
  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "agent-transcript.json"), "utf8"),
  );
  return transcript.turns.map((turn: any) =>
    turn.toolCalls.map((call: any) => String(call.output)),
  );
}

/** A second allowed target file next to `cross.tsx`, as the closure of a task would carry it. */
function withSecondTarget(task: Record<string, any>, bundle: string, file: string): void {
  fs.writeFileSync(path.join(bundle, "sources", file), "export const view = 0;\n");
  task.sourceFiles.push({ path: `sources/${file}`, targetPath: file, role: "closure" });
  task.allowedFiles.push(file);
}

const AGENT_ENVIRONMENT_BLOCK = [
  "## Arbeitsumgebung",
  "Du arbeitest selbst im Arbeitsbaum des Zielprojekts und rufst dafür Werkzeuge auf: list_files, read_file, grep, write_file, edit_file, run_typecheck, run_tests, finish.",
  "Antworte nicht mit Dateiblöcken: Zieldateien entstehen ausschließlich über write_file oder edit_file. Pfade sind relativ zur Wurzel des Arbeitsbaums.",
  "",
  "Erlaubte Zieldateien (nur diese darfst du schreiben):",
  "- cross.tsx",
  "",
  "Bewertungstests (mit read_file lesbar, nicht schreibbar):",
  "- cross.test.ts",
  "",
  "Budget: höchstens 8 Modell-Turns und 2 Testläufe (run_tests). run_typecheck und die Datei-Werkzeuge verbrauchen keine Testläufe.",
  "Nach finish (oder wenn das Budget verbraucht ist) bewertet der Harness den Arbeitsbaum mit dem Typecheck und allen Bewertungstests.",
].join("\n");

test("tool-loop without environment factors: environment block, tool outputs and report fields as before", async () => {
  const { result, runDir, requests } = await toolLoopRun(
    [
      [write("cross.tsx", "export const cross = 1;\n")],
      [{ name: "run_typecheck", arguments: {} }],
      [{ name: "run_tests", arguments: {} }],
      [write("cross.tsx", "export const cross = 2;\n")],
      [{ name: "run_tests", arguments: {} }],
    ],
    // A target the normalisation steps would act on if they were switched on.
    (task) => {
      task.objective.target = { name: "react", version: null };
    },
  );
  assert.equal(requests[0].messages[1].content, `Agent-Initial\n\n${AGENT_ENVIRONMENT_BLOCK}`);
  assert.deepEqual(agentOutputs(runDir), [
    ["Geschrieben: cross.tsx (2 Zeilen)"],
    ["Typecheck ohne Fehler"],
    [
      "Testlauf 1/2: nicht bestanden · 0 bestanden · 1 fehlgeschlagen · verbleibende Testläufe 1\ncross ist 2: expected 1 to be 2",
    ],
    ["Geschrieben: cross.tsx (2 Zeilen)"],
    ["Testlauf 2/2: bestanden · 1 bestanden · 0 fehlgeschlagen · verbleibende Testläufe 0"],
  ]);
  assert.equal(result.outcome.pass, true);
  assert.equal(result.agentLoop.endReason, "green");
  assert.deepEqual(result.agentLoop.testRuns, [
    { call: 1, ok: false, numTests: 1, numPassed: 0, numFailed: 1, execError: false },
    { call: 2, ok: true, numTests: 1, numPassed: 1, numFailed: 0, execError: false },
  ]);
  assert.equal(result.tests.executions.length, 1);
  for (const key of ["timeoutMs", "stallMs", "maxHeartbeatGapMs", "stall", "failureStackFrames"]) {
    assert.equal(key in result.tests.executions[0], false, key);
  }
  for (const key of [
    "jsxRenames",
    "importRewrites",
    "moduleClosureHints",
    "installedPackagesPrompt",
    "environmentStubsPrompt",
  ]) {
    assert.equal(key in result, false, key);
  }
});

test(
  "tool-loop + testRunTimeoutMs/testRunStallMs: the limits reach run_tests and the final test run",
  { timeout: 120_000 },
  async () => {
    const calls = [
      [write("cross.tsx", "export const cross = 1;\nexport const hang = true;\n")],
      [{ name: "run_tests", arguments: {} }],
      [write("cross.tsx", "export const cross = 2;\n")],
      [{ name: "finish", arguments: {} }],
    ];
    const slowTypecheck = (task: Record<string, any>, bundle: string, script: string) => {
      const layer = path.join(bundle, "workspaces", "cross");
      fs.writeFileSync(
        path.join(layer, "package.json"),
        `${JSON.stringify({ name: "cross", private: true, scripts: { typecheck: "node slow.cjs" } })}\n`,
      );
      fs.writeFileSync(path.join(layer, "slow.cjs"), script);
      task.tests.preScripts = ["typecheck"];
    };

    const limited = await toolLoopRun(
      calls,
      (task, bundle) => {
        slowTypecheck(task, bundle, SLOW_SCRIPT);
        task.response.testRunTimeoutMs = TEST_RUN_LIMIT_MS;
      },
      {},
      0,
      8,
      FAKE_VITEST_HANGING,
    );
    // The hanging test run ends at the limit and reads as a test result, not as an infrastructure
    // error; the typecheck of the final evaluation runs longer than the limit and still passes.
    assert.equal(limited.result.outcome.pass, true);
    assert.equal(
      agentOutputs(limited.runDir)[1]![0],
      "Testlauf 1/2: nicht bestanden · 0 bestanden · 0 fehlgeschlagen · verbleibende Testläufe 1\ntest-timeout",
    );
    assert.equal(limited.result.agentLoop.testRuns.length, 1);
    assert.equal(limited.result.agentLoop.testRuns[0].timeoutMs, TEST_RUN_LIMIT_MS);
    assert.equal(limited.result.agentLoop.testRuns[0].execError, true);
    assert.equal("stallMs" in limited.result.agentLoop.testRuns[0], false);
    assert.equal(limited.result.tests.executions.length, 1);
    assert.equal(limited.result.tests.executions[0].timeoutMs, TEST_RUN_LIMIT_MS);
    assert.equal(limited.result.tests.executions[0].timedOut, false);
    assert.equal(limited.result.tests.plan.timeoutMs, 20_000);

    const watched = await toolLoopRun(
      calls,
      (task, bundle) => {
        slowTypecheck(task, bundle, UNWATCHED_SCRIPT);
        task.response.testRunStallMs = TEST_RUN_STALL_MS;
      },
      {},
      0,
      8,
      FAKE_VITEST_HANGING,
    );
    assert.equal(watched.result.outcome.pass, true);
    const [stalled] = watched.result.agentLoop.testRuns;
    assert.equal(stalled.stallMs, TEST_RUN_STALL_MS);
    assert.equal(typeof stalled.stall.pid, "number");
    assert.equal(stalled.maxHeartbeatGapMs, stalled.stall.silentMs);
    assert.equal("timeoutMs" in stalled, false);
    const [final] = watched.result.tests.executions;
    assert.equal(final.stallMs, TEST_RUN_STALL_MS);
    assert.equal("stall" in final, false);
    assert.ok(final.maxHeartbeatGapMs < TEST_RUN_STALL_MS, String(final.maxHeartbeatGapMs));
    assert.equal("timeoutMs" in final, false);
  },
);

test("tool-loop + failureStackFrames=workspace: working-tree frames appear in the run_tests output", async () => {
  const calls = [
    [write("cross.tsx", "export const cross = 1;\n")],
    [{ name: "run_tests", arguments: {} }],
    [write("cross.tsx", "export const cross = 2;\n")],
    [{ name: "finish", arguments: {} }],
  ];
  const framed = await toolLoopRun(
    calls,
    (task, bundle) => {
      withSealedHelper(task, bundle);
      task.response.failureStackFrames = "workspace";
    },
    {},
    0,
    8,
    FAKE_VITEST_WITH_STACK,
  );
  assert.equal(framed.result.outcome.pass, true);
  assert.equal(
    agentOutputs(framed.runDir)[1]![0],
    `Testlauf 1/2: nicht bestanden · 0 bestanden · 1 fehlgeschlagen · verbleibende Testläufe 1\n${STACK_FAILURE}\n${STACK_FRAMES.join("\n")}`,
  );
  assert.deepEqual(framed.result.tests.executions[0].failureStackFrames, []);

  const plain = await toolLoopRun(calls, withSealedHelper, {}, 0, 8, FAKE_VITEST_WITH_STACK);
  assert.equal(
    agentOutputs(plain.runDir)[1]![0],
    `Testlauf 1/2: nicht bestanden · 0 bestanden · 1 fehlgeschlagen · verbleibende Testläufe 1\n${STACK_FAILURE}`,
  );
  assert.equal("failureStackFrames" in plain.result.tests.executions[0], false);
});

test("tool-loop + jsxExtensionRename: rename before the check, old path rejected, green stop on the renamed file", async () => {
  const { result, runDir, requests } = await toolLoopRun(
    [
      [
        write("view.ts", "export const View = () => <div />;\n"),
        write("cross.tsx", 'import { View } from "./view.ts";\nexport const cross = 2;\n'),
      ],
      [{ name: "run_typecheck", arguments: {} }],
      [write("view.ts", "export const View = () => <p />;\n")],
      [
        {
          name: "edit_file",
          arguments: { path: "view.tsx", search: "<div />", replace: "<span />" },
        },
      ],
      [{ name: "run_tests", arguments: {} }],
    ],
    (task, bundle) => {
      task.objective.target = { name: "react", version: null };
      withSecondTarget(task, bundle, "view.ts");
      task.response.jsxExtensionRename = "on";
    },
  );
  assert.match(
    requests[0].messages[1].content,
    /keine Test- und keine node_modules-Dateien\.\n|- view\.ts\nEnthält eine \.ts-Zieldatei JSX, benennt der Harness sie vor der nächsten Prüfung nach \.tsx um; danach ist sie nur noch unter dem neuen Namen ansprechbar\.\n\nBewertungstests/,
  );
  const outputs = agentOutputs(runDir);
  assert.equal(
    outputs[1]![0],
    "Typecheck ohne Fehler\nVom Harness umbenannt (JSX in .ts-Datei): view.ts -> view.tsx",
  );
  assert.equal(
    outputs[2]![0],
    "Fehler: Schreiben abgelehnt: view.ts wurde vom Harness nach view.tsx umbenannt; verwende view.tsx",
  );
  assert.match(outputs[4]![0]!, /^Testlauf 1\/2: bestanden · 1 bestanden/);
  assert.equal(result.outcome.pass, true);
  assert.equal(result.agentLoop.endReason, "green");
  assert.equal(result.agentLoop.rejectedWrites, 1);
  assert.deepEqual([...result.agentLoop.writtenFiles].sort(), ["cross.tsx", "view.tsx"]);
  assert.deepEqual(result.jsxRenames, [{ round: 1, from: "view.ts", to: "view.tsx" }]);
  const code = path.join(runDir, "artifacts", "code", "result");
  assert.equal(
    fs.readFileSync(path.join(code, "view.tsx"), "utf8"),
    "export const View = () => <span />;\n",
  );
  assert.equal(fs.existsSync(path.join(code, "view.ts")), false);
  // The import of the other model file follows the rename.
  assert.equal(
    fs.readFileSync(path.join(code, "cross.tsx"), "utf8"),
    'import { View } from "./view";\nexport const cross = 2;\n',
  );
});

test("tool-loop + jsxExtensionRename: a rename by the final evaluation leaves no missing-output", async () => {
  const { result } = await toolLoopRun(
    [
      [
        write("view.ts", "export const View = () => <div />;\n"),
        write("cross.tsx", "export const cross = 2;\n"),
      ],
      [{ name: "finish", arguments: {} }],
    ],
    (task, bundle) => {
      task.objective.target = { name: "react", version: null };
      withSecondTarget(task, bundle, "view.ts");
      task.response.jsxExtensionRename = "on";
    },
  );
  assert.equal(result.outcome.pass, true);
  assert.deepEqual(result.jsxRenames, [{ round: 1, from: "view.ts", to: "view.tsx" }]);
  assert.deepEqual([...result.agentLoop.writtenFiles].sort(), ["cross.tsx", "view.tsx"]);
});

test("tool-loop + importExtensionRewrite: import paths are normalised before the check, with a note", async () => {
  const { result, runDir } = await toolLoopRun(
    [
      [
        write("view.tsx", "export const view = 1;\n"),
        write("cross.tsx", 'import { view } from "./view.vue";\nexport const cross = 2;\n'),
      ],
      [{ name: "run_tests", arguments: {} }],
    ],
    (task, bundle) => {
      task.objective.target = { name: "react", version: null };
      withSecondTarget(task, bundle, "view.tsx");
      task.response.importExtensionRewrite = "on";
    },
  );
  assert.equal(
    agentOutputs(runDir)[1]![0],
    "Testlauf 1/2: bestanden · 1 bestanden · 0 fehlgeschlagen · verbleibende Testläufe 1\nImportpfade vom Harness normalisiert in: cross.tsx",
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.agentLoop.endReason, "green");
  assert.deepEqual(result.importRewrites, [
    { file: "cross.tsx", from: "./view.vue", to: "./view" },
  ]);
  assert.equal(
    fs.readFileSync(path.join(runDir, "artifacts", "code", "result", "cross.tsx"), "utf8"),
    'import { view } from "./view";\nexport const cross = 2;\n',
  );
});

test("tool-loop + moduleClosureFeedback: the open import is named in the check output", async () => {
  const hint =
    "cross.tsx: `./Inner` importiert, aber im Workspace nicht vorhanden und nicht " +
    "ausgebbar — Import entfernen oder auf gelieferte Module beschränken.";
  const { result, runDir } = await toolLoopRun(
    [
      [write("cross.tsx", 'import { Inner } from "./Inner";\nexport const cross = 2;\n')],
      [{ name: "run_typecheck", arguments: {} }],
      [{ name: "finish", arguments: {} }],
    ],
    (task) => {
      task.objective.target = { name: "react", version: null };
      task.response.moduleClosureFeedback = "on";
    },
  );
  assert.equal(
    agentOutputs(runDir)[1]![0],
    `Typecheck ohne Fehler\nNicht auflösbare relative Importe:\n- ${hint}`,
  );
  // Check call 1 is run_typecheck, check call 2 the final evaluation.
  assert.deepEqual(result.moduleClosureHints, [
    { round: 1, message: hint },
    { round: 2, message: hint },
  ]);
});

test("tool-loop + installedPackages/environmentStubs: the block reaches the agent's initial prompt", async () => {
  const { result, runDir, requests } = await toolLoopRun(
    [[write("cross.tsx", "export const cross = 2;\n")], [{ name: "finish", arguments: {} }]],
    (task, bundle, dependencies) => {
      withPackages(task, bundle, dependencies);
      task.prompt.initial =
        "Agent-Initial\n\n{{INSTALLED_PACKAGES_BLOCK}}{{AGENT_ENVIRONMENT_BLOCK}}";
      task.response.installedPackages = "prompt";
      task.response.environmentStubs = "prompt";
      task.workspace.environmentStubs = { packages: ["@mantine/core"], modules: ["src/api.ts"] };
    },
  );
  const initial =
    `Agent-Initial\n\n${PACKAGES_BLOCK.trimEnd()}\n\n` +
    "In der Testumgebung werden diese Importe durch Stubs ersetzt (sie lassen sich auflösen, ihre Exporte sind aber Platzhalter ohne echtes Verhalten): @mantine/core\n\n" +
    "Diese Module im Arbeitsbaum sind Platzhalter (sie existieren und lassen sich importieren, ihre Exporte haben aber kein echtes Verhalten): src/api.ts\n\n" +
    AGENT_ENVIRONMENT_BLOCK;
  assert.equal(requests[0].messages[1].content, initial);
  assert.equal(
    fs.readFileSync(path.join(runDir, "prompt.txt"), "utf8"),
    `=== SYSTEM ===\nAgent-System\n\n=== USER ===\n${initial}\n`,
  );
  assert.equal(result.outcome.pass, true);
  assert.deepEqual(result.installedPackagesPrompt, { packages: 2 });
  assert.deepEqual(result.environmentStubsPrompt, { packages: 1, modules: 1 });
});

test("tool-loop: a task with post-pass validation fails at job start, before any model call", async () => {
  const { result, requests } = await toolLoopRun(
    [[{ name: "finish", arguments: {} }]],
    (task) => {
      task.tests.postPass = true;
    },
    {},
    1,
  );
  assert.equal(requests.length, 0);
  assert.equal(result.terminal.reason, "harness-exception");
  assert.equal(
    result.failure.detail,
    "cross: solverMode=tool-loop has no post-pass validation, but tests.postPass is set",
  );
});

test("tests-only mit repairResponseFormat=search-replace im Framework-Strang: Zieltests in beiden Runden, Runde 2 als Edit", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  for (const key of ["unit", "cross"]) {
    fs.mkdirSync(path.join(dependencies, key, "tree", "node_modules", ".bin"), { recursive: true });
  }
  fs.writeFileSync(
    path.join(dependencies, "cross", "tree", "node_modules", ".bin", "vitest"),
    FAKE_VITEST,
    { mode: 0o755 },
  );
  migrationBundle(bundle, { mixedObjectives: true });
  const prompt = JSON.parse(
    fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../experiments/framework130x2v43s65x2-qwen36-27b-edits-testsonly-05/prompt.json",
      ),
      "utf8",
    ),
  );
  const taskPath = path.join(bundle, "tasks", "cross", "task.json");
  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  task.tests = { ...task.tests, files: ["cross.test.ts"], timeoutMs: 20_000 };
  task.response = {
    ...task.response,
    format: "full-files",
    repairResponseFormat: "search-replace",
  };
  task.prompt = {
    system: prompt.system,
    retrySystem: prompt.retrySystem,
    initial: prompt.initial,
    retryStatic: prompt.retryStatic,
    retryAssertion: prompt.retryAssertion,
  };
  fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  const planPath = path.join(bundle, "migration-plan.json");
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  plan.tasks = [{ taskPath: "tasks/cross/task.json" }];
  plan.cells[0].configuration = {
    ...plan.cells[0].configuration,
    budgetN: 3,
    budgetM: 3,
    testVisibility: "tests-only",
    repairResponseFormat: "search-replace",
  };
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const manager = await startMockVllmManager({
    chatContents: [
      "// === FILE: cross.tsx ===\nexport const cross = 1;\nexport const rest = true;\n",
      "// === EDIT: cross.tsx ===\n<<<<<<< SEARCH\nexport const cross = 1;\n=======\n" +
        "export const cross = 2;\n>>>>>>> REPLACE\n",
    ],
  });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 0);
    const runDir = path.join(output, "runs", "migration-test", "r1", "cross");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    assert.equal(result.outcome.pass, true);
    assert.equal(result.config.testVisibility, "tests-only");
    assert.deepEqual(
      result.rounds.map((round: any) => round.details.mode),
      ["full-files", "search-replace"],
    );
    assert.equal(
      fs.readFileSync(path.join(runDir, "artifacts", "code", "result", "cross.tsx"), "utf8"),
      "export const cross = 2;\nexport const rest = true;\n",
    );
    const [runde1, runde2] = manager.chatRequests.map((request) =>
      (request as any).messages.map((message: any) => String(message.content)),
    );
    const zieltest = "### cross.test.ts\n```\nexport const contract = true;\n\n```";
    assert.ok(runde1[1].includes(zieltest));
    assert.ok(runde2[1].includes(zieltest));
    assert.equal(runde1[0].includes("// === EDIT: <pfad> ==="), false);
    assert.ok(runde2[0].includes("// === EDIT: <pfad> ==="));
    // Der Arbeitsbaum wird im Framework-Strang nicht gestubbt: der Ausgangstext für SEARCH ist
    // die Erstantwort des Modells.
    assert.ok(runde2[1].includes("export const cross = 1;"));
    assert.equal(runde2[1].includes("[tests-only] Quelltext entfernt"), false);
  } finally {
    await manager.close();
  }
});

test("preAnalysis=brief stellt dem Lauf genau einen Voranalyse-Call voran", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), { recursive: true });
  migrationBundle(bundle, { preAnalysis: { mode: "brief", testVisibility: "always" } });
  const manager = await startMockVllmManager({
    chatContents: [PRE_ANALYSIS_PLAN, "Lokale Mock-Antwort"],
  });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 0);
    const runDir = path.join(output, "runs", "migration-test", "r1", "unit");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));

    assert.equal(manager.chatRequests.length, 2);
    const voranalyse = manager.chatRequests[0] as any;
    assert.equal(voranalyse.messages[0].content, PRE_ANALYSIS_SYSTEM);
    assert.ok(String(voranalyse.messages[1].content).includes(PRE_ANALYSIS_INSTRUCTION));
    // preAnalysisTestVisibility=always: der Voranalyse-Call sieht den Zieltest-Quelltext.
    assert.ok(String(voranalyse.messages[1].content).includes("export const contract = true;"));

    const hauptcall = manager.chatRequests[1] as any;
    assert.ok(
      String(hauptcall.messages[1].content).includes(
        `Migrationsplan (Voranalyse):\n${PRE_ANALYSIS_PLAN}`,
      ),
    );
    // Der Hauptlauf selbst bleibt bei testVisibility=none.
    assert.equal(
      String(hauptcall.messages[1].content).includes("export const contract = true;"),
      false,
    );

    assert.deepEqual(result.preAnalysis, {
      mode: "brief",
      testVisibility: "always",
      chars: PRE_ANALYSIS_PLAN.length,
      truncated: false,
    });
    // Der Voranalyse-Call kostet weder n noch m.
    assert.equal(result.budget.usedN, 1);
    assert.equal(result.llm.usage.calls, 2);
    assert.equal(fs.existsSync(path.join(runDir, "raw", "llm", "01__preanalysis.json")), true);
  } finally {
    await manager.close();
  }
});

test("preAnalysis=brief ohne Testsicht hält die Zieltests aus dem Voranalyse-Call heraus", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), { recursive: true });
  migrationBundle(bundle, { preAnalysis: { mode: "brief" } });
  const manager = await startMockVllmManager({
    chatContents: [PRE_ANALYSIS_PLAN, "Lokale Mock-Antwort"],
  });
  try {
    await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    const runDir = path.join(output, "runs", "migration-test", "r1", "unit");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));

    assert.equal(manager.chatRequests.length, 2);
    const voranalyse = manager.chatRequests[0] as any;
    assert.equal(
      String(voranalyse.messages[1].content).includes("export const contract = true;"),
      false,
    );
    assert.equal(result.preAnalysis.testVisibility, "none");
  } finally {
    await manager.close();
  }
});

test("preAnalysis=placebo setzt den Leitfaden ohne zusätzlichen Call ein", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), { recursive: true });
  migrationBundle(bundle, { preAnalysis: { mode: "placebo" } });
  const manager = await startMockVllmManager();
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 0);
    const runDir = path.join(output, "runs", "migration-test", "r1", "unit");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));

    assert.equal(manager.chatRequests.length, 1);
    assert.ok(
      String((manager.chatRequests[0] as any).messages[1].content).includes(
        `Migrationsplan (Voranalyse):\n${PRE_ANALYSIS_PLACEBO}`,
      ),
    );
    assert.deepEqual(result.preAnalysis, {
      mode: "placebo",
      chars: PRE_ANALYSIS_PLACEBO.length,
      truncated: false,
    });
    assert.equal(result.llm.usage.calls, 1);
  } finally {
    await manager.close();
  }
});

test("terminaler Providerfehler der Voranalyse finalisiert den Lauf wie ein Engine-Abbruch", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), { recursive: true });
  migrationBundle(bundle, { preAnalysis: { mode: "brief" } });
  const manager = await startMockVllmManager({ chatFinishReason: "content_filter" });
  try {
    await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    const runDir = path.join(output, "runs", "migration-test", "r1", "unit");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));

    assert.equal(manager.chatRequests.length, 1);
    assert.equal(result.terminal.outcome, "not-evaluable");
    assert.equal(result.terminal.reason, "provider-terminal");
    assert.equal(result.terminal.resume, "complete");
    assert.equal(result.outcome.pass, false);
    assert.equal(result.budget.usedN, 0);
    assert.equal(result.preAnalysis.chars, 0);
  } finally {
    await manager.close();
  }
});

async function runWithTransientChatFailures(
  failures: number,
  llmMaxAttempts: number,
): Promise<Record<string, any>> {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), { recursive: true });
  migrationBundle(bundle, { llmMaxAttempts });
  const manager = await startMockVllmManager({ transientChatFailures: failures });
  try {
    await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    const runDir = path.join(output, "runs", "migration-test", "r1", "unit");
    return JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
  } finally {
    await manager.close();
  }
}

test("nicht auswertbarer Lauf nach erschöpftem LLM-Retry behält die LLM-Telemetrie", async () => {
  const result = await runWithTransientChatFailures(1, 1);
  assert.equal(result.terminal.outcome, "not-evaluable");
  assert.equal(result.terminal.reason, "harness-exception");
  assert.equal(result.llm.usage.calls, 0);
  assert.equal(result.llm.calls.length, 0);
  assert.equal(result.llm.failedCalls.length, 1);
  assert.equal(result.llm.failedCalls[0].retryExhausted, "max-attempts");
  assert.equal(result.llm.failedCalls[0].retries, 0);
  assert.equal("llmRetries" in result, false);
});

test("wiederholte LLM-Calls erscheinen als kompakte Summe llmRetries", async () => {
  const result = await runWithTransientChatFailures(1, 2);
  assert.equal(result.llm.usage.calls, 1);
  assert.equal(result.llm.calls[0].retries, 1);
  assert.deepEqual(result.llmRetries, { calls: 1, retries: 1, waitMs: 0 });
  assert.equal("failedCalls" in result.llm, false);
});

function editJson(file: string, edit: (value: Record<string, any>) => void): void {
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  edit(value);
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function dryRunOrder(
  scheduling: "largest-first" | null,
  resume?: Set<string>,
): Promise<string[]> {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  migrationBundle(bundle, { mixedObjectives: true });
  editJson(path.join(bundle, "tasks", "unit", "task.json"), (task) => {
    task.prompt.initial = `Initial\n${"x".repeat(4_000)}`;
  });
  editJson(path.join(bundle, "migration-plan.json"), (plan) => {
    plan.execution.repetitions = 2;
    if (scheduling) plan.execution.scheduling = scheduling;
  });
  await executeMigrationRun({
    bundleRoot: bundle,
    planPath: "migration-plan.json",
    outputRoot: output,
    workRoot: work,
    mode: "dry-run",
    env: {},
    lease: null,
    ...(resume
      ? {
          resume: {
            keys: resume,
            sourceExperimentId: "migration-test",
            sourceResultManifestSha256: "d".repeat(64),
          },
        }
      : {}),
  });
  const summary = JSON.parse(
    fs.readFileSync(path.join(output, "migration-plan-summary.json"), "utf8"),
  );
  return summary.jobs.map(
    (job: { taskId: string; repetition: number }) => `r${job.repetition}:${job.taskId}`,
  );
}

test("largest-first sortiert je Wiederholung stabil nach Promptgröße und ist reproduzierbar", async () => {
  const planOrder = await dryRunOrder(null);
  assert.deepEqual(planOrder, ["r1:cross", "r1:unit", "r2:cross", "r2:unit"]);
  const scheduled = await dryRunOrder("largest-first");
  assert.deepEqual(scheduled, ["r1:unit", "r1:cross", "r2:unit", "r2:cross"]);
  assert.deepEqual(await dryRunOrder("largest-first"), scheduled);
});

test("largest-first bleibt Resume-kompatibel: Auswahl über Task+Wiederholung, nicht Index", async () => {
  const keys = new Set([resumeRunKey("unit", 1), resumeRunKey("cross", 2)]);
  assert.deepEqual(await dryRunOrder("largest-first", keys), ["r1:unit", "r2:cross"]);
});

function managerRunFixture() {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  fs.mkdirSync(path.join(dependencies, "unit", "tree", "node_modules"), { recursive: true });
  migrationBundle(bundle);
  return { bundle, output, work, dependencies };
}

test("Warm-up wartet vor dem Batch auf das Manager-Modell, danach startet der Task", async () => {
  const { bundle, output, work, dependencies } = managerRunFixture();
  const manager = await startMockVllmManager({ transientChatFailures: 2 });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        VLLM_MANAGER_URL: manager.url,
        VLLM_MANAGER_TOKEN: manager.token,
      },
      lease: { ttlSeconds: 60, required: true },
      warmup: { sleep: async () => undefined },
    });
    assert.equal(code, 0);
    const warmup = JSON.parse(fs.readFileSync(path.join(output, "vllm-warmup.json"), "utf8"));
    assert.equal(warmup.schemaVersion, "experiment-vllm-warmup-v1");
    assert.equal(warmup.warmups.length, 1);
    assert.equal(warmup.warmups[0].model, "mock/Qwen-Test");
    assert.equal(warmup.warmups[0].ok, true);
    assert.equal(warmup.warmups[0].attempts, 3);
    // Der Warm-up ist der erste angenommene Request; der Task-Call folgt erst danach.
    assert.equal(manager.chatRequests[0]?.max_tokens, 1);
    assert.equal(manager.chatRequests.length, 2);
    const runDir = path.join(output, "runs", "migration-test", "r1", "unit");
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    assert.equal(result.llm.usage.calls, 1);
    assert.equal(result.llm.calls[0].attempts, 1);
    const lease = JSON.parse(fs.readFileSync(path.join(output, "vllm-lease.json"), "utf8"));
    assert.equal(lease.acquired, true);
  } finally {
    await manager.close();
  }
});

test("Warm-up-Fehlschlag durch model_startup_failed bricht ab, bevor ein Task startet", async () => {
  const { bundle, output, work, dependencies } = managerRunFixture();
  const manager = await startMockVllmManager({ startupFailures: Number.POSITIVE_INFINITY });
  try {
    await assert.rejects(
      () =>
        executeMigrationRun({
          bundleRoot: bundle,
          planPath: "migration-plan.json",
          outputRoot: output,
          workRoot: work,
          mode: "run",
          env: {
            HARNESS_GIT_SHA: "e".repeat(40),
            MIGRATION_DEPENDENCY_ROOT: dependencies,
            VLLM_MANAGER_URL: manager.url,
            VLLM_MANAGER_TOKEN: manager.token,
          },
          lease: null,
          warmup: { sleep: async () => undefined },
        }),
      (error: unknown) =>
        error instanceof VllmWarmupFailed && /model_startup_failed/.test(error.message),
    );
    assert.equal(manager.chatAttempts(), 3);
    assert.equal(fs.existsSync(path.join(output, "runs")), false);
    const warmup = JSON.parse(fs.readFileSync(path.join(output, "vllm-warmup.json"), "utf8"));
    assert.equal(warmup.warmups[0].ok, false);
    assert.equal(warmup.warmups[0].startupFailure, true);
  } finally {
    await manager.close();
  }
});

test("ohne Manager-URL (API-Provider) gibt es keinen Warm-up", async () => {
  const { bundle, output, work, dependencies } = managerRunFixture();
  const manager = await startMockVllmManager();
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 0);
    assert.equal(fs.existsSync(path.join(output, "vllm-warmup.json")), false);
    assert.equal(manager.chatRequests.length, 1);
    assert.notEqual(manager.chatRequests[0]?.max_tokens, 1);
  } finally {
    await manager.close();
  }
});

test("nach erkanntem model_startup_failed startet der Pool keine weiteren Jobs", async () => {
  const bundle = temporary("run-bundle");
  const output = temporary("result-bundle");
  const work = temporary("container-work");
  const dependencies = temporary("dependencies");
  for (const key of ["unit", "cross"]) {
    fs.mkdirSync(path.join(dependencies, key, "tree", "node_modules"), { recursive: true });
  }
  migrationBundle(bundle, { mixedObjectives: true, llmMaxAttempts: 10 });
  editJson(path.join(bundle, "migration-plan.json"), (plan) => {
    plan.execution.stopOnFailure = false;
  });
  const manager = await startMockVllmManager({ startupFailures: Number.POSITIVE_INFINITY });
  try {
    const code = await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    assert.equal(code, 1);
    assert.equal(manager.chatAttempts(), 3);
    const summary = JSON.parse(
      fs.readFileSync(path.join(output, "migration-plan-summary.json"), "utf8"),
    );
    assert.equal(summary.completed, 1);
    assert.equal(summary.notStarted, 1);
    assert.equal(summary.stoppedEarly, true);
    const started = fs.readdirSync(path.join(output, "runs", "migration-test", "r1"));
    assert.equal(started.length, 1);
    const result = JSON.parse(
      fs.readFileSync(
        path.join(output, "runs", "migration-test", "r1", started[0], "run-result.json"),
        "utf8",
      ),
    );
    assert.equal(result.terminal.outcome, "not-evaluable");
    assert.equal(result.terminal.resume, "retryable");
    assert.match(result.failure.detail, /model_startup_failed/);
  } finally {
    await manager.close();
  }
});

/** Recording of a finished `cross` run as `executeMigrationRun` takes it for a continuation. */
function replayOf(runDir: string) {
  const resultPath = path.join(runDir, "run-result.json");
  const run = replayRunFrom(
    JSON.parse(fs.readFileSync(resultPath, "utf8")),
    JSON.parse(
      fs.readFileSync(path.join(runDir, "artifacts", "conversation-transcript.json"), "utf8"),
    ),
    hashFile(resultPath),
  );
  return {
    run,
    replay: {
      runs: new Map([[resumeRunKey(run.taskId, run.replicate), run]]),
      bundleSha256: "f".repeat(64),
    },
  };
}

function artifactFiles(runDir: string): Record<string, string> {
  const root = path.join(runDir, "artifacts");
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        files[path.relative(root, file)] = fs
          .readFileSync(file, "utf8")
          .replace(/"createdAt": "[^"]+"/, '"createdAt": "<time>"');
      }
    }
  };
  walk(root);
  return files;
}

const rawDumps = (runDir: string): string[] =>
  fs.readdirSync(path.join(runDir, "raw", "llm")).filter((name) => name.endsWith(".json"));

/** Round 1 and 3 fail the test, round 2 is a rejected edit, round 4 fails again, round 5 passes. */
const REPLAY_ANSWERS = [
  FIRST_ANSWER,
  crossEdit(7, 2),
  crossEdit(1, 3),
  crossEdit(3, 4),
  crossEdit(4, 2),
];
const replayTask = (task: Record<string, any>): void => {
  withConversation(task);
  task.response.stagnationTermination = "off";
  task.response.editErrorFeedback = "detailed";
};

test("continuation by replay: a run continued from call 3 equals the uninterrupted run", async () => {
  for (const testVisibility of ["none", "on-failure"]) {
    const visibility = { testVisibility };
    const full = await roundRun(REPLAY_ANSWERS, replayTask, FAKE_VITEST, 5, visibility);
    assert.equal(full.result.outcome.pass, true);
    assert.equal(full.requests.length, 5);
    assert.equal(
      full.requests.some((messages) => messages.at(-1)!.content.includes("### cross.test.ts")),
      testVisibility === "on-failure",
    );

    const source = await roundRun(
      REPLAY_ANSWERS.slice(0, 3),
      replayTask,
      FAKE_VITEST,
      3,
      visibility,
    );
    assert.equal(source.result.budget.nSaturated, true);
    assert.equal(source.result.outcome.pass, false);
    const { run, replay } = replayOf(source.runDir);
    assert.equal(run.calls, 3);
    assert.equal(run.messages.length, 8);

    const continued = await roundRun(REPLAY_ANSWERS.slice(3), replayTask, FAKE_VITEST, 5, {
      ...visibility,
      replay,
    });
    assert.deepEqual(continued.requests, full.requests.slice(3));
    assert.deepEqual(artifactFiles(continued.runDir), artifactFiles(full.runDir));
    assert.deepEqual(continued.result.rounds, full.result.rounds);
    assert.deepEqual(continued.result.budget, full.result.budget);
    assert.deepEqual(continued.result.outcome, full.result.outcome);
    assert.deepEqual(continued.result.repairConversation, full.result.repairConversation);
    assert.deepEqual(continued.result.prompt, full.result.prompt);
    assert.equal(continued.result.terminal.outcome, "pass");

    assert.deepEqual(
      continued.result.llm.calls.map((call: any) => call.replayed ?? false),
      [true, true, true, false, false],
    );
    const { replayed: _replayed, ...firstCall } = continued.result.llm.calls[0];
    assert.deepEqual(firstCall, source.result.llm.calls[0]);
    assert.equal(continued.result.llm.usage.calls, 5);
    assert.deepEqual(continued.result.replay.source, {
      experimentId: "migration-test",
      recordSha256: hashFile(path.join(source.runDir, "run-result.json")),
    });
    assert.equal(continued.result.replay.replayedCalls, 3);
    assert.deepEqual(continued.result.replay.rounds, [
      { round: 1, feedbackIdentical: true },
      { round: 2, feedbackIdentical: true },
      { round: 3, feedbackIdentical: true },
    ]);
    assert.equal(continued.result.replay.liveUsage.calls, 2);
    assert.equal(
      continued.result.replay.liveUsage.totalTokens,
      continued.result.llm.calls
        .slice(3)
        .reduce((sum: number, call: any) => sum + call.totalTokens, 0),
    );
    // The cost watchdog sums the raw dumps: only the calls this run made may leave one.
    assert.equal(rawDumps(continued.runDir).length, 2);
    assert.equal(rawDumps(full.runDir).length, 5);
    assert.equal("replay" in full.result, false);
  }
});

test("rescoring replay: a recorded run replays to the same outcome without any model call", async () => {
  for (const [answers, budget] of [
    [REPLAY_ANSWERS, 5],
    [REPLAY_ANSWERS.slice(0, 3), 3],
  ] as const) {
    const source = await roundRun([...answers], replayTask, FAKE_VITEST, budget);
    const resultPath = path.join(source.runDir, "run-result.json");
    const run = replayRunFrom(
      JSON.parse(fs.readFileSync(resultPath, "utf8")),
      JSON.parse(
        fs.readFileSync(
          path.join(source.runDir, "artifacts", "conversation-transcript.json"),
          "utf8",
        ),
      ),
      hashFile(resultPath),
      { rescore: true },
    );
    const replayed = await roundRun([], replayTask, FAKE_VITEST, budget, {
      replay: {
        runs: new Map([[resumeRunKey(run.taskId, run.replicate), run]]),
        bundleSha256: "f".repeat(64),
        rescore: true,
      },
    });
    assert.equal(replayed.requests.length, 0);
    assert.deepEqual(replayed.result.rounds, source.result.rounds);
    assert.deepEqual(replayed.result.outcome, source.result.outcome);
    assert.deepEqual(replayed.result.terminal, source.result.terminal);
    assert.equal(replayed.result.replay.replayedCalls, answers.length);
    assert.equal(replayed.result.replay.mismatch, undefined);
    assert.equal(replayed.result.replay.liveUsage.calls, 0);
  }
});

/** Like FAKE_VITEST, but every execution reports another failure text (a duration, an address). */
const FAKE_VITEST_UNSTABLE_MESSAGE = FAKE_VITEST.replace(
  '["expected 1 to be 2"]',
  '["expected 1 to be 2 (" + process.hrtime.bigint() + " ns)"]',
);

test("continuation by replay: differing feedback text is recorded, the recorded conversation wins", async () => {
  assert.notEqual(FAKE_VITEST_UNSTABLE_MESSAGE, FAKE_VITEST);
  const source = await roundRun(
    REPLAY_ANSWERS.slice(0, 3),
    replayTask,
    FAKE_VITEST_UNSTABLE_MESSAGE,
    3,
  );
  const { run, replay } = replayOf(source.runDir);
  const continued = await roundRun(
    REPLAY_ANSWERS.slice(3),
    replayTask,
    FAKE_VITEST_UNSTABLE_MESSAGE,
    5,
    { replay },
  );
  assert.equal(continued.result.outcome.pass, true);
  assert.deepEqual(continued.requests[0], run.messages);
  assert.deepEqual(continued.result.replay.rounds, [
    { round: 1, feedbackIdentical: false },
    { round: 2, feedbackIdentical: false },
    { round: 3, feedbackIdentical: false },
  ]);
  const transcript = JSON.parse(
    fs.readFileSync(
      path.join(continued.runDir, "artifacts", "conversation-transcript.json"),
      "utf8",
    ),
  );
  assert.deepEqual(transcript.messages.slice(0, run.messages.length), run.messages);
  assert.equal(transcript.messages.length, 11);
});

/** Passes as soon as cross.tsx carries the value 3: round 3 of the recording now passes. */
const FAKE_VITEST_PASS_AT_3 = FAKE_VITEST.replace('"cross = 2"', '"cross = 3"');

test("continuation by replay: a replayed round of another class ends the run not evaluable", async () => {
  assert.notEqual(FAKE_VITEST_PASS_AT_3, FAKE_VITEST);
  const source = await roundRun(REPLAY_ANSWERS.slice(0, 3), replayTask, FAKE_VITEST, 3);
  const { replay } = replayOf(source.runDir);
  const continued = await roundRun(REPLAY_ANSWERS.slice(3), replayTask, FAKE_VITEST_PASS_AT_3, 5, {
    replay,
    exitCode: 1,
  });
  assert.equal(continued.requests.length, 0);
  assert.equal(continued.result.outcome.pass, false);
  assert.deepEqual(continued.result.terminal, {
    state: "finalized",
    resume: "complete",
    outcome: "not-evaluable",
    reason: "replay-mismatch",
  });
  assert.equal(continued.result.failure.reason, "replay-mismatch");
  assert.match(
    continued.result.failure.detail,
    /round 3 is assertion\/pass, recorded assertion\/fail/,
  );
  assert.deepEqual(continued.result.replay.mismatch, {
    kind: "round-class",
    round: 3,
    recorded: { klasse: "assertion", errorKind: null, pass: false },
    actual: { klasse: "assertion", errorKind: null, pass: true },
  });
  assert.equal(continued.result.replay.liveUsage.calls, 0);
  assert.equal(fs.existsSync(path.join(continued.runDir, "raw", "llm")), false);
});

test("continuation by replay: unsuitable configurations are rejected before any call", async () => {
  const source = await roundRun(REPLAY_ANSWERS.slice(0, 3), replayTask, FAKE_VITEST, 3);
  const { replay } = replayOf(source.runDir);
  await assert.rejects(
    roundRun(REPLAY_ANSWERS.slice(3), replayTask, FAKE_VITEST, 3, { replay }),
    /cross#1: budgetN=3 is not larger than the 3 recorded call\(s\)/,
  );
  await assert.rejects(
    roundRun(REPLAY_ANSWERS.slice(3), () => {}, FAKE_VITEST, 5, { replay }),
    /cross#1: repairContext=unset cannot be replayed/,
  );
  await assert.rejects(
    roundRun(
      REPLAY_ANSWERS.slice(3),
      (task) => {
        task.response = { ...task.response, solverMode: "tool-loop" };
        task.prompt = { system: "Agent-System", initial: "{{AGENT_ENVIRONMENT_BLOCK}}" };
      },
      FAKE_VITEST,
      5,
      { replay },
    ),
    /cross#1: solverMode=tool-loop cannot be replayed/,
  );
  await assert.rejects(
    roundRun(REPLAY_ANSWERS.slice(3), replayTask, FAKE_VITEST, 5, {
      replay: { runs: new Map(), bundleSha256: "f".repeat(64) },
    }),
    /cross#1: no recorded run in the replay bundle/,
  );
});

const VERSION_PROFILE = JSON.parse(
  fs.readFileSync(
    path.join(
      import.meta.dirname,
      "..",
      "..",
      "harness",
      "migration",
      "prompts",
      "version-baseline-vis-repair-edits-gespraech.json",
    ),
    "utf8",
  ),
) as Record<string, string>;

/** Checker stand-in for `tests.typecheck`: a diagnostic in the protected test file always, one in
 *  the solution file `util.ts` while it carries `bad`. */
const FAKE_TSC = `#!/usr/bin/env node
const fs = require("node:fs");
console.log("cross.test.ts(1,1): error TS2304: Cannot find name 'x'.");
if (fs.readFileSync("util.ts", "utf8").includes("bad")) {
  console.log("util.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
}
process.exit(1);
`;

/** Turns the framework fixture `cross` into a two-file version task (vue 2 -> 3) with the
 *  main-study repair setup, the per-round typecheck plan (TS) or its skip (JS) and a recorded build. */
function asVersionTask(
  task: Record<string, any>,
  bundle: string,
  tree: string,
  options: { language: "ts" | "js"; build: string },
): void {
  fs.writeFileSync(path.join(bundle, "sources", "util.ts"), "export const util = 1;\n");
  task.objective = { source: { name: "vue", version: "2" }, target: { name: "vue", version: "3" } };
  task.workspace.initialization.push({ sourcePath: "sources/util.ts", targetPath: "util.ts" });
  task.sourceFiles.push({ path: "sources/util.ts", targetPath: "util.ts", role: "closure" });
  task.allowedFiles = ["cross.tsx", "util.ts"];
  task.response = {
    format: "search-replace",
    allowFullFileFallback: true,
    allowAdditionalStyleFiles: false,
    importRewrite: null,
    typecheckScope: "solution-linked",
    repairResponseFormat: "search-replace",
    repairContext: "conversation",
    editErrorFeedback: "detailed",
    versionBuild: "record",
  };
  task.prompt = {
    system: "System",
    initial: "Initial",
    retryStatic: VERSION_PROFILE.retryStatic,
    retryAssertion: VERSION_PROFILE.retryAssertion,
    retrySystem: "System Reparatur",
    retryConversationStatic: VERSION_PROFILE.retryConversationStatic,
    retryConversationAssertion: VERSION_PROFILE.retryConversationAssertion,
    conversationEditFormat: VERSION_PROFILE.conversationEditFormat,
  };
  task.qualification.kind = "eligibility";
  task.tests = {
    ...task.tests,
    postPass: true,
    ...(options.language === "ts"
      ? {
          preScripts: ["typecheck"],
          typecheck: {
            checker: "tsc",
            tsconfig: "tsconfig.json",
            command: ["tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
          },
          languageClass: "ts",
        }
      : { preScripts: [], languageClass: "js", typecheckSkipped: "js" }),
  };
  const layer = path.join(bundle, "workspaces", "cross");
  // The package's own typecheck script fails: the post-pass must not run it with per-round.
  fs.writeFileSync(
    path.join(layer, "package.json"),
    `${JSON.stringify({ name: "cross", private: true, scripts: { typecheck: "node -e process.exit(3)", build: "node build.cjs" } })}\n`,
  );
  fs.writeFileSync(path.join(layer, "tsconfig.json"), "{}\n");
  fs.writeFileSync(path.join(layer, "build.cjs"), options.build);
  fs.writeFileSync(path.join(tree, "node_modules", ".bin", "tsc"), FAKE_TSC, { mode: 0o755 });
}

const utilEdit = (from: string, to: string) =>
  `// === EDIT: util.ts ===\n<<<<<<< SEARCH\n${from}\n=======\n${to}\n>>>>>>> REPLACE\n`;
const BAD_UTIL = 'export const util: number = "bad";';
const VERSION_ANSWERS = [
  crossEdit(7, 2),
  utilEdit("export const util = 1;", BAD_UTIL),
  `${utilEdit(BAD_UTIL, "export const util = 2;")}\n${crossEdit(1, 2)}`,
];
const BUILD_OK = "process.exit(0);\n";

test(
  "version task with the main-study setup: edits from the first answer, per-round typecheck, recorded build",
  { timeout: 120_000 },
  async () => {
    const { result, lastMessages, requests } = await roundRun(
      VERSION_ANSWERS,
      (task, bundle, tree) =>
        asVersionTask(task, bundle, tree, { language: "ts", build: BUILD_OK }),
    );
    assert.equal(result.outcome.pass, true);
    assert.equal(result.rounds.length, 3);
    // Round 1: the first answer is an edit round; its SEARCH misses.
    assert.equal(result.rounds[0].errorKind, "invalid-edit");
    assert.deepEqual(result.rounds[0].details.editFehler, {
      ...MISSED_EDIT_PROTOCOL,
      tolerantHaetteGetroffen: false,
    });
    const first = lastMessages[1];
    assert.ok(first.startsWith(`${VERSION_PROFILE.conversationEditFormat}\n\n`), first);
    assert.match(first, /--- SEARCH-Text ---\nexport const cross = 7;\n--- Ende SEARCH-Text ---/);
    // Round 2: the type error in util.ts is counted, the test-file diagnostic is not.
    assert.equal(result.rounds[1].errorKind, "typecheck-failed");
    const second = lastMessages[2];
    assert.ok(
      second.startsWith("Die migrierten Module bestehen die Typprüfung nicht. Behebe die Fehler"),
      second,
    );
    assert.match(second, /util\.ts\(1,14\): error TS2322/);
    assert.doesNotMatch(second, /cross\.test\.ts\(1,1\)/);
    assert.match(second, /### CLOSURE: util\.ts\n```\nexport const util: number = "bad";\n/);
    assert.doesNotMatch(second, /### ENTRY: cross\.tsx/);
    // The edit format is sent once; the conversation keeps the initial system prompt.
    const all = requests
      .at(-1)!
      .map((message) => message.content)
      .join("\n");
    assert.equal(all.split(VERSION_PROFILE.conversationEditFormat).length - 1, 1);
    for (const request of requests) assert.equal(request[0].content, "System");
    // Round 3: tests pass; only the build ran after the pass, recorded and not counted.
    assert.deepEqual(
      result.tests.postPassChecks.map((check: any) => [check.stage, check.ok, check.counted]),
      [["build", true, false]],
    );
    assert.deepEqual(result.repairConversation.feedbacks[1].changedFiles, ["util.ts"]);
  },
);

test("version task without a typecheck plan (JS): no pre-script, the build is recorded", async () => {
  const { result, lastMessages } = await roundRun(
    [utilEdit("export const util = 1;", "export const util = 3;"), crossEdit(1, 2)],
    (task, bundle, tree) => asVersionTask(task, bundle, tree, { language: "js", build: BUILD_OK }),
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.rounds.length, 2);
  assert.equal(result.rounds[0].kind ?? "assertion", "assertion");
  assert.match(lastMessages[1], /expected 1 to be 2/);
  assert.equal((result.tests.preScriptExecutions ?? []).length, 0);
  assert.deepEqual(
    result.tests.postPassChecks.map((check: any) => [check.stage, check.ok, check.counted]),
    [["build", true, false]],
  );
});

test("single-file version task: a bare code block is accepted as the first answer", async () => {
  const { result } = await roundRun(
    ["```tsx\nexport const cross = 2;\n```\n"],
    (task, bundle, tree) => {
      asVersionTask(task, bundle, tree, { language: "js", build: BUILD_OK });
      task.allowedFiles = ["cross.tsx"];
    },
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.rounds.length, 1);
});

test("single-file version task: a bare code block in a repair round stays an error", async () => {
  const { result } = await roundRun(
    [
      utilEdit("export const util = 1;", "export const util = 3;"),
      "```tsx\nexport const cross = 2;\n```\n",
    ],
    (task, bundle, tree) => {
      asVersionTask(task, bundle, tree, { language: "js", build: BUILD_OK });
      task.allowedFiles = ["cross.tsx"];
    },
    FAKE_VITEST,
    2,
  );
  assert.equal(result.outcome.pass, false);
  assert.equal(result.rounds[1].errorKind, "missing-output");
});

test("multi-file version task: FILE blocks for every target file are accepted as the first answer", async () => {
  const { result } = await roundRun(
    [
      "// === FILE: cross.tsx ===\nexport const cross = 2;\n\n// === FILE: util.ts ===\nexport const util = 2;\n",
    ],
    (task, bundle, tree) => asVersionTask(task, bundle, tree, { language: "js", build: BUILD_OK }),
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.rounds.length, 1);
});

test("versionBuild=record: a failing build is recorded, the run still passes", async () => {
  const { result } = await roundRun([crossEdit(1, 2)], (task, bundle, tree) =>
    asVersionTask(task, bundle, tree, {
      language: "ts",
      build: 'console.error("build broke");\nprocess.exit(1);\n',
    }),
  );
  assert.equal(result.outcome.pass, true);
  assert.equal(result.rounds.length, 1);
  assert.equal(result.postPassBaseline ?? result.tests.postPassBaseline ?? null, null);
  const [check] = result.tests.postPassChecks;
  assert.equal(result.tests.postPassChecks.length, 1);
  assert.equal(check.stage, "build");
  assert.equal(check.ok, false);
  assert.equal(check.counted, false);
  assert.equal(check.errorKind, "build-failed");
  assert.match(check.message, /build broke/);
});

test("versionBuild=record: an infrastructure crash of the build is recorded, the run still passes", async () => {
  const { result } = await roundRun([crossEdit(1, 2)], (task, bundle, tree) =>
    asVersionTask(task, bundle, tree, {
      language: "ts",
      build:
        'console.error("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory");\nprocess.exit(134);\n',
    }),
  );
  assert.equal(result.outcome.pass, true);
  const [check] = result.tests.postPassChecks;
  assert.equal(check.counted, false);
  assert.equal(check.ok, false);
  assert.equal(check.infrastructureKind, "memory-pressure");
});

test("versionBuild=gate with per-round: the post-pass drops its typecheck, a failing build fails the round", async () => {
  const { result } = await roundRun(
    [crossEdit(1, 2)],
    (task, bundle, tree) => {
      asVersionTask(task, bundle, tree, {
        language: "ts",
        // Fails on the model's solution only, so the gold baseline does not waive the check.
        build:
          'const broke = require("node:fs").readFileSync("cross.tsx", "utf8").includes("cross = 2");\n' +
          'if (broke) console.error("build broke");\nprocess.exit(broke ? 1 : 0);\n',
      });
      delete task.response.versionBuild;
    },
    FAKE_VITEST,
    1,
  );
  assert.equal(result.outcome.pass, false);
  assert.deepEqual(
    result.tests.postPassChecks
      .filter((check: any) => !check.waived)
      .map((check: any) => [check.stage, check.ok, "counted" in check]),
    [["build", false, false]],
  );
  assert.equal(result.rounds[0].errorKind, "build-failed");
});
