import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadBundle, readTargetForm, TARGET_FORM_SCHEMA } from "./bundle.js";
import { hasShadowedModuleExtension } from "./scaffold.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeBundle(
  sourceFramework: "react" | "vue",
  entry: string,
  closure: Record<string, string>,
  extraMeta: Record<string, unknown> = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-zielform-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      sourceFramework,
      targetFramework: sourceFramework === "react" ? "vue" : "react",
      stufe: "S2",
      ...extraMeta,
    }),
  );
  fs.writeFileSync(path.join(root, "entry.json"), JSON.stringify({ file: entry, symbol: "X" }));
  for (const [rel, content] of Object.entries(closure)) {
    const abs = path.join(root, "closure", rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return loadBundle(root);
}

const REACT_CLOSURE = {
  "src/Sheet.tsx": "import { T } from './types';\nexport const Sheet = () => <div />;\n",
  "src/types.tsx": "export type T = number;\n",
  "src/snap.ts": "import type { T } from './types';\nexport const s: T = 1;\n",
};

test("Ohne meta.targetForm bleibt jede .tsx ein .vue-Ziel (Altverhalten)", () => {
  const ctx = makeBundle("react", "src/Sheet.tsx", REACT_CLOSURE);
  assert.equal(ctx.srcToTarget("src/types.tsx"), "src/types.vue");
  assert.equal(ctx.isComponentFile("src/types.tsx"), true);
  assert.equal(
    ctx.rewriteImports("import type { T } from './types';\n", "src/snap.ts"),
    "import type { T } from './types.vue';\n",
  );
});

test("meta.targetForm macht gelistete .tsx-Module zu .ts-Zielen ohne Komponentenrolle", () => {
  const ctx = makeBundle("react", "src/Sheet.tsx", REACT_CLOSURE, {
    targetForm: {
      schemaVersion: TARGET_FORM_SCHEMA,
      rule: "tsx-ohne-jsx-und-komponente-als-ts",
      modules: ["src/types.tsx"],
    },
  });
  assert.equal(ctx.srcToTarget("src/types.tsx"), "src/types.ts");
  assert.equal(ctx.srcToTarget("src/Sheet.tsx"), "src/Sheet.vue");
  assert.equal(ctx.isComponentFile("src/types.tsx"), false);
  assert.equal(
    ctx.rewriteImports("import type { T } from './types';\n", "src/snap.ts"),
    "import type { T } from './types';\n",
  );
});

test("readTargetForm lehnt ungültige Felder ab", () => {
  assert.equal(readTargetForm({}), null);
  assert.throws(() => readTargetForm({ targetForm: { schemaVersion: "x", modules: [] } }));
  assert.throws(() =>
    readTargetForm({ targetForm: { schemaVersion: TARGET_FORM_SCHEMA, modules: ["a.ts"] } }),
  );
});

const VUE_COLLISION = {
  "divider/src/divider.vue": "<script setup lang=\"ts\">import { p } from './divider'</script>\n",
  "divider/src/divider.ts":
    "import type Divider from './divider.vue'\nexport const p = 1\nexport type I = typeof Divider\n",
};

test("Explizite Quellendung trifft bei Namenskollision die gemeinte Datei", () => {
  const ctx = makeBundle("vue", "divider/src/divider.vue", VUE_COLLISION);
  const from = "divider/__tests__/divider.test.tsx";
  assert.equal(ctx.resolveTargetRel("../src/divider.vue", from), "divider/src/divider.tsx");
  assert.equal(ctx.resolveTargetRel("../src/divider", from), "divider/src/divider.ts");
  assert.equal(
    ctx.rewriteImports("import Divider from '../src/divider.vue'\n", from),
    "import Divider from '../src/divider.tsx'\n",
  );
  assert.equal(
    ctx.rewriteImports("import type Divider from './divider.vue'\n", "divider/src/divider.ts"),
    "import type Divider from './divider.tsx'\n",
  );
  assert.equal(hasShadowedModuleExtension(ctx), true);
});

test("Ohne Kollision bleibt der Import ohne Endung", () => {
  const ctx = makeBundle("vue", "src/Comp.vue", {
    "src/Comp.vue": "<template><div /></template>\n",
    "src/util.ts": "export const u = 1\n",
  });
  assert.equal(
    ctx.rewriteImports("import Comp from './Comp.vue'\n", "src/a.ts"),
    "import Comp from './Comp'\n",
  );
  assert.equal(hasShadowedModuleExtension(ctx), false);
  assert.equal(hasShadowedModuleExtension({ allTargetRels: new Set(["a.d.ts", "a.ts"]) }), false);
});
