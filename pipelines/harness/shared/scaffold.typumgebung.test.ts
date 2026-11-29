import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadBundle } from "./bundle.js";
import { writeAmbientDts, writeProjectConfig } from "./scaffold.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeBundle(
  targetFramework: "vue" | "react",
  meta: Record<string, unknown>,
  devDependencies: Record<string, string> = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scaffold-typumgebung-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.mkdirSync(path.join(root, "target_scaffold"), { recursive: true });
  fs.mkdirSync(path.join(root, "closure/src"), { recursive: true });
  fs.writeFileSync(path.join(root, "closure/src/entry.ts"), "export const entry = 1;\n");
  fs.writeFileSync(
    path.join(root, "target_scaffold/package.json"),
    JSON.stringify({ dependencies: {}, devDependencies }),
  );
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      sourceFramework: targetFramework === "vue" ? "react" : "vue",
      targetFramework,
      stufe: "S2",
      aliases: [{ prefix: "types/", target: "src/types" }],
      ...meta,
    }),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: "src/entry.ts", symbol: "entry" }),
  );
  return loadBundle(root);
}

function configs(ctx: ReturnType<typeof loadBundle>) {
  writeProjectConfig(ctx);
  writeAmbientDts(ctx);
  const read = (rel: string) => fs.readFileSync(path.join(ctx.scaffold, rel), "utf8");
  return {
    tsconfig: read("tsconfig.json"),
    vite: read("vite.config.ts"),
    dts: read("src/styles.d.ts"),
  };
}

const ENV = {
  types: null,
  ambient: [
    { reference: "geojson", package: "@types/geojson", version: "7946.0.16" },
    { reference: "node", package: "@types/node", version: "24.10.4" },
  ],
  relaxedStrictFlags: ["strictNullChecks", "noImplicitAny"],
};

test("Typumgebung der Quelle: Referenzen nur für installierte Typpakete, Strenge gelockert", () => {
  const { tsconfig, dts } = configs(
    makeBundle("vue", { sourceTypeEnvironment: ENV }, { "@types/geojson": "7946.0.16" }),
  );
  assert.equal(
    dts.startsWith(`/// <reference types="geojson" />\n/// <reference types="vitest/globals" />\n`),
    true,
  );
  const options = JSON.parse(tsconfig).compilerOptions;
  assert.equal(options.strict, true);
  assert.equal(options.strictNullChecks, false);
  assert.equal(options.noImplicitAny, false);
  assert.deepEqual(options.types, []);
});

test("React-Ziel behält die Auto-Inklusion und bekommt dieselben Referenzen", () => {
  const { tsconfig, dts } = configs(
    makeBundle(
      "react",
      { sourceTypeEnvironment: { ...ENV, types: ["node"], relaxedStrictFlags: [] } },
      { "@types/node": "24.10.4" },
    ),
  );
  assert.equal(dts.startsWith(`/// <reference types="node" />\n`), true);
  assert.equal("types" in JSON.parse(tsconfig).compilerOptions, false);
});

test("fremde Flags und kaputte Einträge der Typumgebung werden verworfen", () => {
  const kaputt = configs(
    makeBundle(
      "vue",
      {
        sourceTypeEnvironment: {
          types: null,
          ambient: [{ reference: 'x" />', package: "@types/x" }, "unsinn", { reference: 1 }],
          relaxedStrictFlags: ["skipLibCheck", "noEmit", 7],
        },
      },
      { "@types/x": "1.0.0" },
    ),
  );
  const ohne = configs(makeBundle("vue", {}, { "@types/x": "1.0.0" }));
  assert.equal(kaputt.tsconfig, ohne.tsconfig);
  assert.equal(kaputt.dts, ohne.dts);
});

test("bareIndexAliases: bare Import des baseUrl-Segments löst in tsc und Vite auf", () => {
  const { tsconfig, vite } = configs(
    makeBundle("vue", { bareIndexAliases: [{ name: "types", target: "src/types" }] }),
  );
  const paths = JSON.parse(tsconfig).compilerOptions.paths;
  assert.deepEqual(paths.types, ["./src/types"]);
  assert.deepEqual(paths["types/*"], ["./src/types/*"]);
  assert.match(
    vite,
    /\{ find: new RegExp\("\^types\$"\), replacement: fileURLToPath\(new URL\('\.\/src\/types', import\.meta\.url\)\) \},/,
  );
});

test("ohne die neuen meta-Felder bleibt die Scaffold-Konfiguration byte-identisch (v6-Bündel)", () => {
  for (const target of ["vue", "react"] as const) {
    const { tsconfig, vite, dts } = configs(makeBundle(target, {}, { "@types/geojson": "1.0.0" }));
    assert.equal(
      tsconfig,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            jsx: target === "react" ? "react-jsx" : undefined,
            lib: ["ES2022", "DOM", "DOM.Iterable"],
            types: target === "vue" ? [] : undefined,
            skipLibCheck: true,
            noEmit: true,
            baseUrl: ".",
            paths: { "types/*": ["./src/types/*"] },
          },
          include: ["src", "tests"],
        },
        null,
        2,
      ),
    );
    assert.equal(dts.startsWith(`/// <reference types="vitest/globals" />\n`), true);
    assert.equal(vite.includes('"^types$"'), false);
    assert.equal(
      vite.includes(
        `    alias: [\n      { find: new RegExp("^types/"), replacement: fileURLToPath(new URL('./src/types/', import.meta.url)) },\n`,
      ),
      true,
    );
  }
});
