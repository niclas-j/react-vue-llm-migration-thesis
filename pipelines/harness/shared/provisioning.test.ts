import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import type { BundleContext } from "./bundle.js";
import { Logger } from "./io.js";
import {
  bereitstellungsMuster,
  moduleReferences,
  parsePnpmLock,
  parseYarnLock,
  provisioningPlan,
  provisionScaffold,
  readSourceManifest,
} from "./provisioning.js";
import { writeAmbientDts } from "./scaffold.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const still = Object.assign(new Logger(), { log: () => undefined });

function bundle(options: {
  files: Record<string, string>;
  deps?: Record<string, string>;
  lock?: Record<string, string>;
  thirdparty?: { name: string; version: string; frameworkCoupled: boolean }[];
  sourceFw?: string;
  targetFw?: string;
  coupled?: string[];
  tests?: string[];
}): BundleContext {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provisioning-"));
  roots.push(root);
  const scaffold = path.join(root, "target_scaffold");
  for (const [rel, content] of Object.entries(options.files))
    write(path.join(scaffold, rel), content);
  write(
    path.join(scaffold, "package.json"),
    JSON.stringify({ dependencies: options.deps ?? { vue: "^3.5.0" } }),
  );
  write(
    path.join(scaffold, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: Object.fromEntries(
        Object.entries(options.lock ?? {}).map(([name, version]) => [
          `node_modules/${name}`,
          { version },
        ]),
      ),
    }),
  );
  write(path.join(root, "thirdparty.json"), JSON.stringify({ deps: options.thirdparty ?? [] }));
  const meta = { sourceFramework: options.sourceFw ?? "react", targetFramework: "vue" };
  write(path.join(root, "meta.json"), JSON.stringify(meta));
  const tests = options.tests ?? Object.keys(options.files).filter((rel) => /\.test\./.test(rel));
  return {
    bundleDir: root,
    scaffold,
    meta,
    aliases: [{ prefix: "@/", target: "src" }],
    sourceFw: options.sourceFw ?? "react",
    targetFw: options.targetFw ?? "vue",
    coupledFiles: (options.coupled ?? []).map((rel) => ({ rel, content: "" })),
    srcToTarget: (rel: string) => rel,
    targetTestRel: (rel: string) => rel,
    isTestRel: (rel: string) => /\.test\./.test(rel),
    specBundle: tests.map((rel) => ({ rel, content: "" })),
    helperBundle: [],
    testsBundle: [],
    closureBundle: [],
    agnosticFiles: [],
    allTargetRels: new Set<string>(),
    entryRel: "src/x.ts",
  } as unknown as BundleContext;
}

test("moduleReferences liest nur echte Modulbezüge aus dem Syntaxbaum", () => {
  const code = [
    "import type { T } from 'nur-typ';",
    "import a from 'paket-a';",
    "import './style.less';",
    "// import x from 'kommentar';",
    "const s = \"from 'string'\";",
    "vi.mock('gemockt', () => ({}));",
    "const l = () => import('dynamisch');",
    "export { b } from 'reexport';",
    "",
  ].join("\n");
  assert.deepEqual(moduleReferences(code, "a.test.ts"), [
    { spec: "paket-a", mocked: false },
    { spec: "./style.less", mocked: false },
    { spec: "gemockt", mocked: true },
    { spec: "dynamisch", mocked: false },
    { spec: "reexport", mocked: false },
  ]);
  const sfc =
    "<template><div/></template>\n<script setup lang=\"ts\">\nimport x from 'aus-sfc'\n</script>\n";
  assert.deepEqual(moduleReferences(sfc, "A.vue"), [{ spec: "aus-sfc", mocked: false }]);
});

test("Plan: Version aus thirdparty, Quell-Lockfile oder Tabelle, sonst Stub", () => {
  const ctx = bundle({
    files: {
      "src/fonts.ts": "import '@fontsource/lora/latin-400.css';\nimport 'dayjs';\n",
      "src/a.test.ts":
        "import { open } from '@tauri-apps/plugin-dialog';\nvi.mock('react-i18next', () => ({}));\nvi.mock('react', () => ({}));\n",
      "src/theme.ts":
        "import './x.less';\nimport { h } from '@/helper';\nimport { y } from 'hooks';\n",
      "src/hooks/index.ts": "export const y = 1;\n",
      "src/Coupled.vue": "<script>import z from 'nur-loesung'</script>",
      "src/vorhanden.ts": "import v from 'transitiv';\nimport w from 'vue';\n",
    },
    lock: { transitiv: "1.0.0" },
    thirdparty: [{ name: "dayjs", version: "^1.11.0", frameworkCoupled: false }],
    coupled: ["src/Coupled.vue"],
  });
  const manifest = {
    locked: { "@fontsource/lora": "5.2.5", "@tauri-apps/plugin-dialog": "2.4.0" },
    lockedFrom: {
      "@fontsource/lora": "yarn.lock",
      "@tauri-apps/plugin-dialog": "pnpm-lock.yaml",
    } as const,
    ranges: {},
  };
  const plan = provisioningPlan(ctx, manifest);
  assert.deepEqual(
    plan.install.map((entry) => [entry.name, entry.range, entry.source, entry.field]),
    [
      ["@fontsource/lora", "5.2.5", "quell-lockfile", "dependencies"],
      ["@tauri-apps/plugin-dialog", "2.4.0", "quell-lockfile", "devDependencies"],
      ["dayjs", "^1.11.0", "thirdparty", "dependencies"],
      ["less", "^4.2.0", "fallback", "dependencies"],
    ],
  );
  assert.deepEqual(
    plan.stubs.map((stub) => [stub.name, stub.reason]),
    [
      ["react", "framework-gekoppelt"],
      ["react-i18next", "framework-gekoppelt"],
    ],
  );
  const ohneCheckout = provisioningPlan(ctx);
  assert.deepEqual(
    ohneCheckout.stubs.map((stub) => [stub.name, stub.reason]),
    [
      ["@fontsource/lora", "ohne Versionsquelle"],
      ["@tauri-apps/plugin-dialog", "ohne Versionsquelle"],
      ["react", "framework-gekoppelt"],
      ["react-i18next", "framework-gekoppelt"],
    ],
  );
});

test("Peer lodash-es zu lodash-unified und reine vi.mock-Bezüge als Stub", () => {
  const ctx = bundle({
    files: {
      "src/u.ts": "import { isNil } from 'lodash-unified';\n",
      "src/b.test.ts": "vi.mock('@tauri-apps/api', () => ({}));\n",
    },
    deps: { vue: "^3.5.0", "lodash-unified": "^1.0.3" },
    thirdparty: [{ name: "@tauri-apps/api", version: "2.0.0", frameworkCoupled: false }],
  });
  const plan = provisioningPlan(ctx);
  assert.deepEqual(
    plan.install.map((entry) => [entry.name, entry.source]),
    [["lodash-es", "fallback"]],
  );
  assert.deepEqual(
    plan.stubs.map((stub) => [stub.name, stub.reason]),
    [["@tauri-apps/api", "nur per vi.mock ersetzt"]],
  );
});

test("Lint vor und nach der Bereitstellung; Stubs landen in meta, Konfiguration und Typen", () => {
  const ctx = bundle({
    files: {
      "src/a.test.ts":
        "import { mount } from '@vue/test-utils';\nvi.mock('vue-i18n', () => ({}));\n",
      "src/s.ts": "import './x.less';\n",
      "vite.config.ts": "export default {}\n",
    },
    deps: { vue: "^3.5.0", "@vue/test-utils": "^2.4.6" },
  });
  assert.deepEqual(
    bereitstellungsMuster(ctx).map((hit) => [hit.signature, hit.paket]),
    [
      ["mock-paket-fehlt", "vue-i18n"],
      ["praeprozessor-fehlt", "less"],
    ],
  );
  const record = provisionScaffold(ctx, still);
  assert.deepEqual(
    record.installed.map((entry) => entry.name),
    ["less"],
  );
  assert.deepEqual(ctx.meta.scaffoldRepair, { packageStubs: ["vue-i18n"] });
  const meta = JSON.parse(fs.readFileSync(path.join(ctx.bundleDir, "meta.json"), "utf8"));
  assert.deepEqual(meta.scaffoldRepair.packageStubs, ["vue-i18n"]);
  const pkg = JSON.parse(fs.readFileSync(path.join(ctx.scaffold, "package.json"), "utf8"));
  assert.equal(pkg.dependencies.less, "^4.2.0");
  assert.deepEqual(bereitstellungsMuster(ctx), []);
  const dts = fs.readFileSync(path.join(ctx.scaffold, "src/styles.d.ts"), "utf8");
  assert.match(dts, /declare module "vue-i18n";\ndeclare module "vue-i18n\/\*";/);
  const config = fs.readFileSync(path.join(ctx.scaffold, "vite.config.ts"), "utf8");
  assert.match(config, /"vue-i18n","vue-i18n\/\*"/);
  assert.deepEqual(provisioningPlan(ctx), { install: [], stubs: [] });
});

test("Ohne packageStubs bleibt die Typdeklaration byte-gleich", () => {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "ambient-"));
  roots.push(scaffold);
  writeAmbientDts({ scaffold, meta: {} } as unknown as BundleContext);
  const ohne = fs.readFileSync(path.join(scaffold, "src/styles.d.ts"), "utf8");
  writeAmbientDts({ scaffold, meta: { scaffoldRepair: { packageStubs: [] } } } as any);
  assert.equal(fs.readFileSync(path.join(scaffold, "src/styles.d.ts"), "utf8"), ohne);
  assert.throws(
    () =>
      writeAmbientDts({ scaffold, meta: { scaffoldRepair: { packageStubs: ["../x"] } } } as any),
    /packageStubs/,
  );
});

test("readSourceManifest bevorzugt das Lockfile der Paketwurzel vor der Repo-Wurzel", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quellrepo-"));
  roots.push(repo);
  write(
    path.join(repo, "package-lock.json"),
    JSON.stringify({
      packages: {
        "node_modules/less": { version: "4.1.0" },
        "packages/app/node_modules/less": { version: "4.2.1" },
        "node_modules/x/node_modules/less": { version: "3.0.0" },
      },
    }),
  );
  write(
    path.join(repo, "packages/app/package.json"),
    JSON.stringify({ devDependencies: { sass: "^1.80.0" } }),
  );
  write(path.join(repo, "package.json"), JSON.stringify({ devDependencies: { sass: "^1.0.0" } }));
  const manifest = readSourceManifest(repo, "packages/app");
  assert.equal(manifest.locked.less, "4.2.1");
  assert.equal(manifest.ranges.sass, "^1.80.0");
});

test("vi.importActual, requireActual und importOriginal zählen als echter Import", () => {
  const ctx = bundle({
    files: {
      "src/a.test.ts":
        "vi.mock('paket-a', async (importOriginal) => ({ ...(await importOriginal()), x: 1 }));\n" +
        "const b = await vi.importActual('paket-b');\n" +
        "const c = jest.requireActual('paket-c');\n" +
        "vi.mock('paket-d', () => ({}));\n",
    },
    thirdparty: [
      { name: "paket-a", version: "1.0.0", frameworkCoupled: false },
      { name: "paket-b", version: "2.0.0", frameworkCoupled: false },
      { name: "paket-c", version: "3.0.0", frameworkCoupled: false },
      { name: "paket-d", version: "4.0.0", frameworkCoupled: false },
    ],
  });
  const plan = provisioningPlan(ctx);
  assert.deepEqual(
    plan.install.map((entry) => entry.name),
    ["paket-a", "paket-b", "paket-c"],
  );
  assert.deepEqual(
    plan.stubs.map((stub) => [stub.name, stub.reason]),
    [["paket-d", "nur per vi.mock ersetzt"]],
  );
});

test("Lockfile-Version hat Vorrang vor thirdparty.json und wird mit Herkunft vermerkt", () => {
  const ctx = bundle({
    files: { "src/s.ts": "import dayjs from 'dayjs';\n" },
    thirdparty: [{ name: "dayjs", version: "^1.11.0", frameworkCoupled: false }],
  });
  const plan = provisioningPlan(ctx, {
    locked: { dayjs: "1.11.13" },
    lockedFrom: { dayjs: "yarn.lock" },
    ranges: {},
  });
  assert.deepEqual(
    plan.install.map((entry) => [entry.name, entry.range, entry.source, entry.lockfile]),
    [["dayjs", "1.11.13", "quell-lockfile", "yarn.lock"]],
  );
});

test("yarn.lock v1 und Berry: Version zum Manifest-Range, sonst nur eindeutig", () => {
  const v1 = [
    "# yarn lockfile v1",
    "",
    '"@scope/x@^1.0.0", "@scope/x@^1.2.0":',
    '  version "1.4.2"',
    '  resolved "https://example/x"',
    "",
    "less@^3.0.0:",
    '  version "3.13.1"',
    "",
    "less@^4.1.0:",
    '  version "4.2.0"',
    "",
    "nur-eins@~2.0.0:",
    '  version "2.0.5"',
    "",
  ].join("\n");
  assert.deepEqual(parseYarnLock(v1, { less: "^4.1.0" }), {
    "@scope/x": "1.4.2",
    less: "4.2.0",
    "nur-eins": "2.0.5",
  });
  assert.deepEqual(parseYarnLock(v1, {}), { "@scope/x": "1.4.2", "nur-eins": "2.0.5" });
  const berry = [
    "__metadata:",
    "  version: 8",
    "",
    '"sass@npm:^1.80.0":',
    "  version: 1.83.4",
    '  resolution: "sass@npm:1.83.4"',
    "",
  ].join("\n");
  assert.deepEqual(parseYarnLock(berry, { sass: "^1.80.0" }), { sass: "1.83.4" });
});

test("pnpm-lock.yaml v5 bis v9: direkte Abhängigkeiten des Importers ohne Peer-Suffix", () => {
  const v9 = [
    "lockfileVersion: '9.0'",
    "importers:",
    "  .:",
    "    devDependencies:",
    "      less:",
    "        specifier: ^4.1.0",
    "        version: 4.2.0",
    "  packages/app:",
    "    dependencies:",
    "      '@vueuse/core':",
    "        specifier: ^10.0.0",
    "        version: 10.11.1(vue@3.5.13(typescript@5.6.3))",
    "      intern:",
    "        specifier: workspace:*",
    "        version: link:../intern",
    "packages:",
    "  less@4.2.0:",
    "    resolution: {integrity: sha512-x}",
  ].join("\n");
  assert.deepEqual(parsePnpmLock(v9, "."), { less: "4.2.0" });
  assert.deepEqual(parsePnpmLock(v9, "packages/app"), { "@vueuse/core": "10.11.1" });
  const v5 = [
    "lockfileVersion: 5.4",
    "specifiers:",
    "  sass: ^1.50.0",
    "dependencies:",
    "  sass: 1.54.9",
    "  vue-demi: 0.13.11_vue@3.2.40",
    "packages:",
    "  /sass/1.54.9:",
    "    dev: false",
  ].join("\n");
  assert.deepEqual(parsePnpmLock(v5, "."), { sass: "1.54.9", "vue-demi": "0.13.11" });
});

test("readSourceManifest wertet yarn.lock und pnpm-lock.yaml mit Herkunft aus", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quellrepo-"));
  roots.push(repo);
  write(path.join(repo, "package.json"), JSON.stringify({ devDependencies: { less: "^4.1.0" } }));
  write(path.join(repo, "yarn.lock"), 'less@^4.1.0:\n  version "4.2.0"\n');
  write(
    path.join(repo, "packages/app/pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      sass:\n        specifier: ^1.0.0\n        version: 1.83.4\n",
  );
  const manifest = readSourceManifest(repo, "packages/app");
  assert.equal(manifest.locked.less, "4.2.0");
  assert.equal(manifest.lockedFrom.less, "yarn.lock");
  assert.equal(manifest.locked.sass, "1.83.4");
  assert.equal(manifest.lockedFrom.sass, "pnpm-lock.yaml");
});

test("yarn.lock Berry mit mehreren Deskriptoren je Eintrag, Scoped-Paketen und Mehrfachversionen", () => {
  const berry = [
    "__metadata:",
    "  version: 6",
    "",
    '"@babel/core@npm:^7.0.0, @babel/core@npm:^7.12.3":',
    "  version: 7.22.0",
    '  resolution: "@babel/core@npm:7.22.0"',
    "",
    '"@babel/core@npm:^6.0.0":',
    "  version: 6.26.3",
    "",
    '"lodash@npm:^4.17.0, lodash@npm:^4.17.21":',
    "  version: 4.17.21",
    "",
  ].join("\n");
  assert.deepEqual(parseYarnLock(berry, { "@babel/core": "^7.12.3", lodash: "^4.17.21" }), {
    "@babel/core": "7.22.0",
    lodash: "4.17.21",
  });
  assert.deepEqual(parseYarnLock(berry, { "@babel/core": "^6.0.0" }), {
    "@babel/core": "6.26.3",
    lodash: "4.17.21",
  });
  assert.deepEqual(parseYarnLock(berry, {}), { lodash: "4.17.21" });
  const v1 = [
    '"@babel/core@^7.0.0", "@babel/core@^7.12.3":',
    '  version "7.22.0"',
    "",
    '"@babel/core@^6.0.0":',
    '  version "6.26.3"',
    "",
  ].join("\n");
  assert.deepEqual(parseYarnLock(v1, { "@babel/core": "^7.12.3" }), { "@babel/core": "7.22.0" });
});

test("pnpm-lock.yaml v6 ohne Workspace", () => {
  const v6 = [
    "lockfileVersion: '6.0'",
    "",
    "dependencies:",
    "  vue:",
    "    specifier: ^3.3.0",
    "    version: 3.3.4",
    "",
    "devDependencies:",
    "  '@vue/test-utils':",
    "    specifier: ^2.4.0",
    "    version: 2.4.1(vue@3.3.4)",
    "",
    "packages:",
    "  /vue@3.3.4:",
    "    resolution: {integrity: sha512-x}",
  ].join("\n");
  assert.deepEqual(parsePnpmLock(v6, "."), { vue: "3.3.4", "@vue/test-utils": "2.4.1" });
  assert.deepEqual(parsePnpmLock(v6, "packages/ui"), {});
});
