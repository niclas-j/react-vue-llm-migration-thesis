import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { DISPOSABLE_REPOSITORY_PATHS, disposeRepositoryWorkspace } from "./repository-workspace.js";

test("entsorgt nur rekonstruierbare Repository-Arbeitsdaten", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-repository-workspace-"));
  try {
    for (const name of DISPOSABLE_REPOSITORY_PATHS) {
      fs.mkdirSync(path.join(root, name, "nested"), { recursive: true });
      fs.writeFileSync(path.join(root, name, "nested", "large.bin"), "reproduzierbar");
    }
    for (const name of [
      "logs",
      "preflight.json",
      "preflight-symbols.json",
      "validation.json",
      "symbols.json",
    ]) {
      const target = path.join(root, name);
      if (path.extname(name)) fs.writeFileSync(target, "{}\n");
      else fs.mkdirSync(target, { recursive: true });
    }

    assert.deepEqual(
      disposeRepositoryWorkspace(root).sort(),
      [...DISPOSABLE_REPOSITORY_PATHS].sort(),
    );
    for (const name of DISPOSABLE_REPOSITORY_PATHS) {
      assert.equal(fs.existsSync(path.join(root, name)), false);
    }
    for (const name of [
      "logs",
      "preflight.json",
      "preflight-symbols.json",
      "validation.json",
      "symbols.json",
    ]) {
      assert.equal(fs.existsSync(path.join(root, name)), true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ist bei bereits bereinigten Workspaces idempotent", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-repository-workspace-"));
  try {
    assert.deepEqual(disposeRepositoryWorkspace(root), []);
    assert.deepEqual(disposeRepositoryWorkspace(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
