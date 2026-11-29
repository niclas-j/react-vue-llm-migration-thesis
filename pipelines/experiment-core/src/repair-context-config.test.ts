import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadExperimentConfigFile } from "./experiment-config.js";
import { sha256, writeJsonAtomic } from "./index.js";
import { resolveMigrationStrategy } from "./migration-strategy.js";

const pipelinesRoot = path.resolve(import.meta.dirname, "..", "..");
const conversationPrompt = path.join(
  pipelinesRoot,
  "harness",
  "migration",
  "prompts",
  "framework-baseline-vis-retry-repair-edits-gespraech.json",
);
const statelessPrompt = path.join(
  pipelinesRoot,
  "experiments",
  "frameworkschwer164v3-gpt61sol-edits-always-01",
  "prompt.json",
);
const agentPrompt = path.join(
  pipelinesRoot,
  "harness",
  "migration",
  "prompts",
  "framework-agent-tool-loop.json",
);
const agentPromptV2 = path.join(
  pipelinesRoot,
  "harness",
  "migration",
  "prompts",
  "framework-agent-tool-loop-v2.json",
);
const AGENT = { testVisibility: "none", solverMode: "tool-loop" };
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const EDITS = { repairResponseFormat: "search-replace", testVisibility: "always" };

function experiment(harness: Record<string, unknown>, prompt: string | object): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "repair-context-"));
  roots.push(root);
  const promptPath = path.join(root, "prompt.json");
  if (typeof prompt === "string") fs.copyFileSync(prompt, promptPath);
  else fs.writeFileSync(promptPath, JSON.stringify(prompt));
  const configPath = path.join(root, "experiment.json");
  writeJsonAtomic(configPath, {
    schemaVersion: "experiment-config-v2",
    name: "framework-gespraech-probe-01",
    description: "Gesprächsmodus-Probe",
    dataset: { id: "framework-schwer-vorlaeufig-20261007-v3", bundleSha256: null },
    prompt: { path: "prompt.json", sha256: sha256(fs.readFileSync(promptPath, "utf8")) },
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

test("Default stateless/off ohne Echo im harness-Block", () => {
  const profile = loadExperimentConfigFile(experiment(EDITS, statelessPrompt));
  assert.equal(profile.repairContext, "stateless");
  assert.equal(profile.failureContextFiles, "off");
  assert.deepEqual(profile.harness, EDITS);
});

test("conversation + failureContextFiles laden mit Gesprächsprofil und erscheinen im Echo", () => {
  const harness = { ...EDITS, repairContext: "conversation", failureContextFiles: "on" };
  const profile = loadExperimentConfigFile(experiment(harness, conversationPrompt));
  assert.equal(profile.repairContext, "conversation");
  assert.equal(profile.failureContextFiles, "on");
  assert.deepEqual(profile.harness, harness);
  assert.ok(profile.promptProfile.schemaVersion === "framework-migration-prompt-v1");
});

test("ungültige Werte und unzulässige Kombinationen werden abgelehnt", () => {
  const cases: Array<[Record<string, unknown>, string | object, RegExp]> = [
    [{ ...EDITS, repairContext: "gespraech" }, conversationPrompt, /repairContext ist ungültig/],
    [{ ...EDITS, failureContextFiles: "ja" }, statelessPrompt, /failureContextFiles ist ungültig/],
    [
      { ...EDITS, failureContextFiles: "on" },
      statelessPrompt,
      /failureContextFiles=on setzt harness\.repairContext=conversation voraus/,
    ],
    [
      { testVisibility: "always", repairContext: "conversation" },
      conversationPrompt,
      /repairResponseFormat=search-replace/,
    ],
    [
      { ...EDITS, repairContext: "conversation" },
      statelessPrompt,
      /benötigt die Felder .* im Promptprofil/,
    ],
    [
      EDITS,
      conversationPrompt,
      /Gesprächsvorlage und benötigt harness\.repairContext=conversation/,
    ],
    [
      { testVisibility: "none", solverMode: "tool-loop", repairContext: "conversation" },
      conversationPrompt,
      /repairContext/,
    ],
  ];
  for (const [harness, prompt, pattern] of cases) {
    assert.throws(() => loadExperimentConfigFile(experiment(harness, prompt)), pattern);
  }
});

test("Gesprächsfelder nur vollständig, mit Platzhaltern und Edit-Markern", () => {
  const base = JSON.parse(fs.readFileSync(conversationPrompt, "utf8"));
  const harness = { ...EDITS, repairContext: "conversation" };
  const { conversationEditFormat: _drop, ...partial } = base;
  assert.throws(
    () => loadExperimentConfigFile(experiment(harness, partial)),
    /Gesprächsfelder .* gemeinsam/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment(harness, {
          ...base,
          retryConversationStatic: base.retryConversationStatic.replace(
            "{{CHANGED_FILES_BLOCK}}",
            "",
          ),
        }),
      ),
    /retryConversationStatic benötigt Platzhalter: CHANGED_FILES_BLOCK/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment(harness, { ...base, conversationEditFormat: "Edits bitte" }),
      ),
    /conversationEditFormat benötigt/,
  );
});

test("failureStackFrames: default off without echo, workspace in both repair contexts", () => {
  const standard = loadExperimentConfigFile(experiment(EDITS, statelessPrompt));
  assert.equal(standard.failureStackFrames, "off");
  assert.equal("failureStackFrames" in standard.harness!, false);

  const stateless = { ...EDITS, failureStackFrames: "workspace" };
  const profile = loadExperimentConfigFile(experiment(stateless, statelessPrompt));
  assert.equal(profile.failureStackFrames, "workspace");
  assert.deepEqual(profile.harness, stateless);

  const conversation = {
    ...EDITS,
    repairContext: "conversation",
    failureContextFiles: "on",
    failureStackFrames: "workspace",
  };
  assert.deepEqual(
    loadExperimentConfigFile(experiment(conversation, conversationPrompt)).harness,
    conversation,
  );
});

test("failureStackFrames: invalid value is rejected, agent mode loads", () => {
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ ...EDITS, failureStackFrames: "all" }, statelessPrompt),
      ),
    /harness\.failureStackFrames ist ungültig/,
  );
  for (const value of ["workspace", "off"]) {
    const harness = { ...AGENT, failureStackFrames: value };
    const profile = loadExperimentConfigFile(experiment(harness, agentPrompt));
    assert.equal(profile.failureStackFrames, value);
    assert.deepEqual(profile.harness, harness);
  }
});

const conversationPromptV2 = conversationPrompt.replace(/\.json$/, "-v2.json");
const CONVERSATION = { ...EDITS, repairContext: "conversation" };
const NEW_KEYS = ["stagnationTermination", "editErrorFeedback", "installedPackages"] as const;

test("stagnationTermination, editErrorFeedback, installedPackages: defaults without echo", () => {
  const standard = loadExperimentConfigFile(experiment(CONVERSATION, conversationPrompt));
  assert.equal(standard.stagnationTermination, "on");
  assert.equal(standard.editErrorFeedback, "minimal");
  assert.equal(standard.installedPackages, "off");
  for (const key of NEW_KEYS) assert.equal(key in standard.harness!, false);
  assert.deepEqual(standard.harness, CONVERSATION);

  const explicitDefaults = {
    ...CONVERSATION,
    stagnationTermination: "on",
    editErrorFeedback: "minimal",
    installedPackages: "off",
  };
  const explicit = loadExperimentConfigFile(experiment(explicitDefaults, conversationPrompt));
  assert.deepEqual(explicit.harness, explicitDefaults);
  for (const key of NEW_KEYS) assert.equal(explicit[key], standard[key]);
});

test("stagnationTermination, editErrorFeedback, installedPackages: non-default values travel", () => {
  const harness = {
    ...CONVERSATION,
    stagnationTermination: "off",
    editErrorFeedback: "detailed",
    installedPackages: "prompt",
  };
  const profile = loadExperimentConfigFile(experiment(harness, conversationPromptV2));
  assert.equal(profile.stagnationTermination, "off");
  assert.equal(profile.editErrorFeedback, "detailed");
  assert.equal(profile.installedPackages, "prompt");
  assert.deepEqual(profile.harness, harness);

  // Stagnation termination is independent of the repair context.
  const stateless = { ...EDITS, stagnationTermination: "off" };
  assert.deepEqual(
    loadExperimentConfigFile(experiment(stateless, statelessPrompt)).harness,
    stateless,
  );
});

test("stagnationTermination, editErrorFeedback, installedPackages: invalid value is rejected, agent mode only takes installedPackages", () => {
  const values = {
    stagnationTermination: ["on", "off"],
    editErrorFeedback: ["minimal", "detailed"],
    installedPackages: ["off", "prompt"],
  };
  for (const key of NEW_KEYS) {
    assert.throws(
      () =>
        loadExperimentConfigFile(experiment({ ...CONVERSATION, [key]: "ja" }, conversationPrompt)),
      new RegExp(`harness\\.${key} ist ungültig`),
    );
    for (const value of values[key]) {
      const harness = { ...AGENT, [key]: value };
      if (key === "installedPackages") {
        const profile = loadExperimentConfigFile(experiment(harness, agentPromptV2));
        assert.equal(profile.installedPackages, value);
        assert.deepEqual(profile.harness, harness);
        continue;
      }
      assert.throws(
        () => loadExperimentConfigFile(experiment(harness, agentPrompt)),
        new RegExp(`harness\\.${key} ist mit harness\\.solverMode=tool-loop nicht zulässig`),
      );
    }
  }
});

test("installedPackages and environmentStubs in agent mode need the placeholder of the v2 agent profile", () => {
  const harness = { ...AGENT, installedPackages: "prompt", environmentStubs: "prompt" };
  const profile = loadExperimentConfigFile(experiment(harness, agentPromptV2));
  assert.equal(profile.environmentStubs, "prompt");
  assert.deepEqual(profile.harness, harness);
  assert.throws(
    () => loadExperimentConfigFile(experiment(harness, agentPrompt)),
    /harness\.installedPackages=prompt benötigt den Platzhalter \{\{INSTALLED_PACKAGES_BLOCK\}\}/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(experiment({ ...AGENT, environmentStubs: "prompt" }, agentPromptV2)),
    /harness\.environmentStubs=prompt setzt harness\.installedPackages=prompt voraus/,
  );
});

test("editErrorFeedback=detailed requires the conversation mode", () => {
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ ...EDITS, editErrorFeedback: "detailed" }, statelessPrompt),
      ),
    /harness\.editErrorFeedback=detailed setzt harness\.repairContext=conversation voraus/,
  );
});

test("noEditFeedback and collectionErrorLocation: defaults without echo, explicit defaults kept", () => {
  const standard = loadExperimentConfigFile(experiment(CONVERSATION, conversationPrompt));
  assert.equal(standard.noEditFeedback, "off");
  assert.equal(standard.collectionErrorLocation, "off");
  assert.deepEqual(standard.harness, CONVERSATION);

  const explicitDefaults = {
    ...CONVERSATION,
    noEditFeedback: "off",
    collectionErrorLocation: "off",
  };
  const explicit = loadExperimentConfigFile(experiment(explicitDefaults, conversationPrompt));
  assert.deepEqual(explicit.harness, explicitDefaults);
  assert.equal(explicit.noEditFeedback, "off");
  assert.equal(explicit.collectionErrorLocation, "off");
});

test("noEditFeedback and collectionErrorLocation: non-default values travel", () => {
  const harness = { ...CONVERSATION, noEditFeedback: "nudge", collectionErrorLocation: "on" };
  const profile = loadExperimentConfigFile(experiment(harness, conversationPrompt));
  assert.equal(profile.noEditFeedback, "nudge");
  assert.equal(profile.collectionErrorLocation, "on");
  assert.deepEqual(profile.harness, harness);

  // The collection error location is a test-run factor: stateless and agent mode take it.
  const stateless = { ...EDITS, collectionErrorLocation: "on" };
  assert.deepEqual(
    loadExperimentConfigFile(experiment(stateless, statelessPrompt)).harness,
    stateless,
  );
  const agent = { ...AGENT, collectionErrorLocation: "on" };
  assert.equal(
    loadExperimentConfigFile(experiment(agent, agentPrompt)).collectionErrorLocation,
    "on",
  );
});

test("noEditFeedback and collectionErrorLocation: invalid values, nudge needs the conversation", () => {
  for (const key of ["noEditFeedback", "collectionErrorLocation"]) {
    assert.throws(
      () =>
        loadExperimentConfigFile(experiment({ ...CONVERSATION, [key]: "ja" }, conversationPrompt)),
      new RegExp(`harness\\.${key} ist ungültig`),
    );
  }
  assert.throws(
    () =>
      loadExperimentConfigFile(experiment({ ...EDITS, noEditFeedback: "nudge" }, statelessPrompt)),
    /harness\.noEditFeedback=nudge requires harness\.repairContext=conversation/,
  );
  assert.throws(
    () => loadExperimentConfigFile(experiment({ ...AGENT, noEditFeedback: "nudge" }, agentPrompt)),
    /harness\.noEditFeedback ist mit harness\.solverMode=tool-loop nicht zulässig/,
  );
});

test("installedPackages=prompt requires the placeholder", () => {
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ ...CONVERSATION, installedPackages: "prompt" }, conversationPrompt),
      ),
    /harness\.installedPackages=prompt benötigt den Platzhalter \{\{INSTALLED_PACKAGES_BLOCK\}\} im initial-Template/,
  );
  // A profile with the placeholder still runs without the switch: the block renders empty.
  const off = loadExperimentConfigFile(experiment(CONVERSATION, conversationPromptV2));
  assert.equal(off.installedPackages, "off");
});

test("environmentStubs: off by default without echo, prompt travels, other values are rejected", () => {
  const standard = loadExperimentConfigFile(experiment(CONVERSATION, conversationPromptV2));
  assert.equal(standard.environmentStubs, "off");
  assert.equal("environmentStubs" in standard.harness!, false);

  const explicitOff = { ...CONVERSATION, environmentStubs: "off" };
  const off = loadExperimentConfigFile(experiment(explicitOff, conversationPromptV2));
  assert.equal(off.environmentStubs, "off");
  assert.deepEqual(off.harness, explicitOff);

  const harness = { ...CONVERSATION, installedPackages: "prompt", environmentStubs: "prompt" };
  const profile = loadExperimentConfigFile(experiment(harness, conversationPromptV2));
  assert.equal(profile.environmentStubs, "prompt");
  assert.deepEqual(profile.harness, harness);

  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment({ ...CONVERSATION, environmentStubs: "ja" }, conversationPromptV2),
      ),
    /harness\.environmentStubs ist ungültig/,
  );
});

test("environmentStubs=prompt requires installedPackages=prompt", () => {
  for (const installedPackages of [undefined, "off"]) {
    assert.throws(
      () =>
        loadExperimentConfigFile(
          experiment(
            {
              ...CONVERSATION,
              ...(installedPackages ? { installedPackages } : {}),
              environmentStubs: "prompt",
            },
            conversationPromptV2,
          ),
        ),
      /harness\.environmentStubs=prompt setzt harness\.installedPackages=prompt voraus/,
    );
  }
});

test("testRunTimeoutMs: absent by default, travels when set", () => {
  const standard = loadExperimentConfigFile(experiment(EDITS, statelessPrompt));
  assert.equal("testRunTimeoutMs" in standard, false);
  assert.equal("testRunTimeoutMs" in standard.harness!, false);
  assert.equal("testRunTimeoutMs" in resolveMigrationStrategy(EDITS), false);

  for (const mode of [
    { harness: EDITS, prompt: statelessPrompt },
    { harness: CONVERSATION, prompt: conversationPrompt },
  ]) {
    for (const value of [1_000, 120_000, 600_000]) {
      const harness = { ...mode.harness, testRunTimeoutMs: value };
      const profile = loadExperimentConfigFile(experiment(harness, mode.prompt));
      assert.equal(profile.testRunTimeoutMs, value);
      assert.deepEqual(profile.harness, harness);
    }
  }
});

test("testRunTimeoutMs: out-of-range values are rejected, agent mode loads", () => {
  for (const value of [999, 600_001, 0, -120_000, 1_500.5, "120000", null, true]) {
    assert.throws(
      () =>
        loadExperimentConfigFile(
          experiment({ ...EDITS, testRunTimeoutMs: value }, statelessPrompt),
        ),
      /harness\.testRunTimeoutMs must be an integer between 1000 and 600000 \(milliseconds\)/,
      String(value),
    );
  }
  const agent = { ...AGENT, testRunTimeoutMs: 120_000 };
  const profile = loadExperimentConfigFile(experiment(agent, agentPrompt));
  assert.equal(profile.testRunTimeoutMs, 120_000);
  assert.deepEqual(profile.harness, agent);
  assert.throws(
    () => loadExperimentConfigFile(experiment({ ...AGENT, testRunTimeoutMs: 999 }, agentPrompt)),
    /harness\.testRunTimeoutMs must be an integer between 1000 and 600000 \(milliseconds\)/,
  );
});

test("testRunStallMs: absent by default, travels when set", () => {
  const standard = loadExperimentConfigFile(experiment(EDITS, statelessPrompt));
  assert.equal("testRunStallMs" in standard, false);
  assert.equal("testRunStallMs" in standard.harness!, false);
  assert.equal("testRunStallMs" in resolveMigrationStrategy(EDITS), false);

  for (const mode of [
    { harness: EDITS, prompt: statelessPrompt },
    { harness: CONVERSATION, prompt: conversationPrompt },
  ]) {
    for (const value of [5_000, 30_000, 600_000]) {
      const harness = { ...mode.harness, testRunTimeoutMs: 120_000, testRunStallMs: value };
      const profile = loadExperimentConfigFile(experiment(harness, mode.prompt));
      assert.equal(profile.testRunStallMs, value);
      assert.equal(profile.testRunTimeoutMs, 120_000);
      assert.deepEqual(profile.harness, harness);
    }
  }
  // The stall key does not depend on the time-limit key.
  const alone = loadExperimentConfigFile(
    experiment({ ...EDITS, testRunStallMs: 30_000 }, statelessPrompt),
  );
  assert.equal(alone.testRunStallMs, 30_000);
  assert.equal("testRunTimeoutMs" in alone, false);
});

test("testRunStallMs: out-of-range values are rejected, agent mode loads", () => {
  for (const value of [4_999, 600_001, 0, -30_000, 5_000.5, "30000", null, true]) {
    assert.throws(
      () =>
        loadExperimentConfigFile(experiment({ ...EDITS, testRunStallMs: value }, statelessPrompt)),
      /harness\.testRunStallMs must be an integer between 5000 and 600000 \(milliseconds\)/,
      String(value),
    );
  }
  const agent = { ...AGENT, testRunStallMs: 30_000 };
  const profile = loadExperimentConfigFile(experiment(agent, agentPrompt));
  assert.equal(profile.testRunStallMs, 30_000);
  assert.deepEqual(profile.harness, agent);
  assert.throws(
    () => loadExperimentConfigFile(experiment({ ...AGENT, testRunStallMs: 4_999 }, agentPrompt)),
    /harness\.testRunStallMs must be an integer between 5000 and 600000 \(milliseconds\)/,
  );
});

test("the v2 conversation profile differs from v1 only in the documented places", () => {
  const v1 = JSON.parse(fs.readFileSync(conversationPrompt, "utf8")) as Record<string, string>;
  const v2 = JSON.parse(fs.readFileSync(conversationPromptV2, "utf8")) as Record<string, string>;
  assert.deepEqual(Object.keys(v2), Object.keys(v1));
  assert.equal(v2.name, `${v1.name}-v2`);
  assert.ok(v2.description.startsWith(`${v1.description} Unterschiede zu ${v1.name}: `));

  const swap = (text: string, from: string, to: string): string => {
    assert.equal(text.split(from).length, 2, from);
    return text.replace(from, to);
  };
  const assertion = (text: string): string =>
    swap(
      swap(
        text,
        "Die migrierten Module sind ausführbar, aber Tests scheitern an Assertions (erwarteter vs. tatsächlicher Wert).",
        "Die migrierten Module sind ausführbar, aber Tests schlagen fehl (verletzte Erwartung oder Laufzeitfehler).",
      ),
      "Fehlgeschlagene Tests (Name: erwartet vs. tatsächlich):",
      "Fehlgeschlagene Tests (Name: Fehlermeldung):",
    );
  const summary = (text: string): string =>
    swap(text, "Die migrierten Module {{ERROR_KIND}}.", "{{ERROR_SUMMARY}}");
  assert.deepEqual(v2, {
    ...v1,
    name: v2.name,
    description: v2.description,
    initial: swap(
      v1.initial,
      "Migriere diese Dateien (Quellpfad -> Zielpfad):",
      "{{INSTALLED_PACKAGES_BLOCK}}Migriere diese Dateien (Quellpfad -> Zielpfad):",
    ),
    retryStatic: summary(v1.retryStatic),
    retryConversationStatic: summary(v1.retryConversationStatic),
    retryAssertion: assertion(v1.retryAssertion),
    retryConversationAssertion: assertion(v1.retryConversationAssertion),
  });
  for (const field of ["retryStatic", "retryConversationStatic"] as const) {
    assert.equal(v2[field].includes("{{ERROR_KIND}}"), false);
  }
});

test("a profile needs ERROR_KIND or ERROR_SUMMARY in the static feedback", () => {
  const v2 = JSON.parse(fs.readFileSync(conversationPromptV2, "utf8")) as Record<string, string>;
  assert.throws(
    () =>
      loadExperimentConfigFile(
        experiment(CONVERSATION, {
          ...v2,
          retryConversationStatic: v2.retryConversationStatic.replace("{{ERROR_SUMMARY}}", ""),
        }),
      ),
    /ERROR_KIND/,
  );
});
