import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadBundle } from "./bundle.js";
import {
  applyNoCheckFiles,
  applySourceReplacements,
  stubbedBindings,
  repairAgnosticTree,
  writeAgnostic,
  writeProjectConfig,
  writeStubTree,
} from "./scaffold.js";
import { Logger } from "./io.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const CLOSURE = {
  "src/entry.ts": 'import { ref } from "vue";\nexport const entry = () => ref(0);\n',
  "src/i18n.js": 'import { ref } from "vue";\nexport const t = (k) => ref(k);\n',
  "src/present.ts": "export const present = 1;\n",
  "src/theme-user.ts":
    "import './theme.css';\nimport { present } from '@/present';\nimport { helper } from '@/missing-helper';\nexport function x() {\n  return helper(present);\n}\n",
  "lib/rules/index.ts":
    "export * from './after';\nexport { min } from './min';\nexport type { R } from './types';\n",
  "lib/rules/min.ts": "export const min = 1;\n",
};

function makeBundle(closure: Record<string, string> = CLOSURE, meta: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scaffold-agnostic-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.mkdirSync(path.join(root, "target_scaffold"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      sourceFramework: "vue",
      targetFramework: "react",
      stufe: "S1",
      aliases: [{ prefix: "@/", target: "src" }],
      ...meta,
    }),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: "src/entry.ts", symbol: "entry" }),
  );
  for (const [rel, content] of Object.entries(closure)) {
    const abs = path.join(root, "closure", rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return loadBundle(root);
}

test("Barrel-Re-Exporte ohne Closure-Ziel werden entfernt", () => {
  const ctx = makeBundle();
  const result = writeAgnostic(ctx, new Logger());

  const barrel = fs.readFileSync(path.join(ctx.scaffold, "lib/rules/index.ts"), "utf8");
  assert.equal(barrel, "export { min } from './min';\n");
  assert.deepEqual(result.prunedReExports, [
    "lib/rules/index.ts -> ./after",
    "lib/rules/index.ts -> ./types",
  ]);
});

test("fehlende Style-Importe werden als leere Datei gestubbt", () => {
  const ctx = makeBundle();
  const result = writeAgnostic(ctx, new Logger());

  assert.deepEqual(result.stubbedStyles, ["src/theme.css"]);
  assert.equal(fs.readFileSync(path.join(ctx.scaffold, "src/theme.css"), "utf8"), "");
});

test("Wert-Importe ohne Ziel werden gemeldet, aufgelöste Aliase nicht", () => {
  const ctx = makeBundle();
  const result = writeAgnostic(ctx, new Logger());

  assert.deepEqual(result.missingImports, ["src/theme-user.ts -> @/missing-helper"]);
});

test("Neutral-Stubs einer .js-Quelle bekommen eine TypeScript-Endung", () => {
  const ctx = makeBundle();
  writeStubTree(ctx);

  assert.equal(ctx.srcToTarget("src/i18n.js"), "src/i18n.ts");
  assert.equal(fs.existsSync(path.join(ctx.scaffold, "src/i18n.js")), false);
  assert.match(fs.readFileSync(path.join(ctx.scaffold, "src/i18n.ts"), "utf8"), /export const t/);
  // Explizite .js-Importe müssen auf die TS-Zieldatei zeigen; Vite/tsc lösen extensionslos auf.
  assert.equal(
    ctx.rewriteImports("import { t } from './i18n.js';\n", "src/theme-user.ts"),
    "import { t } from './i18n';\n",
  );
});

test("Vitest-exclude lässt Quelltests unter cypress/ zu", () => {
  const ctx = makeBundle();
  writeProjectConfig(ctx);

  const vite = fs.readFileSync(path.join(ctx.scaffold, "vite.config.ts"), "utf8");
  assert.match(
    vite,
    /exclude: \['\*\*\/node_modules\/\*\*', '\*\*\/dist\/\*\*', '\*\*\/\.\{idea,git,cache,output,temp\}\/\*\*'\]/,
  );
  assert.equal(vite.includes("cypress"), false);
});

function read(ctx: { scaffold: string }, rel: string): string {
  return fs.readFileSync(path.join(ctx.scaffold, rel), "utf8");
}

test("Barrel-Import ohne Ziel fällt samt seinem Eintrag in der Exportliste", () => {
  const ctx = makeBundle({
    "src/entry.ts": "export const entry = 1;\n",
    "src/wizard/wizard.ts": "export default 1;\n",
    "src/wizard/index.ts":
      "import { default as useWizard } from './useWizard';\n" +
      "import { default as Wizard } from './wizard';\n" +
      "export { Wizard, useWizard };\n",
  });
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(
    read(ctx, "src/wizard/index.ts"),
    "import { default as Wizard } from './wizard';\nexport { Wizard };\n",
  );
  assert.deepEqual(result.missingImports, []);
  assert.deepEqual(result.prunedImports, ["src/wizard/index.ts -> ./useWizard"]);
});

test("exportierte Konstante und Default-Export eines fehlenden Imports fallen mit", () => {
  const ctx = makeBundle({
    "src/entry.ts": "export const entry = 1;\n",
    "src/shared/index.ts": "export const withInstall = (c: unknown) => c;\n",
    "src/form/form-item.ts": "export default 1;\n",
    "src/form/type.ts": "export type FormProps = { a: number };\n",
    "src/form/index.ts":
      "import _Form from './form';\n" +
      "import _FormItem from './form-item';\n" +
      "import { withInstall } from '../shared';\n" +
      "export * from './type';\n" +
      "export const Form = withInstall(_Form);\n" +
      "export const FormItem = withInstall(_FormItem);\n" +
      "export default Form;\n",
  });
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(
    read(ctx, "src/form/index.ts"),
    "import _FormItem from './form-item';\n" +
      "import { withInstall } from '../shared';\n" +
      "export * from './type';\n" +
      "export const FormItem = withInstall(_FormItem);\n",
  );
  assert.deepEqual(result.missingImports, []);
  assert.deepEqual(result.prunedImports, ["src/form/index.ts -> ./form"]);
});

test("echte Nutzung eines fehlenden Imports bleibt ein Closure-Defekt", () => {
  const source = "import x from './missing';\nexport function f() {\n  return x();\n}\n";
  const ctx = makeBundle({ "src/entry.ts": "export const entry = 1;\n", "src/uses.ts": source });
  const result = writeAgnostic(ctx, new Logger());

  assert.deepEqual(result.missingImports, ["src/uses.ts -> ./missing"]);
  assert.deepEqual(result.prunedImports, []);
  assert.equal(read(ctx, "src/uses.ts"), source);
});

test("aus einer mehrzeiligen Exportliste fällt nur der Eintrag ohne Ziel", () => {
  const ctx = makeBundle({
    "src/entry.ts": "export const entry = 1;\n",
    "src/lang/translations/en.ts": "export default {};\n",
    "src/lang/index.ts":
      "import af from './translations/af'\n" +
      "import en from './translations/en'\n" +
      "export {\n  af,\n  en,\n}\n",
  });
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(
    read(ctx, "src/lang/index.ts"),
    "import en from './translations/en'\nexport {\n  en,\n}\n",
  );
  assert.deepEqual(result.missingImports, []);
  assert.deepEqual(result.prunedImports, ["src/lang/index.ts -> ./translations/af"]);
});

test("Seiteneffekt-Import auf ein fehlendes Nicht-Style-Ziel wird entfernt", () => {
  const ctx = makeBundle({
    "src/entry.ts": "export const entry = 1;\n",
    "src/side.ts": "import './polyfill';\nexport const s = 1;\n",
  });
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(read(ctx, "src/side.ts"), "export const s = 1;\n");
  assert.deepEqual(result.prunedImports, ["src/side.ts -> ./polyfill"]);
  assert.deepEqual(result.stubbedStyles, []);
});

test("die Reparatur beschneidet ein unbeschnittenes Seal-Barrel und legt Leermodule an", () => {
  const ctx = makeBundle();
  fs.mkdirSync(path.join(ctx.scaffold, "lib/rules"), { recursive: true });
  fs.writeFileSync(path.join(ctx.scaffold, "lib/rules/index.ts"), CLOSURE["lib/rules/index.ts"]);
  const result = repairAgnosticTree(ctx, new Logger());

  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "lib/rules/index.ts"), "utf8"),
    "export { min } from './min';\n",
  );
  assert.deepEqual(result.shimmedModules, ["src/missing-helper.ts"]);
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/missing-helper.ts"), "utf8"),
    "export const helper: any = undefined;\nexport type helper = any;\n",
  );
});

test("Importe relativ zu einem baseUrl-Verzeichnis unter src werden zum Alias", () => {
  const ctx = makeBundle({
    "src/entry.ts":
      'import { ref } from "vue";\nimport { E } from "types/errors";\nexport const entry = () => ref(E);\n',
    "src/types/errors.ts": "export const E = 1;\n",
  });

  assert.deepEqual(
    ctx.aliases.find((alias) => alias.prefix === "types/"),
    { prefix: "types/", target: "src/types" },
  );
  assert.equal(ctx.resolveTargetRel("types/errors", "src/entry.ts"), "src/types/errors.ts");
});

test("dynamische Importe fehlender Module bekommen ein Leermodul mit Default und destrukturierten Namen", () => {
  const ctx = makeBundle({
    "src/entry.ts": 'import { ref } from "vue";\nexport const entry = () => ref(0);\n',
    "src/open.ts":
      "export const open = (url: string) => import('./browser').then(({ openUrl }) => openUrl(url));\nexport const icon = () => import('./IconA');\n",
  });
  const result = repairAgnosticTree(ctx, new Logger());

  assert.deepEqual(result.shimmedModules, ["src/browser.ts", "src/IconA.ts"]);
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/browser.ts"), "utf8"),
    "export const openUrl: any = undefined;\nexport type openUrl = any;\nconst shim: any = undefined;\nexport default shim;\n",
  );
});

test("noCheckFiles schaltet den Typecheck nur für nicht editierbare Dateien ab", () => {
  const ctx = makeBundle(CLOSURE, { scaffoldRepair: { noCheckFiles: ["src/present.ts"] } });
  writeAgnostic(ctx, new Logger());

  assert.deepEqual(applyNoCheckFiles(ctx), ["src/present.ts"]);
  assert.deepEqual(applyNoCheckFiles(ctx), []);
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/present.ts"), "utf8"),
    "// @ts-nocheck\nexport const present = 1;\n",
  );
});

test("noCheckFiles lehnt editierbare und fehlende Dateien ab", () => {
  const editable = makeBundle(CLOSURE, { scaffoldRepair: { noCheckFiles: ["src/entry.ts"] } });
  writeStubTree(editable);
  assert.throws(() => applyNoCheckFiles(editable), /editierbar/);

  const missing = makeBundle(CLOSURE, { scaffoldRepair: { noCheckFiles: ["src/nope.ts"] } });
  assert.throws(() => applyNoCheckFiles(missing), /fehlt/);
});

test("Laufzeit-Stubs landen mit den genutzten Namen als Plugin in der Vite-Konfiguration", () => {
  const ctx = makeBundle(
    {
      ...CLOSURE,
      "src/prefs.ts":
        "import { Store, type Opts as O } from '@tauri-apps/plugin-store';\nimport * as K from 'keycloak-js';\nexport const s = new Store(K.init);\n",
    },
    {
      scaffoldRepair: {
        runtimeStubs: ["keycloak-js", "@tauri-apps/plugin-store", "*.less"],
        defines: { __IS_TAURI__: "false" },
      },
    },
  );
  assert.deepEqual(stubbedBindings(ctx, "@tauri-apps/plugin-store"), ["Opts", "Store"]);
  assert.deepEqual(stubbedBindings(ctx, "keycloak-js"), ["init"]);
  writeProjectConfig(ctx);
  const vite = fs.readFileSync(path.join(ctx.scaffold, "vite.config.ts"), "utf8");
  assert.match(vite, /plugins: \[react\(\), stubAssets, stubRuntime\]/);
  assert.match(vite, /"@tauri-apps\/plugin-store":\["Opts","Store"\]/);
  assert.match(vite, /define: \{"__IS_TAURI__":"false"\}/);
});

test("Muster-Stubs exportieren die Namen je importierter Angabe, Aliase landen in Vite und tsconfig", () => {
  const ctx = makeBundle(
    {
      ...CLOSURE,
      "src/pages.ts":
        "import { pages, subPackages } from '@/pages.json';\nexport const all = [pages, subPackages];\n",
    },
    {
      scaffoldRepair: {
        runtimeStubs: ["*/pages.json"],
        aliases: [{ prefix: "db/", target: "src/db" }],
      },
    },
  );
  writeProjectConfig(ctx);
  const vite = fs.readFileSync(path.join(ctx.scaffold, "vite.config.ts"), "utf8");
  assert.match(vite, /"\*\/pages\.json":\["pages","subPackages"\]/);
  assert.match(vite, /encodeURIComponent\(id\)/);
  assert.match(
    vite,
    /new RegExp\("\^db\/"\), replacement: fileURLToPath\(new URL\('\.\/src\/db\/'/,
  );
  const tsconfig = JSON.parse(fs.readFileSync(path.join(ctx.scaffold, "tsconfig.json"), "utf8"));
  assert.deepEqual(tsconfig.compilerOptions.paths["db/*"], ["./src/db/*"]);
});

test("ohne Laufzeitreparatur bleibt die Vite-Konfiguration unverändert", () => {
  const ctx = makeBundle();
  writeProjectConfig(ctx);
  const vite = fs.readFileSync(path.join(ctx.scaffold, "vite.config.ts"), "utf8");
  assert.doesNotMatch(vite, /stubRuntime|define:/);
});

test("Quelltext-Ersetzungen greifen genau einmal und nur in nicht editierbaren Dateien", () => {
  const ctx = makeBundle(CLOSURE, {
    scaffoldRepair: {
      replacements: [{ file: "src/present.ts", search: "= 1", replace: "= 2" }],
    },
  });
  writeAgnostic(ctx, new Logger());
  assert.deepEqual(applySourceReplacements(ctx), ["src/present.ts"]);
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/present.ts"), "utf8"),
    "export const present = 2;\n",
  );
  assert.throws(() => applySourceReplacements(ctx), /0-mal statt einmal/);
});

test("im React-Ziel werden über das Modulobjekt gelesene Namen zu leeren Komponenten", () => {
  const ctx = makeBundle({
    "src/entry.ts": 'import { ref } from "vue";\nexport const entry = () => ref(0);\n',
    "src/lazy.ts":
      "export const cog = () => import('./cog').then((m) => m.VLayerCog);\nexport const n = () => import('./cog').then((m) => m.MAX_ZOOM + m.default);\n",
  });
  const result = repairAgnosticTree(ctx, new Logger());

  assert.deepEqual(result.shimmedModules, ["src/cog.ts"]);
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/cog.ts"), "utf8"),
    "export const MAX_ZOOM: any = undefined;\nexport type MAX_ZOOM = any;\nexport const VLayerCog = (_props: any): null => null;\nexport type VLayerCog = any;\nconst shim: any = undefined;\nexport default shim;\n",
  );
});

test("im Vue-Ziel bleibt der Shim einer Komponente undefined", () => {
  const ctx = makeBundle(
    {
      "src/entry.ts": "export const entry = () => 0;\n",
      "src/lazy.ts": "export const cog = () => import('./cog').then((m) => m.VLayerCog);\n",
    },
    { sourceFramework: "react", targetFramework: "vue" },
  );
  repairAgnosticTree(ctx, new Logger());

  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/cog.ts"), "utf8"),
    "export const VLayerCog: any = undefined;\nexport type VLayerCog = any;\nconst shim: any = undefined;\nexport default shim;\n",
  );
});

const LAYER_BARREL = {
  "src/entry.ts": 'import { ref } from "vue";\nexport const entry = () => ref(0);\n',
  "src/layers/index.ts":
    "export { default as VLayerWind } from './VLayerWind.vue';\nexport { default as VLayerFog } from './VLayerFog.vue';\nexport { a } from './a';\n",
  "src/layers/a.ts": "export const a = 1;\n",
};

test("ein gestrichener Komponenten-Re-Export kommt zurück, wenn ein dynamischer Import ihn liest", () => {
  const ctx = makeBundle({
    ...LAYER_BARREL,
    "src/load.ts": "export const wind = () => import('./layers').then((m) => m.VLayerWind);\n",
  });
  const result = repairAgnosticTree(ctx, new Logger());

  assert.deepEqual(result.shimmedReExports, ["src/layers/index.ts -> VLayerWind"]);
  const barrel = fs.readFileSync(path.join(ctx.scaffold, "src/layers/index.ts"), "utf8");
  assert.match(barrel, /export const VLayerWind = \(_props: any\): null => null;\n$/);
  assert.doesNotMatch(barrel, /VLayerFog/);
});

test("ohne dynamisches Lesen oder im Vue-Ziel bleibt der Komponenten-Re-Export gestrichen", () => {
  const statisch = makeBundle({
    ...LAYER_BARREL,
    "src/load.ts":
      "import { VLayerWind } from './layers';\nexport const wind = () => VLayerWind;\n",
  });
  assert.deepEqual(repairAgnosticTree(statisch, new Logger()).shimmedReExports, []);

  const vueZiel = makeBundle(
    {
      ...LAYER_BARREL,
      "src/load.ts": "export const wind = () => import('./layers').then((m) => m.VLayerWind);\n",
    },
    { sourceFramework: "react", targetFramework: "vue" },
  );
  assert.deepEqual(repairAgnosticTree(vueZiel, new Logger()).shimmedReExports, []);
});
