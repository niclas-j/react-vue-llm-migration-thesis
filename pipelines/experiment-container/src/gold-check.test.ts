import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  datasetBundleSha256,
  inventoryFiles,
  writeJsonAtomic,
  type MigrationTaskManifest,
} from "../../experiment-core/src/index.js";
import type { ScopedRun } from "../../version-harness/src/run.js";
import { buildVersionMigrationPrompts } from "../../version-harness/src/migration-prompt.js";
import {
  GOLD_CHECK_PROMPT_TEMPLATE,
  GOLD_CHECK_SCHEMA,
  applyGoldCheckMerge,
  baselineVerdict,
  closureFilesInProgram,
  listFilesCommand,
  mergeGoldCheckResults,
  goldCheckCalibration,
  goldCheckTaskResult,
  goldCheckTasks,
  goldVerdict,
  runGoldCheck,
  selectGoldCheckTasks,
  synthesizeGoldCheckJobs,
  typecheckVerdict,
  writeGoldCheckOutputs,
  type GoldCheckDependencies,
  type GoldCheckResults,
  type GoldCheckRun,
  type GoldCheckTask,
  type GoldCheckTypecheck,
} from "./gold-check.js";
import { GOLD_CHECK_COMMAND } from "./container-contract.js";
import {
  assertGoldCheckPath,
  defaultGoldCheckOut,
  goldCheckDockerArgs,
} from "./dataset-workflow.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gold-check-test-"));
  roots.push(root);
  return root;
}

function task(index: number, overrides: Partial<GoldCheckTask> = {}): GoldCheckTask {
  return {
    taskId: `demo__repo__S2_src_A${index}.vue_A${index}`,
    symbolId: `versionen-demo:${String(index).repeat(24).slice(0, 24)}`,
    repo: index === 2 ? "other/repo" : "demo/repo",
    rawSymbolId: `S2:src/A${index}.vue#A${index}`,
    direction: "vue2to3",
    datasetId: "versionen-demo",
    ...overrides,
  };
}

function run(overrides: Partial<GoldCheckRun> = {}): GoldCheckRun {
  return {
    jobId: 1,
    kind: "gold",
    repeat: 1,
    pass: true,
    numTests: 2,
    numPassed: 2,
    numFailed: 0,
    execError: false,
    failureReason: null,
    passedTestIds: ["tests/A.spec.js::a", "tests/A.spec.js::b"],
    protectedFilesIntact: true,
    diagnostic: null,
    durationMs: 1000,
    testDurationMs: 800,
    stallMs: 30000,
    maxHeartbeatGapMs: 500,
    stall: null,
    limitHit: null,
    ...overrides,
  };
}

const red = (overrides: Partial<GoldCheckRun> = {}) =>
  run({ pass: false, numPassed: 1, numFailed: 1, failureReason: "assertion-fail", ...overrides });

describe("prompt template", () => {
  it("compiles tasks that carry read-only context files", () => {
    const prompts = buildVersionMigrationPrompts(
      {
        framework: "vue",
        fromMajor: 2,
        toMajor: 3,
        dependency: "vue",
        entryFile: "src/a.ts",
        entrySymbol: "a",
        stage: "S1",
        dependencyDiff: [],
        sources: [
          { targetPath: "src/a.ts", sourcePath: "src/a.ts", content: "export const a = 1;\n" },
        ],
        allowedFiles: ["src/a.ts"],
        expectedExports: ["a"],
        contextFiles: [{ path: "src/theme.ts", content: "export const theme = 1;\n" }],
      },
      GOLD_CHECK_PROMPT_TEMPLATE,
    );
    expect(prompts.initialPrompt).toContain("### KONTEXT: src/theme.ts");
  });
});

describe("job synthesis", () => {
  it("gives every (task, kind, repeat) its own dense job id", () => {
    const jobs = synthesizeGoldCheckJobs([task(1), task(2)], { repeats: 3, baseline: true });
    expect(jobs.map((job) => [job.jobId, job.kind, job.repeat])).toEqual([
      [1, "gold", 1],
      [2, "gold", 2],
      [3, "gold", 3],
      [4, "baseline", 1],
      [5, "gold", 1],
      [6, "gold", 2],
      [7, "gold", 3],
      [8, "baseline", 1],
    ]);
    expect(new Set(jobs.map((job) => job.jobId)).size).toBe(jobs.length);
    expect(new Set(jobs.map((job) => `${job.taskId}/${job.kind}/${job.repeat}`)).size).toBe(8);
    expect(
      synthesizeGoldCheckJobs([task(1)], { repeats: 2, baseline: false }).map((j) => j.kind),
    ).toEqual(["gold", "gold"]);
    expect(() => synthesizeGoldCheckJobs([task(1)], { repeats: 0, baseline: true })).toThrow(
      /positive integer/,
    );
    expect(
      synthesizeGoldCheckJobs([task(1), task(2)], {
        repeats: 1,
        baseline: true,
        typecheck: new Set([task(2).taskId]),
      }).map((job) => [job.jobId, job.taskId === task(2).taskId ? 2 : 1, job.kind]),
    ).toEqual([
      [1, 1, "gold"],
      [2, 1, "baseline"],
      [3, 2, "gold"],
      [4, 2, "baseline"],
      [5, 2, "typecheck"],
    ]);
  });

  it("selects tasks by task id or inventory id and rejects unknown ids", () => {
    const tasks = [task(1), task(2), task(3)];
    expect(selectGoldCheckTasks(tasks, undefined)).toHaveLength(3);
    expect(
      selectGoldCheckTasks(tasks, [tasks[0]!.taskId, tasks[2]!.symbolId]).map((t) => t.taskId),
    ).toEqual([tasks[0]!.taskId, tasks[2]!.taskId]);
    expect(() => selectGoldCheckTasks(tasks, ["nope"])).toThrow(/unknown tasks: nope/);
  });
});

describe("verdicts", () => {
  it("separates stable, flaky and red gold runs", () => {
    expect(goldVerdict([run(), run({ repeat: 2 }), run({ repeat: 3 })])).toBe("gold-stable");
    expect(goldVerdict([run(), red({ repeat: 2 }), run({ repeat: 3 })])).toBe("gold-flaky");
    expect(goldVerdict([run(), run({ repeat: 2, passedTestIds: ["tests/A.spec.js::a"] })])).toBe(
      "gold-flaky",
    );
    expect(goldVerdict([red(), red({ repeat: 2, execError: true })])).toBe("gold-red");
    expect(goldVerdict([run({ numPassed: 0, numTests: 0 })])).toBe("gold-red");
    expect(goldVerdict([run()], 1)).toBe("check-error");
  });

  it("a task is usable only when gold is stable and the baseline is red", () => {
    const gold = [run(), run({ repeat: 2 }), run({ repeat: 3 })];
    const baselineRed = red({ kind: "baseline", jobId: 4 });
    const usable = goldCheckTaskResult(task(1), [...gold, baselineRed], { baseline: true });
    expect(usable).toMatchObject({
      verdict: "gold-stable",
      baselineVerdict: "baseline-red",
      redKind: "assertion",
      usable: true,
    });
    const green = goldCheckTaskResult(task(1), [...gold, run({ kind: "baseline", jobId: 4 })], {
      baseline: true,
    });
    expect(green).toMatchObject({ baselineVerdict: "baseline-green-in-image", usable: false });
    const typecheck = goldCheckTaskResult(
      task(1),
      [
        ...gold,
        red({
          kind: "baseline",
          execError: true,
          failureReason: "collection",
          diagnostic:
            "src/x.tsx:169:24 - error TS2339: Property 'children' does not exist on type 'Readonly<P>'.",
        }),
      ],
      { baseline: true },
    );
    expect(typecheck).toMatchObject({ redKind: "collection-typecheck", usable: true });
    expect(goldCheckTaskResult(task(1), gold, { baseline: false })).toMatchObject({
      baselineVerdict: null,
      usable: true,
    });
    expect(goldCheckTaskResult(task(1), gold, { baseline: true })).toMatchObject({
      verdict: "check-error",
      usable: false,
      errors: ["baseline run missing"],
    });
  });
});

describe("v2 verdicts", () => {
  const gold = [run(), run({ repeat: 2 }), run({ repeat: 3 })];
  const typecheck = (verdict: GoldCheckTypecheck["verdict"]): GoldCheckTypecheck => ({
    verdict,
    languageClass: "ts",
    checker: "tsc",
    tsconfig: "tsconfig.json",
    skipped: null,
    durationMs: 900,
    counted: verdict === "typecheck-red" ? 1 : 0,
    ignored: 0,
    diagnostics: [],
    message: null,
  });

  it("a baseline is red only without an execution error, or through collection/pretest", () => {
    const base = { kind: "baseline" as const, execError: true };
    for (const failureReason of ["collection", "pretest-failed"]) {
      expect(baselineVerdict(red({ ...base, failureReason })).verdict).toBe("baseline-red");
    }
    expect(baselineVerdict(red()).verdict).toBe("baseline-red");
    for (const failureReason of [
      "test-timeout",
      "memory-pressure",
      "process-signal",
      "test-selection-empty",
      "runner-process-error",
    ]) {
      expect(baselineVerdict(red({ ...base, failureReason }))).toEqual({
        verdict: "baseline-error",
        redKind: null,
      });
    }
    const result = goldCheckTaskResult(
      task(1),
      [...gold, red({ ...base, failureReason: "memory-pressure" })],
      { baseline: true },
    );
    expect(result).toMatchObject({
      verdict: "gold-stable",
      baselineVerdict: "baseline-error",
      usable: false,
      errored: true,
      reason: "baseline-error",
    });
  });

  it("orders protected files, infrastructure, limit hits before the gold outcome", () => {
    expect(goldVerdict([run(), run({ repeat: 2, protectedFilesIntact: false })])).toBe(
      "gold-protected-files-changed",
    );
    expect(
      goldVerdict([run(), red({ repeat: 2, execError: true, failureReason: "process-signal" })]),
    ).toBe("gold-error");
    expect(
      goldVerdict([
        run(),
        red({ repeat: 2, execError: true, failureReason: "test-timeout", limitHit: "stall" }),
      ]),
    ).toBe("gold-over-limit");
    expect(goldVerdict([run({ limitHit: "timeout" })])).toBe("gold-over-limit");
    expect(goldVerdict([red({ execError: true, failureReason: "collection" })])).toBe("gold-red");
    const overLimit = goldCheckTaskResult(
      task(1),
      [run({ limitHit: "timeout" }), red({ kind: "baseline" })],
      { baseline: true },
    );
    expect(overLimit).toMatchObject({ usable: false, errored: false, reason: "gold-over-limit" });
  });

  it("usable needs a clean or absent typecheck", () => {
    const runs = [...gold, red({ kind: "baseline" })];
    const result = (verdict: GoldCheckTypecheck["verdict"]) =>
      goldCheckTaskResult(task(1), runs, { baseline: true, typecheck: typecheck(verdict) });
    expect(result("typecheck-clean")).toMatchObject({ usable: true, reason: null });
    expect(result("typecheck-none")).toMatchObject({ usable: true, reason: null });
    expect(result("typecheck-red")).toMatchObject({ usable: false, reason: "typecheck-red" });
    expect(result("typecheck-broken")).toMatchObject({
      usable: false,
      errored: false,
      reason: "typecheck-broken",
    });
  });

  it("summarises test and typecheck calibration per direction and runner", () => {
    const tasks = [
      goldCheckTaskResult(task(1), [run({ testDurationMs: 70_000 }), red({ kind: "baseline" })], {
        baseline: true,
        runner: "jest",
        typecheck: typecheck("typecheck-clean"),
      }),
      goldCheckTaskResult(
        task(2),
        [run({ testDurationMs: 1_000, maxHeartbeatGapMs: 2_000 }), red({ kind: "baseline" })],
        {
          baseline: true,
          runner: "jest",
          typecheck: { ...typecheck("typecheck-none"), skipped: "js", durationMs: null },
        },
      ),
    ];
    expect(
      goldCheckCalibration(tasks, { testRunTimeoutMs: 120_000, testRunStallMs: 30_000 }),
    ).toEqual({
      tasks: 2,
      testDurationMs: { values: 2, p50: 1_000, p90: 70_000, max: 70_000 },
      maxHeartbeatGapMs: { values: 2, p50: 500, p90: 2_000, max: 2_000 },
      tasksAboveHalfLimit: 1,
      typecheckDurationMs: { values: 1, p50: 900, p90: 900, max: 900 },
      typecheckVerdicts: { "typecheck-clean": 1, "typecheck-none": 1 },
      typecheckSkips: { js: 1 },
    });
  });
});

describe("v2 review fixes", () => {
  const typecheckOf = (verdict: GoldCheckTypecheck["verdict"]): GoldCheckTypecheck => ({
    verdict,
    languageClass: "ts",
    checker: "tsc",
    tsconfig: "tsconfig.json",
    skipped: null,
    durationMs: 900,
    counted: 0,
    ignored: 0,
    diagnostics: [],
    message: null,
  });
  const infra = { execError: true, failureReason: "memory-pressure" };

  it("a substantive outcome in one repeat wins over an infrastructure error in another", () => {
    expect(goldVerdict([red(), red({ repeat: 2, ...infra })])).toBe("gold-red");
    expect(goldVerdict([run(), red({ repeat: 2 }), red({ repeat: 3, ...infra })])).toBe(
      "gold-flaky",
    );
    expect(goldVerdict([run({ limitHit: "timeout" }), red({ repeat: 2, ...infra })])).toBe(
      "gold-over-limit",
    );
    expect(goldVerdict([red()], 1)).toBe("gold-red");
    expect(goldVerdict([run(), red({ repeat: 2, ...infra })])).toBe("gold-error");
    expect(goldVerdict([red({ ...infra }), red({ repeat: 2, ...infra })])).toBe("gold-error");
    expect(goldVerdict([run()], 1)).toBe("check-error");
  });

  it("gold-red with a baseline error is a substantive exclusion, not errored", () => {
    const result = goldCheckTaskResult(task(1), [red(), red({ kind: "baseline", ...infra })], {
      baseline: true,
    });
    expect(result).toMatchObject({
      verdict: "gold-red",
      baselineVerdict: "baseline-error",
      usable: false,
      errored: false,
      reason: "gold-red",
    });
    const stable = goldCheckTaskResult(task(1), [run(), red({ kind: "baseline", ...infra })], {
      baseline: true,
    });
    expect(stable).toMatchObject({ errored: true, reason: "baseline-error" });
  });

  it("a checker infrastructure failure is an error, a missing checker stays broken", () => {
    const execution = {
      script: "typecheck",
      status: null,
      signal: null,
      spawnErrorCode: null,
      timedOut: false,
      retries: 2,
    };
    const options = { workspace: "/w", packageRoot: ".", solutionFiles: ["src/a.ts"] };
    const crashed = typecheckVerdict(
      { ok: false, output: "", message: "uv_thread_create", infrastructure: true, execution },
      options,
    );
    expect(crashed.verdict).toBe("typecheck-error");
    const runs = [run(), red({ kind: "baseline" })];
    expect(
      goldCheckTaskResult(task(1), runs, {
        baseline: true,
        typecheck: { ...typecheckOf("typecheck-error"), message: crashed.message },
      }),
    ).toMatchObject({ usable: false, errored: true, reason: "typecheck-error" });
    expect(
      goldCheckTaskResult(task(1), [red(), red({ kind: "baseline" })], {
        baseline: true,
        typecheck: typecheckOf("typecheck-error"),
      }),
    ).toMatchObject({ errored: false, reason: "gold-red" });
    expect(
      goldCheckTaskResult(task(1), runs, {
        baseline: true,
        typecheck: typecheckOf("typecheck-vacuous"),
      }),
    ).toMatchObject({ usable: false, errored: false, reason: "typecheck-vacuous" });
  });

  it("TS6133 in an unrelated file does not make the gold typecheck red", () => {
    const workspace = temporaryRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "src", "other.ts"), "const unused = 1;\n");
    const verdict = typecheckVerdict(
      {
        ok: false,
        output:
          "src/other.ts(1,7): error TS6133: 'unused' is declared but its value is never read.",
        message: "",
        infrastructure: false,
        execution: {
          script: "typecheck",
          status: 2,
          signal: null,
          spawnErrorCode: null,
          timedOut: false,
          retries: 0,
        },
      },
      { workspace, packageRoot: ".", solutionFiles: ["src/a.ts"] },
    );
    expect(verdict).toMatchObject({ verdict: "typecheck-clean", counted: 0, ignored: 1 });
  });

  it("counts closure files in a --listFilesOnly listing, also vue-tsc virtual .vue files", () => {
    const options = {
      workspace: "/w",
      packageRoot: "packages/ui",
      solutionFiles: ["packages/ui/src/A.vue", "packages/ui/src/b.ts"],
    };
    expect(closureFilesInProgram("", options)).toBe(0);
    expect(
      closureFilesInProgram(
        ["/w/node_modules/typescript/lib/lib.d.ts", "/w/packages/ui/src/A.vue.ts", "src/b.ts"].join(
          "\n",
        ),
        options,
      ),
    ).toBe(2);
    expect(closureFilesInProgram("/w/packages/ui/src/A.vue.tsx\n/w/x.ts", options)).toBe(1);
    expect(
      listFilesCommand(["vue-tsc", "--noEmit", "-p", "tsconfig.app.json", "--pretty", "false"]),
    ).toEqual(["vue-tsc", "--noEmit", "-p", "tsconfig.app.json", "--listFilesOnly"]);
  });

  it("--merge-from replaces the rerun tasks and recomputes every output over the merged set", () => {
    const tasks = [task(1), task(2), task(3)];
    const prior = resultsFor(tasks, [
      [run(), red({ kind: "baseline" })],
      [run(), red({ kind: "baseline", ...infra })],
      [run(), run({ kind: "baseline" })],
    ]);
    const priorDir = temporaryRoot();
    writeGoldCheckOutputs(priorDir, prior);
    expect(fs.existsSync(path.join(priorDir, "exclude-symbols.json"))).toBe(false);
    const out = temporaryRoot();
    const rerun = {
      ...resultsFor([tasks[1]!], [[run(), red({ kind: "baseline" })]]),
      executedAt: "2026-10-15T00:00:00.000Z",
    };
    writeGoldCheckOutputs(out, rerun);
    const lines: string[] = [];
    expect(applyGoldCheckMerge(out, priorDir, (line) => lines.push(line))).toBe(0);
    const merged = JSON.parse(fs.readFileSync(path.join(out, "gold-check.json"), "utf8"));
    expect(merged.tasks.map((entry: any) => [entry.taskId, entry.usable])).toEqual([
      [tasks[0]!.taskId, true],
      [tasks[1]!.taskId, true],
      [tasks[2]!.taskId, false],
    ]);
    expect(merged.summary).toMatchObject({ tasks: 3, usable: 2, errors: 0 });
    expect(merged.merges).toEqual([
      expect.objectContaining({
        source: path.join(priorDir, "gold-check.json"),
        priorExecutedAt: "2026-10-14T00:00:00.000Z",
        replacedTasks: [tasks[1]!.taskId],
        addedTasks: [],
      }),
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(out, "exclude-symbols.json"), "utf8"))).toEqual([
      tasks[2]!.symbolId,
    ]);
    expect(
      JSON.parse(fs.readFileSync(path.join(out, "gold-check-errors.json"), "utf8")).tasks,
    ).toEqual([]);
    expect(lines.at(-1)).toMatch(/1 replaced, 0 added, 2\/3 usable, 0 with errors/);

    // Still errored after the rerun: no exclude-symbols.json unless --allow-errors.
    const stillErrored = temporaryRoot();
    writeGoldCheckOutputs(
      stillErrored,
      resultsFor([tasks[1]!], [[run(), red({ kind: "baseline", ...infra })]]),
    );
    expect(applyGoldCheckMerge(stillErrored, priorDir, () => {})).toBe(2);
    expect(fs.existsSync(path.join(stillErrored, "exclude-symbols.json"))).toBe(false);
    const allowed = temporaryRoot();
    writeGoldCheckOutputs(
      allowed,
      resultsFor([tasks[1]!], [[run(), red({ kind: "baseline", ...infra })]], true),
    );
    expect(applyGoldCheckMerge(allowed, priorDir, () => {})).toBe(2);
    expect(JSON.parse(fs.readFileSync(path.join(allowed, "exclude-symbols.json"), "utf8"))).toEqual(
      [tasks[1]!.symbolId, tasks[2]!.symbolId].sort(),
    );
  });

  it("--merge-from refuses another dataset, corpus or test-run limits", () => {
    const prior = resultsFor([task(1)], [[run(), red({ kind: "baseline" })]]);
    const rerun = resultsFor([task(1)], [[run(), red({ kind: "baseline" })]]);
    expect(() => mergeGoldCheckResults({ ...prior, datasetId: "other" }, rerun, "x")).toThrow(
      /another dataset/,
    );
    expect(() =>
      mergeGoldCheckResults({ ...prior, corpusSha256: "d".repeat(64) }, rerun, "x"),
    ).toThrow(/another dataset/);
    expect(() =>
      mergeGoldCheckResults(
        { ...prior, limits: { ...prior.limits, testRunTimeoutMs: 60000 } },
        rerun,
        "x",
      ),
    ).toThrow(/other test-run limits/);
  });
});

describe("typecheckVerdict", () => {
  const execution = {
    script: "typecheck",
    status: 2,
    signal: null,
    spawnErrorCode: null,
    timedOut: false,
    retries: 0,
  };
  const check = (output: string, overrides: Record<string, unknown> = {}) => ({
    ok: false,
    output,
    message: "",
    infrastructure: false,
    execution,
    ...overrides,
  });

  it("counts closure and linked diagnostics and ignores unrelated files", () => {
    const workspace = temporaryRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "src", "use.test.ts"),
      'import { useB } from "./useA";\nuseB();\n',
    );
    fs.writeFileSync(path.join(workspace, "src", "other.ts"), "export const x: number = 1;\n");
    const options = { workspace, packageRoot: ".", solutionFiles: ["src/useA.ts"] };
    const output = [
      "src/useA.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/use.test.ts(1,10): error TS2305: Module '\"./useA\"' has no exported member 'useB'.",
      "src/other.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    ].join("\n");
    expect(typecheckVerdict(check(output), options)).toMatchObject({
      verdict: "typecheck-red",
      counted: 2,
      ignored: 1,
      diagnostics: [
        expect.objectContaining({ file: "src/useA.ts", code: "TS2322" }),
        expect.objectContaining({ file: "src/use.test.ts", code: "TS2305" }),
      ],
    });
    expect(typecheckVerdict(check(output.split("\n").slice(2).join("\n")), options)).toMatchObject({
      verdict: "typecheck-clean",
      counted: 0,
      ignored: 1,
    });
    expect(typecheckVerdict(check("", { ok: true }), options).verdict).toBe("typecheck-clean");
  });

  it("calls config errors, crashes, timeouts and unparseable exits broken", () => {
    const options = { workspace: "/w", packageRoot: ".", solutionFiles: ["src/a.ts"] };
    const broken = (output: string, overrides: Record<string, unknown> = {}) =>
      typecheckVerdict(check(output, overrides), options).verdict;
    expect(broken("error TS18003: No inputs were found in config file '/w/tsconfig.json'.")).toBe(
      "typecheck-broken",
    );
    expect(broken("tsconfig.json(1,21): error TS5023: Unknown compiler option 'bogus'.")).toBe(
      "typecheck-broken",
    );
    expect(broken("Error: Cannot find module 'typescript'")).toBe("typecheck-broken");
    expect(
      broken("", { infrastructure: true, checkerMissing: true, message: "tsc not found" }),
    ).toBe("typecheck-broken");
    expect(
      broken(
        "src/b.ts(1,1): error TS6307: File '/w/src/c.ts' is not listed within the file list of project '/w/tsconfig.json'.",
      ),
    ).toBe("typecheck-broken");
    expect(broken("", { execution: { ...execution, timedOut: true } })).toBe("typecheck-broken");
    expect(broken("", { execution: { ...execution, signal: "SIGKILL" } })).toBe("typecheck-broken");
  });
});

function resultsFor(
  tasks: GoldCheckTask[],
  runs: GoldCheckRun[][],
  allowErrors = false,
  errors: Array<string[] | undefined> = [],
): GoldCheckResults {
  const results = tasks.map((entry, index) =>
    goldCheckTaskResult(entry, runs[index]!, { baseline: true, errors: errors[index] }),
  );
  return {
    schemaVersion: GOLD_CHECK_SCHEMA,
    executedAt: "2026-10-14T00:00:00.000Z",
    durationMs: 1,
    datasetId: "versionen-demo",
    corpusSha256: "c".repeat(64),
    datasetBundleSha256: "b".repeat(64),
    harnessGitSha: "",
    harnessSourceDirty: "",
    containerized: false,
    image: { id: null, dependencyKeys: [] },
    repeats: 2,
    baseline: true,
    limits: {
      testRunTimeoutMs: 120000,
      testRunStallMs: 30000,
      maxHeapMb: 4096,
      source: { testRunTimeoutMs: "default", testRunStallMs: "default" },
    },
    allowErrors,
    summary: {} as GoldCheckResults["summary"],
    tasks: results,
  };
}

describe("outputs", () => {
  it("lists unusable tasks with verdicts and writes their inventory ids for --exclude-symbols", () => {
    const out = temporaryRoot();
    const tasks = [task(1), task(2), task(3)];
    const stableRed = [run(), run({ repeat: 2 }), red({ kind: "baseline" })];
    writeGoldCheckOutputs(
      out,
      resultsFor(tasks, [
        stableRed,
        [run(), red({ repeat: 2 }), red({ kind: "baseline" })],
        [run(), run({ repeat: 2 }), run({ kind: "baseline" })],
      ]),
    );
    const exclusions = JSON.parse(fs.readFileSync(path.join(out, "exclusions.json"), "utf8"));
    expect(
      exclusions.tasks.map((entry: any) => [entry.taskId, entry.verdict, entry.baselineVerdict]),
    ).toEqual([
      [tasks[1]!.taskId, "gold-flaky", "baseline-red"],
      [tasks[2]!.taskId, "gold-stable", "baseline-green-in-image"],
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(out, "exclude-symbols.json"), "utf8"))).toEqual(
      [tasks[1]!.symbolId, tasks[2]!.symbolId].sort(),
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(out, "gold-check.json"), "utf8")).schemaVersion,
    ).toBe(GOLD_CHECK_SCHEMA);
    expect(
      JSON.parse(fs.readFileSync(path.join(out, "gold-check-errors.json"), "utf8")).tasks,
    ).toEqual([]);
    expect(fs.existsSync(path.join(out, "unchecked-symbols.json"))).toBe(false);
  });

  it("keeps errored tasks apart and writes exclude-symbols only without errors or with --allow-errors", () => {
    const tasks = [task(1), task(2), task(3)];
    const runs = [
      [run(), red({ kind: "baseline" })],
      [run(), red({ kind: "baseline", execError: true, failureReason: "process-signal" })],
      [run(), run({ kind: "baseline" })],
    ];
    const out = temporaryRoot();
    expect(writeGoldCheckOutputs(out, resultsFor(tasks, runs))).toEqual({
      excludeSymbolsWritten: false,
    });
    const errors = JSON.parse(fs.readFileSync(path.join(out, "gold-check-errors.json"), "utf8"));
    expect(errors.tasks.map((entry: any) => [entry.taskId, entry.reason])).toEqual([
      [tasks[1]!.taskId, "baseline-error"],
    ]);
    const exclusions = JSON.parse(fs.readFileSync(path.join(out, "exclusions.json"), "utf8"));
    expect(exclusions.tasks.map((entry: any) => [entry.taskId, entry.reason])).toEqual([
      [tasks[2]!.taskId, "baseline-green-in-image"],
    ]);
    expect(fs.existsSync(path.join(out, "exclude-symbols.json"))).toBe(false);

    const allowed = temporaryRoot();
    expect(writeGoldCheckOutputs(allowed, resultsFor(tasks, runs, true))).toEqual({
      excludeSymbolsWritten: true,
    });
    expect(JSON.parse(fs.readFileSync(path.join(allowed, "exclude-symbols.json"), "utf8"))).toEqual(
      [tasks[1]!.symbolId, tasks[2]!.symbolId].sort(),
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(allowed, "unchecked-symbols.json"), "utf8")),
    ).toEqual([tasks[1]!.symbolId]);

    const checkError = temporaryRoot();
    writeGoldCheckOutputs(checkError, resultsFor([task(1)], [[]], false, [["compile: boom"]]));
    expect(
      JSON.parse(fs.readFileSync(path.join(checkError, "gold-check-errors.json"), "utf8")).tasks,
    ).toEqual([expect.objectContaining({ reason: "check-error", errors: ["compile: boom"] })]);
  });
});

function datasetBundle(root: string, strand: "version" | "framework" = "version"): string {
  const datasetRoot = path.join(root, "dataset");
  fs.mkdirSync(path.join(datasetRoot, "after"), { recursive: true });
  fs.writeFileSync(path.join(datasetRoot, "after", "package.json"), "{}");
  const files = inventoryFiles(datasetRoot, new Set(["manifest.json"]));
  writeJsonAtomic(path.join(datasetRoot, "manifest.json"), {
    schemaVersion: "dataset-bundle-v1",
    datasetId: "versionen-demo",
    strand,
    createdAt: "2026-10-14T00:00:00.000Z",
    corpus: {
      corpusPath: "corpus",
      inventoryPath: "inventory",
      registryPath: "registry",
      corpusSha256: "c".repeat(64),
      inventorySha256: "",
      registrySha256: "",
      directions: [],
      seed: "",
      taskCount: 2,
    },
    seals: [],
    versionCorpora: [],
    workspaces: [],
    eligibility: [],
    dependencyInputs: { path: "dependency-inputs", evidenceSha256: "" },
    files,
    datasetBundleSha256: datasetBundleSha256(files),
  });
  return datasetRoot;
}

function compiledTask(entry: GoldCheckTask): MigrationTaskManifest {
  return {
    taskId: entry.taskId,
    workspace: {
      layerPath: `workspaces/${entry.repo.replace("/", "__")}/tree`,
      dependencyKey: `workspace-${entry.repo.replace("/", "__")}`,
      packageRoot: ".",
      initialization: [
        { sourcePath: `sources/${entry.taskId}/src/A.vue`, targetPath: "src/A.vue" },
      ],
    },
    allowedFiles: ["src/A.vue"],
    response: { testRunTimeoutMs: 120000, testRunStallMs: 30000 },
    tests: {
      runner: "jest",
      files: ["tests/A.spec.js"],
      timeoutMs: 600000,
      packageRoot: ".",
      plan: { runner: "jest" },
      preScripts: [],
    },
    qualification: { kind: "eligibility", protectedFiles: [] },
  } as unknown as MigrationTaskManifest;
}

describe("runGoldCheck", () => {
  it("throws for framework datasets", () => {
    const root = temporaryRoot();
    const datasetRoot = datasetBundle(root, "framework");
    expect(() =>
      goldCheckTasks(
        datasetRoot,
        JSON.parse(fs.readFileSync(path.join(datasetRoot, "manifest.json"), "utf8")),
      ),
    ).toThrow(/only supports version datasets/);
    return expect(
      runGoldCheck({
        datasetRoot,
        outputRoot: path.join(root, "out"),
        workRoot: path.join(root, "work"),
        env: { MIGRATION_DEPENDENCY_ROOT: path.join(root, "deps") },
        progress: () => {},
      }),
    ).rejects.toThrow(/only supports version datasets/);
  });

  it("runs gold without and baseline with the before sources, with the experiment test limits", async () => {
    const root = temporaryRoot();
    const datasetRoot = datasetBundle(root);
    const tasks = [task(1), task(2)];
    const calls: Array<{ kind: string; timeout: number; limits: unknown; feedback: unknown }> = [];
    let flaky = 0;
    const dependencies: Partial<GoldCheckDependencies> = {
      prewarm: async () => false,
      attachDependency: async () => {},
      sweep: () => {},
      loadTasks: () => tasks,
      compileTask: ({ bundleRoot, task: entry }) => {
        const manifest = compiledTask(entry);
        const tree = path.join(bundleRoot, manifest.workspace.layerPath);
        fs.mkdirSync(path.join(tree, "src"), { recursive: true });
        fs.writeFileSync(path.join(tree, "src", "A.vue"), "after");
        const source = path.join(bundleRoot, manifest.workspace.initialization[0]!.sourcePath);
        fs.mkdirSync(path.dirname(source), { recursive: true });
        fs.writeFileSync(source, "before");
        return manifest;
      },
      runScoped: async (
        tree,
        _plan,
        _files,
        timeout,
        _root,
        _coverage,
        _pattern,
        limits,
        feedback,
      ) => {
        const content = fs.readFileSync(path.join(tree, "src", "A.vue"), "utf8");
        const kind = content === "before" ? "baseline" : "gold";
        calls.push({ kind, timeout, limits, feedback });
        const isOther =
          tree.includes(`${path.sep}jobs${path.sep}`) && kind === "gold" && flaky++ === 4;
        const pass = kind === "gold" && !isOther;
        return {
          ok: pass,
          numTests: 2,
          numPassed: pass ? 2 : 1,
          numFailed: pass ? 0 : 1,
          execError: false,
          assertionFailures: [],
          failedTestFiles: [],
          collectionErrors: [],
          stderr: "",
          telemetry: {} as ScopedRun["telemetry"],
          passedTitles: pass
            ? ["tests/A.spec.js::a", "tests/A.spec.js::b"]
            : ["tests/A.spec.js::a"],
        };
      },
    };
    const out = path.join(root, "out");
    const code = await runGoldCheck({
      datasetRoot,
      outputRoot: out,
      workRoot: path.join(root, "work"),
      datasetId: "versionen-demo",
      repeats: 3,
      concurrency: 1,
      env: { MIGRATION_DEPENDENCY_ROOT: path.join(root, "deps") },
      dependencies,
      progress: () => {},
    });
    expect(code).toBe(0);
    expect(calls.map((call) => call.kind)).toEqual([
      "gold",
      "gold",
      "gold",
      "baseline",
      "gold",
      "gold",
      "gold",
      "baseline",
    ]);
    expect(calls.every((call) => call.timeout === 120000)).toBe(true);
    expect(calls[0]!.limits).toMatchObject({ noDumps: true, stall: { stallMs: 30000 } });
    expect(calls[0]!.feedback).toEqual({ passedTitles: true });
    const results = JSON.parse(fs.readFileSync(path.join(out, "gold-check.json"), "utf8"));
    expect(
      results.tasks.map((entry: any) => [entry.verdict, entry.baselineVerdict, entry.usable]),
    ).toEqual([
      ["gold-stable", "baseline-red", true],
      ["gold-flaky", "baseline-red", false],
    ]);
    expect(results.summary).toMatchObject({ tasks: 2, usable: 1, errors: 0 });
    expect(results.summary.byDirection.vue2to3.gold.runs).toBe(6);
    expect(results.image.dependencyKeys).toEqual(["workspace-demo__repo", "workspace-other__repo"]);
    expect(fs.readdirSync(path.join(out, "jobs")).sort((a, b) => Number(a) - Number(b))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(out, "exclude-symbols.json"), "utf8"))).toEqual([
      tasks[1]!.symbolId,
    ]);
    expect(fs.existsSync(path.join(root, "work", "jobs", "1"))).toBe(false);

    await expect(
      runGoldCheck({
        datasetRoot,
        outputRoot: path.join(root, "out-2"),
        workRoot: path.join(root, "work-2"),
        datasetId: "other-dataset",
        env: { MIGRATION_DEPENDENCY_ROOT: path.join(root, "deps") },
        dependencies,
        progress: () => {},
      }),
    ).rejects.toThrow(/expected other-dataset/);
  });
});

describe("runGoldCheck v2", () => {
  it("runs the typecheck plan once in its own job, records limit hits and prints the limits", async () => {
    const root = temporaryRoot();
    const datasetRoot = datasetBundle(root);
    const entry = task(1);
    const scripts: Array<{ invocation: unknown; timeout: number }> = [];
    const lines: string[] = [];
    let goldRuns = 0;
    const dependencies: Partial<GoldCheckDependencies> = {
      prewarm: async () => false,
      attachDependency: async () => {},
      sweep: () => {},
      loadTasks: () => [entry],
      compileTask: ({ bundleRoot }) => {
        const manifest = compiledTask(entry) as any;
        manifest.tests.preScripts = ["typecheck"];
        manifest.tests.languageClass = "ts";
        manifest.tests.typecheck = {
          checker: "vue-tsc",
          tsconfig: "tsconfig.json",
          command: ["vue-tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
        };
        const tree = path.join(bundleRoot, manifest.workspace.layerPath);
        fs.mkdirSync(path.join(tree, "src"), { recursive: true });
        fs.writeFileSync(path.join(tree, "src", "A.vue"), "after");
        const source = path.join(bundleRoot, manifest.workspace.initialization[0]!.sourcePath);
        fs.mkdirSync(path.dirname(source), { recursive: true });
        fs.writeFileSync(source, "before");
        return manifest;
      },
      preScript: async (workspace, _root, invocation, timeout) => {
        scripts.push({ invocation, timeout });
        if (typeof invocation !== "string" && invocation.script === "typecheck-list") {
          return {
            ok: true,
            message: "",
            output: `${workspace}/src/A.vue\n`,
            infrastructure: false,
            infrastructureRetries: 0,
            execution: {
              script: "typecheck-list",
              status: 0,
              signal: null,
              spawnErrorCode: null,
              timedOut: false,
              retries: 0,
            },
            durationMs: 5,
          };
        }
        return {
          ok: false,
          message: "",
          output: "src/A.vue(2,3): error TS2322: Type 'string' is not assignable to type 'number'.",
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
      },
      runScoped: async (tree) => {
        const gold = fs.readFileSync(path.join(tree, "src", "A.vue"), "utf8") === "after";
        const stalled = gold && ++goldRuns === 2;
        return {
          ok: gold && !stalled,
          numTests: 2,
          numPassed: gold && !stalled ? 2 : 0,
          numFailed: gold && !stalled ? 0 : 2,
          execError: stalled,
          ...(stalled ? { execErrorKind: "test-timeout" as const } : {}),
          assertionFailures: [],
          failedTestFiles: [],
          collectionErrors: [],
          stderr: "",
          telemetry: { durationMs: 1234, timedOut: false } as ScopedRun["telemetry"],
          stallMs: 30000,
          maxHeartbeatGapMs: stalled ? 30001 : 200,
          ...(stalled ? { stall: { pid: 7, silentMs: 30001 } } : {}),
          passedTitles: gold && !stalled ? ["tests/A.spec.js::a", "tests/A.spec.js::b"] : [],
        };
      },
    };
    const out = path.join(root, "out");
    const code = await runGoldCheck({
      datasetRoot,
      outputRoot: out,
      workRoot: path.join(root, "work"),
      repeats: 2,
      concurrency: 1,
      env: { MIGRATION_DEPENDENCY_ROOT: path.join(root, "deps") },
      dependencies,
      progress: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines[0]).toMatch(
      /testRunTimeoutMs=120000 \(default\), testRunStallMs=30000 \(default\)/,
    );
    expect(scripts).toEqual([
      {
        invocation: {
          script: "typecheck-list",
          command: ["vue-tsc", "--noEmit", "-p", "tsconfig.json", "--listFilesOnly"],
        },
        timeout: 600000,
      },
      {
        invocation: {
          script: "typecheck",
          command: ["vue-tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
        },
        timeout: 600000,
      },
    ]);
    const results = JSON.parse(fs.readFileSync(path.join(out, "gold-check.json"), "utf8"));
    expect(results.schemaVersion).toBe("version-gold-check-v2");
    const [result] = results.tasks;
    expect(result.gold.map((run: GoldCheckRun) => [run.limitHit, run.testDurationMs])).toEqual([
      [null, 1234],
      ["stall", 1234],
    ]);
    expect(result).toMatchObject({
      runner: "jest",
      verdict: "gold-over-limit",
      baselineVerdict: "baseline-red",
      usable: false,
      reason: "gold-over-limit",
      typecheck: {
        verdict: "typecheck-red",
        checker: "vue-tsc",
        languageClass: "ts",
        counted: 1,
        programClosureFiles: 1,
      },
    });
    expect(results.summary.calibration.vue2to3.jest).toMatchObject({
      tasks: 1,
      tasksAboveHalfLimit: 1,
      typecheckVerdicts: { "typecheck-red": 1 },
    });
    expect(JSON.parse(fs.readFileSync(path.join(out, "exclude-symbols.json"), "utf8"))).toEqual([
      entry.symbolId,
    ]);
  });
});

describe("host action", () => {
  it("runs the container without network, results writable, flags passed through", () => {
    const args = goldCheckDockerArgs({
      datasetImage: "ma-dataset:demo",
      datasetId: "versionen-demo",
      results: "/var/tmp/gc/out",
      work: "/var/tmp/gc/work",
      tasks: ["a", "b"],
      repeats: 5,
      baseline: false,
    });
    expect(args).toContain("--network=none");
    expect(args).toContain("--volume=/var/tmp/gc/out:/results:rw");
    const command = args.slice(args.indexOf("ma-dataset:demo") + 1);
    expect(command).toEqual([
      ...GOLD_CHECK_COMMAND,
      "--dataset-id=versionen-demo",
      "--tasks=a,b",
      "--repeats=5",
      "--no-baseline",
    ]);
    expect(
      goldCheckDockerArgs({
        datasetImage: "ma-dataset:demo",
        datasetId: "versionen-demo",
        results: "/var/tmp/gc/out",
        work: "/var/tmp/gc/work",
        allowErrors: true,
      }).at(-1),
    ).toBe("--allow-errors");
  });

  it("refuses /tmp and defaults the output into the data root outbox", () => {
    expect(() => assertGoldCheckPath("--out", "/tmp/gold")).toThrow(/\/tmp/);
    expect(assertGoldCheckPath("--out", "/var/tmp/gold")).toBe("/var/tmp/gold");
    expect(defaultGoldCheckOut("versionen-demo", new Date("2026-10-14T12:00:00.000Z"))).toMatch(
      /outbox\/datasets\/versionen-demo\/gold-check\/2026-10-14T12-00-00-000Z$/,
    );
  });
});
