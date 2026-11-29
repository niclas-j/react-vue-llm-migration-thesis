import assert from "node:assert/strict";
import { test } from "vitest";
import type { Candidate } from "./types.js";
import {
  preflightMatchesCandidate,
  symbolsMatchCandidate,
  validationMatchesCandidate,
} from "./artifact-cache.js";
import { PREFLIGHT_SYMBOL_POLICY_VERSION, SYMBOL_POLICY_VERSION } from "./symbol-policy.js";
import {
  LEGACY_VALIDATION_POLICY_VERSION,
  VALIDATION_POLICY_VERSION,
  VALIDATION_PROTOCOL,
  VALIDATION_SCHEMA_VERSION,
} from "./harness-policy.js";

const candidate = {
  full_name: "owner/repo",
  packageRoot: "packages/ui",
  before: { sha: "before" },
  after: { sha: "after" },
} as Candidate;

test("bindet Validation an beide SHAs, Paketroot und das asymmetrische Protokoll", () => {
  const artifact = {
    schemaVersion: VALIDATION_SCHEMA_VERSION,
    policyVersion: VALIDATION_POLICY_VERSION,
    protocol: VALIDATION_PROTOCOL,
    packageRoot: "packages/ui",
    before: { sha: "before" },
    after: { sha: "after" },
  };
  assert.equal(validationMatchesCandidate(candidate, artifact), true);
  assert.equal(
    validationMatchesCandidate(candidate, { ...artifact, policyVersion: "alte-policy" }),
    false,
  );
  assert.equal(
    validationMatchesCandidate(candidate, {
      ...artifact,
      protocol: { ...VALIDATION_PROTOCOL, afterTests: 1 },
    }),
    false,
  );
  assert.equal(validationMatchesCandidate(candidate, { ...artifact, packageRoot: "." }), false);
  assert.equal(
    validationMatchesCandidate(candidate, { ...artifact, after: { sha: "old" } }),
    false,
  );
});

test("hält grüne Vorgängernachweise, verwirft rote als Ausschlusscache", () => {
  const artifact = {
    schemaVersion: VALIDATION_SCHEMA_VERSION,
    policyVersion: LEGACY_VALIDATION_POLICY_VERSION,
    protocol: VALIDATION_PROTOCOL,
    pairStableGreen: true,
    packageRoot: "packages/ui",
    before: { sha: "before" },
    after: { sha: "after" },
  };
  assert.equal(validationMatchesCandidate(candidate, artifact), true);
  assert.equal(
    validationMatchesCandidate(candidate, { ...artifact, pairStableGreen: false }),
    false,
  );
  assert.equal(
    validationMatchesCandidate(candidate, {
      ...artifact,
      policyVersion: "version-validation-policy-v14",
    }),
    false,
  );
});

test("bindet Symbol- und Preflightcache an aktuelle Policy und Paar", () => {
  const pair = {
    packageRoot: "packages/ui",
    pair: { beforeSha: "before", afterSha: "after" },
  };
  const symbolArtifact = {
    ...pair,
    policyVersion: SYMBOL_POLICY_VERSION,
  };
  const preflightArtifact = { ...pair, policyVersion: PREFLIGHT_SYMBOL_POLICY_VERSION };
  assert.equal(
    symbolsMatchCandidate(candidate, { ...symbolArtifact, schemaVersion: "version-symbols-v4" }),
    true,
  );
  assert.equal(
    symbolsMatchCandidate(candidate, {
      ...symbolArtifact,
      schemaVersion: "version-symbols-v4",
      policyVersion: PREFLIGHT_SYMBOL_POLICY_VERSION,
    }),
    false,
  );
  assert.equal(preflightMatchesCandidate(candidate, preflightArtifact), true);
  assert.equal(
    preflightMatchesCandidate(candidate, { ...preflightArtifact, policyVersion: 4 }),
    false,
  );
  assert.equal(
    preflightMatchesCandidate(candidate, { ...preflightArtifact, pair: { beforeSha: "old" } }),
    false,
  );
});
