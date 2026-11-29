import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { removeCompletedRunTree, snapshotRunArtifacts } from "./run-artifacts.js";

test("Snapshot sichert Quelle, letzte Modellfassung und Tests atomar", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-artifacts-"));
  const runDir = path.join(root, "run");
  const beforeDir = path.join(root, "before");
  const treeDir = path.join(runDir, "tree");
  fs.mkdirSync(path.join(beforeDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(treeDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(treeDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(beforeDir, "src", "unit.ts"), "before\n");
  fs.writeFileSync(path.join(treeDir, "src", "unit.ts"), "after\n");
  fs.writeFileSync(path.join(treeDir, "test", "unit.test.ts"), "test\n");

  const snapshot = snapshotRunArtifacts({
    runDir,
    beforeDir,
    treeDir,
    filePairs: [{ before: "src/unit.ts", after: "src/unit.ts" }],
    testFiles: ["test/unit.test.ts"],
  });
  assert.equal(snapshot.files.length, 3);
  assert.equal(
    fs.readFileSync(path.join(runDir, "artifacts/code/after/src/unit.ts"), "utf8"),
    "after\n",
  );
  assert.equal(fs.existsSync(path.join(runDir, `artifacts.tmp-${process.pid}`)), false);

  removeCompletedRunTree(treeDir);
  assert.equal(fs.existsSync(treeDir), false);
  assert.equal(fs.existsSync(path.join(runDir, "artifacts/manifest.json")), true);
});

test("Snapshotfehler lässt den ephemeren Baum zur Diagnose stehen", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-artifacts-error-"));
  const runDir = path.join(root, "run");
  const treeDir = path.join(runDir, "tree");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
  assert.throws(() =>
    snapshotRunArtifacts({ runDir, beforeDir: root, treeDir, filePairs: [], testFiles: [] }),
  );
  assert.equal(fs.existsSync(treeDir), true);
});
