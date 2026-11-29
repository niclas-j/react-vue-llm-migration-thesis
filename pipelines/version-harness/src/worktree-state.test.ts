import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { VALIDATION_POLICY_VERSION } from "./harness-policy.js";
import {
  eligibilityWorktreesReady,
  synthesisWorktreesReady,
  validationWorktreesPresent,
} from "./worktree-state.js";

function worktree(root: string, side: "before" | "after"): void {
  const directory = path.join(root, side);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, ".git"), `gitdir: /repo/.git/worktrees/${side}\n`);
}

function installedWorktree(root: string, side: "before" | "after"): void {
  worktree(root, side);
  fs.writeFileSync(path.join(root, side, "package.json"), "{}\n");
  fs.writeFileSync(path.join(root, side, "package-lock.json"), "{}\n");
  fs.mkdirSync(path.join(root, side, "node_modules"));
  fs.writeFileSync(
    path.join(root, side, ".vh-installed"),
    JSON.stringify({
      policyVersion: VALIDATION_POLICY_VERSION,
      packageManagerRoot: "",
    }),
  );
}

test("erkennt ein vollständig materialisiertes Validierungspaar", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "version-worktrees-"));
  try {
    worktree(root, "before");
    worktree(root, "after");
    assert.equal(validationWorktreesPresent(root), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verwirft gecachte Validation ohne einen der Arbeitsbäume", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "version-worktrees-"));
  try {
    worktree(root, "before");
    assert.equal(validationWorktreesPresent(root), false);
    fs.mkdirSync(path.join(root, "after"));
    assert.equal(validationWorktreesPresent(root), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verlangt für Eligibility eine aktuelle Installation im Nachher-Baum", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "version-worktrees-"));
  try {
    worktree(root, "before");
    worktree(root, "after");
    fs.writeFileSync(path.join(root, "after", "package.json"), "{}\n");
    fs.writeFileSync(path.join(root, "after", "package-lock.json"), "{}\n");
    assert.equal(eligibilityWorktreesReady(root, "."), false);

    fs.mkdirSync(path.join(root, "after", "node_modules"));
    fs.writeFileSync(
      path.join(root, "after", ".vh-installed"),
      JSON.stringify({
        policyVersion: VALIDATION_POLICY_VERSION,
        packageManagerRoot: "",
      }),
    );
    assert.equal(eligibilityWorktreesReady(root, "."), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verlangt für Synthese getrennte Installationen beider Referenzstände", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "version-worktrees-"));
  try {
    installedWorktree(root, "after");
    assert.equal(synthesisWorktreesReady(root, "."), false);
    installedWorktree(root, "before");
    assert.equal(synthesisWorktreesReady(root, "."), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
