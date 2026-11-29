import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RE_EXEC_INPUT_SCHEMA,
  assertReExecInput,
  datasetBundleSha256,
  inventoryFiles,
  sha256Bytes,
  writeJsonAtomic,
  type MigrationTaskManifest,
  type ReExecJobInput,
  type ReExecResults,
  type ReExecSuiteMode,
} from "../../experiment-core/src/index.js";
import { reExecKeys } from "./re-exec-reuse.js";
import {
  RE_EXEC_MAX_HEAP_MB_DEFAULT,
  reproducesOriginal,
  runReExec,
  suiteOutcome,
  type ReExecDependencies,
} from "./re-exec.js";
import type { ScopedRun } from "../../version-harness/src/run.js";
import { FRAMEWORK_MIGRATION_PROMPT_TEMPLATE } from "../../harness/shared/migrate.js";
import { compileFrameworkTask } from "./task-compilers.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "re-exec-test-"));
  roots.push(root);
  return root;
}

function scopedRun(overrides: Partial<ScopedRun> = {}): ScopedRun {
  return {
    ok: true,
    numTests: 4,
    numPassed: 4,
    numFailed: 0,
    execError: false,
    assertionFailures: [],
    failedTestFiles: [],
    collectionErrors: [],
    stderr: "",
    telemetry: {} as ScopedRun["telemetry"],
    ...overrides,
  };
}

function taskManifest(overrides: Partial<MigrationTaskManifest> = {}): MigrationTaskManifest {
  return {
    schemaVersion: "migration-task-v1",
    taskId: "demo-task",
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
  } as MigrationTaskManifest;
}

function job(overrides: Partial<ReExecJobInput> = {}): ReExecJobInput {
  return {
    runId: 1,
    recordSha256: "a".repeat(64),
    experimentId: "exp",
    taskId: "demo-task",
    datasetId: "versionen-demo",
    datasetBundleSha256: "b".repeat(64),
    testVisibility: "tests-only",
    modelFiles: [{ path: "src/A.vue", sha256: "c".repeat(64) }],
    originalTests: ["tests/A.spec.js"],
    extraTests: [],
    originalOutcome: { pass: true, numTests: 4, numPassed: 4, numFailed: 0 },
    ...overrides,
  };
}

/** Minimale Umgebung: gueltiges Datensatzbuendel, Eingabeverzeichnis und ein Fake-Workspace-Layer. */
function scenario(options: {
  jobs: ReExecJobInput[];
  tasks: Record<number, MigrationTaskManifest>;
  files: Record<number, Record<string, string>>;
  extraTests?: Record<number, Record<string, string>>;
  layerFiles?: Record<string, string>;
}): {
  inputRoot: string;
  outputRoot: string;
  workRoot: string;
  datasetRoot: string;
  layerRoot: string;
} {
  const root = temporaryRoot();
  const inputRoot = path.join(root, "input");
  const datasetRoot = path.join(root, "dataset");
  const layerRoot = path.join(datasetRoot, "after");
  for (const [relative, content] of Object.entries(
    options.layerFiles ?? { "tests/A.spec.js": "test", "package.json": "{}" },
  )) {
    const target = path.join(layerRoot, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const files = inventoryFiles(datasetRoot, new Set(["manifest.json"]));
  const bundleSha256 = datasetBundleSha256(files);
  writeJsonAtomic(path.join(datasetRoot, "manifest.json"), {
    schemaVersion: "dataset-bundle-v1",
    datasetId: "versionen-demo",
    strand: "version",
    createdAt: "2026-09-16T00:00:00.000Z",
    corpus: {
      corpusPath: "corpus",
      inventoryPath: "inventory",
      registryPath: "registry",
      corpusSha256: "",
      inventorySha256: "",
      registrySha256: "",
      directions: [],
      seed: "",
      taskCount: 1,
    },
    seals: [],
    versionCorpora: [],
    workspaces: [
      {
        repo: "demo/repo",
        slug: "demo__repo",
        beforeSha: "before",
        afterSha: "after",
        packageRoot: ".",
        afterPath: "after",
        beforePath: "before",
      },
    ],
    eligibility: [],
    dependencyInputs: { path: "dependency-inputs", evidenceSha256: "" },
    files,
    datasetBundleSha256: bundleSha256,
  });

  const jobs = options.jobs.map((entry) => ({ ...entry, datasetBundleSha256: bundleSha256 }));
  for (const entry of jobs) {
    const jobRoot = path.join(inputRoot, "jobs", String(entry.runId));
    writeJsonAtomic(path.join(jobRoot, "task.json"), options.tasks[entry.runId]);
    for (const [relative, content] of Object.entries(options.files[entry.runId] ?? {})) {
      const target = path.join(jobRoot, "files", relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    for (const [relative, content] of Object.entries(options.extraTests?.[entry.runId] ?? {})) {
      const target = path.join(jobRoot, "extra-tests", relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
  }
  writeJsonAtomic(path.join(inputRoot, "re-exec-input.json"), {
    schemaVersion: RE_EXEC_INPUT_SCHEMA,
    createdAt: "2026-09-16T00:00:00.000Z",
    inputSha256: sha256Bytes("demo"),
    jobs,
  });
  return {
    inputRoot,
    outputRoot: path.join(root, "results"),
    workRoot: path.join(root, "work"),
    datasetRoot,
    layerRoot,
  };
}

async function execute(
  setup: ReturnType<typeof scenario>,
  dependencies: Partial<ReExecDependencies> = {},
): Promise<{ exitCode: number; results: ReExecResults }> {
  return runWith(setup, {}, dependencies);
}

async function runWith(
  setup: ReturnType<typeof scenario>,
  modes: {
    reference?: boolean;
    coverage?: boolean;
    allowDatasetMismatch?: boolean;
    suiteTimeoutMs?: number;
    maxHeapMb?: number;
    resume?: boolean;
    suiteMode?: ReExecSuiteMode;
    ogCacheRoot?: string;
    outputRoot?: string;
    harnessEnv?: NodeJS.ProcessEnv;
    progress?: (line: string) => void;
  },
  dependencies: Partial<ReExecDependencies> = {},
): Promise<{ exitCode: number; results: ReExecResults }> {
  const { outputRoot = setup.outputRoot, harnessEnv = {}, ...flags } = modes;
  const exitCode = await runReExec({
    progress: () => {},
    ...flags,
    inputRoot: setup.inputRoot,
    datasetRoot: setup.datasetRoot,
    outputRoot,
    workRoot: setup.workRoot,
    env: { MIGRATION_DEPENDENCY_ROOT: path.join(setup.workRoot, "deps"), ...harnessEnv },
    concurrency: 1,
    dependencies: {
      prewarm: async () => false,
      attachDependency: async () => {},
      preScript: async () => ({
        ok: true,
        message: "",
        output: "",
        infrastructure: false,
        infrastructureRetries: 0,
        execution: {
          script: "typecheck",
          status: 0,
          signal: null,
          spawnErrorCode: null,
          timedOut: false,
          retries: 0,
        },
      }),
      runScoped: async () => scopedRun(),
      // Statt der echten Layer-Kompilierung nur den After-Baum an die erwartete Stelle kopieren.
      ensureLayer: (layerOptions) => {
        const tree = path.join(layerOptions.bundleRoot, "workspaces", "demo--after", "tree");
        fs.mkdirSync(path.dirname(tree), { recursive: true });
        if (!fs.existsSync(tree)) fs.cpSync(setup.layerRoot, tree, { recursive: true });
        return "workspaces/demo--after/tree";
      },
      sweep: () => {},
      ...dependencies,
    },
  });
  const results = JSON.parse(
    fs.readFileSync(path.join(outputRoot, "re-exec-results.json"), "utf8"),
  ) as ReExecResults;
  return { exitCode, results };
}

describe("Re-Exec-Eingabeschema", () => {
  it("nimmt ein vollstaendiges Dokument an", () => {
    expect(() =>
      assertReExecInput({
        schemaVersion: RE_EXEC_INPUT_SCHEMA,
        createdAt: "",
        inputSha256: "x",
        jobs: [job()],
      }),
    ).not.toThrow();
  });

  it("lehnt ein fremdes Schema ab", () => {
    expect(() => assertReExecInput({ schemaVersion: "anders", jobs: [] })).toThrow(
      /Unbekanntes Re-Exec-Eingabeschema/,
    );
  });

  it("verlangt Pflichtfelder je Job", () => {
    const broken = { ...job(), recordSha256: "" };
    expect(() =>
      assertReExecInput({
        schemaVersion: RE_EXEC_INPUT_SCHEMA,
        createdAt: "",
        inputSha256: "x",
        jobs: [broken],
      }),
    ).toThrow(/recordSha256 fehlt/);
  });

  it("verlangt mindestens einen Job", () => {
    expect(() =>
      assertReExecInput({
        schemaVersion: RE_EXEC_INPUT_SCHEMA,
        createdAt: "",
        inputSha256: "x",
        jobs: [],
      }),
    ).toThrow(/jobs fehlt/);
  });
});

describe("Suiten-Abbildung", () => {
  it("uebernimmt Zaehlwerte, evaluable und errorKind", () => {
    expect(
      suiteOutcome(
        scopedRun({
          ok: false,
          numPassed: 3,
          numFailed: 1,
          execError: true,
          execErrorKind: "collection",
          failedTestFiles: ["tests/A.spec.js"],
        }),
      ),
    ).toEqual({
      pass: false,
      numTests: 4,
      numPassed: 3,
      numFailed: 1,
      evaluable: false,
      errorKind: "collection",
      failedTestFiles: ["tests/A.spec.js"],
      assertionFailures: [],
    });
  });

  it("uebernimmt die Titel fehlgeschlagener Tests, wenn der Runner sie meldet", () => {
    expect(suiteOutcome(scopedRun({ failedTitles: ["W > rendert"] })).failedTitles).toEqual([
      "W > rendert",
    ]);
    expect(suiteOutcome(scopedRun())).not.toHaveProperty("failedTitles");
  });

  it("kuerzt Fehlerlisten auf 50 Eintraege und 2000 Zeichen", () => {
    const outcome = suiteOutcome(
      scopedRun({
        assertionFailures: Array.from({ length: 80 }, () => "x".repeat(5000)),
        failedTestFiles: Array.from({ length: 80 }, (_, index) => `tests/${index}.spec.js`),
      }),
    );
    expect(outcome.assertionFailures).toHaveLength(50);
    expect(outcome.assertionFailures[0]).toHaveLength(2000);
    expect(outcome.failedTestFiles).toHaveLength(50);
  });
});

describe("Reproduktionsurteil", () => {
  it("vergleicht pass und Zaehlwerte der og-Suite", () => {
    const suites = { og: suiteOutcome(scopedRun()), syn: null, all: null };
    expect(reproducesOriginal(job(), suites, null)).toBe(true);
    expect(
      reproducesOriginal(
        job({ originalOutcome: { pass: true, numTests: 4, numPassed: 3, numFailed: 1 } }),
        suites,
        null,
      ),
    ).toBe(false);
  });

  it("wertet einen statischen Fehlschlag gegen einen gruenen Originallauf als Abweichung", () => {
    const suites = { og: null, syn: null, all: null };
    expect(reproducesOriginal(job(), suites, { script: "build", message: "" })).toBe(false);
    expect(
      reproducesOriginal(
        job({ originalOutcome: { pass: false, numTests: 0, numPassed: 0, numFailed: 0 } }),
        suites,
        { script: "build", message: "" },
      ),
    ).toBe(true);
  });
});

describe("Job-Ausfuehrung", () => {
  const base = {
    jobs: [job()],
    tasks: { 1: taskManifest() },
    files: { 1: { "src/A.vue": "<template/>" } },
  };

  it("fuehrt ohne Zusatztests nur og aus und referenziert das Ergebnis als all", async () => {
    let calls = 0;
    const setup = scenario(base);
    const { exitCode, results } = await execute(setup, {
      runScoped: async () => {
        calls += 1;
        return scopedRun();
      },
    });
    expect(exitCode).toBe(0);
    expect(calls).toBe(1);
    expect(results.jobs[0]!.suites.syn).toBeNull();
    expect(results.jobs[0]!.suites.all).toEqual(results.jobs[0]!.suites.og);
    expect(results.jobs[0]!.reproducesOriginal).toBe(true);
    expect(results.jobs[0]!.protectedFilesIntact).toBe(true);
  });

  it("meldet synthOnlyFailure, wenn nur die Zusatztests fehlschlagen", async () => {
    const setup = scenario({
      ...base,
      jobs: [job({ extraTests: [{ path: "tests/A.synth.spec.js", sha256: "d".repeat(64) }] })],
      extraTests: { 1: { "tests/A.synth.spec.js": "synth" } },
    });
    const { results } = await execute(setup, {
      runScoped: async (_tree, _plan, files) =>
        files.includes("tests/A.synth.spec.js") && files.length === 1
          ? scopedRun({ ok: false, numPassed: 0, numFailed: 1 })
          : scopedRun(),
    });
    expect(results.jobs[0]!.synthOnlyFailure).toBe(true);
    expect(results.jobs[0]!.suites.syn?.pass).toBe(false);
    expect(results.jobs[0]!.suites.all).not.toBeNull();
  });

  const withSynth = {
    ...base,
    jobs: [job({ extraTests: [{ path: "tests/A.synth.spec.js", sha256: "d".repeat(64) }] })],
    extraTests: { 1: { "tests/A.synth.spec.js": "synth" } },
  };
  const onlySynth = (files: string[]): boolean =>
    files.length === 1 && files[0] === "tests/A.synth.spec.js";
  const aborted = (kind: ScopedRun["execErrorKind"]): ScopedRun =>
    scopedRun({ ok: false, numTests: 0, numPassed: 0, execError: true, execErrorKind: kind });

  it.each(["memory-pressure", "test-timeout"] as const)(
    "ueberspringt all, wenn syn mit %s am Deckel endet, und wertet das nicht als Fehlschlag",
    async (kind) => {
      const executed: string[][] = [];
      const setup = scenario(withSynth);
      const { exitCode, results } = await execute(setup, {
        runScoped: async (_tree, _plan, files) => {
          executed.push(files);
          return onlySynth(files) ? aborted(kind) : scopedRun();
        },
      });
      expect(exitCode).toBe(0);
      expect(executed).toHaveLength(2);
      const result = results.jobs[0]!;
      expect(result.suites.og).toMatchObject({ pass: true, evaluable: true, errorKind: null });
      expect(result.suites.syn).toMatchObject({ pass: false, evaluable: false, errorKind: kind });
      expect(result.suites.syn).not.toHaveProperty("skippedAfter");
      expect(result.suites.all).toEqual({
        pass: false,
        numTests: 0,
        numPassed: 0,
        numFailed: 0,
        evaluable: false,
        errorKind: kind,
        failedTestFiles: [],
        assertionFailures: [],
        skippedAfter: "syn",
      });
      expect(result.synthOnlyFailure).toBe(false);
      expect(result.reproducesOriginal).toBe(true);
      const jobOutput = path.join(setup.outputRoot, "jobs", "1");
      expect(fs.existsSync(path.join(jobOutput, "syn.stderr.txt"))).toBe(true);
      expect(fs.existsSync(path.join(jobOutput, "all.stderr.txt"))).toBe(false);
    },
  );

  it("fuehrt all weiter aus, wenn syn an einem Sammelfehler scheitert", async () => {
    let calls = 0;
    const { results } = await execute(scenario(withSynth), {
      runScoped: async (_tree, _plan, files) => {
        calls += 1;
        return onlySynth(files) ? aborted("collection") : scopedRun();
      },
    });
    expect(calls).toBe(3);
    expect(results.jobs[0]!.suites.all).not.toHaveProperty("skippedAfter");
    expect(results.jobs[0]!.synthOnlyFailure).toBe(true);
  });

  it("gibt Zeit- und Heap-Deckel an jede Suite weiter und vermerkt sie im Ergebnis", async () => {
    const seen: Array<{ timeout: number; limits: unknown }> = [];
    const record: ReExecDependencies["runScoped"] = async (
      _tree,
      _plan,
      _files,
      timeout,
      _root,
      _coverage,
      _pattern,
      limits,
    ) => {
      seen.push({ timeout, limits });
      return scopedRun();
    };
    const standard = await execute(scenario(withSynth), { runScoped: record });
    expect(seen).toHaveLength(3);
    for (const call of seen) {
      expect(call).toEqual({
        timeout: 1000,
        limits: { maxHeapMb: RE_EXEC_MAX_HEAP_MB_DEFAULT, noDumps: true },
      });
    }
    expect(standard.results.limits).toEqual({
      suiteTimeoutMs: null,
      maxHeapMb: RE_EXEC_MAX_HEAP_MB_DEFAULT,
    });

    seen.length = 0;
    const capped = await runWith(
      scenario(withSynth),
      { suiteTimeoutMs: 250, maxHeapMb: 512 },
      { runScoped: record },
    );
    expect(seen.map((call) => call.timeout)).toEqual([250, 250, 250]);
    expect(seen[0]!.limits).toEqual({ maxHeapMb: 512, noDumps: true });
    expect(capped.results.limits).toEqual({ suiteTimeoutMs: 250, maxHeapMb: 512 });
  });

  it("lehnt einen unbrauchbaren Deckel ab", async () => {
    await expect(runWith(scenario(base), { maxHeapMb: 0 })).rejects.toThrow(/maxHeapMb/);
    await expect(runWith(scenario(base), { suiteTimeoutMs: Number.NaN })).rejects.toThrow(
      /suiteTimeoutMs/,
    );
  });

  it("lehnt eine Modelldatei ausserhalb der Allowlist ab", async () => {
    const setup = scenario({
      ...base,
      jobs: [job({ modelFiles: [{ path: "src/Andere.vue", sha256: "c".repeat(64) }] })],
      files: { 1: { "src/Andere.vue": "x" } },
    });
    const { exitCode, results } = await execute(setup);
    expect(exitCode).toBe(2);
    expect(results.errors[0]!.error).toMatch(/allowedFiles/);
  });

  it("lehnt einen Pfadausbruch der Modelldatei ab", async () => {
    const setup = scenario({
      ...base,
      jobs: [job({ modelFiles: [{ path: "../x", sha256: "c".repeat(64) }] })],
    });
    const { exitCode, results } = await execute(setup);
    expect(exitCode).toBe(2);
    expect(results.errors[0]!.error).toMatch(/allowedFiles|erlaubte Wurzel/);
  });

  it("lehnt einen Zusatztest ab, der eine vorhandene Datei ueberschreiben wuerde", async () => {
    const setup = scenario({
      ...base,
      jobs: [job({ extraTests: [{ path: "tests/A.spec.js", sha256: "d".repeat(64) }] })],
      extraTests: { 1: { "tests/A.spec.js": "synth" } },
    });
    const { exitCode, results } = await execute(setup);
    expect(exitCode).toBe(2);
    expect(results.errors[0]!.error).toMatch(/ueberschreibt|überschreibt/);
  });

  it("meldet einen fehlgeschlagenen Pre-Script als staticFailure ohne Suiten", async () => {
    const setup = scenario({
      ...base,
      tasks: {
        1: taskManifest({
          tests: { ...taskManifest().tests, preScripts: ["typecheck"] },
        }),
      },
    });
    const { exitCode, results } = await execute(setup, {
      preScript: async () => ({
        ok: false,
        message: "TS2304",
        output: "",
        infrastructure: false,
        infrastructureRetries: 0,
        execution: {
          script: "typecheck",
          status: 1,
          signal: null,
          spawnErrorCode: null,
          timedOut: false,
          retries: 0,
        },
      }),
    });
    expect(exitCode).toBe(0);
    expect(results.jobs[0]!.staticFailure).toEqual({ script: "typecheck", message: "TS2304" });
    expect(results.jobs[0]!.suites).toEqual({ og: null, syn: null, all: null });
    expect(results.jobs[0]!.reproducesOriginal).toBe(false);
  });

  it("markiert eine veraenderte geschuetzte Datei, fuehrt aber weiter aus", async () => {
    const setup = scenario({
      ...base,
      tasks: {
        1: taskManifest({
          qualification: {
            kind: "eligibility",
            artifactPath: "q.json",
            artifactSha256: "",
            protectedFiles: [
              { path: "tests/A.spec.js", sha256: "e".repeat(64), normalization: "bytes" },
            ],
          },
        }),
      },
    });
    const { exitCode, results } = await execute(setup);
    expect(exitCode).toBe(0);
    expect(results.jobs[0]!.protectedFilesIntact).toBe(false);
    expect(results.jobs[0]!.suites.og).not.toBeNull();
  });

  it("schreibt im Referenzmodus keine Modelldateien und markiert das Ergebnis", async () => {
    const setup = scenario({
      ...base,
      layerFiles: { "tests/A.spec.js": "test", "src/A.vue": "ref" },
    });
    let seen = "";
    const { exitCode, results } = await runWith(
      setup,
      { reference: true },
      {
        runScoped: async (tree) => {
          seen = fs.readFileSync(path.join(tree, "src/A.vue"), "utf8");
          return scopedRun();
        },
      },
    );
    expect(exitCode).toBe(0);
    expect(seen).toBe("ref");
    expect(results.mode).toBe("reference");
    expect(results.coverage).toBe(false);
  });

  it("misst mit --coverage je Suite nur die zu migrierenden Dateien ohne Stylesheets", async () => {
    const setup = scenario({
      ...base,
      tasks: { 1: taskManifest({ allowedFiles: ["src/A.vue", "src/a.css"] }) },
      jobs: [job({ extraTests: [{ path: "tests/A.synth.spec.js", sha256: "d".repeat(64) }] })],
      extraTests: { 1: { "tests/A.synth.spec.js": "synth" } },
    });
    const requested: Array<string[] | undefined> = [];
    const { results } = await runWith(
      setup,
      { coverage: true },
      {
        runScoped: async (tree, _plan, _files, _timeout, _root, coverageFiles) => {
          requested.push(coverageFiles);
          return scopedRun({
            coverageReport: {
              [path.join(tree, "src/A.vue")]: {
                path: `src/file:${path.join(tree, "src/A.vue")}`,
                s: { 0: 1, 1: 0, 2: 3 },
                b: { 0: [1, 0], 1: [0] },
              },
              [path.join(tree, "src/helper.js")]: {
                path: path.join(tree, "src/helper.js"),
                s: { 0: 1 },
                b: {},
              },
            } as unknown as ScopedRun["coverageReport"],
          });
        },
      },
    );
    expect(requested).toEqual([["src/A.vue"], ["src/A.vue"], ["src/A.vue"]]);
    const coverage = results.jobs[0]!.suites.syn!.coverage!;
    expect(coverage.statements).toEqual({ covered: 2, total: 3 });
    expect(coverage.branches).toEqual({ covered: 1, total: 3 });
    expect(Object.keys(coverage.files)).toEqual(["src/A.vue"]);
    expect(results.coverage).toBe(true);
    expect(results.mode).toBe("runs");
  });

  it("meldet coverage null, wenn der Runner keinen Report geschrieben hat", async () => {
    const setup = scenario(base);
    const { results } = await runWith(setup, { coverage: true });
    expect(results.jobs[0]!.suites.og!.coverage).toBeNull();
  });

  it("spielt coverage-deps ergaenzend ein und meldet die neuen Pfade", async () => {
    const setup = scenario({
      ...base,
      layerFiles: { "tests/A.spec.js": "test", "node_modules/@vitest/expect/index.js": "x" },
    });
    const deps = path.join(
      setup.inputRoot,
      "jobs",
      "1",
      "coverage-deps",
      "node_modules",
      "@vitest",
    );
    fs.mkdirSync(path.join(deps, "coverage-v8"), { recursive: true });
    fs.writeFileSync(path.join(deps, "coverage-v8", "index.js"), "provider");
    let present = false;
    const { results } = await runWith(
      setup,
      { coverage: true },
      {
        runScoped: async (tree) => {
          present = fs.existsSync(path.join(tree, "node_modules/@vitest/coverage-v8/index.js"));
          return scopedRun();
        },
      },
    );
    expect(present).toBe(true);
    expect(results.jobs[0]!.coverageDependencies).toEqual(["node_modules/@vitest/coverage-v8"]);
  });

  it("bricht ab, wenn coverage-deps eine vorhandene Datei ueberschreiben wuerde", async () => {
    const setup = scenario(base);
    const deps = path.join(setup.inputRoot, "jobs", "1", "coverage-deps", "tests");
    fs.mkdirSync(deps, { recursive: true });
    fs.writeFileSync(path.join(deps, "A.spec.js"), "anders");
    const { exitCode, results } = await runWith(setup, { coverage: true });
    expect(exitCode).toBe(2);
    expect(results.errors[0]!.error).toMatch(/überschreibt/);
  });

  it("laesst coverage ohne --coverage weg", async () => {
    const { results } = await execute(scenario(base));
    expect(results.jobs[0]!.suites.og).not.toHaveProperty("coverage");
  });
});

function failedTypecheck(output: string): Awaited<ReturnType<ReExecDependencies["preScript"]>> {
  return {
    ok: false,
    message: output,
    output,
    infrastructure: false,
    infrastructureRetries: 0,
    execution: {
      script: "typecheck",
      status: 2,
      signal: null,
      spawnErrorCode: null,
      timedOut: false,
      retries: 0,
    },
  };
}

describe("Framework-Strang", () => {
  const TASK = "demo__repo__W__vue-to-react";
  const INIT = `initialization/${TASK}/src/util.ts`;
  const SPEC = "src/__tests__/W.spec.tsx";
  const LAYER: Record<string, string> = {
    "package.json": "{}",
    "src/W.ts": "export const W = null;\n",
    "src/util.ts": "veraltet\n",
    [SPEC]: "test",
  };

  function frameworkTask(response: Record<string, unknown> = {}): MigrationTaskManifest {
    const base = taskManifest();
    return taskManifest({
      taskId: TASK,
      objective: {
        source: { name: "vue", version: null },
        target: { name: "react", version: null },
      },
      entry: { sourcePath: `sources/${TASK}/src/W.vue`, targetPath: "src/W.ts", symbol: "W" },
      workspace: {
        layerPath: `workspaces/${TASK}/tree`,
        dependencyKey: "framework-react-0123456789abcdef",
        packageRoot: ".",
        initialization: [{ sourcePath: INIT, targetPath: "src/util.ts" }],
      },
      allowedFiles: ["src/W.ts"],
      response: {
        ...base.response,
        allowAdditionalStyleFiles: true,
        importExtensionRewrite: "on",
        jsxExtensionRename: "on",
        ...response,
      },
      tests: {
        ...base.tests,
        runner: "vitest",
        files: [SPEC],
        plan: { runner: "vitest", scriptName: "test", directScoped: true },
        preScripts: ["typecheck"],
      },
      qualification: {
        kind: "freeze",
        artifactPath: `qualification/${TASK}.json`,
        artifactSha256: "f".repeat(64),
        protectedFiles: [],
      },
      provenance: { repo: "demo__repo", direction: "vue->react", sealId: TASK },
    } as Partial<MigrationTaskManifest>);
  }

  function frameworkScenario(
    options: {
      task?: MigrationTaskManifest;
      files?: Record<string, string>;
      extraTests?: Record<string, string>;
    } = {},
  ): ReturnType<typeof scenario> {
    const files = options.files ?? { "src/W.tsx": "export const W = () => <div />;\n" };
    const setup = scenario({
      jobs: [
        job({
          taskId: TASK,
          modelFiles: Object.keys(files).map((file) => ({ path: file, sha256: "c".repeat(64) })),
          originalTests: [SPEC],
          extraTests: Object.keys(options.extraTests ?? {}).map((file) => ({
            path: file,
            sha256: "d".repeat(64),
          })),
        }),
      ],
      tasks: { 1: options.task ?? frameworkTask() },
      files: { 1: files },
      extraTests: { 1: options.extraTests ?? {} },
    });
    const manifestPath = path.join(setup.datasetRoot, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.seals = [
      {
        sealId: TASK,
        symbolId: "S2:src/W.vue#W",
        datasetId: "framework-demo",
        path: `seals/${TASK}`,
        packageLockSource: "seal",
        packageLockSha256: "",
      },
    ];
    writeJsonAtomic(manifestPath, manifest);
    return setup;
  }

  /** Statt des echten Compilers: Layer, Initialisierungsdatei und Task-Manifest wie im Plan-Bündel. */
  function fakeCompiler(
    compiledTask: MigrationTaskManifest = frameworkTask(),
    calls: Array<Record<string, unknown>> = [],
  ): ReExecDependencies["compileFramework"] {
    return (compileOptions) => {
      calls.push(compileOptions);
      const write = (relative: string, content: string): void => {
        const target = path.join(compileOptions.bundleRoot, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      };
      for (const [relative, content] of Object.entries(LAYER)) {
        write(path.join(compiledTask.workspace.layerPath, relative), content);
      }
      write(INIT, 'import { W } from "./W.vue";\nexport const util = W;\n');
      const taskPath = `tasks/${TASK}/task.json`;
      write(taskPath, JSON.stringify(compiledTask));
      return {
        taskId: TASK,
        taskPath,
        workspaceLayerPath: compiledTask.workspace.layerPath,
        dependency: {
          key: compiledTask.workspace.dependencyKey,
          mode: "install",
          sourceRoot: path.join(compileOptions.sealedDir, "target_scaffold"),
          runtimeVersions: [],
        },
      };
    };
  }

  it("baut den Layer aus dem Seal, initialisiert das Zielgeruest und holt die JSX-Umbenennung nach", async () => {
    const setup = frameworkScenario();
    const calls: Array<Record<string, unknown>> = [];
    const seen: Record<string, string | null> = {};
    const { exitCode, results } = await execute(setup, {
      compileFramework: fakeCompiler(frameworkTask(), calls),
      runScoped: async (tree, _plan, files) => {
        for (const file of ["src/W.ts", "src/W.tsx", "src/util.ts"]) {
          const absolute = path.join(tree, file);
          seen[file] = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : null;
        }
        expect(files).toEqual([SPEC]);
        return scopedRun();
      },
    });
    expect(results.errors).toEqual([]);
    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      sealedDir: path.join(setup.datasetRoot, "seals", TASK),
      bundleRoot: path.join(setup.workRoot, "bundle"),
    });
    expect(seen["src/W.ts"]).toBeNull();
    expect(seen["src/W.tsx"]).toBe("export const W = () => <div />;\n");
    expect(seen["src/util.ts"]).toBe('import { W } from "./W";\nexport const util = W;\n');
    expect(results.jobs[0]!.staticFailure).toBeNull();
    expect(results.jobs[0]!.reproducesOriginal).toBe(true);
  });

  it("baut den Layer in einem wiederverwendeten Arbeitsverzeichnis neu", async () => {
    const setup = frameworkScenario();
    const compile = fakeCompiler();
    // Wie der echte Compiler: vorhandene Quellen werden nicht ueberschrieben.
    const strict: ReExecDependencies["compileFramework"] = (compileOptions) => {
      const sources = path.join(compileOptions.bundleRoot, "sources", TASK);
      if (fs.existsSync(sources)) throw new Error(`EEXIST: ${sources}`);
      fs.mkdirSync(sources, { recursive: true });
      return compile(compileOptions);
    };
    expect((await execute(setup, { compileFramework: strict })).results.errors).toEqual([]);

    const staleTree = path.join(setup.workRoot, "jobs", "1", "tree");
    fs.mkdirSync(staleTree, { recursive: true });
    fs.rmSync(path.join(setup.outputRoot, "jobs", "1", "result.json"));
    const resumed = await runWith(
      setup,
      {
        resume: true,
        harnessEnv: { HARNESS_GIT_SHA: "1".repeat(40), HARNESS_SOURCE_DIRTY: "false" },
      },
      { compileFramework: strict },
    );
    expect(resumed.results.errors).toEqual([]);
    expect(resumed.results.summary).toMatchObject({ executed: 1, resumed: 0 });
  });

  it("bricht ab, wenn der neu gebaute Layer vom Manifest des Messlaufs abweicht", async () => {
    const compiled = frameworkTask();
    compiled.workspace.dependencyKey = "framework-react-ffffffffffffffff";
    const { exitCode, results } = await execute(frameworkScenario(), {
      compileFramework: fakeCompiler(compiled),
    });
    expect(exitCode).toBe(2);
    expect(results.errors[0]!.error).toMatch(/workspace des neu gebauten Layers weicht/);
  });

  describe("environmentStubs", () => {
    const STUBS = { packages: ["@acme/ui"], modules: ["src/alpha.ts"] };

    function stubbedTask(environmentStubs = STUBS): MigrationTaskManifest {
      const task = frameworkTask({ installedPackages: "prompt", environmentStubs: "prompt" });
      task.workspace.environmentStubs = environmentStubs;
      return task;
    }

    it("baut mit dem Faktor des Messlaufs neu, wenn das Manifest environmentStubs traegt", async () => {
      const calls: Array<Record<string, unknown>> = [];
      const { exitCode, results } = await execute(frameworkScenario({ task: stubbedTask() }), {
        compileFramework: fakeCompiler(stubbedTask(), calls),
      });
      expect(results.errors).toEqual([]);
      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ environmentStubs: "prompt", installedPackages: "prompt" });
      expect((calls[0]!.promptTemplate as { initial: string }).initial).toContain(
        "{{INSTALLED_PACKAGES_BLOCK}}",
      );
    });

    it("ruft den Compiler ohne den Faktor auf, wenn das Manifest das Feld nicht traegt", async () => {
      const calls: Array<Record<string, unknown>> = [];
      await execute(frameworkScenario(), {
        compileFramework: fakeCompiler(frameworkTask(), calls),
      });
      expect(calls).toHaveLength(1);
      for (const key of ["environmentStubs", "installedPackages", "promptTemplate"]) {
        expect(calls[0]).not.toHaveProperty(key);
      }
    });

    it("bricht ab, wenn die neu gebauten environmentStubs vom Messlauf abweichen", async () => {
      const { exitCode, results } = await execute(frameworkScenario({ task: stubbedTask() }), {
        compileFramework: fakeCompiler(stubbedTask({ packages: [], modules: [] })),
      });
      expect(exitCode).toBe(2);
      expect(results.errors[0]!.error).toMatch(/workspace des neu gebauten Layers weicht/);
    });

    it("gleicht mit dem echten Compiler workspace und qualification des Messlaufs", async () => {
      const SEAL = "acme__counter__useCounter__react-to-vue";
      const spec = 'import { it } from "vitest";\nit("works", () => {});\n';
      const seal: Record<string, string> = {
        "meta.json": JSON.stringify({
          artifactId: "acme__counter__useCounter",
          sourceFramework: "react",
          targetFramework: "vue",
          direction: "react-to-vue",
          stufe: "S1",
          aliases: [],
          provenance: { repo: "acme/counter", repoCommit: "b".repeat(40) },
          features: {},
          scaffoldRepair: { runtimeStubs: [], packageStubs: ["@acme/ui"] },
        }),
        "entry.json": '{"file":"src/useCounter.tsx","symbol":"useCounter"}',
        "closure/src/useCounter.tsx": "export const useCounter = () => 0;\n",
        "tests/tests/unit/useCounter.spec.tsx": spec,
        "target_scaffold/package.json":
          '{"scripts":{"typecheck":"tsc --noEmit","test":"vitest run"}}',
        "target_scaffold/package-lock.json": '{"name":"fixture","lockfileVersion":3,"packages":{}}',
        "target_scaffold/tests/unit/useCounter.spec.ts": spec,
        "freeze.json": JSON.stringify({
          sealId: SEAL,
          testsFrozenHashes: { "tests/unit/useCounter.spec.ts": sha256Bytes(spec) },
        }),
      };
      const measuredRoot = temporaryRoot();
      for (const [file, content] of Object.entries(seal)) {
        const target = path.join(measuredRoot, "seal", file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
      const compiled = compileFrameworkTask({
        sealedDir: path.join(measuredRoot, "seal"),
        bundleRoot: path.join(measuredRoot, "bundle"),
        promptTemplate: {
          ...FRAMEWORK_MIGRATION_PROMPT_TEMPLATE,
          initial: `Messlauf\n{{INSTALLED_PACKAGES_BLOCK}}${FRAMEWORK_MIGRATION_PROMPT_TEMPLATE.initial}`,
        },
        installedPackages: "prompt",
        environmentStubs: "prompt",
      });
      const measured = JSON.parse(
        fs.readFileSync(path.join(measuredRoot, "bundle", compiled.taskPath), "utf8"),
      ) as MigrationTaskManifest;
      expect(measured.workspace.environmentStubs).toEqual({ packages: ["@acme/ui"], modules: [] });

      const setup = scenario({
        jobs: [
          job({
            taskId: measured.taskId,
            modelFiles: measured.allowedFiles.map((file) => ({
              path: file,
              sha256: "c".repeat(64),
            })),
            originalTests: measured.tests.files,
          }),
        ],
        tasks: { 1: measured },
        files: {
          1: Object.fromEntries(measured.allowedFiles.map((file) => [file, "<template />\n"])),
        },
        // The dataset inventory covers the seal, so it has to exist before the manifest is written.
        layerFiles: {
          "package.json": "{}",
          ...Object.fromEntries(
            Object.entries(seal).map(([file, content]) => [`../seals/${SEAL}/${file}`, content]),
          ),
        },
      });
      const manifestPath = path.join(setup.datasetRoot, "manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.seals = [{ sealId: SEAL, path: `seals/${SEAL}` }];
      writeJsonAtomic(manifestPath, manifest);

      const { exitCode, results } = await execute(setup, {
        compileFramework: compileFrameworkTask,
      });
      expect(results.errors).toEqual([]);
      expect(exitCode).toBe(0);
      expect(results.jobs).toHaveLength(1);
    });
  });

  it("meldet ein fehlendes Seal im Datensatz", async () => {
    const setup = frameworkScenario();
    const manifestPath = path.join(setup.datasetRoot, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    writeJsonAtomic(manifestPath, { ...manifest, seals: [] });
    const { exitCode, results } = await execute(setup, { compileFramework: fakeCompiler() });
    expect(exitCode).toBe(2);
    expect(results.errors[0]!.error).toMatch(/kein versiegeltes Bündel/);
  });

  it("lehnt den Referenzmodus fuer Framework-Tasks ab", async () => {
    const { exitCode, results } = await runWith(
      frameworkScenario(),
      { reference: true },
      { compileFramework: fakeCompiler() },
    );
    expect(exitCode).toBe(2);
    expect(results.errors[0]!.error).toMatch(/Referenzmodus/);
  });

  it("wertet einen Typfehler allein im Zusatztest nicht als staticFailure", async () => {
    const synth = "src/__tests__/W.synth.spec.tsx";
    const setup = frameworkScenario({ extraTests: { [synth]: "const x: number = 'a';" } });
    const suites: string[][] = [];
    const { exitCode, results } = await execute(setup, {
      compileFramework: fakeCompiler(),
      // Wie tsc: der Zusatztest scheitert, sobald er im Arbeitsbaum liegt.
      preScript: async (tree) =>
        fs.existsSync(path.join(tree, synth))
          ? failedTypecheck(`${synth}(1,7): error TS2322: Type 'string' is not assignable.`)
          : { ...failedTypecheck(""), ok: true },
      runScoped: async (tree, _plan, files) => {
        expect(fs.existsSync(path.join(tree, synth))).toBe(true);
        suites.push(files);
        return scopedRun();
      },
    });
    expect(results.errors).toEqual([]);
    expect(exitCode).toBe(0);
    expect(results.jobs[0]!.staticFailure).toBeNull();
    expect(results.jobs[0]!.suites.og?.evaluable).toBe(true);
    expect(results.jobs[0]!.suites.syn).not.toBeNull();
    expect(suites).toEqual([[SPEC], [synth], [SPEC, synth]]);
  });

  it("grenzt den Typecheck bei typecheckScope=solution-files auf die Loesungsdateien ein", async () => {
    const scoped = frameworkTask({ typecheckScope: "solution-files" });
    const run = (output: string) =>
      execute(frameworkScenario({ task: scoped }), {
        compileFramework: fakeCompiler(scoped),
        preScript: async () => failedTypecheck(output),
      });

    const outside = await run(`${SPEC}(3,1): error TS2304: Cannot find name 'x'.`);
    expect(outside.results.jobs[0]!.staticFailure).toBeNull();
    expect(outside.results.jobs[0]!.suites.og).not.toBeNull();

    const inside = await run("src/W.tsx(1,1): error TS2304: Cannot find name 'y'.");
    expect(inside.results.jobs[0]!.staticFailure?.script).toBe("typecheck");
    expect(inside.results.jobs[0]!.suites.og).toBeNull();
  });

  it("grenzt den Typecheck auch bei typecheckScope=solution-linked ein", async () => {
    const scoped = frameworkTask({ typecheckScope: "solution-linked" });
    const run = (output: string) =>
      execute(frameworkScenario({ task: scoped }), {
        compileFramework: fakeCompiler(scoped),
        preScript: async () => failedTypecheck(output),
      });

    const outside = await run(`${SPEC}(3,1): error TS2304: Cannot find name 'x'.`);
    expect(outside.results.jobs[0]!.staticFailure).toBeNull();

    const inside = await run("src/W.tsx(1,1): error TS2304: Cannot find name 'y'.");
    expect(inside.results.jobs[0]!.staticFailure?.script).toBe("typecheck");
  });

  it("wertet ohne typecheckScope jede Diagnose wie der Messpfad", async () => {
    const { results } = await execute(frameworkScenario(), {
      compileFramework: fakeCompiler(),
      preScript: async () => failedTypecheck(`${SPEC}(3,1): error TS2304: Cannot find name 'x'.`),
    });
    expect(results.jobs[0]!.staticFailure?.script).toBe("typecheck");
  });

  describe("fremde Datensatzfassung", () => {
    const RUN_BUNDLE = "9".repeat(64);
    const NEW_SPEC = "src/__tests__/W.neu.spec.tsx";

    function foreignScenario(
      options: Parameters<typeof frameworkScenario>[0] = {},
    ): ReturnType<typeof scenario> {
      const setup = frameworkScenario(options);
      const inputPath = path.join(setup.inputRoot, "re-exec-input.json");
      const input = JSON.parse(fs.readFileSync(inputPath, "utf8"));
      for (const entry of input.jobs) entry.datasetBundleSha256 = RUN_BUNDLE;
      writeJsonAtomic(inputPath, input);
      return setup;
    }

    function imageTask(): MigrationTaskManifest {
      const compiled = frameworkTask();
      compiled.workspace.dependencyKey = "framework-react-ffffffffffffffff";
      compiled.tests.files = [NEW_SPEC];
      // Wie der echte Compiler ohne Experimentfaktoren: nur die Seal-Felder im `response`.
      compiled.response = {
        format: compiled.response.format,
        allowFullFileFallback: compiled.response.allowFullFileFallback,
        allowAdditionalStyleFiles: true,
        importRewrite: null,
      };
      return compiled;
    }

    it("bricht ohne Flag wie bisher ab", async () => {
      const { exitCode, results } = await execute(foreignScenario(), {
        compileFramework: fakeCompiler(imageTask()),
      });
      expect(exitCode).toBe(2);
      expect(results.jobs).toEqual([]);
      expect(results.errors[0]!.error).toMatch(/Datensatz passt nicht/);
      expect(results).not.toHaveProperty("datasetMismatchAllowed");
    });

    it("baut mit Flag den Arbeitsbaum aus dem Seal des Images und vermerkt die Abweichung", async () => {
      const setup = foreignScenario();
      const prewarmed: string[][] = [];
      const attached: string[] = [];
      const ran: string[][] = [];
      const seen: Record<string, string | null> = {};
      const { exitCode, results } = await runWith(
        setup,
        { allowDatasetMismatch: true },
        {
          compileFramework: fakeCompiler(imageTask()),
          prewarm: async (_env, options) => {
            prewarmed.push([...(options?.dependencyKeys ?? [])]);
            return false;
          },
          attachDependency: async (_tree, _root, key) => {
            attached.push(key);
          },
          runScoped: async (tree, _plan, files) => {
            ran.push(files);
            for (const file of ["src/W.ts", "src/W.tsx", "src/util.ts"]) {
              const absolute = path.join(tree, file);
              seen[file] = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : null;
            }
            return scopedRun();
          },
        },
      );
      expect(results.errors).toEqual([]);
      expect(exitCode).toBe(0);
      expect(prewarmed).toEqual([["framework-react-ffffffffffffffff"]]);
      expect(attached).toEqual(["framework-react-ffffffffffffffff"]);
      expect(ran).toEqual([[NEW_SPEC]]);
      // Die Experimentfaktoren des Laufs (Import-Rewrite, JSX-Umbenennung) gelten weiter.
      expect(seen["src/W.ts"]).toBeNull();
      expect(seen["src/W.tsx"]).toBe("export const W = () => <div />;\n");
      expect(seen["src/util.ts"]).toBe('import { W } from "./W";\nexport const util = W;\n');
      expect(results.datasetMismatchAllowed).toBe(true);
      expect(results.jobs[0]!.datasetMismatch).toEqual({
        runBundleSha256: RUN_BUNDLE,
        imageBundleSha256: results.datasetBundleSha256,
        workspaceChanged: true,
        testsChanged: true,
      });
    });

    it("meldet unveraenderte Manifeste als nicht geaendert", async () => {
      const { results } = await runWith(
        foreignScenario(),
        { allowDatasetMismatch: true },
        { compileFramework: fakeCompiler() },
      );
      expect(results.errors).toEqual([]);
      expect(results.jobs[0]!.datasetMismatch).toMatchObject({
        workspaceChanged: false,
        testsChanged: false,
      });
    });

    it("laesst datasetMismatch bei passender Datensatzfassung weg", async () => {
      const { results } = await runWith(
        frameworkScenario(),
        { allowDatasetMismatch: true },
        { compileFramework: fakeCompiler() },
      );
      expect(results.datasetMismatchAllowed).toBe(true);
      expect(results.jobs[0]).not.toHaveProperty("datasetMismatch");
    });

    it("meldet eine im Image nicht erlaubte Modelldatei als Job-Fehler mit Pfad", async () => {
      const compiled = imageTask();
      compiled.allowedFiles = ["src/V.ts"];
      const { exitCode, results } = await runWith(
        foreignScenario({ files: { "src/W.ts": "export const W = 1;\n" } }),
        { allowDatasetMismatch: true },
        { compileFramework: fakeCompiler(compiled) },
      );
      expect(exitCode).toBe(2);
      expect(results.jobs).toEqual([]);
      expect(results.errors[0]!.error).toMatch(
        /Modelldatei src\/W\.ts steht nicht in allowedFiles des Datensatz-Images/,
      );
    });

    it("meldet ein im Image fehlendes Seal als Job-Fehler", async () => {
      const setup = foreignScenario();
      const manifestPath = path.join(setup.datasetRoot, "manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      writeJsonAtomic(manifestPath, { ...manifest, seals: [] });
      const { exitCode, results } = await runWith(
        setup,
        { allowDatasetMismatch: true },
        { compileFramework: fakeCompiler() },
      );
      expect(exitCode).toBe(2);
      expect(results.errors[0]!.error).toMatch(/kein versiegeltes Bündel für demo__repo__W/);
    });

    it("lehnt Versions-Tasks auch mit Flag ab", async () => {
      const setup = scenario({
        jobs: [job()],
        tasks: { 1: taskManifest() },
        files: { 1: { "src/A.vue": "x" } },
      });
      const inputPath = path.join(setup.inputRoot, "re-exec-input.json");
      const input = JSON.parse(fs.readFileSync(inputPath, "utf8"));
      input.jobs[0].datasetBundleSha256 = RUN_BUNDLE;
      writeJsonAtomic(inputPath, input);
      const { exitCode, results } = await runWith(setup, { allowDatasetMismatch: true });
      expect(exitCode).toBe(2);
      expect(results.errors[0]!.error).toMatch(/nur für Framework-Tasks/);
    });
  });

  it("nimmt Hilfsdateien nur bei helperFiles=on an", async () => {
    const files = { "src/W.ts": "export const W = 1;\n", "src/extra.ts": "export const e = 1;\n" };
    const off = await execute(frameworkScenario({ files }), { compileFramework: fakeCompiler() });
    expect(off.results.errors[0]!.error).toMatch(/allowedFiles/);

    const helper = frameworkTask({ helperFiles: "on" });
    const on = await execute(frameworkScenario({ task: helper, files }), {
      compileFramework: fakeCompiler(helper),
    });
    expect(on.results.errors).toEqual([]);
  });
});

describe("Fortsetzen und og-Cache", () => {
  const CLEAN = { HARNESS_GIT_SHA: "1".repeat(40), HARNESS_SOURCE_DIRTY: "false" };
  const EXTRA = "tests/extra.spec.js";

  function reuseScenario(extraContent = "extra-1"): ReturnType<typeof scenario> {
    const extraTests = [{ path: EXTRA, sha256: "d".repeat(64) }];
    return scenario({
      jobs: [
        job({ runId: 1, extraTests }),
        job({ runId: 2, extraTests, recordSha256: "e".repeat(64) }),
      ],
      tasks: { 1: taskManifest(), 2: taskManifest() },
      files: { 1: { "src/A.vue": "eins" }, 2: { "src/A.vue": "zwei" } },
      extraTests: { 1: { [EXTRA]: extraContent }, 2: { [EXTRA]: extraContent } },
    });
  }

  /** Zeichnet je Aufruf die Suite auf: og sind genau die Zieltests, syn genau die Zusatztests. */
  function recorder(outcome: (suite: string) => ScopedRun = () => scopedRun()): {
    calls: string[];
    runScoped: ReExecDependencies["runScoped"];
  } {
    const calls: string[] = [];
    return {
      calls,
      runScoped: async (workspace, _plan, files) => {
        const suite = files.length > 1 ? "all" : files[0] === EXTRA ? "syn" : "og";
        calls.push(`${path.basename(path.dirname(workspace))}:${suite}`);
        return outcome(suite);
      },
    };
  }

  function comparable(results: ReExecResults): unknown {
    const {
      executedAt: _executedAt,
      durationMs: _durationMs,
      summary: _summary,
      ...rest
    } = results;
    return {
      ...rest,
      jobs: rest.jobs.map(({ durationMs: _jobDuration, ...entry }) => ({
        ...entry,
        suites: Object.fromEntries(
          Object.entries(entry.suites).map(([name, suite]) => {
            if (!suite) return [name, suite];
            const { reusedFrom: _reusedFrom, ...outcome } = suite;
            return [name, outcome];
          }),
        ),
      })),
    };
  }

  function rewriteExtra(setup: ReturnType<typeof scenario>, runId: number, content: string): void {
    fs.writeFileSync(
      path.join(setup.inputRoot, "jobs", String(runId), "extra-tests", EXTRA),
      content,
    );
  }

  it("ueberspringt mit --resume nur schluesselgleiche Jobs", async () => {
    const setup = reuseScenario();
    const first = recorder();
    const base = await runWith(setup, { harnessEnv: CLEAN }, { runScoped: first.runScoped });
    expect(first.calls).toHaveLength(6);
    expect(base.results.summary).toMatchObject({
      executed: 2,
      resumed: 0,
      ogFromCache: 0,
      errors: 0,
    });

    rewriteExtra(setup, 2, "extra-2");
    const second = recorder();
    const lines: string[] = [];
    const resumed = await runWith(
      setup,
      { harnessEnv: CLEAN, resume: true, progress: (line) => lines.push(line) },
      { runScoped: second.runScoped },
    );
    expect(second.calls).toEqual(["2:og", "2:syn", "2:all"]);
    expect(resumed.results.summary).toMatchObject({ executed: 1, resumed: 1, errors: 0 });
    expect(resumed.results.jobs.map((entry) => entry.runId)).toEqual([1, 2]);
    expect(comparable(resumed.results)).toEqual(comparable(base.results));
    expect(lines[0]).toBe("[re-exec] 1/2 durch Resume übersprungen");
    expect(lines[1]).toMatch(/^\[re-exec\] 2\/2 lauf=2 og=ok syn=ok all=ok \d+\.\ds$/);
    expect(lines[2]).toMatch(
      /fertig: 1 ausgeführt, 1 durch Resume übersprungen, 0× og aus Cache, 0 Fehler/,
    );
  });

  it("fuehrt ohne --resume alle Jobs erneut aus und ersetzt die Jobergebnisse", async () => {
    const setup = reuseScenario();
    await runWith(setup, { harnessEnv: CLEAN }, { runScoped: recorder().runScoped });
    const again = recorder();
    const { results } = await runWith(setup, { harnessEnv: CLEAN }, { runScoped: again.runScoped });
    expect(again.calls).toHaveLength(6);
    expect(results.summary).toMatchObject({ executed: 2, resumed: 0 });
  });

  it("wertet einen fehlgeschlagenen Job nie als erledigt", async () => {
    const setup = reuseScenario();
    const failing: ReExecDependencies["runScoped"] = async (workspace) => {
      if (path.basename(path.dirname(workspace)) === "2") throw new Error("Runner weg");
      return scopedRun();
    };
    const first = await runWith(setup, { harnessEnv: CLEAN }, { runScoped: failing });
    expect(first.exitCode).toBe(2);
    expect(first.results.summary).toMatchObject({ executed: 1, errors: 1 });
    expect(fs.existsSync(path.join(setup.outputRoot, "jobs", "2", "result.json"))).toBe(false);

    const second = recorder();
    const resumed = await runWith(
      setup,
      { harnessEnv: CLEAN, resume: true },
      { runScoped: second.runScoped },
    );
    expect(second.calls).toEqual(["2:og", "2:syn", "2:all"]);
    expect(resumed.exitCode).toBe(0);
    expect(resumed.results.jobs).toHaveLength(2);
  });

  it("laesst nach einem gescheiterten Neulauf kein altes Jobergebnis stehen", async () => {
    const setup = reuseScenario();
    await runWith(setup, { harnessEnv: CLEAN }, { runScoped: recorder().runScoped });
    rewriteExtra(setup, 1, "extra-2");
    await runWith(
      setup,
      { harnessEnv: CLEAN, resume: true },
      {
        runScoped: async () => {
          throw new Error("Runner weg");
        },
      },
    );
    expect(fs.existsSync(path.join(setup.outputRoot, "jobs", "1", "result.json"))).toBe(false);
    expect(fs.existsSync(path.join(setup.outputRoot, "jobs", "2", "result.json"))).toBe(true);
  });

  it("nimmt og bei geaenderter Zusatztestdatei aus dem Cache und faehrt syn und all neu", async () => {
    const setup = reuseScenario();
    const ogCacheRoot = path.join(path.dirname(setup.outputRoot), "og-cache");
    const first = recorder();
    const base = await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot },
      { runScoped: first.runScoped },
    );
    expect(first.calls).toHaveLength(6);
    expect(base.results.summary).toMatchObject({ ogFromCache: 0 });
    expect(fs.readdirSync(ogCacheRoot)).toHaveLength(2);

    rewriteExtra(setup, 1, "extra-2");
    rewriteExtra(setup, 2, "extra-2");
    const second = recorder();
    const lines: string[] = [];
    const reused = await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot, resume: true, progress: (line) => lines.push(line) },
      { runScoped: second.runScoped },
    );
    expect(second.calls).toEqual(["1:syn", "1:all", "2:syn", "2:all"]);
    expect(reused.results.summary).toMatchObject({ executed: 2, resumed: 0, ogFromCache: 2 });
    for (const entry of reused.results.jobs) {
      expect(entry.suites.og!.reusedFrom).toMatch(/^[a-f0-9]{64}$/);
      expect(entry.suites.syn!.reusedFrom).toBeUndefined();
      expect(entry.suites.all!.reusedFrom).toBeUndefined();
    }
    expect(lines[0]).toMatch(/lauf=1 og=ok syn=ok all=ok \d+\.\ds \(og aus Cache\)$/);
    expect(comparable(reused.results)).toEqual(comparable(base.results));
  });

  it("liefert in einem neuen Ergebnisverzeichnis mit Cache dieselbe Gesamtdatei", async () => {
    const setup = reuseScenario();
    const ogCacheRoot = path.join(path.dirname(setup.outputRoot), "og-cache");
    const outcome = (suite: string): ScopedRun =>
      suite === "og"
        ? scopedRun()
        : scopedRun({ ok: false, numPassed: 3, numFailed: 1, failedTitles: [`${suite} bricht`] });
    const plain = await runWith(
      setup,
      { harnessEnv: CLEAN },
      { runScoped: recorder(outcome).runScoped },
    );
    await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot, outputRoot: `${setup.outputRoot}-a` },
      { runScoped: recorder(outcome).runScoped },
    );
    const third = recorder(outcome);
    const cached = await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot, outputRoot: `${setup.outputRoot}-c` },
      { runScoped: third.runScoped },
    );
    expect(third.calls).toEqual(["1:syn", "1:all", "2:syn", "2:all"]);
    expect(cached.results.jobs[0]!.synthOnlyFailure).toBe(true);
    expect(comparable(cached.results)).toEqual(comparable(plain.results));
    expect(plain.results.jobs[0]!.suites.og).not.toHaveProperty("reusedFrom");
  });

  it("trifft den Cache nicht bei geaenderter Modelldatei, anderem Harness-Stand oder anderen Deckeln", async () => {
    const setup = reuseScenario();
    const ogCacheRoot = path.join(path.dirname(setup.outputRoot), "og-cache");
    await runWith(setup, { harnessEnv: CLEAN, ogCacheRoot }, { runScoped: recorder().runScoped });

    const otherSha = recorder();
    await runWith(
      setup,
      { harnessEnv: { ...CLEAN, HARNESS_GIT_SHA: "2".repeat(40) }, ogCacheRoot },
      { runScoped: otherSha.runScoped },
    );
    expect(otherSha.calls.filter((call) => call.endsWith(":og"))).toHaveLength(2);

    const overlay = { HARNESS_GIT_SHA: "1".repeat(40), HARNESS_SOURCE_DIRTY: "true" };
    for (const sha of ["a", "b"]) {
      const changed = recorder();
      await runWith(
        setup,
        { harnessEnv: { ...overlay, RE_EXEC_OVERLAY_SHA256: sha.repeat(64) }, ogCacheRoot },
        { runScoped: changed.runScoped },
      );
      expect(changed.calls.filter((call) => call.endsWith(":og"))).toHaveLength(2);
    }

    const otherLimit = recorder();
    await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot, suiteTimeoutMs: 5000 },
      { runScoped: otherLimit.runScoped },
    );
    expect(otherLimit.calls.filter((call) => call.endsWith(":og"))).toHaveLength(2);

    fs.writeFileSync(path.join(setup.inputRoot, "jobs", "1", "files", "src/A.vue"), "anders");
    const otherModel = recorder();
    const { results } = await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot },
      { runScoped: otherModel.runScoped },
    );
    expect(otherModel.calls).toEqual(["1:og", "1:syn", "1:all", "2:syn", "2:all"]);
    expect(results.summary).toMatchObject({ executed: 2, resumed: 0, ogFromCache: 1 });
  });

  it("legt ein nicht auswertbares og-Ergebnis nicht in den Cache", async () => {
    const setup = reuseScenario();
    const ogCacheRoot = path.join(path.dirname(setup.outputRoot), "og-cache");
    const broken = (suite: string): ScopedRun =>
      suite === "og"
        ? scopedRun({ ok: false, execError: true, execErrorKind: "test-timeout" })
        : scopedRun();
    await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot },
      { runScoped: recorder(broken).runScoped },
    );
    expect(fs.readdirSync(ogCacheRoot)).toEqual([]);

    const second = recorder();
    const { results } = await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot, outputRoot: `${setup.outputRoot}-b` },
      { runScoped: second.runScoped },
    );
    expect(second.calls).toHaveLength(6);
    expect(results.summary).toMatchObject({ ogFromCache: 0 });
  });

  it("fuehrt die statische Pruefung auch bei Cache-Treffer aus", async () => {
    const setup = reuseScenario();
    for (const runId of [1, 2]) {
      const file = path.join(setup.inputRoot, "jobs", String(runId), "task.json");
      const task = JSON.parse(fs.readFileSync(file, "utf8"));
      task.tests.preScripts = ["typecheck"];
      writeJsonAtomic(file, task);
    }
    const ogCacheRoot = path.join(path.dirname(setup.outputRoot), "og-cache");
    await runWith(setup, { harnessEnv: CLEAN, ogCacheRoot }, { runScoped: recorder().runScoped });
    let checks = 0;
    const ok = {
      ok: true,
      message: "",
      output: "",
      infrastructure: false,
      infrastructureRetries: 0,
      execution: {
        script: "typecheck",
        status: 0,
        signal: null,
        spawnErrorCode: null,
        timedOut: false,
        retries: 0,
      },
    };
    const { results } = await runWith(
      setup,
      { harnessEnv: CLEAN, ogCacheRoot, outputRoot: `${setup.outputRoot}-b` },
      {
        runScoped: recorder().runScoped,
        preScript: async () => {
          checks += 1;
          return ok;
        },
      },
    );
    expect(checks).toBe(2);
    expect(results.summary).toMatchObject({ ogFromCache: 2 });
  });

  it("verlangt fuer --resume und --og-cache einen bekannten Harness-Stand", async () => {
    const setup = reuseScenario();
    await expect(runWith(setup, { resume: true })).rejects.toThrow(/HARNESS_GIT_SHA fehlt/);
    await expect(
      runWith(setup, {
        ogCacheRoot: path.join(path.dirname(setup.outputRoot), "og-cache"),
        harnessEnv: { HARNESS_GIT_SHA: "1".repeat(40), HARNESS_SOURCE_DIRTY: "true" },
      }),
    ).rejects.toThrow(/RE_EXEC_OVERLAY_SHA256 fehlt/);
  });

  it("nutzt den og-Cache mit --coverage nicht", async () => {
    const setup = reuseScenario();
    const ogCacheRoot = path.join(path.dirname(setup.outputRoot), "og-cache");
    await runWith(setup, { coverage: true, ogCacheRoot }, { runScoped: recorder().runScoped });
    expect(fs.existsSync(ogCacheRoot)).toBe(false);
  });

  describe("Suitenmodus lazy", () => {
    const LAZY = { harnessEnv: CLEAN, suiteMode: "lazy" as const };
    const failed = (): ScopedRun => scopedRun({ ok: false, numPassed: 3, numFailed: 1 });
    const failing =
      (...suites: string[]) =>
      (suite: string): ScopedRun =>
        suites.includes(suite) ? failed() : scopedRun();

    it("fuehrt nur syn aus, wenn die Zusatztests bestehen", async () => {
      const setup = reuseScenario();
      const run = recorder();
      const lines: string[] = [];
      const { exitCode, results } = await runWith(
        setup,
        { ...LAZY, progress: (line) => lines.push(line) },
        { runScoped: run.runScoped },
      );
      expect(exitCode).toBe(0);
      expect(run.calls).toEqual(["1:syn", "2:syn"]);
      expect(results.suiteMode).toBe("lazy");
      expect(results.summary).toMatchObject({ executed: 2, ogSkipped: 2, ogFromCache: 0 });
      for (const entry of results.jobs) {
        expect(entry.suites.og).toBeNull();
        expect(entry.suites.all).toBeNull();
        expect(entry.suites.syn).toMatchObject({ pass: true, evaluable: true });
        expect(entry.synthOnlyFailure).toBe(false);
        expect(entry.reproducesOriginal).toBeNull();
      }
      expect(lines.at(-1)).toMatch(/2× og nicht nötig/);
    });

    it.each(["memory-pressure", "test-timeout"] as const)(
      "fuehrt og nicht aus, wenn syn mit %s am Deckel endet",
      async (kind) => {
        const setup = reuseScenario();
        const run = recorder(() =>
          scopedRun({
            ok: false,
            numTests: 0,
            numPassed: 0,
            execError: true,
            execErrorKind: kind,
          }),
        );
        const { exitCode, results } = await runWith(setup, LAZY, { runScoped: run.runScoped });
        expect(exitCode).toBe(0);
        expect(run.calls).toEqual(["1:syn", "2:syn"]);
        const entry = results.jobs[0]!;
        expect(entry.suites.og).toBeNull();
        expect(entry.suites.all).toBeNull();
        expect(entry.suites.syn).toMatchObject({ pass: false, evaluable: false, errorKind: kind });
        expect(entry.synthOnlyFailure).toBe(false);
        expect(entry.reproducesOriginal).toBeNull();
        expect(results.summary).toMatchObject({ ogSkipped: 2 });
      },
    );

    it("fuehrt og nach, wenn syn fehlschlaegt, und meldet synthOnlyFailure bei gruenem og", async () => {
      const setup = reuseScenario();
      const run = recorder(failing("syn"));
      const { results } = await runWith(setup, LAZY, { runScoped: run.runScoped });
      expect(run.calls).toEqual(["1:syn", "1:og", "2:syn", "2:og"]);
      const entry = results.jobs[0]!;
      expect(entry.suites.og).toMatchObject({ pass: true });
      expect(entry.suites.syn).toMatchObject({ pass: false, evaluable: true });
      expect(entry.suites.all).toBeNull();
      expect(entry.synthOnlyFailure).toBe(true);
      expect(entry.reproducesOriginal).toBe(true);
      expect(results.summary).toMatchObject({ ogSkipped: 0 });
    });

    it("fuehrt og auch nach einem Sammelfehler in syn aus", async () => {
      const setup = reuseScenario();
      const run = recorder((suite) =>
        suite === "syn"
          ? scopedRun({
              ok: false,
              numTests: 0,
              numPassed: 0,
              execError: true,
              execErrorKind: "collection",
            })
          : scopedRun(),
      );
      const { results } = await runWith(setup, LAZY, { runScoped: run.runScoped });
      expect(run.calls).toEqual(["1:syn", "1:og", "2:syn", "2:og"]);
      expect(results.jobs[0]!.suites.syn).toMatchObject({ evaluable: false });
      expect(results.jobs[0]!.synthOnlyFailure).toBe(true);
    });

    it("meldet kein synthOnlyFailure, wenn auch og fehlschlaegt", async () => {
      const setup = reuseScenario();
      const run = recorder(failing("syn", "og"));
      const { results } = await runWith(setup, LAZY, { runScoped: run.runScoped });
      expect(run.calls).toEqual(["1:syn", "1:og", "2:syn", "2:og"]);
      const entry = results.jobs[0]!;
      expect(entry.suites.og).toMatchObject({ pass: false });
      expect(entry.suites.all).toBeNull();
      expect(entry.synthOnlyFailure).toBe(false);
      expect(entry.reproducesOriginal).toBe(false);
    });

    it("laesst Jobs ohne Zusatztests unveraendert", async () => {
      const setup = scenario({
        jobs: [job()],
        tasks: { 1: taskManifest() },
        files: { 1: { "src/A.vue": "<template/>" } },
      });
      let calls = 0;
      const { results } = await runWith(setup, LAZY, {
        runScoped: async () => {
          calls += 1;
          return scopedRun();
        },
      });
      expect(calls).toBe(1);
      const entry = results.jobs[0]!;
      expect(entry.suites.syn).toBeNull();
      expect(entry.suites.all).toEqual(entry.suites.og);
      expect(entry.reproducesOriginal).toBe(true);
      expect(results.summary).toMatchObject({ ogSkipped: 0 });
    });

    it("laesst den statischen Fehlschlag unveraendert", async () => {
      const setup = scenario({
        jobs: [job({ extraTests: [{ path: EXTRA, sha256: "d".repeat(64) }] })],
        tasks: {
          1: taskManifest({ tests: { ...taskManifest().tests, preScripts: ["typecheck"] } }),
        },
        files: { 1: { "src/A.vue": "<template/>" } },
        extraTests: { 1: { [EXTRA]: "extra" } },
      });
      const run = recorder();
      const { results } = await runWith(setup, LAZY, {
        runScoped: run.runScoped,
        preScript: async () => ({
          ok: false,
          message: "TS2304",
          output: "",
          infrastructure: false,
          infrastructureRetries: 0,
          execution: {
            script: "typecheck",
            status: 1,
            signal: null,
            spawnErrorCode: null,
            timedOut: false,
            retries: 0,
          },
        }),
      });
      expect(run.calls).toEqual([]);
      const entry = results.jobs[0]!;
      expect(entry.staticFailure).not.toBeNull();
      expect(entry.suites).toEqual({ og: null, syn: null, all: null });
      expect(entry.reproducesOriginal).toBe(false);
      expect(results.summary).toMatchObject({ ogSkipped: 0 });
    });

    it("entfernt die Ausgaben uebersprungener Suiten aus einem frueheren vollen Durchgang", async () => {
      const setup = reuseScenario();
      await runWith(setup, { harnessEnv: CLEAN }, { runScoped: recorder().runScoped });
      const jobOutput = path.join(setup.outputRoot, "jobs", "1");
      for (const name of ["og", "syn", "all"]) {
        expect(fs.existsSync(path.join(jobOutput, `${name}.stderr.txt`))).toBe(true);
      }
      await runWith(setup, LAZY, { runScoped: recorder().runScoped });
      expect(fs.existsSync(path.join(jobOutput, "syn.stderr.txt"))).toBe(true);
      expect(fs.existsSync(path.join(jobOutput, "og.stderr.txt"))).toBe(false);
      expect(fs.existsSync(path.join(jobOutput, "all.stderr.txt"))).toBe(false);

      await runWith(setup, { harnessEnv: CLEAN }, { runScoped: recorder().runScoped });
      await runWith(setup, LAZY, { runScoped: recorder(failing("syn")).runScoped });
      expect(fs.existsSync(path.join(jobOutput, "og.stderr.txt"))).toBe(true);
      expect(fs.existsSync(path.join(jobOutput, "all.stderr.txt"))).toBe(false);
    });

    it("mischt mit --resume keine Ergebnisse aus lazy und full", async () => {
      const setup = reuseScenario();
      await runWith(setup, { harnessEnv: CLEAN }, { runScoped: recorder().runScoped });

      const lazy = recorder();
      const first = await runWith(setup, { ...LAZY, resume: true }, { runScoped: lazy.runScoped });
      expect(lazy.calls).toEqual(["1:syn", "2:syn"]);
      expect(first.results.summary).toMatchObject({ executed: 2, resumed: 0 });

      const again = recorder();
      const second = await runWith(
        setup,
        { ...LAZY, resume: true },
        { runScoped: again.runScoped },
      );
      expect(again.calls).toEqual([]);
      expect(second.results.summary).toMatchObject({ executed: 0, resumed: 2, ogSkipped: 0 });
      expect(second.results.jobs[0]!.suites.og).toBeNull();

      const full = recorder();
      const third = await runWith(
        setup,
        { harnessEnv: CLEAN, resume: true },
        { runScoped: full.runScoped },
      );
      expect(full.calls).toHaveLength(6);
      expect(third.results.suiteMode).toBe("full");
      expect(third.results.summary).toMatchObject({ executed: 2, resumed: 0 });
    });

    it("nimmt den Suitenmodus nur bei lazy in den Jobschluessel und nie in den og-Schluessel", () => {
      const setup = reuseScenario();
      const keys = (suiteMode?: ReExecSuiteMode) =>
        reExecKeys({
          job: job({ runId: 1, extraTests: [{ path: EXTRA, sha256: "d".repeat(64) }] }),
          task: taskManifest(),
          jobInput: path.join(setup.inputRoot, "jobs", "1"),
          imageBundleSha256: "b".repeat(64),
          harness: { gitSha: "1".repeat(40), sourceDirty: "false", imageId: "", overlaySha256: "" },
          limits: { suiteTimeoutMs: null, maxHeapMb: RE_EXEC_MAX_HEAP_MB_DEFAULT },
          mode: "runs",
          coverage: false,
          ...(suiteMode ? { suiteMode } : {}),
        });
      expect(keys("full")).toEqual(keys());
      expect(keys("lazy").jobKey).not.toBe(keys().jobKey);
      expect(keys("lazy").ogKey).toBe(keys().ogKey);
    });

    it("liest und schreibt den og-Cache wie im vollen Durchgang", async () => {
      const setup = reuseScenario();
      const ogCacheRoot = path.join(path.dirname(setup.outputRoot), "og-cache");
      const first = recorder(failing("syn"));
      await runWith(setup, { ...LAZY, ogCacheRoot }, { runScoped: first.runScoped });
      expect(first.calls).toEqual(["1:syn", "1:og", "2:syn", "2:og"]);
      expect(fs.readdirSync(ogCacheRoot)).toHaveLength(2);

      const second = recorder(failing("syn"));
      const cached = await runWith(
        setup,
        { ...LAZY, ogCacheRoot, outputRoot: `${setup.outputRoot}-b` },
        { runScoped: second.runScoped },
      );
      expect(second.calls).toEqual(["1:syn", "2:syn"]);
      expect(cached.results.summary).toMatchObject({ ogFromCache: 2, ogSkipped: 0 });
      expect(cached.results.jobs[0]!.suites.og!.reusedFrom).toMatch(/^[a-f0-9]{64}$/);
      expect(cached.results.jobs[0]!.synthOnlyFailure).toBe(true);

      const passing = recorder();
      await runWith(
        setup,
        { ...LAZY, ogCacheRoot, outputRoot: `${setup.outputRoot}-c` },
        { runScoped: passing.runScoped },
      );
      expect(passing.calls).toEqual(["1:syn", "2:syn"]);
    });

    it("lehnt lazy zusammen mit --coverage ab", async () => {
      await expect(runWith(reuseScenario(), { suiteMode: "lazy", coverage: true })).rejects.toThrow(
        /--suites=lazy cannot be combined with --coverage/,
      );
    });

    it("lehnt einen unbekannten Suitenmodus ab", async () => {
      await expect(
        runWith(reuseScenario(), { suiteMode: "half" as ReExecSuiteMode }),
      ).rejects.toThrow(/suiteMode must be one of full, lazy/);
    });
  });
});
