import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { resolvePackageScope } from "../../extractor/src/package-scope.js";

test("leitet einen eindeutigen Framework-Paketscope im Monorepo ab", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-package-scope-"));
  try {
    fs.mkdirSync(path.join(root, "packages", "web"), { recursive: true });
    fs.mkdirSync(path.join(root, "packages", "tools"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), '{"workspaces":["packages/*"]}\n');
    fs.writeFileSync(
      path.join(root, "packages", "web", "package.json"),
      '{"dependencies":{"vue":"3"}}\n',
    );
    fs.writeFileSync(
      path.join(root, "packages", "tools", "package.json"),
      '{"dependencies":{"typescript":"5"}}\n',
    );
    assert.equal(resolvePackageScope(root, "vue"), "packages/web");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verlangt bei mehreren passenden Paketen einen expliziten Scope", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-package-scope-"));
  try {
    for (const name of ["a", "b"]) {
      fs.mkdirSync(path.join(root, "packages", name), { recursive: true });
      fs.writeFileSync(
        path.join(root, "packages", name, "package.json"),
        '{"dependencies":{"react":"18"}}\n',
      );
    }
    fs.writeFileSync(path.join(root, "package.json"), '{"workspaces":["packages/*"]}\n');
    assert.equal(resolvePackageScope(root, "react"), null);
    assert.equal(resolvePackageScope(root, "react", "packages/b"), "packages/b");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
