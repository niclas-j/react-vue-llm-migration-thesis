import { strict as assert } from "node:assert";
import { afterEach, test } from "vitest";
import { resolveGitProvenance } from "./provenance.js";

const originalSha = process.env.HARNESS_GIT_SHA;
const originalDirty = process.env.HARNESS_SOURCE_DIRTY;

afterEach(() => {
  if (originalSha === undefined) delete process.env.HARNESS_GIT_SHA;
  else process.env.HARNESS_GIT_SHA = originalSha;
  if (originalDirty === undefined) delete process.env.HARNESS_SOURCE_DIRTY;
  else process.env.HARNESS_SOURCE_DIRTY = originalDirty;
});

test("Container-Provenienz benötigt explizite SHA und Dirty-Angabe", () => {
  process.env.HARNESS_GIT_SHA = "a".repeat(40);
  process.env.HARNESS_SOURCE_DIRTY = "false";
  assert.deepEqual(resolveGitProvenance("/nicht-vorhanden", ["pipelines/"]), {
    sha: "a".repeat(40),
    dirty: false,
    dirtyFiles: [],
  });
});

test("Dirty Container-Build bleibt für Harness-Preflights sichtbar", () => {
  process.env.HARNESS_GIT_SHA = "b".repeat(40);
  process.env.HARNESS_SOURCE_DIRTY = "true";
  assert.deepEqual(resolveGitProvenance("/nicht-vorhanden", ["pipelines/"]), {
    sha: "b".repeat(40),
    dirty: true,
    dirtyFiles: ["<container-build-context>"],
  });
});

test("Unvollständige Container-Provenienz wird nicht still akzeptiert", () => {
  process.env.HARNESS_GIT_SHA = "c".repeat(40);
  delete process.env.HARNESS_SOURCE_DIRTY;
  assert.throws(
    () => resolveGitProvenance("/nicht-vorhanden", ["pipelines/"]),
    /HARNESS_SOURCE_DIRTY/,
  );
});
