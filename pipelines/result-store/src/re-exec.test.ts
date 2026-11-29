import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "cli.ts");
const temporaryRoots: string[] = [];

const RECORD_SHA = "a".repeat(64);
const EXPERIMENT_ID = "demo-experiment";
const TASK_ID = "demo__S2_src_A.vue_A";
const MODEL_CODE = "<template><div/></template>\n";

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function run(root: string, ...arguments_: string[]): string {
  const {
    RESULTS_DB: _resultsDb,
    RESULT_ARTIFACTS_ROOT: _artifactRoot,
    RESULT_OUTBOX_ROOT: _outboxRoot,
    ...environment
  } = process.env;
  return execFileSync("bun", [cli, ...arguments_], {
    encoding: "utf8",
    env: { ...environment, MA_DATA_ROOT: root },
    maxBuffer: 16 * 1024 * 1024,
  });
}

function query(database: string, statement: string): Array<Record<string, unknown>> {
  const output = execFileSync("sqlite3", ["-readonly", "-json", database, statement], {
    encoding: "utf8",
  });
  return output.trim() ? JSON.parse(output) : [];
}

function execute(database: string, statement: string): void {
  execFileSync("sqlite3", [database, statement]);
}

function taskManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "migration-task-v1",
    taskId: TASK_ID,
    stage: "S2",
    objective: { source: { name: "vue", version: "2" }, target: { name: "vue", version: "3" } },
    entry: { sourcePath: "src/A.vue", targetPath: "src/A.vue", symbol: "A" },
    workspace: {
      layerPath: "workspaces/demo--after/tree",
      dependencyKey: "workspace-after",
      packageRoot: ".",
      initialization: [],
    },
    sourceFiles: [],
    allowedFiles: ["src/A.vue"],
    response: {
      format: "full-files",
      allowFullFileFallback: true,
      allowAdditionalStyleFiles: false,
      importRewrite: null,
    },
    prompt: { system: "", initial: "", retryStatic: "", retryAssertion: "" },
    tests: {
      runner: "jest",
      files: ["tests/A.spec.js"],
      timeoutMs: 1000,
      packageRoot: ".",
      plan: { runner: "jest", scriptName: "test" },
      preScripts: [],
      postPass: false,
    },
    qualification: {
      kind: "eligibility",
      artifactPath: "q.json",
      artifactSha256: "",
      protectedFiles: [],
    },
    provenance: { repo: "demo/repo", afterSha: "after" },
    ...overrides,
  };
}

/** Frischer Store mit genau einem Versions-Lauf, seinem Modellartefakt und Outbox-Bundle. */
function fixture(
  options: { task?: Record<string, unknown>; rawOverrides?: Record<string, unknown> } = {},
): { root: string; database: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "result-store-re-exec-"));
  temporaryRoots.push(root);
  run(root, "init");
  const database = path.join(root, "db", "results.sqlite");

  const sha256 = createHash("sha256").update(MODEL_CODE).digest("hex");
  const storagePath = path.join(sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  const artifactFile = path.join(root, "artifacts", "sha256", storagePath);
  fs.mkdirSync(path.dirname(artifactFile), { recursive: true });
  fs.writeFileSync(artifactFile, MODEL_CODE);

  const raw = {
    taskId: TASK_ID,
    outcome: { pass: true, numTests: 4, numPassed: 4, numFailed: 0 },
    config: { testVisibility: "tests-only" },
    provenance: { repo: "demo/repo", afterSha: "after" },
    tests: { plan: { files: ["tests/A.spec.js"] } },
    ...options.rawOverrides,
  };
  // Fremdschlüssel sind in der sqlite3-CLI aus; die Fixture spart sich damit Batch und Dokument.
  execute(
    database,
    `INSERT INTO artifacts (sha256, byte_len, storage_path, created_at, verified_at)
       VALUES ('${sha256}', ${MODEL_CODE.length}, '${storagePath}', '2026-09-16', '2026-09-16');
     INSERT INTO runs (id, run_key, semantic_key, record_sha256, raw_document_id, raw_json,
       run_kind, phase, artifact_id, direction, stufe, experiment_id, dataset_id,
       dataset_bundle_sha256, ingested_at)
       VALUES (1, 'k1', 's1', '${RECORD_SHA}', 1, '${JSON.stringify(raw).replace(/'/g, "''")}',
         'migration', 'run', '${TASK_ID}', 'vue2-vue3', 'S2', '${EXPERIMENT_ID}',
         'versionen-demo', '${"b".repeat(64)}', '2026-09-16');
     INSERT INTO run_files (run_id, artifact_sha256, category, side, role, relative_path,
       source_path, pair_key, byte_len)
       VALUES (1, '${sha256}', 'code', 'result', 'model', 'code/result/src/A.vue',
         'src/A.vue', 'src/A.vue', ${MODEL_CODE.length});`,
  );

  const bundle = path.join(root, "outbox", "runs", EXPERIMENT_ID, "bundle");
  writeJson(path.join(bundle, "run-manifest.json"), {
    schemaVersion: "experiment-run-bundle-v3",
    experimentId: EXPERIMENT_ID,
    datasetBundleSha256: "b".repeat(64),
  });
  writeJson(path.join(bundle, "tasks", TASK_ID, "task.json"), options.task ?? taskManifest());
  return { root, database };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("re-exec-export", () => {
  test("schreibt Modellcode, Task-Manifest und Inhaltsverzeichnis", () => {
    const { root } = fixture();
    const out = path.join(root, "probe", "input");
    run(root, "re-exec-export", "--run=1", `--out=${out}`);

    const input = JSON.parse(fs.readFileSync(path.join(out, "re-exec-input.json"), "utf8"));
    expect(input.schemaVersion).toBe("re-exec-input-v1");
    expect(input.inputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(input.jobs).toHaveLength(1);
    expect(input.jobs[0]).toMatchObject({
      runId: 1,
      recordSha256: RECORD_SHA,
      taskId: TASK_ID,
      datasetId: "versionen-demo",
      testVisibility: "tests-only",
      originalTests: ["tests/A.spec.js"],
      extraTests: [],
      originalOutcome: { pass: true, numTests: 4, numPassed: 4, numFailed: 0 },
    });
    expect(input.jobs[0].modelFiles).toEqual([
      { path: "src/A.vue", sha256: createHash("sha256").update(MODEL_CODE).digest("hex") },
    ]);
    expect(fs.readFileSync(path.join(out, "jobs", "1", "files", "src", "A.vue"), "utf8")).toBe(
      MODEL_CODE,
    );
    const task = JSON.parse(fs.readFileSync(path.join(out, "jobs", "1", "task.json"), "utf8"));
    expect(task.taskId).toBe(TASK_ID);
  });

  test("exportiert einen Framework-Lauf ohne die Rohantworten der Runden", () => {
    const { root, database } = fixture({
      task: taskManifest({
        objective: {
          source: { name: "vue", version: null },
          target: { name: "react", version: null },
        },
        qualification: {
          kind: "freeze",
          artifactPath: "q.json",
          artifactSha256: "",
          protectedFiles: [],
        },
        provenance: { repo: "demo__repo", direction: "vue->react", sealId: TASK_ID },
      }),
      rawOverrides: {
        outcome: { assertionPhaseReached: false, pass: false },
        provenance: { repo: "demo__repo", direction: "vue->react", sealId: TASK_ID },
        tests: { runner: "vitest", files: ["tests/A.spec.js"], plan: { runner: "vitest" } },
      },
    });
    const sha256 = createHash("sha256").update(MODEL_CODE).digest("hex");
    execute(
      database,
      `INSERT INTO run_files (run_id, artifact_sha256, category, side, role, relative_path,
         source_path, pair_key, byte_len)
         VALUES (1, '${sha256}', 'response', 'after', 'model', 'rounds/1/response.txt',
           'rounds/1/response.txt', 'rounds/1/response.txt', ${MODEL_CODE.length});`,
    );
    const extra = path.join(root, "extra", TASK_ID, "src", "__tests__");
    fs.mkdirSync(extra, { recursive: true });
    fs.writeFileSync(path.join(extra, "A.synth.spec.tsx"), "synth\n");
    const out = path.join(root, "probe", "input");
    run(
      root,
      "re-exec-export",
      "--run=1",
      `--out=${out}`,
      `--extra-tests=${path.join(root, "extra")}`,
    );

    const input = JSON.parse(fs.readFileSync(path.join(out, "re-exec-input.json"), "utf8"));
    expect(input.jobs).toHaveLength(1);
    expect(input.jobs[0]).toMatchObject({
      taskId: TASK_ID,
      originalTests: ["tests/A.spec.js"],
      originalOutcome: { pass: false, numTests: 0, numPassed: 0, numFailed: 0 },
    });
    expect(input.jobs[0].modelFiles.map((file: { path: string }) => file.path)).toEqual([
      "src/A.vue",
    ]);
    expect(input.jobs[0].extraTests.map((file: { path: string }) => file.path)).toEqual([
      "src/__tests__/A.synth.spec.tsx",
    ]);
    expect(fs.existsSync(path.join(out, "jobs", "1", "files", "rounds"))).toBe(false);
    const task = JSON.parse(fs.readFileSync(path.join(out, "jobs", "1", "task.json"), "utf8"));
    expect(task.qualification.kind).toBe("freeze");
  });

  test("uebernimmt Zusatztests aus dem Task-Ordner", () => {
    const { root } = fixture();
    const extra = path.join(root, "extra", TASK_ID, "tests");
    fs.mkdirSync(extra, { recursive: true });
    fs.writeFileSync(path.join(extra, "A.synth.spec.js"), "synth\n");
    const out = path.join(root, "probe", "input");
    run(
      root,
      "re-exec-export",
      "--run=1",
      `--out=${out}`,
      `--extra-tests=${path.join(root, "extra")}`,
    );

    const input = JSON.parse(fs.readFileSync(path.join(out, "re-exec-input.json"), "utf8"));
    expect(input.jobs[0].extraTests).toEqual([
      {
        path: "tests/A.synth.spec.js",
        sha256: createHash("sha256").update("synth\n").digest("hex"),
      },
    ]);
    expect(
      fs.readFileSync(
        path.join(out, "jobs", "1", "extra-tests", "tests", "A.synth.spec.js"),
        "utf8",
      ),
    ).toBe("synth\n");
  });

  test("ueberspringt Laeufe ohne Modelldateien und exportiert die uebrigen", () => {
    const { root, database } = fixture();
    const raw = JSON.stringify({
      taskId: TASK_ID,
      outcome: { pass: false, numTests: 0, numPassed: 0, numFailed: 0 },
      config: { testVisibility: "tests-only" },
      provenance: { repo: "demo/repo", afterSha: "after" },
      tests: { plan: { files: ["tests/A.spec.js"] } },
    }).replace(/'/g, "''");
    execute(
      database,
      `INSERT INTO runs (id, run_key, semantic_key, record_sha256, raw_document_id, raw_json,
         run_kind, phase, artifact_id, direction, stufe, experiment_id, dataset_id,
         dataset_bundle_sha256, ingested_at)
         VALUES (2, 'k2', 's2', '${"e".repeat(64)}', 1, '${raw}', 'migration', 'run',
           '${TASK_ID}', 'vue2-vue3', 'S2', '${EXPERIMENT_ID}', 'versionen-demo',
           '${"b".repeat(64)}', '2026-09-16');`,
    );
    const out = path.join(root, "probe", "input");
    expect(run(root, "re-exec-export", `--experiment=${EXPERIMENT_ID}`, `--out=${out}`)).toMatch(
      /1 Job\(s\) exportiert, 1 übersprungen/,
    );
    const input = JSON.parse(fs.readFileSync(path.join(out, "re-exec-input.json"), "utf8"));
    expect(input.jobs.map((entry: { runId: number }) => entry.runId)).toEqual([1]);
    expect(fs.existsSync(path.join(out, "jobs", "2"))).toBe(false);
  });

  test("scheitert, wenn nach dem Ueberspringen kein Job uebrig bleibt", () => {
    const { root, database } = fixture();
    execute(database, "DELETE FROM run_files;");
    expect(() =>
      run(root, "re-exec-export", "--run=1", `--out=${path.join(root, "probe")}`),
    ).toThrow(/Kein Lauf mit Modellcode/);
  });

  test("bleibt ohne passenden Task-Ordner ohne Zusatztests", () => {
    const { root } = fixture();
    const out = path.join(root, "probe", "input");
    fs.mkdirSync(path.join(root, "extra"), { recursive: true });
    run(
      root,
      "re-exec-export",
      "--run=1",
      `--out=${out}`,
      `--extra-tests=${path.join(root, "extra")}`,
    );
    const input = JSON.parse(fs.readFileSync(path.join(out, "re-exec-input.json"), "utf8"));
    expect(input.jobs[0].extraTests).toEqual([]);
  });
});

function writeResults(root: string, overrides: Record<string, unknown> = {}): string {
  const results = path.join(root, "probe", "results");
  writeJson(path.join(results, "re-exec-results.json"), {
    schemaVersion: "re-exec-results-v1",
    executedAt: "2026-09-16T12:00:00.000Z",
    durationMs: 10,
    harnessGitSha: "abc123",
    harnessSourceDirty: "true",
    containerized: true,
    inputSha256: "c".repeat(64),
    datasetId: "versionen-demo",
    datasetBundleSha256: "b".repeat(64),
    jobs: [
      {
        runId: 1,
        recordSha256: RECORD_SHA,
        taskId: TASK_ID,
        modelFiles: [{ path: "src/A.vue", sha256: "d".repeat(64) }],
        extraTests: [],
        originalOutcome: { pass: true, numTests: 4, numPassed: 4, numFailed: 0 },
        protectedFilesIntact: true,
        staticFailure: null,
        suites: {
          og: {
            pass: true,
            numTests: 4,
            numPassed: 4,
            numFailed: 0,
            evaluable: true,
            errorKind: null,
            failedTestFiles: [],
            assertionFailures: [],
          },
          syn: null,
          all: {
            pass: true,
            numTests: 4,
            numPassed: 4,
            numFailed: 0,
            evaluable: true,
            errorKind: null,
            failedTestFiles: [],
            assertionFailures: [],
          },
        },
        synthOnlyFailure: false,
        reproducesOriginal: true,
        durationMs: 5,
      },
    ],
    errors: [],
    ...overrides,
  });
  return results;
}

describe("re-exec-ingest", () => {
  test("schreibt die Annotation und ist beim zweiten Lauf idempotent", () => {
    const { root, database } = fixture();
    const results = writeResults(root);
    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /1 Annotationen geschrieben, 0 bereits vorhanden, 0 Fehler/,
    );
    const rows = query(
      database,
      `SELECT entity_key, created_by, json_extract(value_json, '$.reExecId') AS re_exec_id,
              json_extract(value_json, '$.suites.og.numPassed') AS og_passed,
              json_extract(value_json, '$.harnessGitSha') AS harness
         FROM annotations WHERE kind = 're-exec/test-suites-v1'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entity_key: RECORD_SHA,
      created_by: "re-exec@abc123",
      og_passed: 4,
      harness: "abc123",
    });

    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /0 Annotationen geschrieben, 1 bereits vorhanden, 0 Fehler/,
    );
    expect(
      query(
        database,
        "SELECT COUNT(*) AS n FROM annotations WHERE kind = 're-exec/test-suites-v1'",
      ),
    ).toEqual([{ n: 1 }]);
  });

  test("behaelt die Identitaet, wenn og aus dem Cache uebernommen wurde", () => {
    const { root, database } = fixture();
    const results = writeResults(root);
    run(root, "re-exec-ingest", `--results=${results}`);

    const file = path.join(results, "re-exec-results.json");
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    document.summary = { executed: 1, resumed: 0, ogFromCache: 1, errors: 0, durationMs: 10 };
    document.jobs[0].suites.og.reusedFrom = "e".repeat(64);
    writeJson(file, document);
    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /0 Annotationen geschrieben, 1 bereits vorhanden, 0 Fehler/,
    );
    expect(
      query(
        database,
        "SELECT COUNT(*) AS n FROM annotations WHERE kind = 're-exec/test-suites-v1'",
      ),
    ).toEqual([{ n: 1 }]);
  });

  test("uebernimmt datasetMismatch und failedTitles in die Annotation", () => {
    const { root, database } = fixture();
    const results = writeResults(root);
    const file = path.join(results, "re-exec-results.json");
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /1 Annotationen geschrieben/,
    );

    document.datasetMismatchAllowed = true;
    document.datasetBundleSha256 = "e".repeat(64);
    document.jobs[0].datasetMismatch = {
      runBundleSha256: "b".repeat(64),
      imageBundleSha256: "e".repeat(64),
      workspaceChanged: false,
      testsChanged: true,
    };
    document.jobs[0].suites.og.failedTitles = ["A > rendert"];
    writeJson(file, document);
    // Gleiche Suiten auf anderer Datensatzfassung sind eine eigene Annotation.
    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /1 Annotationen geschrieben, 0 bereits vorhanden, 0 Fehler/,
    );
    const rows = query(
      database,
      `SELECT json_extract(value_json, '$.datasetMismatch.testsChanged') AS tests_changed,
              json_extract(value_json, '$.datasetMismatch.runBundleSha256') AS run_bundle,
              json_extract(value_json, '$.datasetBundleSha256') AS image_bundle,
              json_extract(value_json, '$.suites.og.failedTitles[0]') AS title
         FROM annotations WHERE kind = 're-exec/test-suites-v1'
          AND json_extract(value_json, '$.datasetMismatch') IS NOT NULL`,
    );
    expect(rows).toEqual([
      {
        tests_changed: 1,
        run_bundle: "b".repeat(64),
        image_bundle: "e".repeat(64),
        title: "A > rendert",
      },
    ]);
  });

  test("weist eine am Deckel beendete Suite als nicht auswertbar aus, nicht als Fehlschlag", () => {
    const { root, database } = fixture();
    const results = writeResults(root);
    const file = path.join(results, "re-exec-results.json");
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    const aborted = {
      pass: false,
      numTests: 0,
      numPassed: 0,
      numFailed: 0,
      evaluable: false,
      errorKind: "memory-pressure",
      failedTestFiles: [],
      assertionFailures: [],
    };
    document.jobs[0].extraTests = [{ path: "tests/A.synth.spec.js", sha256: "e".repeat(64) }];
    document.jobs[0].suites.syn = aborted;
    document.jobs[0].suites.all = { ...aborted, skippedAfter: "syn" };
    document.limits = { suiteTimeoutMs: null, maxHeapMb: 2048 };
    writeJson(file, document);
    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /1 Annotationen geschrieben, 0 bereits vorhanden, 0 Fehler/,
    );
    expect(
      query(
        database,
        `SELECT og_pass, og_evaluable, og_error_kind,
                syn_pass, syn_num_failed, syn_evaluable, syn_error_kind,
                all_pass, all_evaluable, all_error_kind, all_skipped_after,
                synth_only_failure
           FROM re_exec_run_suites`,
      ),
    ).toEqual([
      {
        og_pass: 1,
        og_evaluable: 1,
        og_error_kind: null,
        syn_pass: 0,
        syn_num_failed: 0,
        syn_evaluable: 0,
        syn_error_kind: "memory-pressure",
        all_pass: 0,
        all_evaluable: 0,
        all_error_kind: "memory-pressure",
        all_skipped_after: "syn",
        synth_only_failure: 0,
      },
    ]);
  });

  test("uebernimmt einen lazy-Durchgang mit nicht ausgefuehrten Suiten og und all", () => {
    const { root, database } = fixture();
    const results = writeResults(root);
    const file = path.join(results, "re-exec-results.json");
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /1 Annotationen geschrieben/,
    );
    expect(
      query(database, "SELECT json_extract(value_json, '$.suiteMode') AS mode FROM annotations"),
    ).toEqual([{ mode: null }]);

    document.suiteMode = "lazy";
    document.summary = {
      executed: 1,
      resumed: 0,
      ogFromCache: 0,
      ogSkipped: 1,
      errors: 0,
      durationMs: 10,
    };
    document.jobs[0].extraTests = [{ path: "tests/A.synth.spec.js", sha256: "e".repeat(64) }];
    document.jobs[0].suites = { og: null, syn: document.jobs[0].suites.og, all: null };
    document.jobs[0].reproducesOriginal = null;
    writeJson(file, document);
    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /1 Annotationen geschrieben, 0 bereits vorhanden, 0 Fehler/,
    );
    expect(
      query(
        database,
        `SELECT og_pass, og_evaluable, og_num_tests, syn_pass, syn_evaluable, all_pass,
                all_evaluable, all_skipped_after, synth_only_failure, reproduces_original,
                static_failure, extra_test_count
           FROM re_exec_run_suites`,
      ),
    ).toEqual([
      {
        og_pass: null,
        og_evaluable: null,
        og_num_tests: null,
        syn_pass: 1,
        syn_evaluable: 1,
        all_pass: null,
        all_evaluable: null,
        all_skipped_after: null,
        synth_only_failure: 0,
        reproduces_original: null,
        static_failure: null,
        extra_test_count: 1,
      },
    ]);
    expect(
      query(
        database,
        `SELECT json_extract(value_json, '$.suiteMode') AS mode,
                json_type(value_json, '$.suites.og') AS og_type
           FROM annotations ORDER BY id DESC LIMIT 1`,
      ),
    ).toEqual([{ mode: "lazy", og_type: "null" }]);
    expect(run(root, "re-exec-ingest", `--results=${results}`)).toMatch(
      /0 Annotationen geschrieben, 1 bereits vorhanden, 0 Fehler/,
    );
  });

  test("sammelt unbekannte record_sha256 als Fehler und endet mit Exit 2", () => {
    const { root } = fixture();
    const results = writeResults(root, {
      jobs: [
        {
          runId: 99,
          recordSha256: "f".repeat(64),
          taskId: TASK_ID,
          modelFiles: [],
          extraTests: [],
          originalOutcome: { pass: true, numTests: 0, numPassed: 0, numFailed: 0 },
          protectedFilesIntact: true,
          staticFailure: null,
          suites: { og: null, syn: null, all: null },
          synthOnlyFailure: false,
          reproducesOriginal: false,
          durationMs: 1,
        },
      ],
    });
    let status: number | null = null;
    try {
      run(root, "re-exec-ingest", `--results=${results}`);
    } catch (error) {
      status = (error as { status: number }).status;
    }
    expect(status).toBe(2);
  });

  test("lehnt Ergebnisse im Referenzmodus ab und schreibt nichts", () => {
    const { root, database } = fixture();
    const results = writeResults(root, { mode: "reference" });
    expect(() => run(root, "re-exec-ingest", `--results=${results}`)).toThrow();
    expect(
      query(
        database,
        "SELECT COUNT(*) AS n FROM annotations WHERE kind = 're-exec/test-suites-v1'",
      ),
    ).toEqual([{ n: 0 }]);
  });
});
