import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
  buildDatasetSummary,
  symbolOutputDir,
  symbolSlug,
  writeCandidateManifest,
  writeDatasetSummary,
  type CandidateManifest,
  type SynthesisStatus,
} from "./manifest.js";

function manifest(
  symbolId: string,
  status: SynthesisStatus,
  fToP: number | null = null,
): CandidateManifest {
  return {
    schemaVersion: TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
    dataset: "versionen-vue20-20260821-v1",
    repo: "acme/widget",
    symbolId,
    status,
    reason: null,
    candidate: null,
    original: { testFiles: ["test/a.spec.ts"], numTests: 4, numPassed: 4 },
    generator: null,
    llmUsage: null,
    pruning: null,
    gate: { triageRuns: [], collectRuns: [], verdict: null },
    sourceCheck:
      fToP === null
        ? null
        : { status: "measured", numTests: 4, numFailed: 2, numPassed: 2, fToP, perTest: [] },
  };
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "test-synthesis-"));
}

test("Symbol-Slug ist deterministisch und trägt keinen Zeitstempel", () => {
  const slug = symbolSlug("S2:packages/a/src/Foo.ts#Foo");
  assert.equal(slug, symbolSlug("S2:packages/a/src/Foo.ts#Foo"));
  assert.notEqual(slug, symbolSlug("S2:packages/a/src/Bar.ts#Bar"));
  assert.match(slug, /^[A-Za-z0-9_]+__[0-9a-f]{12}$/);
});

test("Manifest landet unter <out>/<dataset>/<symbolSlug>/manifest.json", () => {
  const root = tempDir();
  const directory = symbolOutputDir(root, "versionen-vue20-20260821-v1", "S1:src/a.ts#a");
  fs.mkdirSync(directory, { recursive: true });
  const file = writeCandidateManifest(directory, manifest("S1:src/a.ts#a", "passed"));
  assert.equal(path.relative(root, file).split(path.sep)[0], "versionen-vue20-20260821-v1");
  assert.equal(path.basename(file), "manifest.json");
  assert.equal(
    JSON.parse(fs.readFileSync(file, "utf8")).schemaVersion,
    TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
  );
});

test("Manifest hält Prune-Runden und Triage-Läufe fest", () => {
  const root = tempDir();
  const directory = symbolOutputDir(root, "d", "S1:src/a.ts#a");
  fs.mkdirSync(directory, { recursive: true });
  const withPruning: CandidateManifest = {
    ...manifest("S1:src/a.ts#a", "passed"),
    candidate: {
      executionPath: "test/a.synth.spec.ts",
      artifact: "a.synth.spec.ts",
      sha256: "b".repeat(64),
      requestedTests: 8,
      t2Demand: 4,
    },
    pruning: {
      rounds: [{ removedTitles: ["rot"], unmatchedTitles: [], remainingTests: 7 }],
      originalSha256: "a".repeat(64),
    },
    gate: {
      triageRuns: [
        {
          ok: true,
          numTests: 7,
          numPassed: 7,
          numFailed: 0,
          execError: false,
          execErrorKind: null,
          failedTitles: [],
        },
      ],
      collectRuns: [],
      verdict: "passed",
    },
  };
  const file = writeCandidateManifest(directory, withPruning);
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(parsed.pruning.rounds.length, 1);
  assert.deepEqual(parsed.pruning.rounds[0].removedTitles, ["rot"]);
  assert.equal(parsed.pruning.originalSha256, "a".repeat(64));
  assert.notEqual(parsed.candidate.sha256, parsed.pruning.originalSha256);
  assert.equal(parsed.gate.triageRuns.length, 1);
});

test("Summary zählt je Status und berechnet die Überlebensquote ohne Übersprungene", () => {
  const summary = buildDatasetSummary({
    dataset: "versionen-vue20-20260821-v1",
    generatedAt: "2026-08-24T12:00:00.000Z",
    manifests: [
      manifest("a", "passed", 0.5),
      manifest("b", "passed"),
      manifest("c", "flaky-or-red"),
      manifest("d", "collection-failed"),
      manifest("e", "generation-failed"),
      manifest("f", "skipped-ineligible"),
    ],
  });
  assert.equal(summary.counts.passed, 2);
  assert.equal(summary.counts["skipped-ineligible"], 1);
  assert.equal(summary.symbols, 6);
  assert.equal(summary.survivalRate, 0.4);
  assert.equal(summary.entries[0].fToP, 0.5);
  assert.equal(summary.entries[1].fToP, null);
});

test("Überlebensquote ist ohne bearbeitete Symbole nicht definiert", () => {
  const summary = buildDatasetSummary({
    dataset: "d",
    generatedAt: "2026-08-24T12:00:00.000Z",
    manifests: [manifest("a", "skipped-ineligible")],
  });
  assert.equal(summary.survivalRate, null);
});

test("Dataset-Summary wird unter <out>/<dataset>/summary.json geschrieben", () => {
  const root = tempDir();
  const summary = buildDatasetSummary({
    dataset: "versionen-react20-20260821-v1",
    generatedAt: "2026-08-24T12:00:00.000Z",
    manifests: [manifest("a", "passed")],
  });
  const file = writeDatasetSummary(root, summary);
  assert.equal(file, path.join(root, "versionen-react20-20260821-v1", "summary.json"));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).counts.passed, 1);
});
