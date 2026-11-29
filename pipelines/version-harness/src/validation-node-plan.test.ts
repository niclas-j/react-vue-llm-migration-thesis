import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "vitest";
import {
  nodeMajorRetryTarget,
  nodePlanAfterMajorRetry,
  nodeSelectionFromValidation,
  planNodeMajorRetry,
  recordedNodeSelection,
} from "./validation-node-plan.js";

const allowAll = () => true;

test("Node-Major-Retry wählt bei performance die nächstniedrigere zulässige LTS-Major", () => {
  assert.equal(nodeMajorRetryTarget("read-only-performance", 18, allowAll), "16");
  assert.equal(nodeMajorRetryTarget("read-only-performance", 20, allowAll), "18");
  assert.equal(
    nodeMajorRetryTarget("read-only-performance", 18, (major) => major !== 16),
    "14",
  );
  assert.equal(
    nodeMajorRetryTarget("read-only-performance", 18, (major) => major >= 18),
    undefined,
  );
});

test("Node-Major-Retry wählt bei fehlendem fetch die nächsthöhere Major ab 18", () => {
  assert.equal(nodeMajorRetryTarget("missing-fetch-global", 14, allowAll), "18");
  assert.equal(nodeMajorRetryTarget("missing-fetch-global", 16, allowAll), "18");
  assert.equal(
    nodeMajorRetryTarget("missing-fetch-global", 16, (major) => major !== 18),
    "20",
  );
  // Unter Node >= 18 existiert fetch bereits; eine höhere Major behebt die Signatur nicht.
  assert.equal(nodeMajorRetryTarget("missing-fetch-global", 18, allowAll), undefined);
  assert.equal(
    nodeMajorRetryTarget("missing-fetch-global", 16, (major) => major < 18),
    undefined,
  );
});

test("Node-Major-Retry greift nur nach einem Testabbruch mit Signatur", () => {
  const green = { node: "node@18 (npx)", stableGreen: true };
  const failed = {
    node: "node@18 (npx)",
    stableGreen: false,
    failure: { stage: "test" },
    nodeRetrySignature: "read-only-performance" as const,
  };
  assert.deepEqual(planNodeMajorRetry({ before: green, after: failed }, allowAll), {
    from: "18",
    to: "16",
    signature: "read-only-performance",
    trigger: "after",
  });
  assert.equal(
    planNodeMajorRetry(
      { before: green, after: { ...failed, failure: { stage: "build" } } },
      allowAll,
    ),
    undefined,
  );
  assert.equal(
    planNodeMajorRetry(
      { before: green, after: { ...failed, nodeRetrySignature: undefined } },
      allowAll,
    ),
    undefined,
  );
  const before = {
    ...failed,
    node: "node@16 (mise)",
    nodeRetrySignature: "missing-fetch-global" as const,
  };
  const skipped = { node: "v22.1.0", stableGreen: false, failure: { stage: "blocked" } };
  assert.deepEqual(planNodeMajorRetry({ before, after: skipped }, allowAll), {
    from: "16",
    to: "18",
    signature: "missing-fetch-global",
    trigger: "before",
  });
});

test("Prepare und Experiment übernehmen die Ziel-Major eines Node-Major-Retrys", () => {
  const original = {
    shared: false,
    before: { major: "14", source: "workspace-nvmrc" as const },
    after: { major: "18", source: "workspace-ci" as const },
  };
  const nodePlan = nodePlanAfterMajorRetry(original, { to: "16" });
  assert.deepEqual(nodePlan.before, original.before);
  const document = {
    schemaVersion: "version-validation-v3",
    nodePlan,
    before: { sha: "b" },
    after: { sha: "a" },
  };
  for (const [label, sha] of [
    ["before", "b"],
    ["after", "a"],
  ] as const) {
    assert.deepEqual(nodeSelectionFromValidation(document, label, sha), {
      major: "16",
      source: "test-signature-node-retry",
    });
  }
});

test("übernimmt die gemeinsame Node-Wahl eines vorliegenden Nachweises", () => {
  const selection = nodeSelectionFromValidation(
    {
      schemaVersion: "version-validation-v2",
      nodePlan: {
        shared: true,
        selection: { major: "16", source: "workspace-ci" },
        before: { major: "14", source: "workspace-nvmrc" },
        after: { major: "16", source: "workspace-ci" },
      },
    },
    "after",
  );
  assert.deepEqual(selection, { major: "16", source: "workspace-ci" });
});

test("nimmt bei getrennter Wahl die Major der jeweiligen Seite", () => {
  const document = {
    schemaVersion: "version-validation-v3",
    nodePlan: {
      shared: false,
      before: { major: "14", source: "workspace-nvmrc" },
      after: { major: "20", source: "workspace-ci" },
    },
  };
  assert.equal(nodeSelectionFromValidation(document, "before")?.major, "14");
  assert.equal(nodeSelectionFromValidation(document, "after")?.major, "20");
});

test("fällt ohne nodePlan auf die im Baum protokollierte Auswahl zurück", () => {
  const selection = nodeSelectionFromValidation(
    {
      schemaVersion: "version-validation-v3",
      before: { nodeSelection: { major: "20", source: "workspace-ci" } },
    },
    "before",
  );
  assert.equal(selection?.major, "20");
});

test("ignoriert Dokumente ohne unterstütztes Validierungsschema", () => {
  assert.equal(
    nodeSelectionFromValidation(
      { nodePlan: { shared: true, selection: { major: "16" } } },
      "after",
    ),
    undefined,
  );
  assert.equal(nodeSelectionFromValidation(null, "after"), undefined);
});

test("steuert den Prepare-Pfad aus der validation.json des Arbeitsverzeichnisses", () => {
  const workdir = fs.mkdtempSync(path.join("/var/tmp", "vh-node-plan-"));
  try {
    assert.equal(recordedNodeSelection(workdir, "after"), undefined);
    fs.writeFileSync(
      path.join(workdir, "validation.json"),
      JSON.stringify({
        schemaVersion: "version-validation-v2",
        nodePlan: { shared: true, selection: { major: "16", source: "workspace-ci" } },
      }),
    );
    assert.equal(recordedNodeSelection(workdir, "after")?.major, "16");
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("bindet die Übernahme an das Paar des Nachweises", () => {
  const document = {
    schemaVersion: "version-validation-v3",
    nodePlan: { shared: true, selection: { major: "16", source: "workspace-ci" } },
    after: { sha: "abc" },
  };
  assert.equal(nodeSelectionFromValidation(document, "after", "abc")?.major, "16");
  assert.equal(nodeSelectionFromValidation(document, "after", "def"), undefined);
});
