import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import type { Candidate } from "./types.js";
import {
  buildRepositoryPipelineState,
  qualificationEntryFromArtifacts,
  type RepositoryArtifactInput,
} from "./pipeline-executor.js";
import { repositoryStateIsOpen } from "./pipeline-state.js";
import { validationFailureCategory } from "./test-runner.js";

function candidate(): Candidate {
  return {
    schemaVersion: "version-candidate-v2",
    full_name: "owner/repo",
    framework: "vue",
    stars: 1,
    license: "MIT",
    url: "https://example.invalid/owner/repo",
    discoveredAt: "2026-07-26T00:00:00.000Z",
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

function artifacts(overrides: Partial<RepositoryArtifactInput> = {}): RepositoryArtifactInput {
  return {
    candidate: candidate(),
    preflight: { generatedAt: "now", counts: { affectedRunnable: 1 } },
    validation: {
      schemaVersion: "version-validation-v2",
      generatedAt: "now",
      pairStableGreen: true,
      before: { stableGreen: true },
      after: { stableGreen: true },
    },
    symbols: null,
    preflightCurrent: true,
    validationCurrent: true,
    symbolsCurrent: false,
    infrastructureFailure: false,
    technicalFailure: false,
    ...overrides,
  };
}

test("Legacy-Summary behält stable-green vor der Symbolstufe bei", () => {
  const entry = qualificationEntryFromArtifacts(artifacts());
  assert.equal(entry.triageStatus, "stable-green");
  assert.equal(entry.symbols, null);
});

test("Kanonische Pipeline hält fehlende Symbole zur Diagnose offen", () => {
  const input = artifacts();
  const state = buildRepositoryPipelineState({
    ...input,
    workDir: "/nicht-verwendet",
    dataRoot: "/nicht-verwendet",
    repoRoot: "/nicht-verwendet",
    force: false,
    qualificationGit: { sha: "abc", dirty: false, dirtyFiles: [] },
  });
  assert.equal(state.repositoryStatus, "needs-diagnosis");
});

function pipelineInput(overrides: Partial<RepositoryArtifactInput> = {}) {
  return {
    ...artifacts(overrides),
    workDir: "/nicht-verwendet",
    dataRoot: "/nicht-verwendet",
    repoRoot: "/nicht-verwendet",
    force: false,
    qualificationGit: { sha: "abc", dirty: false, dirtyFiles: [] },
  };
}

test("Klassifiziert rotes Paar bleibt bei stalem Preflight geschlossen", () => {
  const state = buildRepositoryPipelineState(
    pipelineInput({
      preflight: null,
      preflightCurrent: false,
      validation: {
        schemaVersion: "version-validation-v2",
        generatedAt: "now",
        pairStableGreen: false,
        before: { stableGreen: true },
        after: { stableGreen: false, failure: { kind: "test-failure" } },
      },
    }),
  );
  assert.equal(state.repositoryStatus, "excluded");
  assert.equal(state.preflight, null);
  assert.equal(repositoryStateIsOpen(state, "/nicht-verwendet"), false);
});

test("Grünes Paar erreicht die Symbolstufe auch bei stalem Preflight", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-executor-"));
  fs.mkdirSync(path.join(dataRoot, "after"), { recursive: true });
  const state = buildRepositoryPipelineState({
    ...pipelineInput({
      preflight: null,
      preflightCurrent: false,
      symbolsCurrent: true,
      symbols: {
        generatedAt: "now",
        counts: { total: 1, affectedRunnable: 0 },
        symbols: [
          {
            id: "symbol-1",
            stufe: "1",
            affected: false,
            directTestsBothSides: true,
            matchUnambiguous: true,
            neu: false,
            afterFiles: [],
            beforeFiles: [],
            filePairs: [],
            testFiles: [],
            beforeTestFiles: [],
          },
        ],
      },
    }),
    workDir: dataRoot,
    dataRoot,
  });
  assert.equal(state.repositoryStatus, "qualified");
  assert.equal(state.preflight, null);
  assert.equal(state.symbols.length, 1);
  assert.equal(state.symbols[0].status, "structural-excluded");
});

test("Ohne aktuelle Validation bleibt staler Preflight offen", () => {
  const state = buildRepositoryPipelineState(
    pipelineInput({
      preflight: null,
      preflightCurrent: false,
      validation: null,
      validationCurrent: false,
    }),
  );
  assert.equal(state.repositoryStatus, "pending-preflight");
  assert.equal(repositoryStateIsOpen(state, "/nicht-verwendet"), true);
});

test("Struktureller Nulltreffer endet vor Validation und Eligibility", () => {
  const input = artifacts({
    preflight: { generatedAt: "now", counts: { affectedRunnable: 0 } },
    validation: null,
    validationCurrent: false,
  });
  const state = buildRepositoryPipelineState({
    ...input,
    workDir: "/nicht-verwendet",
    dataRoot: "/nicht-verwendet",
    repoRoot: "/nicht-verwendet",
    force: false,
    qualificationGit: { sha: "abc", dirty: false, dirtyFiles: [] },
  });
  assert.equal(state.repositoryStatus, "structural-excluded");
  assert.deepEqual(state.symbols, []);
});

test("Fehlendes Host-Werkzeug hält das Repository als infrastructure-retry offen", () => {
  const state = buildRepositoryPipelineState(
    pipelineInput({
      validation: {
        schemaVersion: "version-validation-v3",
        generatedAt: "now",
        pairStableGreen: false,
        infrastructureFailure: true,
        before: {
          stableGreen: false,
          failure: {
            stage: "install",
            kind: "host-environment",
            category: validationFailureCategory("host-environment"),
          },
        },
        after: { stableGreen: false },
      },
      infrastructureFailure: true,
    }),
  );
  assert.equal(state.repositoryStatus, "infrastructure-retry");
  assert.equal(repositoryStateIsOpen(state, "/nicht-verwendet"), true);
});

test("Umgebungsreparaturen der Validierung erscheinen nur bei Befund in der Sicht", () => {
  const registryMirrors = {
    before: {
      filesChanged: ["pnpm-lock.yaml"],
      urlsRewritten: 2,
      hosts: { "registry.nlark.com": 2 },
      unmatched: 0,
      unmatchedUrls: [],
    },
  };
  const repaired = qualificationEntryFromArtifacts(
    artifacts({
      validation: { ...artifacts().validation, environmentRepairs: { registryMirrors } },
    }),
  );
  assert.deepEqual(repaired.validation?.environmentRepairs, { registryMirrors });
  const clean = qualificationEntryFromArtifacts(artifacts());
  assert.equal("environmentRepairs" in (clean.validation ?? {}), false);
});
