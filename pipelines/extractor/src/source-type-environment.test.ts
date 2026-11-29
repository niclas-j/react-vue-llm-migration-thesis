import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { scaffoldPackageJson } from "./materialize.js";
import {
  bareIndexAliases,
  globalNamesOfTypePackage,
  sourceTypeEnvironment,
} from "./source-type-environment.js";

function repo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-type-env-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

const typePackage = (dir: string, name: string, version: string, dts: string) => ({
  [`${dir}/node_modules/@types/${name}/package.json`]: JSON.stringify({
    name: `@types/${name}`,
    version,
    types: "index.d.ts",
  }),
  [`${dir}/node_modules/@types/${name}/index.d.ts`]: dts,
});

const GEOJSON = "export as namespace GeoJSON;\nexport interface Point { type: 'Point' }\n";
const NODE =
  '/// <reference path="process.d.ts" />\n' +
  "declare var console: Console;\ndeclare function setTimeout(): number;\n";
const NODE_PROCESS =
  'declare module "process" {\n  global {\n    var process: NodeJS.Process;\n' +
  "    namespace NodeJS { interface Process {} }\n  }\n}\n";
const JEST = "declare const describe: any;\ndeclare const expect: any;\n";
const REACT =
  "export as namespace React;\ndeclare global { namespace JSX { interface Element {} } }\n";
const LODASH = "export function chunk(): void;\n";

test("globalNamesOfTypePackage: UMD-Namespace, Skript-Deklarationen, declare global, Referenzen", () => {
  const root = repo({
    ...typePackage(".", "geojson", "1.0.0", GEOJSON),
    ...typePackage(".", "node", "1.0.0", NODE),
    "node_modules/@types/node/process.d.ts": NODE_PROCESS,
    ...typePackage(".", "lodash", "1.0.0", LODASH),
  });
  const names = (name: string) => [
    ...globalNamesOfTypePackage(path.join(root, "node_modules/@types", name)),
  ];
  assert.deepEqual(names("geojson"), ["GeoJSON"]);
  assert.deepEqual(names("node").sort(), ["NodeJS", "console", "process", "setTimeout"]);
  assert.deepEqual(names("lodash"), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test("ohne `types`: transitiv sichtbare Typpakete, soweit die Closure ihre Globals nutzt", () => {
  const root = repo({
    "tsconfig.json": '{ "compilerOptions": { "strict": true } }',
    ...typePackage(".", "geojson", "7946.0.16", GEOJSON),
    ...typePackage(".", "node", "24.10.4", NODE),
    "node_modules/@types/node/process.d.ts": NODE_PROCESS,
    ...typePackage(".", "jest", "29.0.0", JEST),
    ...typePackage(".", "react", "18.0.0", REACT),
    ...typePackage(".", "lodash", "4.0.0", LODASH),
  });
  const env = sourceTypeEnvironment(root, root, [
    "export const p: GeoJSON.Point = { type: 'Point' };\nconsole.log(React, describe);\n",
  ]);
  assert.deepEqual(env, {
    types: null,
    ambient: [{ reference: "geojson", package: "@types/geojson", version: "7946.0.16" }],
    relaxedStrictFlags: [],
  });
  // `console` und `setTimeout` gehören zur Standardbibliothek und binden @types/node nicht.
  assert.deepEqual(
    sourceTypeEnvironment(root, root, ["if (process.env.X) setTimeout(() => 1)"])?.ambient,
    [{ reference: "node", package: "@types/node", version: "24.10.4" }],
  );
  assert.deepEqual(sourceTypeEnvironment(root, root, ["// GeoJSON nur im Kommentar"])?.ambient, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test("explizites `types` samt extends und Workspace-Wurzel; Strict-Abschaltungen der Quelle", () => {
  const root = repo({
    "tsconfig.base.json": JSON.stringify({
      compilerOptions: { strict: true, types: ["node", "vitest/globals", "geojson"] },
    }),
    "packages/hooks/tsconfig.json":
      '{\n  // Kommentar\n  "extends": "../../tsconfig.base.json",\n' +
      '  "compilerOptions": { "strictNullChecks": false },\n}',
    ...typePackage(".", "node", "22.19.20", NODE),
    "node_modules/@types/node/process.d.ts": NODE_PROCESS,
    ...typePackage(".", "geojson", "7946.0.16", GEOJSON),
    ...typePackage(".", "trusted-types", "2.0.7", "declare const trustedTypes: any;\n"),
  });
  const env = sourceTypeEnvironment(root, path.join(root, "packages/hooks"), [
    "process.env.NODE_ENV; trustedTypes;",
  ]);
  assert.deepEqual(env, {
    types: ["node", "vitest/globals", "geojson"],
    // trusted-types steht nicht in `types`, geojson nutzt die Closure nicht.
    ambient: [{ reference: "node", package: "@types/node", version: "22.19.20" }],
    relaxedStrictFlags: ["strictNullChecks"],
  });
  fs.rmSync(root, { recursive: true, force: true });
});

test("`strict` aus: alle Flags der Familie gelockert; ab TypeScript 6 gilt strict ohne Angabe", () => {
  const off = repo({ "tsconfig.json": '{ "compilerOptions": { "strict": false } }' });
  assert.equal(sourceTypeEnvironment(off, off, [])?.relaxedStrictFlags.length, 8);
  const ts5 = repo({ "tsconfig.json": '{ "compilerOptions": { "noImplicitAny": true } }' });
  assert.equal(
    sourceTypeEnvironment(ts5, ts5, [])?.relaxedStrictFlags.includes("noImplicitAny"),
    false,
  );
  assert.equal(
    sourceTypeEnvironment(ts5, ts5, [])?.relaxedStrictFlags.includes("strictNullChecks"),
    true,
  );
  const ts6 = repo({
    "tsconfig.json": '{ "compilerOptions": { "noImplicitAny": false } }',
    "node_modules/typescript/package.json": JSON.stringify({ version: "6.0.2" }),
  });
  assert.deepEqual(sourceTypeEnvironment(ts6, ts6, [])?.relaxedStrictFlags, ["noImplicitAny"]);
  for (const root of [off, ts5, ts6]) fs.rmSync(root, { recursive: true, force: true });
});

test("Lösungs-tsconfig: maßgeblich ist das referenzierte Projekt mit den Closure-Dateien", () => {
  const root = repo({
    "tsconfig.json":
      '{ "files": [], "references": [{ "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" }] }',
    "tsconfig.node.json":
      '{ "compilerOptions": { "strict": false }, "include": ["vite.config.ts"] }',
    "tsconfig.app.json":
      '{ "compilerOptions": { "strict": true, "types": [] }, "include": ["src"] }',
    "vite.config.ts": "export default {};\n",
    "src/a.ts": "export const a = 1;\n",
  });
  assert.deepEqual(sourceTypeEnvironment(root, root, [], [path.join(root, "src/a.ts")]), {
    types: [],
    ambient: [],
    relaxedStrictFlags: [],
  });
  assert.equal(sourceTypeEnvironment(root, root, [], [path.join(root, "lib/x.ts")]), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test("keine oder nicht auflösbare tsconfig ergibt null (Scaffold bleibt unverändert)", () => {
  const none = repo({ "package.json": "{}" });
  assert.equal(sourceTypeEnvironment(none, none, []), null);
  const broken = repo({ "tsconfig.json": '{ "extends": "@nicht/installiert/tsconfig.json" }' });
  assert.equal(sourceTypeEnvironment(broken, broken, []), null);
  for (const root of [none, broken]) fs.rmSync(root, { recursive: true, force: true });
});

test("scaffoldPackageJson nimmt die Typpakete der Quelle auf, ohne Deklariertes zu überschreiben", () => {
  const ambient = [
    { reference: "geojson", package: "@types/geojson", version: "7946.0.16" },
    { reference: "node", package: "@types/node", version: "24.10.4" },
  ];
  const mit = scaffoldPackageJson(
    "vue",
    "S2",
    { "@types/node": "^24.0.0" },
    [],
    [],
    () => {},
    ambient,
  ) as {
    devDependencies: Record<string, string>;
  };
  assert.equal(mit.devDependencies["@types/geojson"], "7946.0.16");
  assert.equal(mit.devDependencies["@types/node"], "^24.0.0");
  const ohne = scaffoldPackageJson("vue", "S2", { "@types/node": "^24.0.0" }, [], [], () => {});
  assert.equal("@types/geojson" in (ohne as any).devDependencies, false);
});

test("bareIndexAliases: nur genutzte Segmente mit Index im Bündel", () => {
  const aliases = [
    { prefix: "types/", target: "src/types" },
    { prefix: "utils/", target: "src/utils" },
    { prefix: "app/", target: "src/app" },
  ];
  const files = ["src/types/index.ts", "src/utils/helper.ts", "src/app/index.tsx"];
  const texts = [
    "import { RootState } from 'types'\nimport { h } from 'utils/helper'\nimport x from 'utils'\n",
    "import { y } from 'app/state'\n",
  ];
  assert.deepEqual(bareIndexAliases(aliases, files, texts), [
    { name: "types", target: "src/types" },
  ]);
});
