import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadExperimentConfigFile } from "./experiment-config.js";
import { hashFile, writeJsonAtomic } from "./index.js";
import { resolveMigrationStrategy } from "./migration-strategy.js";

const promptsRoot = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "harness",
  "migration",
  "prompts",
);
const plainPrompt = path.join(
  promptsRoot,
  "framework-baseline-vis-retry-repair-edits-gespraech-v2.json",
);
const advisorPrompt = path.join(
  promptsRoot,
  "framework-baseline-vis-retry-repair-edits-gespraech-v2-advisor.json",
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
const ADVISOR = { ...REFERENCE, advisorModel: "gpt-6.1-astra" };

const profile = (file: string): Record<string, string> => JSON.parse(fs.readFileSync(file, "utf8"));

function experiment(
  harness: Record<string, unknown>,
  prompt: string | object = advisorPrompt,
  execution: Record<string, unknown> = {},
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-config-"));
  roots.push(root);
  const promptPath = path.join(root, "prompt.json");
  if (typeof prompt === "string") fs.copyFileSync(prompt, promptPath);
  else fs.writeFileSync(promptPath, JSON.stringify(prompt));
  const configPath = path.join(root, "experiment.json");
  writeJsonAtomic(configPath, {
    schemaVersion: "experiment-config-v2",
    name: "framework-advisor-probe-01",
    description: "Advisor probe",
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

test("the advisor profile is the reference profile plus the three advisor templates", () => {
  const { advisorSystem, advisorRequest, advisorHandover, name, description, ...advisor } =
    profile(advisorPrompt);
  const { name: _name, description: _description, ...plain } = profile(plainPrompt);
  assert.deepEqual(advisor, plain);
  assert.equal(name, "framework-baseline-vis-retry-repair-edits-gespraech-v2-advisor");
  assert.equal(typeof description, "string");
  assert.match(advisorSystem, /\{\{SOURCE_FRAMEWORK\}\}.*\{\{TARGET_FRAMEWORK\}\}/s);
  for (const placeholder of ["CHECK_OUTPUT", "SOURCE_MODULES_BLOCK", "CURRENT_FILES"]) {
    assert.ok(advisorRequest.includes(`{{${placeholder}}}`), placeholder);
  }
  assert.ok(advisorHandover.includes("{{ADVICE}}"));
});

test("advisorModel and advisorTrigger are carried only when set", () => {
  const off = loadExperimentConfigFile(experiment(REFERENCE));
  assert.equal("advisorModel" in off, false);
  assert.equal("advisorTrigger" in off, false);
  assert.deepEqual(off.harness, REFERENCE);
  // A profile may carry the templates unused: the configuration resolves as without them.
  assert.deepEqual(
    off.harness,
    loadExperimentConfigFile(experiment(REFERENCE, plainPrompt)).harness,
  );

  const on = loadExperimentConfigFile(experiment(ADVISOR));
  assert.equal(on.advisorModel, "gpt-6.1-astra");
  assert.equal("advisorTrigger" in on, false);
  assert.deepEqual(on.harness, ADVISOR);

  for (const trigger of [2, 3, 10]) {
    const set = loadExperimentConfigFile(experiment({ ...ADVISOR, advisorTrigger: trigger }));
    assert.equal(set.advisorTrigger, trigger);
    assert.deepEqual(set.harness, { ...ADVISOR, advisorTrigger: trigger });
  }
});

test("the strategy without the option is the same object as before", () => {
  const strategy = resolveMigrationStrategy(REFERENCE);
  assert.equal("advisorModel" in strategy, false);
  assert.equal("advisorTrigger" in strategy, false);
  const { advisorModel, ...rest } = resolveMigrationStrategy(ADVISOR);
  assert.equal(advisorModel, "gpt-6.1-astra");
  assert.deepEqual(rest, strategy);
});

test("rejects every combination the advisor does not support", () => {
  const staged = { ...profile(advisorPrompt), stagedInitial: profile(stagedPrompt).stagedInitial };
  const { advisorRequest: _request, ...withoutRequest } = profile(advisorPrompt);
  const cases: Array<[Record<string, unknown>, RegExp, (string | object)?]> = [
    [
      { testVisibility: "none", solverMode: "tool-loop", advisorModel: "gpt-6.1-astra" },
      /harness\.advisorModel ist mit harness\.solverMode=tool-loop nicht zulässig/,
    ],
    [
      { ...ADVISOR, repairContext: "stateless", editErrorFeedback: "minimal" },
      /harness\.advisorModel requires harness\.repairContext=conversation \(set: stateless\)/,
    ],
    [
      { ...ADVISOR, migrationStrategy: "staged" },
      /harness\.advisorModel is not available with harness\.migrationStrategy=staged/,
      staged,
    ],
    [
      { ...REFERENCE, advisorTrigger: 3 },
      /harness\.advisorTrigger is only allowed with harness\.advisorModel/,
    ],
    [{ ...ADVISOR, advisorModel: "" }, /harness\.advisorModel/],
    [{ ...ADVISOR, advisorModel: 7 }, /harness\.advisorModel/],
    ...[1, 11, 2.5, "3"].map((advisorTrigger): [Record<string, unknown>, RegExp] => [
      { ...ADVISOR, advisorTrigger },
      /harness\.advisorTrigger must be an integer between 2 and 10/,
    ]),
    [
      ADVISOR,
      /harness\.advisorModel requires the fields advisorSystem, advisorRequest, advisorHandover in the prompt profile framework-baseline-vis-retry-repair-edits-gespraech-v2/,
      plainPrompt,
    ],
    [ADVISOR, /harness\.advisorModel requires the fields/, withoutRequest],
    [
      ADVISOR,
      /requires the placeholder \{\{ADVICE\}\} in the field advisorHandover/,
      { ...profile(advisorPrompt), advisorHandover: "Diagnose ohne Platzhalter" },
    ],
    ...["CHECK_OUTPUT", "SOURCE_MODULES_BLOCK", "CURRENT_FILES"].map(
      (placeholder): [Record<string, unknown>, RegExp, object] => [
        ADVISOR,
        new RegExp(
          `requires the placeholder \\{\\{${placeholder}\\}\\} in the field advisorRequest`,
        ),
        {
          ...profile(advisorPrompt),
          advisorRequest: profile(advisorPrompt).advisorRequest.replace(`{{${placeholder}}}`, ""),
        },
      ],
    ),
  ];
  for (const [harness, expected, prompt] of cases) {
    assert.throws(
      () => loadExperimentConfigFile(experiment(harness, prompt ?? advisorPrompt)),
      expected,
      JSON.stringify(harness),
    );
  }
});

test("continuation by replay is not available with the advisor", () => {
  const replay = { bundleSha256: "d".repeat(64), sourceExperiment: "framework-probe-00" };
  assert.throws(
    () => loadExperimentConfigFile(experiment(ADVISOR, advisorPrompt, { replay })),
    /execution\.replay is not available with harness\.advisorModel/,
  );
});
