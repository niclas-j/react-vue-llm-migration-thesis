import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "vitest";
import { detectTestPlanFromPackage } from "./test-runner.js";
import {
  delegatedWorkspaceProject,
  detectTestPlanFromDirectory,
  resolveWorkspaceProjectDir,
} from "./workspace-test-plan.js";

function monorepo(files: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join("/var/tmp", "vh-workspace-plan-"));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

test("erkennt die verbreiteten Delegationsformen an ein Workspace-Projekt", () => {
  assert.equal(delegatedWorkspaceProject("nx test lib"), "lib");
  assert.equal(delegatedWorkspaceProject("nx run lib:test"), "lib");
  assert.equal(delegatedWorkspaceProject("nx run lib:test:ci"), "lib");
  assert.equal(delegatedWorkspaceProject("lerna run test --scope=@x/y"), "@x/y");
  assert.equal(delegatedWorkspaceProject("lerna run test --scope @x/y"), "@x/y");
  assert.equal(delegatedWorkspaceProject("turbo run test --filter=ui"), "ui");
  assert.equal(delegatedWorkspaceProject("pnpm --filter ui test"), "ui");
  assert.equal(delegatedWorkspaceProject("pnpm -F ui test"), "ui");
  assert.equal(delegatedWorkspaceProject("yarn workspace @x/y test"), "@x/y");
  assert.equal(delegatedWorkspaceProject("npx -y nx test lib"), "lib");
});

test("lässt Skripte ohne Projektbezug unberührt", () => {
  assert.equal(delegatedWorkspaceProject("jest --ci"), undefined);
  assert.equal(delegatedWorkspaceProject("lerna run test"), undefined);
  assert.equal(delegatedWorkspaceProject("nx run-many --target=test"), undefined);
});

test("löst ein nx-Testskript auf das Projektverzeichnis samt Executor auf", () => {
  const root = monorepo({
    "package.json": {
      name: "lume",
      scripts: { test: "nx test lib" },
      devDependencies: { vitest: "^1" },
    },
    "libs/lib/project.json": {
      name: "lib",
      targets: {
        test: { executor: "@nx/vite:test", options: { configFile: "libs/lib/vite.config.ts" } },
      },
    },
    "libs/lib/vite.config.ts": "export default {};\n",
  });
  try {
    // Ohne Auflösung liefert die Abhängigkeitsheuristik vitest im Root — ohne vite.config.
    assert.equal(
      detectTestPlanFromPackage(
        JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")),
      ).packageDir,
      undefined,
    );
    assert.equal(resolveWorkspaceProjectDir(root, "lib"), path.join("libs", "lib"));

    const plan = detectTestPlanFromDirectory(root, root);
    assert.equal(plan.runner, "vitest");
    assert.equal(plan.packageDir, path.join("libs", "lib"));
    assert.deepEqual(plan.runnerArgs, ["--config", "vite.config.ts"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("löst lerna --scope auf das Paketverzeichnis mit eigenem Runner auf", () => {
  const root = monorepo({
    "package.json": { name: "root", scripts: { test: "lerna run test --scope=@x/y" } },
    "lerna.json": { packages: ["packages/*"] },
    "packages/y/package.json": { name: "@x/y", devDependencies: { jest: "^27" } },
  });
  try {
    const plan = detectTestPlanFromDirectory(root, root);
    assert.equal(plan.runner, "jest");
    assert.equal(plan.packageDir, path.join("packages", "y"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält ein Testskript, das den Runner selbst auflöst", () => {
  const root = monorepo({
    "package.json": { name: "root", scripts: { test: "jest --ci", "test:unit": "nx test lib" } },
    "libs/lib/project.json": { name: "lib", targets: { test: { executor: "@nx/jest:jest" } } },
  });
  try {
    const plan = detectTestPlanFromDirectory(root, root);
    assert.equal(plan.runner, "jest");
    assert.equal(plan.packageDir, undefined);
    assert.equal(plan.scriptName, "test");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bleibt beim Rootplan, wenn das Projekt nicht auflösbar ist", () => {
  const root = monorepo({
    "package.json": {
      name: "root",
      scripts: { test: "nx test fehlt" },
      devDependencies: { vitest: "^1" },
    },
  });
  try {
    const plan = detectTestPlanFromDirectory(root, root);
    assert.equal(plan.runner, "vitest");
    assert.equal(plan.packageDir, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
