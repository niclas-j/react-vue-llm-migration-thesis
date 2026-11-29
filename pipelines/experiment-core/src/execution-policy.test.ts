import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { EXECUTION_POLICY, loadExecutionPolicy } from "./execution-policy.js";

test("hinterlegt den gemessenen VPS-Standard", () => {
  assert.equal(EXECUTION_POLICY.vpsDefaultConcurrency, 6);
});

test("lehnt ungültige Parallelitätswerte ab", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "execution-policy-"));
  const policyPath = path.join(directory, "policy.json");
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      schemaVersion: "experiment-execution-policy-v1",
      vpsDefaultConcurrency: 0,
      effectiveRule: "min(configuredConcurrency, independentTaskCount)",
      evidence: "docs/evidence.md",
    }),
  );
  assert.throws(() => loadExecutionPolicy(policyPath), /vpsDefaultConcurrency/);
});
