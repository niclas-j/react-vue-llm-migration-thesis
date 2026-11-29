import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  appendExperimentBatch,
  assertFrozenInputs,
  ensureExperimentManifest,
  finalizeRun,
  finalizedResult,
  freezeInputFiles,
  relevantDirtyPaths,
  runWorkerPool,
  snapshotArtifacts,
  validateExpectedFiles,
  writeFilesTransactionally,
  type ExperimentManifest,
} from "./index.js";

const temporary: string[] = [];
const tempDir = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "experiment-core-"));
  temporary.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of temporary.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const manifest = (configuration: Record<string, unknown>): ExperimentManifest => ({
  schemaVersion: "experiment-v2",
  id: "exp-1",
  title: "Experiment",
  description: "Beschreibung",
  directions: [{ source: "vue", target: "react" }],
  tags: [],
  configuration,
  status: "pilot",
  createdAt: "2026-07-19T00:00:00.000Z",
  batches: [],
});

test("Experimentkonfiguration bleibt unter derselben ID unveränderlich", () => {
  const file = path.join(tempDir(), "experiment.json");
  ensureExperimentManifest({
    file,
    create: manifest({ model: "a", budgetN: 10 }),
    immutableConfiguration: { model: "a", budgetN: 10 },
  });
  assert.throws(
    () =>
      ensureExperimentManifest({
        file,
        create: manifest({ model: "b", budgetN: 10 }),
        immutableConfiguration: { model: "b", budgetN: 10 },
      }),
    /Neue Experiment-ID/,
  );
  appendExperimentBatch(file, { id: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).batches, [{ id: 1 }]);
});

test("Resultat wird zuletzt veröffentlicht und nie überschrieben", () => {
  const runDir = tempDir();
  finalizeRun({
    runDir,
    result: { c5: { klasse: "gruen" } },
    supportingFiles: { "run-log.txt": "log\n" },
  });
  assert.equal(fs.readFileSync(path.join(runDir, "run-log.txt"), "utf8"), "log\n");
  assert.deepEqual(
    finalizedResult(runDir, (value: any) => Boolean(value.c5)),
    {
      c5: { klasse: "gruen" },
    },
  );
  assert.throws(() => finalizeRun({ runDir, result: {} }), /nicht überschrieben/);
});

test("Git-Provenienz berücksichtigt beide Seiten eines Renames", () => {
  const status = "R  docs/a.md -> pipelines/harness/migration/run.ts\n M README.md";
  assert.deepEqual(relevantDirtyPaths(status, ["pipelines/harness/"]), [
    "pipelines/harness/migration/run.ts",
  ]);
});

test("Eingabefreeze erkennt nachträgliche Änderungen", () => {
  const root = tempDir();
  const file = path.join(root, "input.txt");
  fs.writeFileSync(file, "vorher");
  const frozen = freezeInputFiles(root, [file]);
  assert.doesNotThrow(() => assertFrozenInputs(root, frozen));
  fs.writeFileSync(file, "nachher");
  assert.throws(() => assertFrozenInputs(root, frozen), /weichen vom Plan ab/);
});

test("Worker-Pool serialisiert gleiche Ressourcen und kann nach Fehler stoppen", async () => {
  let active = 0;
  let maximum = 0;
  const summary = await runWorkerPool({
    jobs: [1, 2, 3],
    concurrency: 3,
    resourceKey: () => "shared",
    execute: async (job) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      active -= 1;
      return job === 2 ? 1 : 0;
    },
    failed: (code) => code !== 0,
  });
  assert.equal(maximum, 1);
  assert.equal(summary.stoppedEarly, true);
  assert.equal(summary.notStarted, 1);
});

test("Modell-Dateisatz wird validiert und gemeinsam geschrieben", () => {
  const root = tempDir();
  const parsed = new Map([
    ["src/a.ts", "a"],
    ["src/extra.ts", "extra"],
  ]);
  const validated = validateExpectedFiles(parsed, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(validated.missing, ["src/b.ts"]);
  assert.deepEqual(validated.unexpected, ["src/extra.ts"]);
  writeFilesTransactionally(root, new Map([["src/a.ts", "neu"]]));
  assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "neu");
});

test("Artefakt-Snapshot wird atomar mit Hashmanifest veröffentlicht", () => {
  const runDir = tempDir();
  const sourceRoot = tempDir();
  fs.mkdirSync(path.join(sourceRoot, "src"), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, "src", "a.ts"), "export const a = 1;\n");
  const snapshot = snapshotArtifacts({
    runDir,
    schemaVersion: "test-artifacts-v1",
    sources: [
      {
        sourceRoot,
        sourcePath: "src/a.ts",
        targetPath: "code/after/src/a.ts",
        category: "model",
      },
    ],
  });
  assert.equal(snapshot.files.length, 1);
  assert.equal(fs.existsSync(path.join(runDir, snapshot.manifestPath)), true);
  assert.throws(
    () => snapshotArtifacts({ runDir, schemaVersion: "test-artifacts-v1", sources: [] }),
    /existiert bereits/,
  );
});

test("Artefakt-Snapshot weist kollidierende Zielpfade zurück", () => {
  const runDir = tempDir();
  const sourceRoot = tempDir();
  fs.writeFileSync(path.join(sourceRoot, "a.ts"), "a\n");
  fs.writeFileSync(path.join(sourceRoot, "b.ts"), "b\n");
  assert.throws(
    () =>
      snapshotArtifacts({
        runDir,
        schemaVersion: "test-artifacts-v1",
        sources: [
          { sourceRoot, sourcePath: "a.ts", targetPath: "code/file.ts", category: "a" },
          { sourceRoot, sourcePath: "b.ts", targetPath: "code/file.ts", category: "b" },
        ],
      }),
    /Doppeltes Artefaktziel/,
  );
  assert.equal(fs.existsSync(path.join(runDir, "artifacts")), false);
});
