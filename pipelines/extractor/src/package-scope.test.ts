import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { choosePackageScope, resolvePackageScope } from "./package-scope.js";

function workspaceRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-package-scope-"));
  fs.writeFileSync(path.join(root, "package.json"), '{"workspaces":["packages/*"]}\n');
  return root;
}

function writePackage(
  root: string,
  name: string,
  options: {
    deps: Record<string, string>;
    testScript?: boolean;
    codeFiles?: number;
    testFiles?: number;
  },
): void {
  const dir = path.join(root, "packages", name);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      dependencies: options.deps,
      scripts: options.testScript ? { test: "vitest run" } : {},
    }),
  );
  for (let i = 0; i < (options.codeFiles ?? 0); i++)
    fs.writeFileSync(path.join(dir, "src", `m${i}.ts`), "export const x = 1;\n");
  for (let i = 0; i < (options.testFiles ?? 0); i++)
    fs.writeFileSync(path.join(dir, "src", `m${i}.test.ts`), "export const t = 1;\n");
}

test("waehlt bei mehreren Framework-Paketen das testreichste", () => {
  const root = workspaceRoot();
  try {
    writePackage(root, "a", {
      deps: { react: "18" },
      testScript: true,
      codeFiles: 3,
      testFiles: 2,
    });
    writePackage(root, "b", {
      deps: { react: "18" },
      testScript: true,
      codeFiles: 10,
      testFiles: 0,
    });
    const choice = choosePackageScope(root, "react");
    assert.equal(choice.reason, "ranked");
    assert.equal(choice.packageRoot, "packages/a");
    assert.deepEqual(
      choice.candidates.map((c) => c.path),
      ["packages/a", "packages/b"],
    );
    assert.equal(choice.candidates[0].testFiles, 2);
    assert.equal(choice.candidates[1].codeFiles, 10);
    assert.equal(resolvePackageScope(root, "react"), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("nimmt ein einziges Framework-Paket auch ohne Testdateien", () => {
  const root = workspaceRoot();
  try {
    writePackage(root, "b", {
      deps: { react: "18" },
      testScript: true,
      codeFiles: 10,
      testFiles: 0,
    });
    const choice = choosePackageScope(root, "react");
    assert.equal(choice.reason, "single");
    assert.equal(choice.packageRoot, "packages/b");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verwirft ein einziges Framework-Paket ohne test-Script", () => {
  const root = workspaceRoot();
  try {
    writePackage(root, "b", { deps: { react: "18" }, codeFiles: 4, testFiles: 1 });
    const choice = choosePackageScope(root, "react");
    assert.equal(choice.reason, "no-test-runner");
    assert.equal(choice.packageRoot, null);
    assert.deepEqual(
      choice.candidates.map((c) => c.path),
      ["packages/b"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ein expliziter Scope gewinnt vor dem Ranking", () => {
  const root = workspaceRoot();
  try {
    writePackage(root, "a", {
      deps: { react: "18" },
      testScript: true,
      codeFiles: 3,
      testFiles: 2,
    });
    writePackage(root, "b", {
      deps: { react: "18" },
      testScript: true,
      codeFiles: 10,
      testFiles: 0,
    });
    const choice = choosePackageScope(root, "react", "packages/b");
    assert.equal(choice.reason, "explicit");
    assert.equal(choice.packageRoot, "packages/b");
    assert.deepEqual(choice.candidates, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ignoriert Pakete mit Abhaengigkeiten auf beide Frameworks", () => {
  const root = workspaceRoot();
  try {
    writePackage(root, "a", {
      deps: { react: "18" },
      testScript: true,
      codeFiles: 3,
      testFiles: 2,
    });
    writePackage(root, "mixed", {
      deps: { react: "18", vue: "3" },
      testScript: true,
      codeFiles: 20,
      testFiles: 20,
    });
    const choice = choosePackageScope(root, "react");
    assert.equal(choice.reason, "single");
    assert.equal(choice.packageRoot, "packages/a");
    assert.deepEqual(
      choice.candidates.map((c) => c.path),
      ["packages/a"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt einen Runner auch ohne test-Script über vitest im Repo-Root", () => {
  const root = workspaceRoot();
  try {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    rootPkg.devDependencies = { vitest: "3" };
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(rootPkg));
    writePackage(root, "a", { deps: { react: "18" }, codeFiles: 3, testFiles: 2 });
    writePackage(root, "b", { deps: { react: "18" }, codeFiles: 9, testFiles: 0 });
    const choice = choosePackageScope(root, "react");
    assert.equal(choice.reason, "ranked");
    assert.equal(choice.packageRoot, "packages/a");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("schliesst Fixture-Pakete aus dem Ranking aus", () => {
  const root = workspaceRoot();
  try {
    writePackage(root, "core", {
      deps: { vue: "3" },
      testScript: true,
      codeFiles: 4,
      testFiles: 3,
    });
    const fixtureDir = path.join(root, "test", "fixtures", "vue");
    fs.mkdirSync(path.join(fixtureDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(fixtureDir, "package.json"),
      JSON.stringify({ dependencies: { vue: "3" }, scripts: { test: "vitest run" } }),
    );
    for (let i = 0; i < 5; i++)
      fs.writeFileSync(path.join(fixtureDir, "src", `f${i}.test.ts`), "export const t = 1;\n");
    const choice = choosePackageScope(root, "vue");
    assert.equal(choice.packageRoot, "packages/core");
    const ausgeschlossen = choice.candidates.find((c) => c.path === "test/fixtures/vue");
    assert.equal(ausgeschlossen?.excluded, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("nur Playground-Pakete ergeben keinen Scope", () => {
  const root = workspaceRoot();
  try {
    const dir = path.join(root, "playground");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { vue: "3" }, scripts: { test: "vitest run" } }),
    );
    const choice = choosePackageScope(root, "vue");
    assert.equal(choice.packageRoot, null);
    assert.equal(choice.reason, "none");
    assert.equal(choice.candidates[0].excluded, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
