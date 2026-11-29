import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadExperimentConfigFile, loadMigrationPromptProfile } from "./experiment-config.js";
import { sha256, writeJsonAtomic } from "./index.js";
import { RemovedMigrationStrategyError } from "./migration-strategy.js";

const pipelinesRoot = path.resolve(import.meta.dirname, "..", "..");
const agentPromptPath = path.join(
  pipelinesRoot,
  "harness",
  "migration",
  "prompts",
  "framework-agent-tool-loop.json",
);
const agentPromptV2Path = path.join(
  path.dirname(agentPromptPath),
  "framework-agent-tool-loop-v2.json",
);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function experiment(options: {
  harness?: Record<string, unknown>;
  agentPrompt?: boolean | "v2";
  provider?: string;
  schemaVersion?: string;
}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "solver-mode-"));
  roots.push(root);
  const promptSource =
    options.agentPrompt === false
      ? path.join(
          pipelinesRoot,
          "experiments",
          "framework130x2v43s65x2-qwen36-27b-ref-01",
          "prompt.json",
        )
      : options.agentPrompt === "v2"
        ? agentPromptV2Path
        : agentPromptPath;
  const promptPath = path.join(root, "prompt.json");
  fs.copyFileSync(promptSource, promptPath);
  const configPath = path.join(root, "experiment.json");
  writeJsonAtomic(configPath, {
    schemaVersion: options.schemaVersion ?? "experiment-config-v2",
    name: "framework-agent-probe-01",
    description: "Agentenmodus-Probe",
    dataset: { id: "framework-130x2-20260930-v4.3", bundleSha256: null },
    prompt: { path: "prompt.json", sha256: sha256(fs.readFileSync(promptPath, "utf8")) },
    treatment: { provider: options.provider ?? "openrouter", model: "z-ai/glm-5.3-flash" },
    tuning: {
      temperature: 0,
      thinking: "enabled",
      reasoningEffort: "low",
      maxOutputTokens: 32768,
      budgetN: 30,
      budgetM: 6,
    },
    execution: {
      repetitions: 1,
      concurrency: 4,
      ordering: "task-major-rotating",
      seed: "probe",
      requestTimeoutMs: 600_000,
      llmMaxAttempts: 3,
      llmBackoffBaseMs: 1_000,
    },
    ...(options.harness === undefined ? {} : { harness: options.harness }),
  });
  return configPath;
}

test("ohne solverMode gilt single-shot, ohne Feld im harness-Echo", () => {
  const profile = loadExperimentConfigFile(experiment({ agentPrompt: false }));
  assert.equal(profile.solverMode, "single-shot");
  assert.equal(profile.agentToolOutputMaxChars, 20_000);
  assert.equal(profile.editMatching, "tolerant");
  assert.equal(profile.resolutionFeedback, "on");
});

test("tool-loop lädt mit Agentenprompt und neutralisiert die impliziten v2-Defaults", () => {
  const profile = loadExperimentConfigFile(
    experiment({ harness: { testVisibility: "none", solverMode: "tool-loop" } }),
  );
  assert.equal(profile.solverMode, "tool-loop");
  assert.equal(profile.agentToolOutputMaxChars, 20_000);
  assert.equal(profile.editMatching, "exact");
  assert.equal(profile.resolutionFeedback, "off");
  assert.equal(profile.promptProfile.schemaVersion, "framework-agent-prompt-v1");

  const custom = loadExperimentConfigFile(
    experiment({
      harness: { solverMode: "tool-loop", agentToolOutputMaxChars: 5000, helperFiles: "on" },
    }),
  );
  assert.equal(custom.agentToolOutputMaxChars, 5000);
});

test("tool-loop + typecheckScope solution-files lädt", () => {
  const profile = loadExperimentConfigFile(
    experiment({ harness: { solverMode: "tool-loop", typecheckScope: "solution-files" } }),
  );
  assert.equal(profile.solverMode, "tool-loop");
  assert.equal(profile.typecheckScope, "solution-files");
});

test("tool-loop + typecheckScope solution-linked lädt, ebenso workspaceFidelity", () => {
  const profile = loadExperimentConfigFile(
    experiment({ harness: { solverMode: "tool-loop", typecheckScope: "solution-linked" } }),
  );
  assert.equal(profile.typecheckScope, "solution-linked");
  const fidelity = loadExperimentConfigFile(
    experiment({ harness: { solverMode: "tool-loop", workspaceFidelity: "on" } }),
  );
  assert.equal(fidelity.workspaceFidelity, "on");
});

const ENVIRONMENT_PARITY = {
  testVisibility: "none",
  solverMode: "tool-loop",
  agentCheckBudget: "rounds",
  agentMaxTurns: 200,
  typecheckScope: "solution-linked",
  testRunTimeoutMs: 120_000,
  testRunStallMs: 30_000,
  failureStackFrames: "workspace",
  workspaceFidelity: "on",
  installedPackages: "prompt",
  environmentStubs: "prompt",
  importExtensionRewrite: "on",
  jsxExtensionRename: "on",
  moduleClosureFeedback: "on",
};

test("tool-loop loads with every environment factor of the round-based reference", () => {
  const profile = loadExperimentConfigFile(
    experiment({ agentPrompt: "v2", harness: ENVIRONMENT_PARITY }),
  );
  assert.equal(profile.promptProfile.name, "framework-agent-tool-loop-v2");
  assert.equal(profile.solverMode, "tool-loop");
  assert.equal(profile.agentCheckBudget, "rounds");
  assert.equal(profile.agentMaxTurns, 200);
  assert.equal(profile.typecheckScope, "solution-linked");
  assert.equal(profile.testRunTimeoutMs, 120_000);
  assert.equal(profile.testRunStallMs, 30_000);
  assert.equal(profile.failureStackFrames, "workspace");
  assert.equal(profile.workspaceFidelity, "on");
  assert.equal(profile.installedPackages, "prompt");
  assert.equal(profile.environmentStubs, "prompt");
  assert.equal(profile.importExtensionRewrite, "on");
  assert.equal(profile.jsxExtensionRename, "on");
  assert.equal(profile.moduleClosureFeedback, "on");
  assert.deepEqual(profile.harness, ENVIRONMENT_PARITY);
});

test("the v2 agent profile differs from v1 only in name, description and the packages placeholder", () => {
  const v1 = JSON.parse(fs.readFileSync(agentPromptPath, "utf8")) as Record<string, string>;
  const v2 = JSON.parse(fs.readFileSync(agentPromptV2Path, "utf8")) as Record<string, string>;
  assert.deepEqual(Object.keys(v2), Object.keys(v1));
  assert.equal(v2.name, "framework-agent-tool-loop-v2");
  assert.equal(
    v2.initial,
    v1.initial!.replace(
      "{{COUPLED_DEPS_BLOCK}}",
      "{{COUPLED_DEPS_BLOCK}}{{INSTALLED_PACKAGES_BLOCK}}",
    ),
  );
  for (const key of Object.keys(v1)) {
    if (!["name", "description", "initial"].includes(key)) assert.equal(v2[key], v1[key], key);
  }
});

test("tool-loop still rejects the factors of the repair rounds", () => {
  for (const [key, value] of Object.entries({
    repairContext: "conversation",
    repairResponseFormat: "search-replace",
    editErrorFeedback: "detailed",
    failureContextFiles: "on",
    stagnationTermination: "off",
    testfileStallTermination: "on",
    degenerationReroll: "once",
    preAnalysis: "brief",
    migrationStrategy: "staged",
    editMatching: "tolerant",
    resolutionFeedback: "on",
  })) {
    assert.throws(
      () =>
        loadExperimentConfigFile(
          experiment({ agentPrompt: "v2", harness: { ...ENVIRONMENT_PARITY, [key]: value } }),
        ),
      /solverMode=(tool-loop|single-shot)/,
      key,
    );
  }
});

test("tool-loop weist Einzelschuss-Faktoren und unpassende Werte zurück", () => {
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ harness: { solverMode: "tool-loop", editMatching: "tolerant" } }),
      ),
    /harness\.editMatching ist mit harness\.solverMode=tool-loop nicht zulässig/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ harness: { solverMode: "tool-loop", testVisibility: "on-failure" } }),
      ),
    /testVisibility=on-failure ist mit harness\.solverMode=tool-loop nicht zulässig/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ agentPrompt: false, harness: { agentToolOutputMaxChars: 100 } }),
      ),
    /agentToolOutputMaxChars ist nur bei harness\.solverMode=tool-loop zulässig/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ harness: { solverMode: "tool-loop", agentToolOutputMaxChars: 0 } }),
      ),
    /agentToolOutputMaxChars/,
  );
  assert.throws(
    () => loadExperimentConfigFile(experiment({ harness: { solverMode: "agent" } })),
    /harness\.solverMode/,
  );
});

test("Promptschema und solverMode müssen zusammenpassen", () => {
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ agentPrompt: false, harness: { solverMode: "tool-loop" } }),
      ),
    /benötigt ein Promptprofil mit schemaVersion framework-agent-prompt-v1/,
  );
  assert.throws(
    () => loadExperimentConfigFile(experiment({})),
    /ist ein Agentenprompt .* benötigt harness\.solverMode=tool-loop/,
  );
});

test("das Agenten-Template trägt genau die Agenten-Platzhalter", () => {
  const profile = loadMigrationPromptProfile(agentPromptPath);
  assert.equal(profile.schemaVersion, "framework-agent-prompt-v1");
  assert.equal(profile.retryStatic, "");
  assert.equal(profile.retryAssertion, "");
  assert.match(profile.initial, /\{\{AGENT_ENVIRONMENT_BLOCK\}\}/);
});

test("Experimente ohne harness.solverMode bleiben im Einzelschuss", () => {
  // Bytegleichheit gegenüber dem Stand vor dem Agentenmodus prüft der Goldtest in
  // experiment-container/src/single-shot-gold.test.ts.
  const experimentsRoot = path.join(pipelinesRoot, "experiments");
  const configs = fs
    .readdirSync(experimentsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(experimentsRoot, entry.name, "experiment.json"))
    .filter((file) => fs.existsSync(file));
  assert.ok(configs.length > 50, `nur ${configs.length} Experimente gefunden`);
  for (const file of configs) {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { harness?: { solverMode?: string } };
    if (raw.harness?.solverMode !== undefined) continue;
    let profile;
    try {
      profile = loadExperimentConfigFile(file);
    } catch (error) {
      // Definitions of a removed strategy remain as records and no longer load.
      if (error instanceof RemovedMigrationStrategyError) continue;
      throw error;
    }
    assert.equal(profile.solverMode, "single-shot", file);
    assert.notEqual(profile.promptProfile.schemaVersion, "framework-agent-prompt-v1", file);
  }
});

test("DeepSeek mit Thinking ist im Agentenmodus gesperrt", () => {
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ provider: "deepseek", harness: { solverMode: "tool-loop" } }),
      ),
    /provider deepseek und thinking=enabled nicht zulässig/,
  );
});

test("agentCheckBudget: Default turns ohne Feld im harness-Echo, rounds mit agentMaxTurns", () => {
  const standard = loadExperimentConfigFile(experiment({ harness: { solverMode: "tool-loop" } }));
  assert.equal(standard.agentCheckBudget, "turns");
  assert.equal(standard.agentMaxTurns, 50);
  assert.equal("agentCheckBudget" in (standard.harness ?? {}), false);
  assert.equal("agentMaxTurns" in (standard.harness ?? {}), false);

  const rounds = loadExperimentConfigFile(
    experiment({
      harness: {
        solverMode: "tool-loop",
        agentCheckBudget: "rounds",
        typecheckScope: "solution-files",
        testVisibility: "none",
        helperFiles: "on",
      },
    }),
  );
  assert.equal(rounds.agentCheckBudget, "rounds");
  assert.equal(rounds.agentMaxTurns, 50);
  assert.equal(rounds.harness?.agentCheckBudget, "rounds");
  assert.equal("agentMaxTurns" in (rounds.harness ?? {}), false);

  const custom = loadExperimentConfigFile(
    experiment({
      harness: { solverMode: "tool-loop", agentCheckBudget: "rounds", agentMaxTurns: 80 },
    }),
  );
  assert.equal(custom.agentMaxTurns, 80);
  assert.equal(custom.harness?.agentMaxTurns, 80);
});

test("agentCheckBudget und agentMaxTurns: Konfigurationsfehler außerhalb ihres Geltungsbereichs", () => {
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ agentPrompt: false, harness: { agentCheckBudget: "rounds" } }),
      ),
    /harness\.agentCheckBudget ist nur bei harness\.solverMode=tool-loop zulässig/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ agentPrompt: false, harness: { agentCheckBudget: "turns" } }),
      ),
    /harness\.agentCheckBudget ist nur bei harness\.solverMode=tool-loop zulässig/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(experiment({ agentPrompt: false, harness: { agentMaxTurns: 20 } })),
    /harness\.agentMaxTurns ist nur bei harness\.solverMode=tool-loop zulässig/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ harness: { solverMode: "tool-loop", agentMaxTurns: 20 } }),
      ),
    /harness\.agentMaxTurns ist nur bei harness\.agentCheckBudget=rounds zulässig/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({
          harness: { solverMode: "tool-loop", agentCheckBudget: "turns", agentMaxTurns: 20 },
        }),
      ),
    /harness\.agentMaxTurns ist nur bei harness\.agentCheckBudget=rounds zulässig/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ harness: { solverMode: "tool-loop", agentCheckBudget: "calls" } }),
      ),
    /harness\.agentCheckBudget/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({
          harness: { solverMode: "tool-loop", agentCheckBudget: "rounds", agentMaxTurns: 0 },
        }),
      ),
    /harness\.agentMaxTurns/,
  );
});

test("agentFinishGuard: default off without a field in the harness echo, on only with tool-loop and rounds", () => {
  const standard = loadExperimentConfigFile(
    experiment({ harness: { solverMode: "tool-loop", agentCheckBudget: "rounds" } }),
  );
  assert.equal(standard.agentFinishGuard, "off");
  assert.equal("agentFinishGuard" in (standard.harness ?? {}), false);

  const guarded = loadExperimentConfigFile(
    experiment({
      harness: { solverMode: "tool-loop", agentCheckBudget: "rounds", agentFinishGuard: "on" },
    }),
  );
  assert.equal(guarded.agentFinishGuard, "on");
  assert.equal(guarded.harness?.agentFinishGuard, "on");
  assert.notEqual(guarded.configSha256, standard.configSha256);

  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ agentPrompt: false, harness: { agentFinishGuard: "on" } }),
      ),
    /harness\.agentFinishGuard ist nur bei harness\.solverMode=tool-loop zulässig/,
  );
  for (const harness of [
    { solverMode: "tool-loop", agentFinishGuard: "on" },
    { solverMode: "tool-loop", agentCheckBudget: "turns", agentFinishGuard: "on" },
  ]) {
    assert.throws(
      () => loadExperimentConfigFile(experiment({ harness })),
      /harness\.agentFinishGuard=on ist nur bei harness\.agentCheckBudget=rounds zulässig/,
    );
  }
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({
          harness: { solverMode: "tool-loop", agentCheckBudget: "rounds", agentFinishGuard: "an" },
        }),
      ),
    /harness\.agentFinishGuard/,
  );
});

test("agentFinishTool: default on without a field in the harness echo, off only with tool-loop, rounds and no finish guard", () => {
  const rounds = { solverMode: "tool-loop", agentCheckBudget: "rounds" };
  const standard = loadExperimentConfigFile(experiment({ harness: rounds }));
  assert.equal(standard.agentFinishTool, "on");
  assert.equal("agentFinishTool" in (standard.harness ?? {}), false);

  const without = loadExperimentConfigFile(
    experiment({ harness: { ...rounds, agentFinishTool: "off" } }),
  );
  assert.equal(without.agentFinishTool, "off");
  assert.equal(without.harness?.agentFinishTool, "off");
  assert.notEqual(without.configSha256, standard.configSha256);

  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ agentPrompt: false, harness: { agentFinishTool: "off" } }),
      ),
    /harness\.agentFinishTool ist nur bei harness\.solverMode=tool-loop zulässig/,
  );
  for (const harness of [
    { solverMode: "tool-loop", agentFinishTool: "off" },
    { solverMode: "tool-loop", agentCheckBudget: "turns", agentFinishTool: "off" },
  ]) {
    assert.throws(
      () => loadExperimentConfigFile(experiment({ harness })),
      /harness\.agentFinishTool=off ist nur bei harness\.agentCheckBudget=rounds zulässig/,
    );
  }
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ harness: { ...rounds, agentFinishGuard: "on", agentFinishTool: "off" } }),
      ),
    /harness\.agentFinishTool=off ist nicht zusammen mit harness\.agentFinishGuard=on zulässig/,
  );
  assert.throws(
    () => loadExperimentConfigFile(experiment({ harness: { ...rounds, agentFinishTool: "aus" } })),
    /harness\.agentFinishTool/,
  );
});

test("agentTestBudget and agentMissingOutputHint: defaults without a field in the harness echo, states only with tool-loop and rounds", () => {
  const rounds = { solverMode: "tool-loop", agentCheckBudget: "rounds" };
  const standard = loadExperimentConfigFile(experiment({ harness: rounds }));
  assert.equal(standard.agentTestBudget, "runs");
  assert.equal(standard.agentMissingOutputHint, "green");
  assert.equal("agentTestBudget" in (standard.harness ?? {}), false);
  assert.equal("agentMissingOutputHint" in (standard.harness ?? {}), false);

  const set = loadExperimentConfigFile(
    experiment({
      harness: { ...rounds, agentTestBudget: "states", agentMissingOutputHint: "always" },
    }),
  );
  assert.equal(set.agentTestBudget, "states");
  assert.equal(set.harness?.agentTestBudget, "states");
  assert.equal(set.agentMissingOutputHint, "always");
  assert.equal(set.harness?.agentMissingOutputHint, "always");
  assert.notEqual(set.configSha256, standard.configSha256);
  assert.equal(
    loadExperimentConfigFile(
      experiment({ harness: { solverMode: "tool-loop", agentMissingOutputHint: "always" } }),
    ).agentMissingOutputHint,
    "always",
  );

  for (const key of ["agentTestBudget", "agentMissingOutputHint"]) {
    const value = key === "agentTestBudget" ? "states" : "always";
    assert.throws(
      () => loadExperimentConfigFile(experiment({ agentPrompt: false, harness: { [key]: value } })),
      new RegExp(`harness\\.${key} ist nur bei harness\\.solverMode=tool-loop zulässig`),
    );
    assert.throws(
      () => loadExperimentConfigFile(experiment({ harness: { ...rounds, [key]: "aus" } })),
      new RegExp(`harness\\.${key}`),
    );
  }
  for (const harness of [
    { solverMode: "tool-loop", agentTestBudget: "states" },
    { solverMode: "tool-loop", agentCheckBudget: "turns", agentTestBudget: "states" },
  ]) {
    assert.throws(
      () => loadExperimentConfigFile(experiment({ harness })),
      /harness\.agentTestBudget=states ist nur bei harness\.agentCheckBudget=rounds zulässig/,
    );
  }
});
