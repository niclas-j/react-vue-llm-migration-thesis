import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  acquireExperimentWorkspace,
  experimentWorkspaceRoot,
  pruneExperimentWorkspaces,
} from "./experiment-workspace.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

test("verwendet einen fertigen Worker-Baum für denselben Git-Stand wieder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-workspace-"));
  try {
    const first = acquireExperimentWorkspace({
      workRoot: root,
      repo: "owner/repo",
      afterSha: SHA_A,
      slot: 0,
    });
    assert.equal(first.reused, false);
    fs.mkdirSync(first.treeDir, { recursive: true });
    fs.writeFileSync(path.join(first.treeDir, "source.ts"), "stabil\n");
    first.markReady();
    first.release();

    const second = acquireExperimentWorkspace({
      workRoot: root,
      repo: "owner/repo",
      afterSha: SHA_A,
      slot: 0,
    });
    assert.equal(second.reused, true);
    assert.equal(fs.readFileSync(path.join(second.treeDir, "source.ts"), "utf8"), "stabil\n");
    second.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("invalidiert Worker-Bäume bei geändertem After-SHA", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-workspace-sha-"));
  try {
    const first = acquireExperimentWorkspace({
      workRoot: root,
      repo: "owner/repo",
      afterSha: SHA_A,
      slot: 1,
    });
    fs.mkdirSync(first.treeDir, { recursive: true });
    fs.writeFileSync(path.join(first.treeDir, "stale.ts"), "alt\n");
    first.markReady();
    first.release();

    const second = acquireExperimentWorkspace({
      workRoot: root,
      repo: "owner/repo",
      afterSha: SHA_B,
      slot: 1,
    });
    assert.equal(second.reused, false);
    assert.equal(fs.existsSync(path.join(second.treeDir, "stale.ts")), false);
    second.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verhindert gleichzeitige Nutzung desselben Worker-Slots", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-workspace-lock-"));
  try {
    const lease = acquireExperimentWorkspace({
      workRoot: root,
      repo: "owner/repo",
      afterSha: SHA_A,
      slot: 0,
    });
    assert.throws(
      () =>
        acquireExperimentWorkspace({
          workRoot: root,
          repo: "owner/repo",
          afterSha: SHA_A,
          slot: 0,
        }),
      /bereits belegt/,
    );
    lease.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bereinigt nur abgelaufene, ungesperrte Worker-Bäume", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-workspace-prune-"));
  try {
    const lease = acquireExperimentWorkspace({
      workRoot: root,
      repo: "owner/repo",
      afterSha: SHA_A,
      slot: 0,
    });
    fs.mkdirSync(lease.treeDir, { recursive: true });
    lease.markReady();
    const metadata = path.join(
      experimentWorkspaceRoot(root),
      "owner__repo",
      "slot-0",
      "workspace.json",
    );
    const old = JSON.parse(fs.readFileSync(metadata, "utf8"));
    fs.writeFileSync(metadata, JSON.stringify({ ...old, lastUsedAt: "2000-01-01T00:00:00.000Z" }));

    assert.deepEqual(pruneExperimentWorkspaces(root, { nowMs: Date.now(), maxAgeMs: 1 }), {
      removed: 0,
      active: 1,
    });
    lease.release();
    assert.deepEqual(pruneExperimentWorkspaces(root, { nowMs: Date.now(), maxAgeMs: 1 }), {
      removed: 1,
      active: 0,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
