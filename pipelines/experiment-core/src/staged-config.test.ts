import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadExperimentConfigFile } from "./experiment-config.js";
import { hashFile, writeJsonAtomic } from "./index.js";
import {
  RemovedMigrationStrategyError,
  assertStagedTestVisibility,
  resolveMigrationStrategy,
} from "./migration-strategy.js";

const promptsRoot = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "harness",
  "migration",
  "prompts",
);
const singlePassPrompt = path.join(
  promptsRoot,
  "framework-baseline-vis-retry-repair-edits-gespraech-v2.json",
);
const stagedPrompt = path.join(
  promptsRoot,
  "framework-baseline-vis-retry-repair-edits-gespraech-v2-gestuft.json",
);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** Harness block of the reference configuration of the framework strand. */
const REFERENCE = {
  testVisibility: "always",
  importExtensionRewrite: "on",
  testfileStallTermination: "off",
  moduleClosureFeedback: "on",
  jsxExtensionRename: "on",
  degenerationReroll: "once",
  repairResponseFormat: "search-replace",
  typecheckScope: "solution-linked",
  workspaceFidelity: "on",
  repairContext: "conversation",
  failureContextFiles: "off",
  failureStackFrames: "workspace",
  stagnationTermination: "off",
  editErrorFeedback: "detailed",
  installedPackages: "prompt",
  testRunTimeoutMs: 120000,
  testRunStallMs: 30000,
  environmentStubs: "prompt",
};
const STAGED = { ...REFERENCE, migrationStrategy: "staged" };

function experiment(
  harness: Record<string, unknown>,
  prompt: string | object = stagedPrompt,
  execution: Record<string, unknown> = {},
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "staged-config-"));
  roots.push(root);
  const promptPath = path.join(root, "prompt.json");
  if (typeof prompt === "string") fs.copyFileSync(prompt, promptPath);
  else fs.writeFileSync(promptPath, JSON.stringify(prompt));
  const configPath = path.join(root, "experiment.json");
  writeJsonAtomic(configPath, {
    schemaVersion: "experiment-config-v2",
    name: "framework-staged-probe-01",
    description: "Staged migration probe",
    dataset: { id: "framework-probe-v1", bundleSha256: null },
    prompt: { path: "prompt.json", sha256: hashFile(promptPath) },
    treatment: { provider: "openai-compatible", model: "gpt-6.1-sol" },
    tuning: {
      temperature: 0.6,
      thinking: "enabled",
      reasoningEffort: "low",
      maxOutputTokens: 65536,
      budgetN: 12,
      budgetM: 6,
    },
    execution: {
      repetitions: 1,
      concurrency: 5,
      ordering: "task-major-rotating",
      seed: "probe",
      requestTimeoutMs: 600_000,
      llmMaxAttempts: 3,
      llmBackoffBaseMs: 1_000,
      ...execution,
    },
    harness,
  });
  return configPath;
}

function stagedProfile(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(stagedPrompt, "utf8"));
}

test("the staged profile is the single-pass profile plus stagedInitial", () => {
  const { stagedInitial, name, description, ...staged } = stagedProfile();
  const {
    name: _name,
    description: _description,
    ...singlePass
  } = JSON.parse(fs.readFileSync(singlePassPrompt, "utf8"));
  assert.deepEqual(staged, singlePass);
  assert.equal(name, "framework-baseline-vis-retry-repair-edits-gespraech-v2-gestuft");
  assert.equal(typeof description, "string");
  assert.equal(typeof stagedInitial, "string");
});

test("accepts the reference configuration with staged and defaults to four stages", () => {
  const profile = loadExperimentConfigFile(experiment(STAGED));
  assert.equal(profile.migrationStrategy, "staged");
  assert.equal(profile.stagedMaxStages, 4);
  assert.deepEqual(profile.harness, STAGED);

  const capped = loadExperimentConfigFile(experiment({ ...STAGED, stagedMaxStages: 3 }));
  assert.equal(capped.stagedMaxStages, 3);
  assert.deepEqual(capped.harness, { ...STAGED, stagedMaxStages: 3 });
  for (const bound of [2, 10]) {
    assert.equal(
      loadExperimentConfigFile(experiment({ ...STAGED, stagedMaxStages: bound })).stagedMaxStages,
      bound,
    );
  }
});

test("stagedRepairContext defaults to none and is carried only when set", () => {
  const standard = loadExperimentConfigFile(experiment(STAGED));
  assert.equal(standard.stagedRepairContext, "none");
  assert.equal("stagedRepairContext" in standard.harness!, false);

  const repair = loadExperimentConfigFile(
    experiment({ ...STAGED, stagedRepairContext: "earlier-sources" }),
  );
  assert.equal(repair.stagedRepairContext, "earlier-sources");
  assert.deepEqual(repair.harness, { ...STAGED, stagedRepairContext: "earlier-sources" });
});

test("single-pass resolves the same with and without the staged profile field", () => {
  const plain = loadExperimentConfigFile(experiment(REFERENCE, singlePassPrompt));
  const carrying = loadExperimentConfigFile(experiment(REFERENCE, stagedPrompt));
  assert.equal(plain.migrationStrategy, "single-pass");
  assert.equal(carrying.migrationStrategy, "single-pass");
  assert.deepEqual(carrying.harness, plain.harness);
  assert.deepEqual(carrying.harness, REFERENCE);
  assert.deepEqual(resolveMigrationStrategy(REFERENCE), {
    ...resolveMigrationStrategy({ ...REFERENCE, migrationStrategy: "single-pass" }),
  });
  const {
    stagedInitial: _stagedInitial,
    name: _n,
    description: _d,
    sourceSha256: _s,
    sourcePath: _p,
    ...rest
  } = carrying.promptProfile as unknown as Record<string, unknown>;
  const {
    name: _n2,
    description: _d2,
    sourceSha256: _s2,
    sourcePath: _p2,
    ...plainRest
  } = plain.promptProfile as unknown as Record<string, unknown>;
  assert.deepEqual(rest, plainRest);
});

test("rejects every combination staged does not support", () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [
      { testVisibility: "none", migrationStrategy: "staged", solverMode: "tool-loop" },
      /migrationStrategy=staged requires harness\.solverMode=single-shot/,
    ],
    [
      { ...STAGED, repairContext: "stateless", editErrorFeedback: "off" },
      /migrationStrategy=staged requires harness\.repairContext=conversation/,
    ],
    [
      {
        testVisibility: "always",
        migrationStrategy: "staged",
        repairResponseFormat: "full-files",
        repairContext: "conversation",
      },
      /migrationStrategy=staged requires harness\.repairResponseFormat=search-replace/,
    ],
    [
      { ...STAGED, preAnalysis: "brief" },
      /preAnalysis=brief is not available with harness\.migrationStrategy=staged/,
    ],
    [{ ...STAGED, stagedMaxStages: 1 }, /stagedMaxStages must be an integer between 2 and 10/],
    [{ ...STAGED, stagedMaxStages: 11 }, /stagedMaxStages must be an integer between 2 and 10/],
    [{ ...STAGED, stagedMaxStages: 2.5 }, /stagedMaxStages must be an integer between 2 and 10/],
    [{ ...STAGED, stagedMaxStages: "3" }, /stagedMaxStages must be an integer between 2 and 10/],
    [
      { ...REFERENCE, stagedMaxStages: 3 },
      /stagedMaxStages is only allowed with harness\.migrationStrategy=staged/,
    ],
    [
      { ...REFERENCE, stagedRepairContext: "earlier-sources" },
      /stagedRepairContext is only allowed with harness\.migrationStrategy=staged/,
    ],
    [
      { ...REFERENCE, stagedRepairContext: "none" },
      /stagedRepairContext is only allowed with harness\.migrationStrategy=staged/,
    ],
    [{ ...STAGED, stagedRepairContext: "all" }, /harness\.stagedRepairContext/],
    [{ ...STAGED, migrationStrategy: "gestuft" }, /harness\.migrationStrategy/],
  ];
  for (const [harness, expected] of cases) {
    assert.throws(() => resolveMigrationStrategy(harness), expected, JSON.stringify(harness));
  }
  assert.throws(
    () => assertStagedTestVisibility("staged", "tests-only"),
    /migrationStrategy=staged is not available with harness\.testVisibility=tests-only/,
  );
  assert.doesNotThrow(() => assertStagedTestVisibility("single-pass", "tests-only"));
  assert.throws(
    () => loadExperimentConfigFile(experiment({ ...STAGED, testVisibility: "tests-only" })),
    /tests-only/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment(STAGED, stagedPrompt, {
          replay: { bundleSha256: "a".repeat(64), sourceExperiment: "framework-probe-source-01" },
        }),
      ),
    /execution\.replay is not available with harness\.migrationStrategy=staged/,
  );
});

test("rejects the removed strategy and its keys", () => {
  for (const key of ["stagedContext", "stagedBudget", "stagedRetryScope"]) {
    assert.throws(
      () => loadExperimentConfigFile(experiment({ ...STAGED, [key]: "full" })),
      new RegExp(key),
      key,
    );
  }
  assert.throws(
    () => resolveMigrationStrategy({ migrationStrategy: "staged-deps" }),
    RemovedMigrationStrategyError,
  );
  // The removed strategy is named before the prompt profile is read: its definitions carry prompt
  // fields that no longer exist.
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment(
          { testVisibility: "none", migrationStrategy: "staged-deps", stagedContext: "full" },
          { ...stagedProfile(), stagedRetryStatic: "{{ERROR}}" },
        ),
      ),
    /strategy staged-deps was removed/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment(REFERENCE, { ...stagedProfile(), stagedRetryStatic: "{{ERROR}}" }),
      ),
    /stagedRetryStatic/,
  );
});

test("requires the stage template and its placeholders", () => {
  assert.throws(
    () => loadExperimentConfigFile(experiment(STAGED, singlePassPrompt)),
    /migrationStrategy=staged requires the field stagedInitial in the prompt profile/,
  );
  const template = String(stagedProfile().stagedInitial);
  for (const placeholder of [
    "STAGE_PLAN_BLOCK",
    "STAGE_SOURCE_MODULES_BLOCK",
    "STAGE_FILE_SPECS",
    "MIGRATED_FILES_BLOCK",
    "STAGE_USERS_BLOCK",
    "VISIBLE_TESTS_BLOCK",
    "INSTALLED_PACKAGES_BLOCK",
  ]) {
    assert.throws(
      () =>
        loadExperimentConfigFile(
          experiment(STAGED, {
            ...stagedProfile(),
            stagedInitial: template.replace(`{{${placeholder}}}`, ""),
          }),
        ),
      new RegExp(`requires the placeholder \\{\\{${placeholder}\\}\\} in the field stagedInitial`),
      placeholder,
    );
  }
  const withoutPackages = { ...STAGED, installedPackages: "off", environmentStubs: "off" };
  assert.doesNotThrow(() =>
    loadExperimentConfigFile(
      experiment(withoutPackages, {
        ...stagedProfile(),
        stagedInitial: template.replace("{{INSTALLED_PACKAGES_BLOCK}}", ""),
      }),
    ),
  );
});
