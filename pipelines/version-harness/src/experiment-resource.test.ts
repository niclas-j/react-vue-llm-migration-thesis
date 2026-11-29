import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { experimentConcurrencyResourceKey } from "./experiment-resource.js";

test("erkennt Jest im Paketroot eines Monorepos", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-resource-"));
  const workdir = path.join(root, "owner__repo");
  try {
    fs.mkdirSync(path.join(workdir, "after", "packages", "app"), { recursive: true });
    fs.writeFileSync(
      path.join(workdir, "symbols.json"),
      JSON.stringify({
        packageRoot: "packages/app",
        symbols: [{ id: "S2:src/App.tsx#App", packageRoot: "packages/app" }],
      }),
    );
    fs.writeFileSync(path.join(workdir, "after", "package.json"), "{}\n");
    fs.writeFileSync(
      path.join(workdir, "after", "packages", "app", "package.json"),
      JSON.stringify({ scripts: { test: "jest" }, devDependencies: { jest: "29.0.0" } }),
    );
    assert.equal(
      experimentConcurrencyResourceKey({
        workRoot: root,
        repo: "owner/repo",
        symbolId: "S2:src/App.tsx#App",
      }),
      "owner/repo\0S2:src/App.tsx#App",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("serialisiert unbekannte Runner weiterhin je Repository", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-resource-safe-"));
  try {
    assert.equal(
      experimentConcurrencyResourceKey({
        workRoot: root,
        repo: "owner/repo",
        symbolId: "S2:src/App.vue#App",
      }),
      "owner/repo",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
