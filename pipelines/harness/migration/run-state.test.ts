import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { classifyRunResult, runResumeStatus } from "./run-state.js";
import { runTerminal } from "../../experiment-core/src/run-lifecycle.js";

test("unterscheidet fachlich abgeschlossene und gecrashte Resultate", () => {
  assert.equal(classifyRunResult({ c5: { klasse: "gruen" } }), "completed");
  assert.equal(
    classifyRunResult({
      c5: { klasse: "assertion-fail (portierungs-/genuin-induziert — Offline-Triage manuell)" },
    }),
    "completed",
  );
  assert.equal(classifyRunResult({ c5: { klasse: "harness-exception" } }), "crashed");
  assert.equal(classifyRunResult({ c5: { klasse: "unbekannt" } }), "crashed");
  assert.equal(classifyRunResult({ c5: {} }), "crashed");
  assert.equal(classifyRunResult(null), "crashed");
  assert.equal(
    classifyRunResult({
      terminal: runTerminal({ outcome: "fail", reason: "assertion-fail" }),
      c5: { klasse: "beliebig-umbenannt" },
    }),
    "completed",
  );
  assert.equal(
    classifyRunResult({
      terminal: runTerminal({
        resume: "retryable",
        outcome: "not-evaluable",
        reason: "filesystem-write-error",
      }),
      c5: { klasse: "gruen" },
    }),
    "crashed",
  );
});

test("behandelt fehlende Resultate als offen und defekte Resultate als Crash", () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "framework-run-state-"));
  try {
    assert.equal(runResumeStatus(runDir), "pending");
    fs.writeFileSync(path.join(runDir, "run-result.json"), "kein json");
    assert.equal(runResumeStatus(runDir), "crashed");
    fs.writeFileSync(
      path.join(runDir, "run-result.json"),
      JSON.stringify({ c5: { klasse: "provider-terminal" } }),
    );
    assert.equal(runResumeStatus(runDir), "completed");
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
