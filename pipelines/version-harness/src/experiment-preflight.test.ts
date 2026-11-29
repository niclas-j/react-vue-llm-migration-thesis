import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { hashFile } from "../../experiment-core/src/fs.js";
import {
  assertExperimentPreflightReceipt,
  writeExperimentPreflightReceipt,
} from "./experiment-preflight.js";
import { experimentRuntimeReceiptPath } from "./experiment-worktrees.js";

const BEFORE_SHA = "a".repeat(40);
const AFTER_SHA = "b".repeat(40);
const HARNESS_SHA = "c".repeat(40);
const CORPUS_SHA = "d".repeat(64);
const FEATURE_SHA = "e".repeat(64);
const ELIGIBILITY_SHA = "f".repeat(64);

test("bindet zentralen Preflight an Runtime, Korpus und Task", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-preflight-"));
  const runtime = experimentRuntimeReceiptPath(root, "owner/repo");
  fs.mkdirSync(path.dirname(runtime), { recursive: true });
  const marker = path.join(path.dirname(runtime), "after", ".vh-installed");
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, "installiert\n");
  const markerSha = hashFile(marker);
  fs.writeFileSync(
    runtime,
    `${JSON.stringify({
      schemaVersion: "version-experiment-runtime-v1",
      generatedAt: new Date().toISOString(),
      repo: "owner/repo",
      packageRoot: ".",
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      installMarkerPath: "after/.vh-installed",
      installMarkerSha256: markerSha,
    })}\n`,
  );
  const file = path.join(root, "preflight.json");
  try {
    const frozen = writeExperimentPreflightReceipt({
      file,
      corpusSha256: CORPUS_SHA,
      harnessGitSha: HARNESS_SHA,
      workRoot: root,
      tasks: [
        {
          repo: "owner/repo",
          symbolId: "S2:src/App.vue#App",
          before: { sha: BEFORE_SHA },
          after: { sha: AFTER_SHA },
          featureSha256: FEATURE_SHA,
          eligibility: { artifactSha256: ELIGIBILITY_SHA },
        },
      ],
    });
    assert.doesNotThrow(() =>
      assertExperimentPreflightReceipt({
        file: frozen.path,
        workRoot: root,
        expectedSha256: frozen.sha256,
        corpusSha256: CORPUS_SHA,
        harnessGitSha: HARNESS_SHA,
        repo: "owner/repo",
        symbolId: "S2:src/App.vue#App",
        featureSha256: FEATURE_SHA,
        eligibilityArtifactSha256: ELIGIBILITY_SHA,
      }),
    );
    assert.throws(
      () =>
        assertExperimentPreflightReceipt({
          file: frozen.path,
          workRoot: root,
          expectedSha256: frozen.sha256,
          corpusSha256: CORPUS_SHA,
          harnessGitSha: HARNESS_SHA,
          repo: "owner/repo",
          symbolId: "S2:src/App.vue#Other",
          featureSha256: FEATURE_SHA,
          eligibilityArtifactSha256: ELIGIBILITY_SHA,
        }),
      /nicht durch den zentralen Preflight/,
    );
    fs.appendFileSync(runtime, "verändert\n");
    assert.throws(
      () =>
        assertExperimentPreflightReceipt({
          file: frozen.path,
          workRoot: root,
          expectedSha256: frozen.sha256,
          corpusSha256: CORPUS_SHA,
          harnessGitSha: HARNESS_SHA,
        }),
      /Runtime hat sich/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
