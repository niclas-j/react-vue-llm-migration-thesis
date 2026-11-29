import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { writeJsonAtomic } from "../../experiment-core/src/fs.js";
import {
  ELIGIBILITY_POLICY,
  ELIGIBILITY_SCHEMA,
  LEGACY_ELIGIBILITY_SCHEMA,
  eligibilityArtifactPath,
  readEligibilityArtifact,
  type EligibilityArtifact,
} from "./eligibility.js";
import { PREVIOUS_ELIGIBILITY_POLICY_VERSION } from "./harness-policy.js";
import {
  eligibilityState,
  newRepositoryState,
  poolEntry,
  readPipelineState,
  writePipelineState,
  derivePipelineViews,
} from "./pipeline-state.js";
import { applyStaticGates, assertNotTmp, staticGatesDryRun } from "./static-gates-pool.js";
import type { Candidate } from "./types.js";
import {
  capRows,
  languageCensus,
  languageCensusMarkdown,
  summarizeLanguageCensus,
  type LanguageCensusRow,
} from "./language-census.js";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "static-gates", "vue-app.json");
const REPO = "owner/app";

function candidate(): Candidate {
  return {
    schemaVersion: "version-candidate-v2",
    full_name: REPO,
    framework: "vue",
    stars: 1,
    license: "MIT",
    url: "https://example.invalid/owner/app",
    packageRoot: ".",
    discoveredAt: "2026-10-14T00:00:00.000Z",
    discovery: { pairDiscovery: "release_pair", snapshot: "test", queries: [] },
    before: { ref: "v2", sha: "b".repeat(40), version: "2.0.0" },
    after: { ref: "v3", sha: "a".repeat(40), version: "3.0.0" },
    distance: { commits: 1, filesChanged: 1, additions: 1, deletions: 1 },
    scripts: { before: { test: "test", build: "build" }, after: { test: "test", build: "build" } },
    typescriptHint: true,
  };
}

function trees(root: string): { beforeDir: string; afterDir: string } {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Record<
    "before" | "after",
    Record<string, string>
  >;
  const dirs = { beforeDir: path.join(root, "before"), afterDir: path.join(root, "after") };
  for (const [side, dir] of [
    ["before", dirs.beforeDir],
    ["after", dirs.afterDir],
  ] as const) {
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    for (const [rel, content] of Object.entries(fixture[side])) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
  }
  return dirs;
}

function legacyArtifact(symbolId: string, testFiles: string[]): EligibilityArtifact {
  const run = (pass: boolean) => ({
    pass,
    numTests: 1,
    numPassed: pass ? 1 : 0,
    numFailed: pass ? 0 : 1,
    execError: false,
    failureReason: pass ? null : "assertion-fail",
    diagnostic: null,
    testExecution: undefined as any,
  });
  return {
    schemaVersion: LEGACY_ELIGIBILITY_SCHEMA,
    generatedAt: "2026-10-01T00:00:00.000Z",
    task: { framework: "vue", repo: REPO, symbolId },
    status: "eligible",
    eligibility: { eligible: true, reason: "baseline-failed" },
    input: {
      policy: PREVIOUS_ELIGIBILITY_POLICY_VERSION,
      fingerprintSha256: "legacy",
      symbolDefinitionSha256: symbolId,
      nodeVersion: "v22.0.0",
    } as any,
    provenance: { qualificationGitSha: "x", qualificationGitDirty: false },
    runtime: { runner: "jest", testFiles, nodeVersion: "v22.0.0", runnerPackageVersion: null },
    goldCanary: run(true),
    baseline: run(false),
    features: {} as any,
    featureSha256: "features",
  };
}

const SYMBOLS = [
  {
    id: "S2:src/components/Hello.vue#Hello",
    files: ["src/components/Hello.vue", "src/utils/greet.ts"],
    testFiles: ["tests/Hello.spec.ts"],
  },
  {
    id: "S1:src/widgets/Old.ts#old",
    files: ["src/widgets/Old.ts"],
    testFiles: ["tests/Old.spec.ts"],
  },
];

function pool(root: string): { dataRoot: string; item: Candidate } {
  const dataRoot = path.join(root, "data");
  const item = candidate();
  const symbols = SYMBOLS.map((symbol) => {
    const artifact = legacyArtifact(symbol.id, symbol.testFiles);
    writeJsonAtomic(eligibilityArtifactPath(dataRoot, REPO, symbol.id), artifact);
    return {
      status: "eligible" as const,
      exclusionReasons: [],
      poolEntry: poolEntry(item, {
        id: symbol.id,
        stufe: symbol.id.split(":")[0],
        afterFiles: symbol.files,
        beforeFiles: symbol.files,
        filePairs: symbol.files.map((file) => ({
          after: file,
          before: file,
          matchMethod: "exact-path",
          ambiguous: false,
        })),
        testFiles: symbol.testFiles,
        beforeTestFiles: symbol.testFiles,
        languageBefore: "ts",
        languageAfter: "ts",
        languageTransition: "ts->ts",
        languageClass: "ts",
      }),
      eligibility: eligibilityState(dataRoot, artifact),
    };
  });
  writePipelineState(
    dataRoot,
    newRepositoryState(
      item,
      "qualified",
      { generatedAt: "now", affectedRunnable: symbols.length },
      {
        schemaVersion: "version-validation-v2",
        pairStableGreen: true,
        infrastructureFailure: false,
        technicalFailure: false,
        before: true,
        after: true,
        beforeFailure: null,
        afterFailure: null,
      },
      symbols,
    ),
  );
  derivePipelineViews(dataRoot, [item]);
  return { dataRoot, item };
}

test("dry run reports gate outcomes without touching the pool, apply upgrades artifacts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-static-gates-pool-"));
  const dirs = trees(root);
  const { dataRoot, item } = pool(root);
  let cleanups = 0;
  const requested: string[] = [];
  const provider = (options: { repo: string; beforeSha: string; afterSha: string }) => {
    requested.push(
      `${options.repo}@${options.beforeSha.slice(0, 1)}..${options.afterSha.slice(0, 1)}`,
    );
    return {
      ...dirs,
      beforeSha: options.beforeSha,
      afterSha: options.afterSha,
      source: "work" as const,
      cleanup: () => void cleanups++,
    };
  };
  const snapshot = () =>
    fs
      .readdirSync(dataRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return `${path.relative(dataRoot, file)}:${fs.readFileSync(file, "utf8")}`;
      })
      .sort();
  const before = snapshot();

  const out = path.join(root, "out");
  const { rows, summary } = staticGatesDryRun({
    direction: "vue-2-to-3",
    dataRoot,
    out,
    trees: provider,
    log: () => {},
  });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(requested, [`${REPO}@b..a`]);
  assert.equal(cleanups, 1);
  assert.deepEqual(
    rows.map((row) => [row.symbolId, row.outcome, row.rejectReasons]),
    [
      ["S1:src/widgets/Old.ts#old", "reject", ["import-target-removed", "size-entry-loc"]],
      ["S2:src/components/Hello.vue#Hello", "pass", []],
    ],
  );
  assert.equal(rows[0].redKind, "assertion");
  assert.equal(summary.tasks, 2);
  assert.deepEqual(summary.outcomes, { reject: 1, pass: 1 });
  for (const file of [
    "static-gates-report.jsonl",
    "static-gates-summary.json",
    "static-gates-summary.md",
  ])
    assert.equal(fs.existsSync(path.join(out, file)), true, file);

  const applied = applyStaticGates({
    direction: "vue-2-to-3",
    dataRoot,
    candidates: [item],
    trees: provider,
    log: () => {},
  });
  assert.deepEqual(applied, { upgraded: 2, rejected: 1, skipped: [], statesOnCurrentPolicy: 1 });
  const old = readEligibilityArtifact(eligibilityArtifactPath(dataRoot, REPO, SYMBOLS[1].id))!;
  assert.equal(old.schemaVersion, ELIGIBILITY_SCHEMA);
  assert.equal(old.status, "excluded-static-gate");
  assert.equal(old.goldCanary?.pass, true);
  const hello = readEligibilityArtifact(eligibilityArtifactPath(dataRoot, REPO, SYMBOLS[0].id))!;
  assert.equal(hello.status, "eligible");
  assert.equal(hello.input.policy, ELIGIBILITY_POLICY);
  assert.equal(hello.baseline?.redKind, "assertion");
  const state = readPipelineState(dataRoot, REPO)!;
  assert.equal(state.policy.eligibility, ELIGIBILITY_POLICY);
  assert.deepEqual(
    state.symbols.map((symbol) => symbol.status),
    ["eligible", "sensitivity-excluded"],
  );
  const summaryFile = JSON.parse(
    fs.readFileSync(path.join(dataRoot, "eligibility-summary.json"), "utf8"),
  );
  assert.equal(summaryFile.counts.excludedStaticGate, 1);
  assert.deepEqual(summaryFile.staticGateRejects, {
    "import-target-removed": 1,
    "size-entry-loc": 1,
  });

  assert.deepEqual(
    applyStaticGates({
      direction: "vue-2-to-3",
      dataRoot,
      candidates: [item],
      trees: provider,
      log: () => {},
    }),
    { upgraded: 0, rejected: 0, skipped: [], statesOnCurrentPolicy: 1 },
  );

  // A pool entry that still points at an older artifact revision is refreshed on the skip path.
  const stale = readPipelineState(dataRoot, REPO)!;
  stale.symbols[0]!.eligibility = {
    ...stale.symbols[0]!.eligibility!,
    artifactSha256: "0".repeat(64),
    staticGates: undefined,
  };
  writePipelineState(dataRoot, stale);
  assert.deepEqual(
    applyStaticGates({
      direction: "vue-2-to-3",
      dataRoot,
      candidates: [item],
      trees: provider,
      log: () => {},
    }),
    { upgraded: 0, rejected: 0, skipped: [], statesOnCurrentPolicy: 1 },
  );
  assert.deepEqual(
    readPipelineState(dataRoot, REPO)!.symbols[0]!.eligibility,
    eligibilityState(dataRoot, hello),
  );
});

test("work directories under /tmp are refused", () => {
  assert.throws(() => assertNotTmp("--out", "/tmp/static-gates"), /\/tmp/);
  assert.doesNotThrow(() => assertNotTmp("--out", "/var/tmp/static-gates"));
});

function censusRow(repo: string, symbolId: string, size: "pass" | "reject"): LanguageCensusRow {
  return {
    repo,
    symbolId,
    stage: symbolId.split(":")[0],
    gateOutcome: "pass",
    languageClass: "ts",
    checker: "tsc",
    tsconfig: "tsconfig.json",
    typecheckSkipped: null,
    sizeGate: {
      verdict: size,
      reasons: size === "reject" ? ["size-entry-loc"] : [],
      values: {} as any,
    },
  };
}

test("language census skips gate rejects and reports language, typecheck plan and size gate", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-language-census-"));
  const dirs = trees(root);
  const { dataRoot } = pool(root);
  const out = path.join(root, "out");
  const { rows, summary } = languageCensus({
    direction: "vue-2-to-3",
    dataRoot,
    out,
    trees: (options) => ({
      ...dirs,
      beforeSha: options.beforeSha,
      afterSha: options.afterSha,
      source: "work" as const,
      cleanup: () => {},
    }),
    log: () => {},
  });
  assert.deepEqual(
    rows.map((row) => [row.symbolId, row.languageClass, row.checker, row.typecheckSkipped]),
    [["S2:src/components/Hello.vue#Hello", "ts", null, "no-checker"]],
  );
  assert.equal(rows[0].sizeGate.verdict, "pass");
  assert.equal(summary.eligibleV6, 2);
  assert.equal(summary.rejectedByGates, 1);
  assert.equal(summary.tasks, 1);
  assert.equal(summary.typecheckedWithinSize.uncapped, 0);
  for (const file of [
    "language-census.jsonl",
    "language-census-summary.json",
    "language-census-summary.md",
  ])
    assert.equal(fs.existsSync(path.join(out, file)), true, file);
});

test("census caps keep size-gate passes first per repo", () => {
  const rows = [
    censusRow("a/x", "S1:a.ts#a", "reject"),
    censusRow("a/x", "S1:b.ts#b", "pass"),
    censusRow("a/x", "S1:c.ts#c", "pass"),
    censusRow("b/y", "S1:d.ts#d", "reject"),
  ];
  assert.deepEqual(
    capRows(rows, 2).map((row) => row.symbolId),
    ["S1:b.ts#b", "S1:c.ts#c", "S1:d.ts#d"],
  );
  const summary = summarizeLanguageCensus("react-17-to-18", rows, {
    eligibleV6: 5,
    rejectedByGates: 1,
    unavailable: 0,
  });
  assert.deepEqual(
    summary.counts.map((count) => [count.sizeGate, count.uncapped, count.caps]),
    [
      ["pass", 2, { "2": 2, "3": 2, "4": 2 }],
      ["reject", 2, { "2": 1, "3": 2, "4": 2 }],
    ],
  );
  assert.deepEqual(summary.typecheckedWithinSize, {
    uncapped: 2,
    caps: { "2": 2, "3": 2, "4": 2 },
  });
  assert.match(languageCensusMarkdown(summary), /\| ts \| tsc \| pass \| 2 \| 2 \| 2 \| 2 \|/);
});
