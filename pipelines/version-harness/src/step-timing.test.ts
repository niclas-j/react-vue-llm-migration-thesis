import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  formatTiming,
  formatTimingSummary,
  mergeTimings,
  readTimingFile,
  recordTiming,
  summarizeTimings,
} from "./step-timing.js";
import { collectStateTimings } from "./timing-report.js";

test("Zeitzeilen haben ein festes, greppbares Format", () => {
  assert.equal(
    formatTiming("owner/repo", "install-after", 83.24),
    "[zeit] owner/repo install-after 83.2s",
  );
});

test("Kindprozess-Messungen werden je Schritt summiert und mit Batchzeiten zusammengeführt", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vh-timing-"));
  const file = path.join(directory, "step-timings.jsonl");
  recordTiming("owner/repo", "build-after", 10, file);
  recordTiming("owner/repo", "build-after", 2.5, file);
  recordTiming("owner/repo", "install-after", 80, file);
  fs.appendFileSync(file, "kein json\n");
  assert.deepEqual(readTimingFile(file), { "build-after": 12.5, "install-after": 80 });
  assert.deepEqual(readTimingFile(path.join(directory, "fehlt.jsonl")), {});
  assert.deepEqual(mergeTimings({ a: 1 }, { a: 2, b: 3 }), { a: 3, b: 3 });
});

test("Zusammenfassung liefert Summe und Median je Schritt", () => {
  const rows = summarizeTimings([
    { total: 10, preflight: 2 },
    { total: 30, preflight: 4, "install-after": 20 },
    { total: 20 },
  ]);
  assert.deepEqual(rows[0], { step: "total", repositories: 3, sumSeconds: 60, medianSeconds: 20 });
  assert.deepEqual(
    rows.find((row) => row.step === "preflight"),
    { step: "preflight", repositories: 2, sumSeconds: 6, medianSeconds: 3 },
  );
  assert.match(
    formatTimingSummary(rows)[0],
    /^\[zeit\] Summe total: 60\.0s über 3 Repositories, Median 20\.0s$/,
  );
});

test("Timing-Report liest Zeiten und Übertragsmarken aus Pipelinezuständen", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vh-timing-report-"));
  fs.mkdirSync(path.join(dataRoot, "pipeline-state"));
  fs.writeFileSync(
    path.join(dataRoot, "pipeline-state", "a__b.json"),
    JSON.stringify({ timings: { total: 5 }, carryOver: { fromSymbolPolicy: 11 } }),
  );
  fs.writeFileSync(path.join(dataRoot, "pipeline-state", "c__d.json"), JSON.stringify({}));
  assert.deepEqual(collectStateTimings(dataRoot), {
    states: 2,
    carriedOver: 1,
    timings: [{ total: 5 }],
  });
});
