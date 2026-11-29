import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { reextractRepositories, reextractRepositoriesWithoutCandidate } from "./reextract.js";
import { staticGateRulesSha256 } from "./static-gate-rules.js";

function writeReport(rows: object[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vh-reextract-"));
  const report = path.join(dir, "static-gates-report.jsonl");
  fs.writeFileSync(report, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return report;
}

test("re-extraction list joins explicit repositories and G1-changed rows of dry-run reports", () => {
  const rulesSha256 = staticGateRulesSha256();
  const report = writeReport([
    { repo: "a/one", rulesSha256, closureChangedByG1: true },
    { repo: "b/two", rulesSha256, closureChangedByG1: false },
    { repo: "a/one", rulesSha256, closureChangedByG1: true },
  ]);
  assert.deepEqual(
    [...reextractRepositories({ repos: "c/three", reports: report })],
    ["c/three", "a/one"],
  );
  assert.equal(reextractRepositories({}).size, 0);
  assert.throws(() => reextractRepositories({ repos: "not a repo" }), /invalid repository/);
});

test("a report evaluated under other static-gate rules is refused", () => {
  const stale = writeReport([
    { repo: "a/one", rulesSha256: "f".repeat(64), closureChangedByG1: true },
  ]);
  assert.throws(() => reextractRepositories({ reports: stale }), /rerun the dry run/);
  const unversioned = writeReport([{ repo: "a/one", closureChangedByG1: true }]);
  assert.throws(() => reextractRepositories({ reports: unversioned }), /rules unknown/);
});

test("re-extraction repositories missing from the candidate manifest are listed", () => {
  assert.deepEqual(
    reextractRepositoriesWithoutCandidate(new Set(["b/two", "a/one", "c/three"]), [
      { full_name: "a/one" },
    ]),
    ["b/two", "c/three"],
  );
});
