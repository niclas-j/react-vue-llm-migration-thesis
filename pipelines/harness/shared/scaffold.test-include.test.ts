import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadBundle } from "./bundle.js";
import {
  extraTestIncludes,
  JEST_DOM_SETUP_REL,
  writeAgnostic,
  writeProjectConfig,
} from "./scaffold.js";
import { Logger } from "./io.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeBundle(tests: string[], closure: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scaffold-include-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "target_scaffold"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({ sourceFramework: "react", targetFramework: "vue", stufe: "S2" }),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: "src/A.tsx", symbol: "A" }),
  );
  const files: Record<string, string> = {
    "closure/src/A.tsx": "import React from 'react';\nexport const A = () => null;\n",
    ...Object.fromEntries(Object.entries(closure).map(([rel, c]) => [`closure/${rel}`, c])),
    ...Object.fromEntries(tests.map((rel) => [`tests/${rel}`, "it('x', () => {});\n"])),
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return loadBundle(root);
}

const vite = (ctx: { scaffold: string }) =>
  fs.readFileSync(path.join(ctx.scaffold, "vite.config.ts"), "utf8");

test("Spec-Zielpfade außerhalb des Vitest-Defaults werden explizit eingeschlossen", () => {
  const ctx = makeBundle([
    "src/__tests__/A.jest.tsx",
    "src/__tests__/RelayHooks-test.tsx",
    "src/__tests__/errors.ts",
    "src/[id]/__tests__/B.jest.ts",
    "src/A.test.tsx",
  ]);
  assert.deepEqual(extraTestIncludes(ctx), [
    "src/\\[id\\]/__tests__/B.jest.ts",
    "src/__tests__/A.jest.ts",
    "src/__tests__/RelayHooks-test.ts",
    "src/__tests__/errors.ts",
  ]);
  writeProjectConfig(ctx);
  assert.match(
    vite(ctx),
    /include: \["\*\*\/\*\.\{test,spec\}\.\?\(c\|m\)\[jt\]s\?\(x\)","src\/\\\\\[id\\\\\]\/__tests__\/B\.jest\.ts",/,
  );
});

test("Bündel mit Default-Testnamen behalten die bisherige Konfiguration", () => {
  const ctx = makeBundle(["src/A.test.tsx", "src/__tests__/B.spec.ts"]);
  assert.deepEqual(extraTestIncludes(ctx), []);
  writeProjectConfig(ctx);
  assert.equal(vite(ctx).includes("include:"), false);
  assert.equal(vite(ctx).includes("setupFiles"), false);
});

test("eine vorhandene jest-dom-Setup-Datei wird als setupFiles eingebunden", () => {
  const ctx = makeBundle(["src/A.test.tsx"]);
  fs.mkdirSync(path.dirname(path.join(ctx.scaffold, JEST_DOM_SETUP_REL)), { recursive: true });
  fs.writeFileSync(path.join(ctx.scaffold, JEST_DOM_SETUP_REL), "");
  writeProjectConfig(ctx);
  assert.match(vite(ctx), /setupFiles: \["\.\/src\/__harness__\/jest-dom-setup\.ts"\]/);
});

test("eine mitgelieferte Repo-package.json überschreibt die Scaffold-package.json nicht", () => {
  const ctx = makeBundle(["src/A.test.tsx"], {
    "package.json": JSON.stringify({ scripts: { preinstall: "npx only-allow pnpm" } }),
    "src/version.ts": "export const v = 1;\n",
  });
  const scaffoldPkg = JSON.stringify({ name: "artifact-target" });
  fs.writeFileSync(path.join(ctx.scaffold, "package.json"), scaffoldPkg);
  const logger = new Logger();
  writeAgnostic(ctx, logger);
  assert.equal(fs.readFileSync(path.join(ctx.scaffold, "package.json"), "utf8"), scaffoldPkg);
  assert.equal(fs.existsSync(path.join(ctx.scaffold, "src/version.ts")), true);
  assert.match(logger.text(), /Closure-Datei package.json nicht übernommen/);
});
