import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import type { BundleContext } from "./bundle.js";
import { ensureFakeIndexedDb } from "./deps.js";
import { Logger } from "./io.js";
import { writeProjectConfig } from "./scaffold.js";
import {
  ENV_SETUP_REL,
  JEST_DOM_SETUP_REL,
  addSetupFiles,
  applyWorkspaceRepairs,
  configAliasPrefixes,
  detectWorkspaceRepairs,
  envSetupContent,
  mockedMissingPackages,
} from "./workspace-repairs.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-repairs-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

function ctxFor(files: Record<string, string>, targetFw: "react" | "vue" = "react"): BundleContext {
  const root = tree({
    "target_scaffold/package.json": JSON.stringify({ devDependencies: { vitest: "^2.1.8" } }),
    ...files,
  });
  return {
    bundleDir: root,
    scaffold: path.join(root, "target_scaffold"),
    targetFw,
    aliases: [],
    meta: {},
    closureBundle: [],
    testsBundle: [],
    helperBundle: [],
  } as unknown as BundleContext;
}

function viteConfig(ctx: BundleContext): string {
  writeProjectConfig(ctx);
  return fs.readFileSync(path.join(ctx.scaffold, "vite.config.ts"), "utf8");
}

const file = (rel: string, content: string) => ({ rel, content });

test("Env-Shims: CSS.escape und fremdes AbortSignal an Request lösen je einen Shim aus", () => {
  const repairs = detectWorkspaceRepairs({
    files: [
      file("src/app.test.tsx", "const s = `#${CSS.escape(name)} button`;\n"),
      file("src/router.tsx", "import { createBrowserRouter } from 'react-router-dom';\n"),
    ],
    deps: {},
    environment: "jsdom",
  });
  assert.deepEqual(repairs.envShims, ["css-escape", "abort-signal-realm"]);
  assert.equal(repairs.preferModuleEntry, false);
  assert.deepEqual(
    detectWorkspaceRepairs({
      files: [file("src/a.test.ts", "CSS.escape('x'); new Request('/x');\n")],
      deps: {},
      environment: "node",
    }).envShims,
    [],
  );
});

test("fake-indexeddb nur bei installiertem Paket und ohne eigenes Fake", () => {
  const helper = file("tests/helpers.vue", "storage: getRxStorageDexie()\n");
  const detect = (deps: Record<string, string>, extra: { rel: string; content: string }[] = []) =>
    detectWorkspaceRepairs({ files: [helper, ...extra], deps, environment: "jsdom" }).envShims;
  assert.deepEqual(detect({}), []);
  assert.deepEqual(detect({ "fake-indexeddb": "^6.0.0" }), ["fake-indexeddb"]);
  assert.deepEqual(
    detect({ "fake-indexeddb": "^6.0.0" }, [
      file("tests/setup.ts", "import 'fake-indexeddb/auto';"),
    ]),
    [],
  );
});

test("gemockte, im Scaffold fehlende Pakete verlangen den ESM-Einstieg", () => {
  const test = file(
    "tests/rtl.test.ts",
    "vi.mock('react', () => ({}));\nvi.mock(\"draft-js\", () => ({}));\n" +
      "vi.mock('../src/x');\nvi.mock('@app/store');\nvi.mock('node:fs');\nvi.mock('src/y');\n",
  );
  assert.deepEqual(mockedMissingPackages([test], { "draft-js": "^0.11.7" }, ["@app/"]), ["react"]);
  const detect = (deps: Record<string, string>) =>
    detectWorkspaceRepairs({ files: [test], deps, environment: "jsdom", aliasPrefixes: ["@app/"] });
  assert.equal(detect({ "draft-js": "^0.11.7" }).preferModuleEntry, true);
  assert.equal(detect({ "draft-js": "^0.11.7", react: "^18" }).preferModuleEntry, false);
  // Nur Testdateien zählen: vi.mock in Quellcode ist kein Testvertrag.
  assert.equal(
    detectWorkspaceRepairs({
      files: [file("src/mock.ts", "vi.mock('react');")],
      deps: {},
      environment: "jsdom",
    }).preferModuleEntry,
    false,
  );
});

test("Env-Setup ist typfrei und importiert nur, was die Shims brauchen", () => {
  const css = envSetupContent(["css-escape"]);
  assert.match(css, /^\/\/ @ts-nocheck\n/);
  assert.equal(css.includes("import "), false);
  assert.match(css, /CSS\.escape/);
  const all = envSetupContent(["fake-indexeddb", "abort-signal-realm"]);
  assert.match(all, /import 'fake-indexeddb\/auto';/);
  assert.match(all, /import \{ transferableAbortController \} from 'node:util';/);
});

test("writeProjectConfig: ohne Anlass byte-identisch, mit Anlass Env-Setup und ESM-Einstieg", () => {
  const plain = ctxFor({ "target_scaffold/src/a.test.ts": "expect(1).toBe(1);\n" });
  const before = viteConfig(plain);
  assert.equal(before.includes("setupFiles"), false);
  assert.equal(before.includes("mainFields"), false);
  assert.equal(fs.existsSync(path.join(plain.scaffold, ENV_SETUP_REL)), false);

  const ctx = ctxFor(
    {
      "target_scaffold/src/a.test.ts":
        "vi.mock('react', () => ({}));\nconst s = CSS.escape('a:b');\n",
    },
    "vue",
  );
  const config = viteConfig(ctx);
  assert.match(config, /setupFiles: \["\.\/src\/__harness__\/env-setup\.ts"\]/);
  assert.match(config, / {2}resolve: \{\n {4}mainFields: \["module","jsnext:main","jsnext"\],\n/);
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, ENV_SETUP_REL), "utf8"),
    envSetupContent(["css-escape"]),
  );
  // Ohne Anlass entfernt ein erneuter Aufruf die veraltete Setup-Datei.
  fs.writeFileSync(path.join(ctx.scaffold, "src/a.test.ts"), "expect(1).toBe(1);\n");
  assert.equal(viteConfig(ctx).includes("env-setup"), false);
  assert.equal(fs.existsSync(path.join(ctx.scaffold, ENV_SETUP_REL)), false);
});

test("applyWorkspaceRepairs trägt dieselben Reparaturen in eine fertige Konfiguration nach", () => {
  const ctx = ctxFor(
    {
      "target_scaffold/package.json": JSON.stringify({
        dependencies: { vue: "^3.5.13" },
        devDependencies: { "@testing-library/jest-dom": "^6.6.3" },
      }),
      "target_scaffold/src/app.test.ts":
        "vi.mock('react', () => ({}));\nexpect(el).toHaveClass('a');\nCSS.escape('x');\n",
    },
    "vue",
  );
  const generated = viteConfig(ctx);
  const workspace = tree({
    "package.json": fs.readFileSync(path.join(ctx.scaffold, "package.json"), "utf8"),
    "src/app.test.ts": fs.readFileSync(path.join(ctx.scaffold, "src/app.test.ts"), "utf8"),
  });
  // Stand eines älteren Harness: Konfiguration ohne Reparaturen.
  const legacy = generated
    .replace(/setupFiles: \[[^\]]*\], /, "")
    .replace(/ {4}mainFields: [^\n]*\n/, "");
  fs.writeFileSync(path.join(workspace, "vite.config.ts"), legacy);
  const applied = applyWorkspaceRepairs(workspace, { testFiles: ["src/app.test.ts"] });
  assert.deepEqual(applied, ["css-escape", "jest-dom", "module-first"]);
  const patched = fs.readFileSync(path.join(workspace, "vite.config.ts"), "utf8");
  assert.match(
    patched,
    /setupFiles: \["\.\/src\/__harness__\/env-setup\.ts","\.\/src\/__harness__\/jest-dom-setup\.ts"\]/,
  );
  assert.match(patched, /mainFields: \["module","jsnext:main","jsnext"\]/);
  assert.equal(
    fs.readFileSync(path.join(workspace, JEST_DOM_SETUP_REL), "utf8"),
    "import '@testing-library/jest-dom/vitest';\n",
  );
  assert.deepEqual(applyWorkspaceRepairs(workspace, { testFiles: ["src/app.test.ts"] }), [
    "css-escape",
  ]);
  assert.equal(fs.readFileSync(path.join(workspace, "vite.config.ts"), "utf8"), patched);
});

test("addSetupFiles ordnet nach dem Harness-Setup ein und lässt Vorhandenes stehen", () => {
  const config =
    "  test: { environment: 'jsdom', globals: true, setupFiles: " +
    '["./src/__harness__/harness-setup.ts","./src/__harness__/setup-imports.ts"], exclude: [] },\n';
  assert.match(
    addSetupFiles(config, [ENV_SETUP_REL]),
    /setupFiles: \["\.\/src\/__harness__\/harness-setup\.ts","\.\/src\/__harness__\/env-setup\.ts","\.\/src\/__harness__\/setup-imports\.ts"\]/,
  );
  const twice = addSetupFiles(addSetupFiles(config, [ENV_SETUP_REL]), [ENV_SETUP_REL]);
  assert.equal(twice, addSetupFiles(config, [ENV_SETUP_REL]));
});

test("configAliasPrefixes liest die Alias-Präfixe der erzeugten Konfiguration", () => {
  const config =
    '      { find: new RegExp("^@onionl-ui/"), replacement: x },\n' +
    '      { find: new RegExp("^@(?=/|$)"), replacement: y },\n' +
    '      { find: new RegExp("^\\\\$lib"), replacement: z },\n';
  assert.deepEqual(configAliasPrefixes(config), ["@onionl-ui/", "@", "$lib"]);
});

test("ensureFakeIndexedDb ergänzt die devDependency bei IndexedDB-Nutzung im Bündel", () => {
  const ctx = ctxFor({ "thirdparty.json": JSON.stringify({ deps: [] }) });
  assert.equal(ensureFakeIndexedDb(ctx, new Logger()), false);
  Object.assign(ctx, {
    testsBundle: [{ rel: "tests/helpers.tsx", content: "getRxStorageDexie()" }],
  });
  assert.equal(ensureFakeIndexedDb(ctx, new Logger()), true);
  const pkg = JSON.parse(fs.readFileSync(path.join(ctx.scaffold, "package.json"), "utf8"));
  assert.equal(pkg.devDependencies["fake-indexeddb"], "^6.0.0");
});

test("Paketeinstieg: monaco-editor wird nur mit Abhängigkeit im Scaffold umgelenkt", () => {
  const mit = ctxFor({
    "target_scaffold/package.json": JSON.stringify({ dependencies: { "monaco-editor": "0.43.0" } }),
  });
  const config = viteConfig(mit);
  assert.match(
    config,
    /alias: \[\n {6}\{ find: \/\^monaco-editor\$\/, replacement: "monaco-editor\/esm\/vs\/editor\/editor\.api\.js" \},\n/,
  );
  assert.deepEqual(configAliasPrefixes(config), []);
  assert.equal(viteConfig(mit), config, "idempotent");
  const ohne = ctxFor({
    "target_scaffold/src/a.ts": "import { editor } from 'monaco-editor';\n",
  });
  assert.equal(viteConfig(ohne).includes("monaco-editor"), false);
  assert.deepEqual(
    detectWorkspaceRepairs({ files: [], deps: { "monaco-editor-vue3": "1" }, environment: "jsdom" })
      .packageEntryAliases,
    [],
  );
});

test("applyWorkspaceRepairs trägt den monaco-Einstieg einmal nach", () => {
  const ctx = ctxFor({
    "target_scaffold/package.json": JSON.stringify({ dependencies: { "monaco-editor": "0.43.0" } }),
  });
  const generated = viteConfig(ctx);
  const workspace = tree({
    "package.json": fs.readFileSync(path.join(ctx.scaffold, "package.json"), "utf8"),
  });
  fs.writeFileSync(
    path.join(workspace, "vite.config.ts"),
    generated.replace(/ {6}\{ find: \/\^monaco-editor\$\/[^\n]*\n/, ""),
  );
  assert.deepEqual(applyWorkspaceRepairs(workspace, { testFiles: [] }), ["entry:monaco-editor"]);
  assert.equal(fs.readFileSync(path.join(workspace, "vite.config.ts"), "utf8"), generated);
  assert.deepEqual(applyWorkspaceRepairs(workspace, { testFiles: [] }), []);
});
