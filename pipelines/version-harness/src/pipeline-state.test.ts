import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import type { Candidate } from "./types.js";
import {
  derivePipelineViews,
  newRepositoryState,
  pipelineStateMatchesCandidate,
  poolEntry,
  readPipelineState,
  writePipelineState,
} from "./pipeline-state.js";

function candidate(): Candidate {
  return {
    schemaVersion: "version-candidate-v2",
    full_name: "owner/repo",
    framework: "vue",
    stars: 1,
    license: "MIT",
    url: "https://example.invalid/owner/repo",
    packageRoot: ".",
    discoveredAt: "2026-07-25T00:00:00.000Z",
    discovery: { pairDiscovery: "release_pair", snapshot: "test", queries: [] },
    before: { ref: "v2", sha: "before", version: "2.0.0" },
    after: { ref: "v3", sha: "after", version: "3.0.0" },
    distance: { commits: 1, filesChanged: 1, additions: 1, deletions: 1 },
    scripts: {
      before: { test: "test", build: "build" },
      after: { test: "test", build: "build" },
    },
    typescriptHint: true,
  };
}

test("Repositoryzustand ist kanonisch und globale Dateien sind nur Ableitungen", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vh-pipeline-state-"));
  const item = candidate();
  const entry = poolEntry(item, {
    id: "S2:src/App.vue#App",
    stufe: "S2",
    afterFiles: ["src/App.vue"],
    beforeFiles: ["src/App.vue"],
    filePairs: [{ before: "src/App.vue", after: "src/App.vue" }],
    testFiles: ["src/App.test.ts"],
    beforeTestFiles: ["src/App.test.ts"],
    languageBefore: "ts",
    languageAfter: "ts",
    languageTransition: "ts->ts",
    languageClass: "ts",
  });
  writePipelineState(
    dataRoot,
    newRepositoryState(
      item,
      "qualified",
      { generatedAt: "now", affectedRunnable: 1 },
      {
        schemaVersion: "version-validation-v2",
        pairStableGreen: true,
        infrastructureFailure: false,
        technicalFailure: false,
        before: true,
        after: true,
        beforeFailure: null,
        afterFailure: null,
      },
      [
        {
          status: "structural-excluded",
          exclusionReasons: ["direkte-Tests-nicht-beidseitig"],
          poolEntry: entry,
          eligibility: null,
        },
      ],
    ),
  );

  const state = readPipelineState(dataRoot, item.full_name);
  assert.equal(pipelineStateMatchesCandidate(state, item), true);
  assert.equal(derivePipelineViews(dataRoot, [item]).openRepositories, 0);
  const pool = JSON.parse(fs.readFileSync(path.join(dataRoot, "symbol-pool.json"), "utf8"));
  assert.equal(pool.symbols[0].status, "excluded");

  assert.equal(
    pipelineStateMatchesCandidate(state, {
      ...item,
      after: { ...item.after, sha: "changed" },
    }),
    false,
  );
});

test("derived views keep repositories whose state is still on the previous eligibility policy", async () => {
  const { PREVIOUS_ELIGIBILITY_POLICY_VERSION } = await import("./harness-policy.js");
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vh-pipeline-state-previous-"));
  const item = candidate();
  const entry = poolEntry(item, {
    id: "S2:src/App.vue#App",
    stufe: "S2",
    afterFiles: ["src/App.vue"],
    beforeFiles: ["src/App.vue"],
    filePairs: [{ before: "src/App.vue", after: "src/App.vue" }],
    testFiles: ["src/App.test.ts"],
    beforeTestFiles: ["src/App.test.ts"],
    languageBefore: "ts",
    languageAfter: "ts",
    languageTransition: "ts->ts",
    languageClass: "ts",
  });
  const current = newRepositoryState(item, "qualified", null, null, [
    {
      status: "eligible",
      exclusionReasons: [],
      poolEntry: entry,
      eligibility: {
        status: "eligible",
        eligible: true,
        artifactPath: "eligibility/x.json",
        artifactSha256: "a".repeat(64),
        inputFingerprintSha256: "b".repeat(64),
        symbolDefinitionSha256: "c".repeat(64),
        evidencePolicy: PREVIOUS_ELIGIBILITY_POLICY_VERSION,
        acceptedBy: "compatible-success",
        nodeVersion: "v20.0.0",
        generatedAt: "now",
      },
    },
  ]);
  const previous = {
    ...current,
    policy: { ...current.policy, eligibility: PREVIOUS_ELIGIBILITY_POLICY_VERSION },
  } as unknown as typeof current;
  writePipelineState(dataRoot, previous);
  const state = readPipelineState(dataRoot, item.full_name);
  assert.equal(pipelineStateMatchesCandidate(state, item), false);
  assert.equal(
    pipelineStateMatchesCandidate(state, item, { acceptPreviousEligibilityPolicy: true }),
    true,
  );
  derivePipelineViews(dataRoot, [item]);
  const pool = JSON.parse(fs.readFileSync(path.join(dataRoot, "symbol-pool.json"), "utf8"));
  assert.equal(pool.symbols[0].status, "qualified");
  const summary = JSON.parse(
    fs.readFileSync(path.join(dataRoot, "eligibility-summary.json"), "utf8"),
  );
  assert.equal(summary.counts.eligible, 1);
  assert.equal(summary.counts.staticGatesNotCurrent, 1);
  assert.equal(summary.entries[0].staticGatesCurrent, false);
});
