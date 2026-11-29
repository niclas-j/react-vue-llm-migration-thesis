import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { HARNESS_POLICY } from "./harness-policy.js";
import { matrixCellConfigSha256, type MatrixCell, type MatrixParameters } from "./matrix.js";
import { matrixManifestConfiguration } from "./matrix-manifest.js";

const parameters: MatrixParameters = {
  provider: "deepseek",
  model: "model-a",
  temperature: 0,
  maxOutputTokens: 100,
  thinking: "enabled",
  reasoningEffort: "high",
  budgetN: 2,
  budgetM: 1,
  requestTimeoutMs: 1000,
  llmMaxAttempts: 2,
  llmBackoffBaseMs: 10,
  context: null,
};

test("Kindmanifest enthält beim Replan die vollständige aktuelle Harness-Policy", () => {
  const cell: MatrixCell = {
    id: "thinking",
    experimentId: "experiment-thinking",
    label: "Thinking",
    title: "Thinking",
    description: "Test",
    tags: ["test"],
    factors: {
      thinking: {
        id: "thinking",
        label: "Thinking",
        parameters: { thinking: "enabled" },
      },
    },
    parameters,
    configSha256: matrixCellConfigSha256(parameters),
  };

  const configuration = matrixManifestConfiguration(cell, null, "matrix", "corpus", 4, 1);
  for (const [key, value] of Object.entries(HARNESS_POLICY)) {
    assert.deepEqual(configuration[key], value, `Policyfeld ${key} fehlt`);
  }
  assert.equal(configuration.requireCompleteOutput, false);
  assert.equal(configuration.closureInitialization, "before-transplant-v1");
  assert.equal(configuration.outputContract, "search-replace-or-changed-file-v1");
  assert.equal(configuration.temperatureEffective, null);
  assert.equal(configuration.matrixCellConfigSha256, cell.configSha256);
});

test("OpenCode-Go-Kindmanifest hält den effektiven Endpunkt fest", () => {
  const opencodeParameters: MatrixParameters = {
    ...parameters,
    provider: "opencode-go",
    model: "deepseek-v4-flash",
  };
  const cell: MatrixCell = {
    id: "opencode-go",
    experimentId: "experiment-opencode-go",
    label: "OpenCode Go",
    title: "OpenCode Go",
    description: "Test",
    tags: ["test"],
    factors: {},
    parameters: opencodeParameters,
    configSha256: matrixCellConfigSha256(opencodeParameters),
  };
  const configuration = matrixManifestConfiguration(cell, null, "matrix", "corpus", 1, 1);
  assert.equal(configuration.provider, "opencode-go");
  assert.equal(configuration.model, "deepseek-v4-flash");
  assert.equal(configuration.providerBaseUrl, "https://opencode.ai/zen/go/v1");
});

afterEach(() => vi.unstubAllEnvs());

test("Kindmanifest führt die native Denkstufe nur mit OPENAI_NATIVE_REASONING_EFFORT=1", () => {
  const nativeParameters: MatrixParameters = {
    ...parameters,
    provider: "openai-compatible",
    reasoningEffort: "low",
  };
  const cell: MatrixCell = {
    id: "nativ",
    experimentId: "experiment-nativ",
    label: "Nativ",
    title: "Nativ",
    description: "Test",
    tags: ["test"],
    factors: {},
    parameters: nativeParameters,
    configSha256: matrixCellConfigSha256(nativeParameters),
  };
  vi.stubEnv("OPENAI_NATIVE_REASONING_EFFORT", "");
  const ohne = matrixManifestConfiguration(cell, null, "matrix", "corpus", 1, 1);
  assert.equal(ohne.reasoningEffortEffective, null);

  vi.stubEnv("OPENAI_NATIVE_REASONING_EFFORT", "1");
  const mit = matrixManifestConfiguration(cell, null, "matrix", "corpus", 1, 1);
  assert.equal(mit.reasoningEffortEffective, "low");
  assert.equal(JSON.stringify({ ...mit, reasoningEffortEffective: null }), JSON.stringify(ohne));
});
