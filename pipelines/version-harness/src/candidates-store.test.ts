import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { mergeCandidates, resolveSnapshot, writeCandidates } from "./candidates-store.js";

function candidate(fullName: string, stars: number, pairDiscovery: string): any {
  return {
    schemaVersion: "version-candidate-v2",
    full_name: fullName,
    stars,
    discovery: { pairDiscovery },
  };
}

test("sortiert nach Sternen und übernimmt neue Treffer vor alten", () => {
  const merged = mergeCandidates(
    [candidate("a/eins", 10, "release_pair"), candidate("b/zwei", 30, "release_pair")],
    [candidate("a/eins", 99, "migration_commit")],
  );
  assert.deepEqual(
    merged.map((entry) => entry.full_name),
    ["a/eins", "b/zwei"],
  );
  assert.equal(merged[0].stars, 99);
});

test("ignoriert Alteinträge mit fremder Schemaversion", () => {
  const merged = mergeCandidates(
    [{ schemaVersion: "version-candidate-v1", full_name: "a/alt", stars: 5 } as any],
    [],
  );
  assert.deepEqual(merged, []);
});

test("replaceSource verwirft den Altbestand genau dieses Discovery-Pfads", () => {
  const merged = mergeCandidates(
    [candidate("a/pr", 50, "migration_pr"), candidate("b/commit", 40, "release_pair")],
    [],
    { replaceSource: "migration_pr" },
  );
  assert.deepEqual(
    merged.map((entry) => entry.full_name),
    ["b/commit"],
  );
});

test("tolerateUnreadable entscheidet über den Umgang mit kaputtem Altmanifest", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidates-store-"));
  const file = path.join(directory, "candidates.json");
  fs.writeFileSync(file, "{kaputt");

  assert.throws(() => writeCandidates(file, [candidate("a/neu", 1, "release_pair")]));

  writeCandidates(file, [candidate("a/neu", 1, "release_pair")], { tolerateUnreadable: true });
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(
    written.map((entry: any) => entry.full_name),
    ["a/neu"],
  );
  fs.rmSync(directory, { recursive: true, force: true });
});

test("resolveSnapshot wählt den jüngsten Snapshot mit passender Markerdatei", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-"));
  const discovery = path.join(dataRoot, "discovery");
  for (const name of ["2026-01-01", "2026-02-01"]) {
    fs.mkdirSync(path.join(discovery, name), { recursive: true });
  }
  fs.writeFileSync(path.join(discovery, "2026-01-01", "pull-requests.json"), "[]");

  assert.equal(resolveSnapshot(dataRoot, "latest"), path.join(discovery, "2026-02-01"));
  assert.equal(
    resolveSnapshot(dataRoot, "latest", { marker: "pull-requests.json", label: "PR" }),
    path.join(discovery, "2026-01-01"),
  );
  assert.equal(resolveSnapshot(dataRoot, "2026-01-01"), path.join(discovery, "2026-01-01"));
  assert.throws(
    () => resolveSnapshot(dataRoot, "latest", { marker: "fehlt.json", label: "PR" }),
    /kein PR-Snapshot/,
  );
  fs.rmSync(dataRoot, { recursive: true, force: true });
});
