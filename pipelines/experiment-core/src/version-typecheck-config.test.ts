import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadExperimentConfigFile } from "./experiment-config.js";
import { hashFile, writeJsonAtomic } from "./index.js";
import { resolveMigrationStrategy } from "./migration-strategy.js";

const pipelinesRoot = path.resolve(import.meta.dirname, "..", "..");
const versionPrompt = path.join(
  pipelinesRoot,
  "experiments",
  "vue20-qwen27b-base-12",
  "prompt.json",
);
const frameworkPrompt = path.join(
  pipelinesRoot,
  "harness",
  "migration",
  "prompts",
  "framework-baseline-vis-retry-repair-edits-gespraech-v2.json",
);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function experiment(harness: Record<string, unknown>, prompt = versionPrompt): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "version-typecheck-config-"));
  roots.push(root);
  const promptPath = path.join(root, "prompt.json");
  fs.copyFileSync(prompt, promptPath);
  const configPath = path.join(root, "experiment.json");
  writeJsonAtomic(configPath, {
    schemaVersion: "experiment-config-v2",
    name: "version-typecheck-probe-01",
    description: "Version typecheck probe",
    dataset: { id: "version-probe-v1", bundleSha256: null },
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
    },
    harness,
  });
  return configPath;
}

test("versionTypecheck is carried only when set", () => {
  const off = loadExperimentConfigFile(experiment({ testVisibility: "none" }));
  assert.equal("versionTypecheck" in off, false);
  assert.deepEqual(off.harness, { testVisibility: "none" });

  const harness = { versionTypecheck: "per-round", typecheckScope: "solution-linked" };
  const on = loadExperimentConfigFile(experiment(harness));
  assert.equal(on.versionTypecheck, "per-round");
  assert.equal(on.typecheckScope, "solution-linked");
  assert.deepEqual(on.harness, { testVisibility: "none", ...harness });

  const explicit = loadExperimentConfigFile(experiment({ versionTypecheck: "post-pass" }));
  assert.equal(explicit.versionTypecheck, "post-pass");
});

test("per-round requires a solution-scoped typecheck", () => {
  assert.throws(
    () => resolveMigrationStrategy({ versionTypecheck: "per-round" }),
    /versionTypecheck=per-round requires harness\.typecheckScope=solution-files or solution-linked/,
  );
  assert.throws(
    () => resolveMigrationStrategy({ versionTypecheck: "per-round", typecheckScope: "all" }),
    /requires harness\.typecheckScope/,
  );
  assert.equal(
    resolveMigrationStrategy({ versionTypecheck: "per-round", typecheckScope: "solution-files" })
      .versionTypecheck,
    "per-round",
  );
  assert.throws(
    () => resolveMigrationStrategy({ versionTypecheck: "always" }),
    /harness\.versionTypecheck ist ungültig/,
  );
});

test("the version strand rejects a typecheck scope without the per-round typecheck", () => {
  assert.throws(
    () => loadExperimentConfigFile(experiment({ typecheckScope: "solution-linked" })),
    /typecheckScope=solution-linked requires harness\.versionTypecheck=per-round in the version strand/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ versionTypecheck: "post-pass", typecheckScope: "solution-files" }),
      ),
    /requires harness\.versionTypecheck=per-round/,
  );
});

test("the framework strand rejects a non-default versionTypecheck", () => {
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment(
          {
            repairResponseFormat: "search-replace",
            repairContext: "conversation",
            versionTypecheck: "per-round",
            typecheckScope: "solution-linked",
          },
          frameworkPrompt,
        ),
      ),
    /versionTypecheck=per-round is only available in the version strand/,
  );
  const framework = loadExperimentConfigFile(
    experiment(
      {
        repairResponseFormat: "search-replace",
        repairContext: "conversation",
        typecheckScope: "solution-linked",
      },
      frameworkPrompt,
    ),
  );
  assert.equal("versionTypecheck" in framework, false);
});
