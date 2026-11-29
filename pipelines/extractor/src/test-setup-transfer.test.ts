import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import {
  detectTestRunner,
  detectTestSetupTransfer,
  detectTestUrl,
  referencedBareSpecifiers,
  scriptEnvironment,
  isFrameworkSpecificPackage,
  JEST_DEFAULT_TEST_URL,
  writeTestSetupCopies,
} from "./test-setup-transfer.js";

const roots: string[] = [];

function repository(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-test-setup-transfer-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const PINS: Record<string, string> = {
  "@googlemaps/jest-mocks": "2.22.8",
  "whatwg-fetch": "3.6.20",
  "jest-canvas-mock": "2.5.2",
  "@testing-library/react": "14.0.0",
  "@testing-library/jest-dom": "6.6.3",
  "jest-preview": "0.3.1",
};

function pkg(deps: string[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name: "fixture",
    devDependencies: Object.fromEntries(deps.map((name) => [name, PINS[name] ?? "1.0.0"])),
    ...extra,
  });
}

function detect(root: string, migrationFiles: string[] = [], testFiles: string[] = []) {
  return detectTestSetupTransfer(root, root, {
    migrationFiles,
    testFiles,
    pin: (name) => PINS[name] ?? null,
  });
}

test("F1: setupFilesAfterEnv samt relativer Closure wird übernommen, jest-Nutzung erkannt", () => {
  const root = repository({
    "package.json": pkg(["@googlemaps/jest-mocks"]),
    "jest.config.js": `module.exports = { testEnvironment: 'jsdom', setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'] };\n`,
    "tests/setup.ts": `import { initialize } from '@googlemaps/jest-mocks';\nimport { helper } from './helper';\nbeforeEach(() => { initialize(); jest.clearAllMocks(); helper(); });\n`,
    "tests/helper.ts": `export const helper = () => {};\n`,
  });
  const { transfer, copies } = detect(root);
  assert.deepEqual(transfer.setupFiles, ["tests/setup.ts"]);
  assert.deepEqual(transfer.files, ["tests/helper.ts", "tests/setup.ts"]);
  assert.equal(transfer.jestGlobal, true);
  assert.deepEqual(transfer.packages, { "@googlemaps/jest-mocks": "2.22.8" });
  assert.deepEqual(transfer.skipped, []);
  assert.equal(transfer.environment, "jsdom");
  assert.deepEqual(copies.map((copy) => copy.to).sort(), [
    "test_setup/files/tests/helper.ts",
    "test_setup/files/tests/setup.ts",
  ]);
});

test("F1: framework-spezifische Setup-Datei wird nicht kopiert, agnostische Seiteneffekte bleiben", () => {
  const root = repository({
    "package.json": pkg(["@testing-library/react", "whatwg-fetch", "@testing-library/jest-dom"]),
    "vitest.config.ts": `export default { test: { setupFiles: ['./setup.ts'] } };\n`,
    "setup.ts": `import 'whatwg-fetch';\nimport '@testing-library/jest-dom';\nimport { configure } from '@testing-library/react';\nconfigure({ testIdAttribute: 'data-test' });\n`,
  });
  const { transfer, copies } = detect(root);
  assert.deepEqual(transfer.setupFiles, []);
  assert.deepEqual(transfer.files, []);
  assert.equal(copies.length, 0);
  assert.deepEqual(transfer.sideEffectImports, ["whatwg-fetch"]);
  assert.equal(transfer.jestDom, true);
  assert.deepEqual(transfer.packages, { "whatwg-fetch": "3.6.20" });
  assert.equal(transfer.skipped.length, 1);
  assert.match(transfer.skipped[0].reason, /framework-spezifisch: @testing-library\/react/);
});

test("F1: configure() von Testing Library wird framework-neutral übernommen", () => {
  const root = repository({
    "package.json": pkg(["@testing-library/react"]),
    "jest.config.ts": `export default { setupFilesAfterEnv: ["<rootDir>/src/spec/index.ts"] };\n`,
    "src/spec/index.ts": `import { configure as tl } from "@testing-library/react";\nimport { configure } from "other";\nconfigure({ ignored: true });\ntl({\n  testIdAttribute: "data-role" /** Kommentar */,\n  asyncUtilTimeout: 2000,\n  getElementError: (m) => new Error(m),\n});\n`,
  });
  const { transfer } = detect(root);
  assert.deepEqual(transfer.setupFiles, []);
  assert.deepEqual(transfer.testingLibraryConfig, {
    testIdAttribute: "data-role",
    asyncUtilTimeout: 2000,
  });
});

test("F1: Setup, das einen Migrationsgegenstand oder eine Komponente importiert, wird übersprungen", () => {
  const root = repository({
    "package.json": pkg([]),
    "vitest.config.ts": `export default { test: { setupFiles: ['./a.ts', './b.ts'] } };\n`,
    "a.ts": `import { store } from './src/store';\nstore.reset();\n`,
    "b.ts": `import Comp from './src/Comp.vue';\nconsole.log(Comp);\n`,
    "src/store.ts": `export const store = { reset() {} };\n`,
    "src/Comp.vue": `<template><div /></template>\n`,
  });
  const { transfer } = detect(root, ["src/store.ts"]);
  assert.deepEqual(transfer.setupFiles, []);
  assert.deepEqual(
    transfer.skipped.map((s) => s.entry),
    ["a.ts", "b.ts"],
  );
  assert.match(transfer.skipped[0].reason, /Migrationsgegenstand src\/store\.ts/);
  assert.match(transfer.skipped[1].reason, /framework-spezifisch: src\/Comp\.vue/);
});

test("F1: inerte Werkzeuge und Vitest blockieren nicht, unpinbare Pakete schon", () => {
  const root = repository({
    "package.json": pkg(["jest-preview"]),
    "jest.config.js": `module.exports = { setupFilesAfterEnv: ['./ok.js', './setup.js'] };\n`,
    "ok.js": `import { jestPreviewConfigure } from 'jest-preview';\nimport { vi } from 'vitest';\njestPreviewConfigure({});\n`,
    "setup.js": `import 'unbekannt';\n`,
  });
  const { transfer } = detect(root);
  assert.deepEqual(transfer.setupFiles, ["ok.js"]);
  assert.deepEqual(transfer.packages, {});
  assert.equal(transfer.skipped.length, 1);
  assert.match(transfer.skipped[0].reason, /nicht pinbar.*unbekannt/);
  assert.deepEqual(transfer.sideEffectImports, []);
});

test("F1: Paket-Einträge in setupFiles und Jest-projects werden ausgewertet", () => {
  const root = repository({
    "package.json": pkg(["jest-canvas-mock", "@testing-library/jest-dom"], {
      jest: { projects: ["<rootDir>/test/jest.client.js"] },
    }),
    "test/jest.client.js": `module.exports = { setupFilesAfterEnv: ['@testing-library/jest-dom/extend-expect', 'jest-canvas-mock', 'react-intersection-observer/test-utils'] };\n`,
  });
  const { transfer } = detect(root);
  assert.equal(transfer.jestDom, true);
  assert.deepEqual(transfer.sideEffectImports, ["jest-canvas-mock"]);
  assert.deepEqual(transfer.packages, { "jest-canvas-mock": "2.5.2" });
  assert.deepEqual(transfer.skipped, [
    { entry: "react-intersection-observer/test-utils", reason: "framework-spezifisches Paket" },
  ]);
  assert.deepEqual(transfer.sources, ["test/jest.client.js"]);
});

test("F1: CRA-Projekte übernehmen src/setupTests implizit", () => {
  const root = repository({
    "package.json": JSON.stringify({ name: "cra", dependencies: { "react-scripts": "5.0.1" } }),
    "src/setupTests.js": `window.matchMedia = () => ({ matches: false });\n`,
  });
  const { transfer } = detect(root);
  assert.deepEqual(transfer.setupFiles, ["src/setupTests.js"]);
});

test("F4: Jest-globals und Vite-define werden als Literale erkannt", () => {
  const root = repository({
    "package.json": pkg([], { jest: { globals: { __DEV__: true, window: true } } }),
    "vitest.config.ts": `import { defineConfig } from 'vitest/config';\nexport default defineConfig({\n  build: { rollupOptions: { output: { globals: { vue: 'Vue' } } } },\n  define: {\n    __VUE_OPTIONS_API__: 'true',\n    __VERSION__: JSON.stringify('1.2.3'),\n    __NAME__: "'x'",\n    'import.meta.env.FOO': '"bar"',\n    __DYN__: process.env.X,\n  },\n  test: { environment: 'happy-dom' },\n});\n`,
  });
  const { transfer } = detect(root);
  assert.deepEqual(transfer.globals, {
    __DEV__: true,
    __VUE_OPTIONS_API__: true,
    __VERSION__: "1.2.3",
    __NAME__: "x",
  });
  assert.deepEqual(transfer.globalsSources.sort(), ["package.json", "vitest.config.ts"]);
});

test("F5: testEnvironment wird normalisiert, Paketwurzel vor Repowurzel", () => {
  const root = repository({
    "vitest.config.ts": `export default { test: { environment: 'happy-dom' } };\n`,
    "packages/a/jest.config.js": `module.exports = { testEnvironment: 'jest-environment-node' };\n`,
  });
  const repoLevel = detect(root).transfer;
  assert.equal(repoLevel.environment, "happy-dom");
  const nested = detectTestSetupTransfer(root, path.join(root, "packages/a"), {
    migrationFiles: [],
    testFiles: [],
    pin: () => null,
  }).transfer;
  assert.equal(nested.environment, "node");
  assert.deepEqual(nested.environmentSource, {
    value: "jest-environment-node",
    file: "packages/a/jest.config.js",
  });
});

test("F6: Event-Shim nur bei view: window unter jsdom", () => {
  const files = {
    "a.test.ts": `new MouseEvent('click', { view: window });\n`,
  };
  assert.equal(detect(repository(files), [], ["a.test.ts"]).transfer.eventViewShim, true);
  const happy = repository({
    ...files,
    "vitest.config.ts": `export default { test: { environment: 'happy-dom' } };\n`,
  });
  assert.equal(detect(happy, [], ["a.test.ts"]).transfer.eventViewShim, false);
});

test("F7: per fs gelesene Assets werden erkannt, Code und Migrationsdateien nicht", () => {
  const root = repository({
    "src/__tests__/img.test.ts": `import { readFileSync } from 'fs';\nconst a = readFileSync(path.resolve(__dirname, '1.gif'));\nconst b = readFileSync(join(__dirname, '/docs.mdx'), 'utf8');\nconst c = readFileSync('./fehlt.png');\n`,
    "src/__tests__/1.gif": "GIF89a",
    "src/__tests__/docs.mdx": "# Doku\n",
    "other.test.ts": `const t = 'unbenutzt.png';\n`,
    "unbenutzt.png": "x",
  });
  const { transfer, copies } = detect(root, [], ["src/__tests__/img.test.ts", "other.test.ts"]);
  assert.deepEqual(transfer.assets, ["src/__tests__/1.gif", "src/__tests__/docs.mdx"]);
  assert.ok(copies.some((copy) => copy.to === "test_setup/assets/src/__tests__/1.gif"));
});

test("F7: ?raw-Importe gelten als Dateizugriff", () => {
  const root = repository({
    "a.test.ts": `import text from './fixture.txt?raw';\n`,
    "fixture.txt": "hallo",
  });
  assert.deepEqual(detect(root, [], ["a.test.ts"]).transfer.assets, ["fixture.txt"]);
});

test("ohne Testkonfiguration bleibt der Transfer leer", () => {
  const root = repository({ "package.json": pkg([]) });
  const { transfer, copies } = detect(root);
  assert.equal(transfer.environment, null);
  assert.deepEqual(transfer.setupFiles, []);
  assert.deepEqual(transfer.globals, {});
  assert.equal(transfer.jestDom, false);
  assert.equal(transfer.eventViewShim, false);
  assert.deepEqual(transfer.testingLibraryConfig, {});
  assert.equal(copies.length, 0);
});

test("writeTestSetupCopies ersetzt test_setup/ vollständig", () => {
  const root = repository({ "src.txt": "neu", "bundle/test_setup/files/alt.ts": "alt" });
  writeTestSetupCopies(path.join(root, "bundle"), [
    { from: path.join(root, "src.txt"), to: "test_setup/assets/x.txt" },
  ]);
  assert.equal(fs.existsSync(path.join(root, "bundle/test_setup/files/alt.ts")), false);
  assert.equal(fs.readFileSync(path.join(root, "bundle/test_setup/assets/x.txt"), "utf8"), "neu");
});

test("isFrameworkSpecificPackage", () => {
  for (const name of [
    "react",
    "vue",
    "@vue/test-utils",
    "@testing-library/react",
    "enzyme-adapter-react-16",
    "@nuxt/test-utils",
    "jest-styled-components",
  ])
    assert.equal(isFrameworkSpecificPackage(name), true, name);
  for (const name of [
    "whatwg-fetch",
    "msw",
    "jest-canvas-mock",
    "resize-observer-polyfill",
    "@googlemaps/jest-mocks",
  ])
    assert.equal(isFrameworkSpecificPackage(name), false, name);
});

test("Vitest-projects: Projektkonfiguration der Testdateien geht der Wurzel vor, Web-Worker-Setup bleibt", () => {
  PINS["@vitest/web-worker"] = "3.2.4";
  const root = repository({
    "package.json": pkg(["@vitest/web-worker"]),
    "vitest.config.ts": `export default defineConfig({ test: { environment: 'jsdom', projects: ['tests/*'] } })\n`,
    "tests/browser/vitest.config.ts": `export default mergeConfig(base, defineProject({ test: { environment: 'happy-dom', setupFiles: ['@vitest/web-worker'] } }))\n`,
    "tests/node/vitest.config.ts": `export default defineProject({ test: { environment: 'node', setupFiles: ['./node-setup.ts'] } })\n`,
    "tests/node/node-setup.ts": `globalThis.x = 1\n`,
    "tests/browser/a.test.ts": `test('a', () => {})\n`,
  });
  const { transfer } = detect(root, [], ["tests/browser/a.test.ts"]);
  assert.equal(transfer.environment, "happy-dom");
  assert.deepEqual(transfer.sideEffectImports, ["@vitest/web-worker"]);
  assert.equal(transfer.packages["@vitest/web-worker"], "3.2.4");
  assert.deepEqual(transfer.setupFiles, []);
  delete PINS["@vitest/web-worker"];
});

test("detectTestUrl: explizite Konfiguration vor Jest-Standard, Vitest ohne Angabe", () => {
  const jestPkg = { rel: "package.json", text: JSON.stringify({ transform: {} }) };
  assert.deepEqual(detectTestUrl([jestPkg], detectTestRunner([jestPkg], [])), {
    value: JEST_DEFAULT_TEST_URL,
    file: "jest",
    quelle: "jest-standard",
  });
  const explizit = {
    rel: "jest.config.js",
    text: "module.exports = { testEnvironmentOptions: { url: 'http://example.test/app' } }",
  };
  assert.deepEqual(detectTestUrl([explizit], "jest"), {
    value: "http://example.test/app",
    file: "jest.config.js",
    quelle: "konfiguration",
  });
  assert.equal(detectTestUrl([jestPkg], "vitest"), null);
  const vite = { rel: "vite.config.ts", text: "export default { test: { environment: 'jsdom' } }" };
  assert.equal(detectTestRunner([vite], []), "vitest");
  assert.equal(detectTestRunner([vite, jestPkg], ["jest --coverage"]), "jest");
  assert.equal(detectTestRunner([], ["react-scripts test"]), "jest");
  assert.equal(detectTestRunner([], []), null);
});

test("ambientModules: Kurzdeklarationen der Quell-.d.ts nur für von der Closure importierte Module", () => {
  const root = repository({
    "package.json": JSON.stringify({ devDependencies: { jest: "29.0.0" } }),
    "src/vite-env.d.ts":
      'declare module "katex/dist/contrib/mhchem.mjs";\ndeclare module "unbenutzt";\ndeclare module "*.svg";\ndeclare module "mit-rumpf" { export const x: number; }\n',
    "node_modules/x/index.d.ts": 'declare module "katex/dist/contrib/mhchem.mjs";\n',
    "src/Preview.tsx":
      'import a from "./a";\nexport const load = () => Promise.all([import("katex/dist/contrib/mhchem.mjs"), import("mit-rumpf")]);\n',
    "src/Preview.test.tsx": 'import "unbenutzt";\n',
  });
  const { transfer } = detect(
    root,
    ["src/Preview.tsx", "src/Preview.test.tsx"],
    ["src/Preview.test.tsx"],
  );
  assert.deepEqual(transfer.ambientModules, [
    { spec: "katex/dist/contrib/mhchem.mjs", file: "src/vite-env.d.ts" },
  ]);
  assert.ok(transfer.sources.includes("src/vite-env.d.ts"));
  assert.deepEqual(
    [...referencedBareSpecifiers(['import x from "a"; const y = require("b/c"); import "./rel";'])],
    ["a", "b/c"],
  );
});

test("Umgebung aus dem Testskript: vitest --dom ist happy-dom und geht der Konfiguration vor", () => {
  const dom = repository({
    "package.json": JSON.stringify({ scripts: { test: "vitest --dom --run" } }),
    "vite.config.ts": "export default { build: {} }",
  });
  const viaDom = detect(dom).transfer;
  assert.equal(viaDom.environment, "happy-dom");
  assert.deepEqual(viaDom.environmentSource, { value: "happy-dom", file: "package.json" });
  const env = repository({
    "package.json": JSON.stringify({ scripts: { "test:unit": "vitest --environment=jsdom" } }),
    "vite.config.ts": "export default { test: { environment: 'node' } }",
  });
  assert.equal(detect(env).transfer.environment, "jsdom");
  const nurKonfig = repository({
    "package.json": JSON.stringify({ scripts: { test: "vitest" } }),
    "vite.config.ts": "export default { test: { environment: 'happy-dom' } }",
  });
  assert.deepEqual(detect(nurKonfig).transfer.environmentSource, {
    value: "happy-dom",
    file: "vite.config.ts",
  });
});

test("scriptEnvironment liest die per Kommandozeile gesetzte Umgebung je Runner", () => {
  assert.equal(scriptEnvironment("vitest --dom --dangerouslyIgnoreUnhandledErrors"), "happy-dom");
  assert.equal(scriptEnvironment("vitest run --environment jsdom"), "jsdom");
  assert.equal(scriptEnvironment("vitest --environment=happy-dom"), "happy-dom");
  assert.equal(scriptEnvironment("jest --env=jsdom"), "jsdom");
  assert.equal(scriptEnvironment("react-scripts test --env=jsdom"), "jsdom");
  assert.equal(scriptEnvironment("jest --testEnvironment 'node'"), "node");
  assert.equal(scriptEnvironment("vitest run"), null);
  assert.equal(scriptEnvironment("jest --env=unbekannt"), null);
  assert.equal(scriptEnvironment("vitest run && playwright test --dom"), null);
  assert.equal(scriptEnvironment("jest && cypress run --env=jsdom"), null);
  assert.equal(scriptEnvironment("vitest --dom", "jest"), null);
  assert.equal(scriptEnvironment("jest --env=jsdom", "vitest"), null);
  assert.equal(scriptEnvironment("jest --env=jsdom && vitest --dom", "vitest"), "happy-dom");
});
