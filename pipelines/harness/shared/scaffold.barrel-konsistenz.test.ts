import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadBundle } from "./bundle.js";
import { repairAgnosticTree, writeAgnostic } from "./scaffold.js";
import { Logger } from "./io.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeBundle(closure: Record<string, string>, extra: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scaffold-barrel-"));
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
    }),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: "src/entry.ts", symbol: "entry" }),
  );
  for (const [rel, content] of Object.entries(extra))
    fs.writeFileSync(path.join(root, rel), content);
  for (const [rel, content] of Object.entries({
    "src/entry.ts": 'import { ref } from "vue";\nexport const entry = () => ref(0);\n',
    ...closure,
  })) {
    const abs = path.join(root, "closure", rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return loadBundle(root);
}

const read = (ctx: { scaffold: string }, rel: string) =>
  fs.readFileSync(path.join(ctx.scaffold, rel), "utf8");

const ZWEI_BENACHBARTE =
  "import { clearUseRequestCache } from './useRequest'\n" +
  "import useRequestProvider from './useRequestProvider'\n" +
  "import useRequestDevToolsPlugin from './devtools'\n" +
  "\n" +
  "export { clearUseRequestCache, useRequestProvider, useRequestDevToolsPlugin }\n";

test("Materialisierung: fallen die beiden letzten Namen einer Exportliste, bleibt keine hängende Bindung", () => {
  const ctx = makeBundle({
    "src/useRequest/useRequest.ts": "export const clearUseRequestCache = () => 1;\n",
    "src/useRequest/index.ts": ZWEI_BENACHBARTE,
  });
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(
    read(ctx, "src/useRequest/index.ts"),
    "import { clearUseRequestCache } from './useRequest'\n\nexport { clearUseRequestCache,  }\n",
  );
  assert.deepEqual(result.missingImports, []);
});

test("Altmodus: repairAgnosticTree lässt bei zwei benachbarten Namen den vorderen stehen wie bisher", () => {
  const ctx = makeBundle({
    "src/useRequest/useRequest.ts": "export const clearUseRequestCache = () => 1;\n",
    "src/useRequest/index.ts": ZWEI_BENACHBARTE,
  });
  fs.mkdirSync(path.join(ctx.scaffold, "src/useRequest"), { recursive: true });
  fs.writeFileSync(path.join(ctx.scaffold, "src/useRequest/index.ts"), ZWEI_BENACHBARTE);
  const result = repairAgnosticTree(ctx, new Logger());

  // Byte-Stand des Löser-Arbeitsbereichs vor framework-port-gates-v7; eingefrorene Datensätze
  // dürfen sich hier nicht ändern.
  assert.equal(
    read(ctx, "src/useRequest/index.ts"),
    "import { clearUseRequestCache } from './useRequest'\n\nexport { clearUseRequestCache, useRequestProvider }\n",
  );
  assert.deepEqual(result.prunedImports, [
    "src/useRequest/index.ts -> ./useRequestProvider",
    "src/useRequest/index.ts -> ./devtools",
  ]);
});

test("mehrzeilige Exportliste mit Abschlusskomma bleibt nach dem Wegfall der letzten Namen gültig", () => {
  const ctx = makeBundle({
    "src/style/margin.ts": "export default 1;\n",
    "src/style/index.ts":
      "import margin from './margin';\n" +
      "import flexbox from './flexbox';\n" +
      "import grid from './grid';\n" +
      "\n" +
      "export {\n  margin,\n  flexbox,\n  grid,\n};\n",
  });
  writeAgnostic(ctx, new Logger());

  assert.equal(
    read(ctx, "src/style/index.ts"),
    "import margin from './margin';\n\nexport {\n  margin,\n  \n};\n",
  );
});

test("Barrel-Konsistenz: Bindungen auf beschnittene Barrel-Namen fallen mit", () => {
  const ctx = makeBundle({
    "src/linters/hashed.ts": "export const hashedLinter = 1;\n",
    "src/linters/index.ts":
      "export * from './hashed'\n" +
      "export { default as NaNLinter } from './NaNLinter'\n" +
      "export { default as legacyLinter } from './legacyLinter'\n",
    "src/theme/Theme.ts": "export default class Theme {}\n",
    "src/theme/index.ts":
      "export type { default as AbstractCalculator } from './calc/calculator'\n" +
      "export { default as genCalc } from './calc'\n" +
      "export { default as Theme } from './Theme'\n",
    "src/index.ts":
      "import type { AbstractCalculator } from './theme'\n" +
      "import { hashedLinter, legacyLinter, NaNLinter } from './linters'\n" +
      "import { genCalc, Theme } from './theme'\n" +
      "\n" +
      "export { genCalc, hashedLinter, legacyLinter, NaNLinter, Theme }\n" +
      "export type { AbstractCalculator }\n",
  });
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(
    read(ctx, "src/index.ts"),
    "import { hashedLinter,  } from './linters'\n" +
      "import { Theme } from './theme'\n" +
      "\n" +
      "export { hashedLinter, Theme }\n",
  );
  assert.deepEqual(result.prunedBindings.sort(), [
    "src/index.ts -> ./linters#NaNLinter",
    "src/index.ts -> ./linters#legacyLinter",
    "src/index.ts -> ./theme#AbstractCalculator",
    "src/index.ts -> ./theme#genCalc",
  ]);
});

test("Barrel-Konsistenz lässt eine Bindung mit echter Nutzung für das Gate stehen", () => {
  const closure = {
    "src/theme/index.ts": "export { default as genCalc } from './calc'\nexport const a = 1\n",
    "src/user.ts":
      "import { genCalc, a } from './theme'\nexport function value() {\n  return genCalc(a)\n}\n",
  };
  const ctx = makeBundle(closure);
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(read(ctx, "src/user.ts"), closure["src/user.ts"]);
  assert.deepEqual(result.prunedBindings, []);
});

test("Barrel-Konsistenz greift nicht bei unbeschnittenen oder unbestimmbaren Barrels", () => {
  const closure = {
    "src/a.ts": "export const a = 1\n",
    "src/intakt/index.ts": "export * from '../a'\n",
    "src/offen/index.ts": "export * from 'some-package'\nexport { x } from './fehlt'\n",
    "src/user.ts":
      "import { nichtDa } from './intakt'\nimport { irgendwas } from './offen'\n" +
      "export { nichtDa, irgendwas }\n",
  };
  const ctx = makeBundle(closure, {
    "thirdparty.json": JSON.stringify({
      deps: [{ name: "some-package", version: "1.0.0", frameworkCoupled: false }],
    }),
  });
  writeAgnostic(ctx, new Logger());

  assert.equal(read(ctx, "src/user.ts"), closure["src/user.ts"]);
});

test("Barrel-Prune erfasst `export type * from` ohne Closure-Ziel", () => {
  const ctx = makeBundle({
    "src/components/Flux/types.ts": "export type A = 1;\n",
    "src/components/index.ts":
      "export type * from './Flux/types';\n" +
      "export type * from './Parallax/types';\n" +
      "export type * as Vortex from './Vortex/types';\n",
  });
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(read(ctx, "src/components/index.ts"), "export type * from './Flux/types';\n");
  assert.deepEqual(result.prunedReExports, [
    "src/components/index.ts -> ./Parallax/types",
    "src/components/index.ts -> ./Vortex/types",
  ]);
});

test("Re-Export aus einem nicht provisionierten Paket fällt, ein provisioniertes bleibt", () => {
  const barrel =
    "export { AddSelectData } from '@scope/workspace-sibling';\n" +
    "export type {\n  Item,\n} from '@scope/workspace-sibling';\n" +
    "export { clsx } from 'clsx';\n" +
    "export { readFile } from 'node:fs';\n" +
    "export { join } from 'path';\n";
  const ctx = makeBundle(
    { "src/components/index.ts": barrel },
    {
      "thirdparty.json": JSON.stringify({
        deps: [{ name: "clsx", version: "2.0.0", frameworkCoupled: false }],
      }),
    },
  );
  const result = writeAgnostic(ctx, new Logger());

  assert.equal(
    read(ctx, "src/components/index.ts"),
    "export { clsx } from 'clsx';\nexport { readFile } from 'node:fs';\nexport { join } from 'path';\n",
  );
  assert.deepEqual(result.prunedReExports, [
    "src/components/index.ts -> @scope/workspace-sibling",
    "src/components/index.ts -> @scope/workspace-sibling",
  ]);
});

test("ohne thirdparty.json (Alt-Bündel) bleibt ein Paket-Re-Export stehen", () => {
  const barrel = "export { AddSelectData } from '@scope/workspace-sibling';\n";
  const ctx = makeBundle({ "src/components/index.ts": barrel });
  writeAgnostic(ctx, new Logger());

  assert.equal(read(ctx, "src/components/index.ts"), barrel);
});

test("repairAgnosticTree behält auf versiegelten Bündeln das bisherige Prune-Verhalten", () => {
  const barrel =
    "export type * from './Parallax/types';\n" +
    "export { AddSelectData } from '@scope/workspace-sibling';\n";
  const ctx = makeBundle(
    { "src/components/index.ts": barrel },
    { "thirdparty.json": JSON.stringify({ deps: [] }) },
  );
  fs.mkdirSync(path.join(ctx.scaffold, "src/components"), { recursive: true });
  fs.writeFileSync(path.join(ctx.scaffold, "src/components/index.ts"), barrel);
  const result = repairAgnosticTree(ctx, new Logger());

  assert.equal(read(ctx, "src/components/index.ts"), barrel);
  assert.deepEqual(result.prunedReExports, []);
  assert.deepEqual(result.prunedBindings, []);
});
