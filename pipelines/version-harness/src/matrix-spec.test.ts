import assert from "node:assert/strict";
import { test } from "vitest";
import { resolveMatrixSpec } from "./matrix-spec.js";

const base = {
  provider: "deepseek",
  maxOutputTokens: 65536,
  thinking: "enabled",
  reasoningEffort: "high",
  budgetN: 10,
  budgetM: 3,
  requestTimeoutMs: 600000,
  llmMaxAttempts: 4,
  llmBackoffBaseMs: 1500,
  context: null,
};

function spec(overrides: Record<string, unknown> = {}): any {
  return {
    schemaVersion: "version-experiment-matrix-spec-v1",
    matrixId: "beispiel-matrix",
    corpusPath: "decisions/corpus.json",
    workRoot: "pipelines/version-harness/work",
    execution: { concurrency: 4, replicate: 1, seed: "seed" },
    metadata: {
      title: "Modell- und Temperaturvergleich",
      description: "Faktorieller Vergleich.",
      tags: ["vergleich"],
      cellIdTemplate: "{matrixId}--{model}--{temperature}",
      cellTitleTemplate: "{model.label} bei {temperature.label}",
      report: { status: "descriptive", disclaimer: "Keine Inferenz." },
    },
    base,
    axes: [
      {
        id: "model",
        values: [
          { id: "v4", label: "DeepSeek V4", parameters: { model: "deepseek-v4" } },
          { id: "v3", label: "DeepSeek V3", parameters: { model: "deepseek-v3" } },
        ],
      },
      {
        id: "temperature",
        values: [
          { id: "t0", label: "Temperatur 0", parameters: { temperature: 0 } },
          { id: "t1", label: "Temperatur 1", parameters: { temperature: 1 } },
        ],
      },
    ],
    ...overrides,
  };
}

test("bildet das kartesische Produkt beliebiger Parameterachsen", () => {
  const resolved = resolveMatrixSpec(spec());
  assert.equal(resolved.design.kind, "factorial");
  assert.equal(resolved.cells.length, 4);
  assert.deepEqual(
    resolved.cells.map((cell) => cell.id),
    [
      "beispiel-matrix--v4--t0",
      "beispiel-matrix--v4--t1",
      "beispiel-matrix--v3--t0",
      "beispiel-matrix--v3--t1",
    ],
  );
  assert.equal(resolved.cells[3].parameters.model, "deepseek-v3");
  assert.equal(resolved.cells[3].parameters.temperature, 1);
  assert.equal(resolved.cells[3].title, "DeepSeek V3 bei Temperatur 1");
  assert.equal(new Set(resolved.cells.map((cell) => cell.configSha256)).size, 4);
});

test("Achsenwerte dürfen gekoppelte Parameter wie Provider und Modell setzen", () => {
  const raw = spec({
    base: { ...base, temperature: 0 },
    axes: [
      {
        id: "model",
        values: [
          {
            id: "deepseek",
            label: "DeepSeek",
            parameters: { provider: "deepseek", model: "deepseek-v4" },
          },
          {
            id: "lokal",
            label: "Lokales Modell",
            parameters: { provider: "openai-compatible", model: "local/model" },
          },
        ],
      },
    ],
    metadata: {
      ...spec().metadata,
      cellIdTemplate: "{matrixId}--{model}",
      cellTitleTemplate: "{model.label}",
    },
  });
  const resolved = resolveMatrixSpec(raw);
  assert.equal(resolved.cells[1].parameters.provider, "openai-compatible");
  assert.equal(resolved.cells[1].parameters.model, "local/model");
});

test("OpenRouter akzeptiert konkrete Free-Varianten und sperrt openrouter/free", () => {
  const concrete = spec({
    base: { ...base, provider: "openrouter", model: "qwen/model:free" },
    axes: undefined,
    cells: [
      { id: "free", parameters: { temperature: 0 } },
      { id: "free-zwei", parameters: { temperature: 0 } },
    ],
  });
  assert.equal(resolveMatrixSpec(concrete).cells[0].parameters.model, "qwen/model:free");
  const dynamic = spec({
    base: { ...base, provider: "openrouter", model: "openrouter/free" },
    axes: undefined,
    cells: [
      { id: "free", parameters: { temperature: 0 } },
      { id: "free-zwei", parameters: { temperature: 0 } },
    ],
  });
  assert.throws(() => resolveMatrixSpec(dynamic), /dynamischer Router nicht zulässig/);
});

test("unterstützt explizite Zellen für nicht-faktorielle Designs", () => {
  const raw = spec({
    base: { ...base, temperature: 0 },
    axes: undefined,
    cells: [
      { id: "zelle-a", parameters: { model: "a" } },
      { id: "zelle-b", parameters: { model: "b", temperature: 0.5 } },
    ],
  });
  const resolved = resolveMatrixSpec(raw);
  assert.equal(resolved.design.kind, "explicit");
  assert.equal(resolved.cells[1].parameters.temperature, 0.5);
});

test("lehnt überlappende Achsenparameter und unvollständige Zellen ab", () => {
  const overlapping = spec({
    axes: [
      {
        id: "a",
        values: [
          { id: "a1", parameters: { temperature: 0 } },
          { id: "a2", parameters: { temperature: 1 } },
        ],
      },
      {
        id: "b",
        values: [
          { id: "b1", parameters: { temperature: 0 } },
          { id: "b2", parameters: { temperature: 1 } },
        ],
      },
    ],
  });
  assert.throws(() => resolveMatrixSpec(overlapping), /wird von den Achsen a und b gesetzt/);
  assert.throws(
    () => resolveMatrixSpec(spec({ base: {}, axes: spec().axes.slice(0, 1) })),
    /fehlen Parameter/,
  );
});
