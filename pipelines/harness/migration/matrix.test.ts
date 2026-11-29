import assert from "node:assert/strict";
import { test } from "vitest";
import { resolveFrameworkMatrixSpec } from "./matrix.js";

const valid = {
  schemaVersion: "framework-experiment-matrix-v1",
  matrixId: "framework-pilot-01",
  execution: { repetitions: 3, taskConcurrency: 4 },
  cells: [
    {
      id: "thinking",
      experimentId: "framework-thinking-01",
      title: "Thinking",
      description: "Pilot",
      parameters: { thinking: "enabled" },
    },
  ],
};

test("validiert eine Framework-Matrix", () => {
  assert.equal(resolveFrameworkMatrixSpec(valid).cells[0].id, "thinking");
  assert.equal(
    resolveFrameworkMatrixSpec({
      ...valid,
      cells: [
        {
          ...valid.cells[0],
          parameters: { provider: "opencode-go", model: "deepseek-v4-flash" },
        },
      ],
    }).cells[0].parameters.provider,
    "opencode-go",
  );
});

test("lehnt doppelte Experiment-IDs ab", () => {
  assert.throws(
    () =>
      resolveFrameworkMatrixSpec({
        ...valid,
        cells: [...valid.cells, { ...valid.cells[0], id: "zweite" }],
      }),
    /doppelte experimentId/,
  );
});

test("validiert die vollständige JSON-Grenze der Matrixzellen", () => {
  assert.throws(
    () =>
      resolveFrameworkMatrixSpec({ ...valid, cells: [{ ...valid.cells[0], parameters: null }] }),
    /parameters muss ein Objekt sein/,
  );
  assert.throws(
    () => resolveFrameworkMatrixSpec({ ...valid, cells: [{ ...valid.cells[0], tags: "pilot" }] }),
    /tags muss eine Liste/,
  );
  assert.throws(
    () =>
      resolveFrameworkMatrixSpec({ ...valid, cells: [{ ...valid.cells[0], status: "fertig" }] }),
    /status ist ungültig/,
  );
  assert.throws(
    () =>
      resolveFrameworkMatrixSpec({
        ...valid,
        cells: [{ ...valid.cells[0], parameters: { budgetN: "zehn" } }],
      }),
    /budgetN muss eine ganze Zahl/,
  );
  assert.throws(
    () =>
      resolveFrameworkMatrixSpec({
        ...valid,
        cells: [{ ...valid.cells[0], parameters: { budgetN: 0 } }],
      }),
    /budgetN muss eine ganze Zahl >= 1/,
  );
  assert.throws(
    () => resolveFrameworkMatrixSpec({ ...valid, sealIds: ["../ausbruch"] }),
    /sealIds/,
  );
});
