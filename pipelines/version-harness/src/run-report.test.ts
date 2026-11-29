import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "vitest";
import { failedTestFilesFromReport } from "./run.js";

const roots = { tree: "/work/tree", executionRoot: path.join("/work/tree", "packages", "app") };

test("meldet nur die Testdateien mit fehlgeschlagenen Tests, workspace-relativ", () => {
  const report = {
    testResults: [
      {
        name: "/work/tree/packages/app/test/gruen.test.ts",
        status: "passed",
        assertionResults: [{ status: "passed", title: "ok" }],
      },
      {
        name: "/work/tree/packages/app/test/rot.test.ts",
        status: "failed",
        assertionResults: [
          { status: "passed", title: "ok" },
          { status: "failed", title: "rendert" },
        ],
      },
    ],
  };

  assert.deepEqual(failedTestFilesFromReport(report, "vitest", roots), [
    "packages/app/test/rot.test.ts",
  ]);
});

test("zählt Suite-Crashes ohne assertionResults mit", () => {
  const report = {
    testResults: [
      { name: "/work/tree/test/crash.test.ts", status: "failed", assertionResults: [] },
    ],
  };

  assert.deepEqual(failedTestFilesFromReport(report, "jest", roots), ["test/crash.test.ts"]);
});

test("löst relative Reportpfade gegen den Ausführungsroot auf und dedupliziert", () => {
  const report = {
    testResults: [
      { name: "test/rot.test.ts", status: "failed", assertionResults: [] },
      {
        name: "/work/tree/packages/app/test/rot.test.ts",
        status: "failed",
        assertionResults: [{ status: "failed", title: "x" }],
      },
    ],
  };

  assert.deepEqual(failedTestFilesFromReport(report, "vitest", roots), [
    "packages/app/test/rot.test.ts",
  ]);
});

test("verwirft Pfade außerhalb des Arbeitsbaums", () => {
  const report = { testResults: [{ name: "/anderswo/test/rot.test.ts", status: "failed" }] };

  assert.deepEqual(failedTestFilesFromReport(report, "vitest", roots), []);
});

test("nimmt bei mocha die Datei aus dem failure-Eintrag", () => {
  const report = {
    failures: [
      { file: "/work/tree/test/rot.test.js", title: "rot" },
      { file: "/work/tree/test/rot.test.js", title: "auch rot" },
      { title: "ohne Datei" },
    ],
  };

  assert.deepEqual(failedTestFilesFromReport(report, "mocha", roots), ["test/rot.test.js"]);
});
