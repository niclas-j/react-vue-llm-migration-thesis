import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { resolveClosure, resolveSymbolClosure } from "./closure.js";
import { loadRepo } from "./repo.js";

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-closure-test-"));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function closureFiles(root: string, entryRelative: string, symbolName: string): string[] {
  const repo = loadRepo(root, undefined, "vue");
  const entry = repo.project.addSourceFileAtPath(path.join(root, entryRelative));
  const closure = resolveSymbolClosure(repo, entry, symbolName);
  return closure.files.map((file) => path.relative(root, file.getFilePath()));
}

const PACKAGE_JSON = JSON.stringify({ dependencies: { vue: "3.5.13" } });

test("schließt Typdeklarationen aus node_modules aus der Symbol-Closure aus", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "node_modules/fakelib/package.json": JSON.stringify({
      name: "fakelib",
      types: "index.d.ts",
    }),
    "node_modules/fakelib/index.d.ts": "export declare const libToken: number;\n",
    "src/sub/node_modules/nestedlib/package.json": JSON.stringify({
      name: "nestedlib",
      types: "index.d.ts",
    }),
    "src/sub/node_modules/nestedlib/index.d.ts": "export declare const nestedToken: number;\n",
    "src/sub/consumer.ts": [
      'import { nestedToken } from "nestedlib";',
      "export const consumer = nestedToken;",
      "",
    ].join("\n"),
    "src/helper.ts": "export const helper = 1;\n",
    "src/entry.ts": [
      'import { libToken } from "fakelib";',
      'import { consumer } from "./sub/consumer";',
      'import { helper } from "./helper";',
      "export const widget = libToken + consumer + helper;",
      "",
    ].join("\n"),
  });
  try {
    const files = closureFiles(root, "src/entry.ts", "widget");
    assert.deepEqual(
      [...files].sort(),
      [
        path.join("src", "entry.ts"),
        path.join("src", "helper.ts"),
        path.join("src", "sub", "consumer.ts"),
      ],
      `unerwartete Closure: ${files.join(", ")}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("schließt First-Party-Buildoutput-Deklarationen aus der Symbol-Closure aus", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "packages/core/package.json": JSON.stringify({
      name: "@app/core",
      types: "dist/core.d.ts",
    }),
    "packages/core/dist/core.d.ts": "export declare const coreToken: number;\n",
    "packages/core/src/index.ts": "export const coreToken = 1;\n",
    "src/helper.ts": "export const helper = 2;\n",
    "src/entry.ts": [
      'import { coreToken } from "@app/core";',
      'import { helper } from "./helper";',
      "export const widget = coreToken + helper;",
      "",
    ].join("\n"),
  });
  fs.mkdirSync(path.join(root, "node_modules/@app"), { recursive: true });
  fs.symlinkSync(
    path.join(root, "packages/core"),
    path.join(root, "node_modules/@app/core"),
    "dir",
  );
  try {
    const files = closureFiles(root, "src/entry.ts", "widget");
    assert.deepEqual(
      [...files].sort(),
      [path.join("src", "entry.ts"), path.join("src", "helper.ts")],
      `unerwartete Closure: ${files.join(", ")}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält referenzierte First-Party-Quelldateien in der Symbol-Closure", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/deep.ts": "export const deep = 3;\n",
    "src/helper.ts": ['import { deep } from "./deep";', "export const helper = deep + 1;", ""].join(
      "\n",
    ),
    "src/unused.ts": "export const unused = 99;\n",
    "src/entry.ts": [
      'import { helper } from "./helper";',
      "export const widget = helper;",
      "",
    ].join("\n"),
  });
  try {
    const files = closureFiles(root, "src/entry.ts", "widget");
    assert.deepEqual(
      [...files].sort(),
      [path.join("src", "deep.ts"), path.join("src", "entry.ts"), path.join("src", "helper.ts")],
      `unerwartete Closure: ${files.join(", ")}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält importierte Fixtures unter __tests__ als Test-Helper", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "__tests__/__fixtures__/nodes.tsx": "export const nodes = [1, 2, 3];\n",
    "__tests__/navigation.spec.tsx": [
      'import { nodes } from "./__fixtures__/nodes";',
      "test('nodes', () => expect(nodes).toHaveLength(3));",
      "",
    ].join("\n"),
  });
  try {
    const repo = loadRepo(root, undefined, "react");
    const testFile = repo.project.getSourceFileOrThrow(
      path.join(root, "__tests__/navigation.spec.tsx"),
    );

    const files = resolveClosure(repo, [testFile]).files.map((file) =>
      path.relative(root, file.getFilePath()),
    );

    assert.deepEqual(files, [path.join("__tests__", "__fixtures__", "nodes.tsx")]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fileClosure(root: string, seedRelatives: string[], framework: "vue" | "react" = "vue") {
  const repo = loadRepo(root, undefined, framework);
  const seeds = seedRelatives.map((relative) =>
    repo.project.getSourceFileOrThrow(path.join(root, relative)),
  );
  return resolveClosure(repo, seeds)
    .files.map((file) => path.relative(root, file.getFilePath()))
    .sort();
}

const BARREL_FIXTURE = {
  "package.json": PACKAGE_JSON,
  "src/dep.ts": "export const dep = 0;\n",
  "src/a.ts": ['import { dep } from "./dep";', "export const a = dep + 1;", ""].join("\n"),
  "src/b.ts": "export const b = 2;\n",
  "src/c.ts": "export const c = 3;\n",
  "src/index.ts": [
    'export * from "./a";',
    'export * from "./b";',
    'export { c } from "./c";',
    "",
  ].join("\n"),
};

test("verfolgt aus einem Barrel nur die importierten Namen (Test-Seed)", () => {
  const root = fixture({
    ...BARREL_FIXTURE,
    "src/a.spec.ts": [
      'import { a } from "../src";',
      "test('a', () => expect(a).toBe(1));",
      "",
    ].join("\n"),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/a.spec.ts"]), [
      path.join("src", "a.ts"),
      path.join("src", "dep.ts"),
      path.join("src", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verfolgt Barrel-Ketten über zwei Stufen namensgenau", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/components/button.ts": "export const Button = 1;\n",
    "src/components/input.ts": "export const Input = 2;\n",
    "src/components/index.ts": [
      'export { Button } from "./button";',
      'export { Input } from "./input";',
      "",
    ].join("\n"),
    "src/other.ts": "export const other = 3;\n",
    "src/index.ts": ['export * from "./components";', 'export * from "./other";', ""].join("\n"),
    "src/entry.ts": ['import { Button } from "./index";', "export const use = Button;", ""].join(
      "\n",
    ),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/entry.ts"]), [
      path.join("src", "components", "button.ts"),
      path.join("src", "components", "index.ts"),
      path.join("src", "entry.ts"),
      path.join("src", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verfolgt lokal gebundene Re-Exporte eines Barrels namensgenau", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 2;\n",
    "src/index.ts": [
      'import { a } from "./a";',
      "export { a };",
      'import { b } from "./b";',
      "export { b };",
      "",
    ].join("\n"),
    "src/entry.ts": ['import { a } from "./index";', "export const use = a;", ""].join("\n"),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/entry.ts"]), [
      path.join("src", "a.ts"),
      path.join("src", "entry.ts"),
      path.join("src", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zieht bei einem Namespace-Import das ganze Barrel", () => {
  const root = fixture({
    ...BARREL_FIXTURE,
    "src/entry.ts": ['import * as lib from "./index";', "export const use = lib;", ""].join("\n"),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/entry.ts"]), [
      path.join("src", "a.ts"),
      path.join("src", "b.ts"),
      path.join("src", "c.ts"),
      path.join("src", "dep.ts"),
      path.join("src", "entry.ts"),
      path.join("src", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zieht ein Barrel mit lokaler Deklaration bei Import des lokalen Namens vollständig", () => {
  const root = fixture({
    ...BARREL_FIXTURE,
    "src/index.ts": [
      'export const version = "1";',
      'export * from "./a";',
      'export * from "./b";',
      "",
    ].join("\n"),
    "src/entry.ts": ['import { version } from "./index";', "export const use = version;", ""].join(
      "\n",
    ),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/entry.ts"]), [
      path.join("src", "a.ts"),
      path.join("src", "b.ts"),
      path.join("src", "dep.ts"),
      path.join("src", "entry.ts"),
      path.join("src", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält für ein Barrel als Seed alle Re-Exporte (S3)", () => {
  const root = fixture(BARREL_FIXTURE);
  try {
    assert.deepEqual(fileClosure(root, ["src/index.ts"]), [
      path.join("src", "a.ts"),
      path.join("src", "b.ts"),
      path.join("src", "c.ts"),
      path.join("src", "dep.ts"),
      path.join("src", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("folgt umbenannten Re-Exporten über den Originalnamen", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/x.ts": "export const inner = 1;\n",
    "src/y.ts": "export const other = 2;\n",
    "src/index.ts": [
      'export { inner as outer } from "./x";',
      'export { other } from "./y";',
      "",
    ].join("\n"),
    "src/entry.ts": ['import { outer } from "./index";', "export const use = outer;", ""].join(
      "\n",
    ),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/entry.ts"]), [
      path.join("src", "entry.ts"),
      path.join("src", "index.ts"),
      path.join("src", "x.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zieht aus einem Utils-Barrel nur die importierte Util-Datei", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/utils/is-string.ts": "export const isString = (v: unknown) => typeof v === 'string';\n",
    "src/utils/is-number.ts": "export const isNumber = (v: unknown) => typeof v === 'number';\n",
    "src/utils/clone.ts": "export const clone = (v: unknown) => v;\n",
    "src/utils/index.ts": [
      'export * from "./is-string";',
      'export * from "./is-number";',
      'export * from "./clone";',
      "",
    ].join("\n"),
    "src/entry.ts": [
      'import { isString } from "./utils";',
      "export const use = isString;",
      "",
    ].join("\n"),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/entry.ts"]), [
      path.join("src", "entry.ts"),
      path.join("src", "utils", "index.ts"),
      path.join("src", "utils", "is-string.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zieht Vue-SFC-Ziele eines Barrels vollständig, Geschwister nicht", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/helper.ts": "export const helper = 1;\n",
    "src/Button.vue": [
      '<script setup lang="ts">',
      'import { helper } from "./helper";',
      "const label = helper;",
      "</script>",
      "<template><button>{{ label }}</button></template>",
      "",
    ].join("\n"),
    "src/Input.vue": [
      '<script setup lang="ts">',
      "const label = 2;",
      "</script>",
      '<template><input :placeholder="label" /></template>',
      "",
    ].join("\n"),
    "src/index.ts": [
      'export { default as Button } from "./Button.vue";',
      'export { default as Input } from "./Input.vue";',
      "",
    ].join("\n"),
    "src/entry.ts": ['import { Button } from "./index";', "export const use = Button;", ""].join(
      "\n",
    ),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/entry.ts"]), [
      path.join("src", "Button.vue.__sfc.ts"),
      path.join("src", "entry.ts"),
      path.join("src", "helper.ts"),
      path.join("src", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reine Typ-Importe aus einem Barrel folgen ebenfalls nur den importierten Namen", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/a.ts": "export interface A { x: number }\n",
    "src/b.ts": "export const b = 2;\n",
    "src/index.ts": 'export * from "./a";\nexport * from "./b";\n',
    "src/entry.ts": 'import type { A } from "./index";\nexport const entry = (a: A) => a.x;\n',
  });
  try {
    const repo = loadRepo(root, undefined, "vue");
    const entry = repo.project.addSourceFileAtPath(path.join(root, "src/entry.ts"));
    const files = resolveClosure(repo, [entry]).files.map((f) =>
      path.relative(root, f.getFilePath()),
    );
    assert.deepEqual([...files].sort(), [
      path.join("src", "a.ts"),
      path.join("src", "entry.ts"),
      path.join("src", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ein tsconfig-Pfad auf ein fehlendes Ziel macht ein npm-Paket nicht lokal", () => {
  const root = fixture({
    "package.json": JSON.stringify({ dependencies: { vue: "3.5.13", "@uirouter/core": "6.1.0" } }),
    "tsconfig.docgen.json": JSON.stringify({
      compilerOptions: { paths: { "@uirouter/core": ["./includes/@uirouter/core/src"] } },
    }),
    "src/entry.ts": [
      'import { StateService } from "@uirouter/core";',
      "export const entry = StateService;",
      "",
    ].join("\n"),
  });
  try {
    const repo = loadRepo(root, undefined, "vue");
    const entry = repo.project.addSourceFileAtPath(path.join(root, "src/entry.ts"));
    const closure = resolveClosure(repo, [entry]);
    assert.deepEqual([...closure.unresolved], []);
    assert.deepEqual([...closure.thirdParty], ["@uirouter/core"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ein Alias auf den Repo-Root fängt Scope-Pakete nicht als lokal ein", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@": ["./"] } } }),
    "src/entry.ts": [
      'import { render } from "@testing-library/react";',
      'import "@testing-library/jest-dom/extend-expect";',
      "export const entry = render;",
      "",
    ].join("\n"),
  });
  try {
    const repo = loadRepo(root, undefined, "vue");
    const entry = repo.project.addSourceFileAtPath(path.join(root, "src/entry.ts"));
    const closure = resolveClosure(repo, [entry]);
    assert.deepEqual([...closure.unresolved], []);
    assert.deepEqual([...closure.thirdParty].sort(), [
      "@testing-library/jest-dom",
      "@testing-library/react",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("folgt dynamischen Importen nur in den über ein Barrel angefragten Lazy-Exporten", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/layers/scatter/index.ts":
      'import { dep } from "../../dep";\nexport const Scatter = dep;\n',
    "src/layers/arc/index.ts": "export const Arc = 2;\n",
    "src/dep.ts": "export const dep = 1;\n",
    "src/layers/index.ts": [
      "const lazy = (load: () => Promise<unknown>) => load;",
      'export const LayerScatter = lazy(() => import("./scatter").then((m) => m.Scatter));',
      'export const LayerArc = lazy(() => import("./arc").then((m) => m.Arc));',
      "",
    ].join("\n"),
    "test/layers.test.ts": [
      'import { LayerScatter } from "../src/layers";',
      "test('scatter', () => expect(LayerScatter).toBeDefined());",
      "",
    ].join("\n"),
  });
  try {
    assert.deepEqual(fileClosure(root, ["test/layers.test.ts"]), [
      path.join("src", "dep.ts"),
      path.join("src", "layers", "index.ts"),
      path.join("src", "layers", "scatter", "index.ts"),
    ]);
    assert.deepEqual(fileClosure(root, ["src/layers/index.ts"]), [
      path.join("src", "layers", "index.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("folgt dynamischen Importen, wenn der Lazy-Export erst nach dem Barrel-Seed angefragt wird", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/layers/scatter.ts": "export const Scatter = 1;\n",
    "src/layers/arc.ts": "export const Arc = 2;\n",
    "src/layers/index.ts": [
      'export const LayerScatter = () => import("./scatter");',
      'export default function LayerArc() { return import("./arc"); }',
      "",
    ].join("\n"),
    "test/layers.test.ts": [
      'import LayerArc, { LayerScatter } from "../src/layers";',
      "test('lazy', () => expect([LayerArc, LayerScatter]).toHaveLength(2));",
      "",
    ].join("\n"),
  });
  try {
    assert.deepEqual(fileClosure(root, ["src/layers/index.ts", "test/layers.test.ts"]), [
      path.join("src", "layers", "arc.ts"),
      path.join("src", "layers", "index.ts"),
      path.join("src", "layers", "scatter.ts"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lädt Workspace-Pakete außerhalb der Paketwurzel bei der Auflösung nach", () => {
  const root = fixture({
    ".git/HEAD": "ref: refs/heads/main\n",
    "package.json": JSON.stringify({ name: "monorepo" }),
    "packages/components/package.json": PACKAGE_JSON,
    "packages/components/tsconfig.json": JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@scope/*": ["../*"] } },
    }),
    "packages/components/src/comp.ts":
      "import { helper } from '@scope/utils'\nexport const comp = () => helper()\n",
    "packages/utils/index.ts": "export * from './helper'\nexport * from './other'\n",
    "packages/utils/helper.ts": "export const helper = () => 1\n",
    "packages/utils/other.ts": "export const other = () => 2\n",
    "packages/utils/node_modules/x/index.ts": "export const x = 1\n",
  });
  try {
    const packageRoot = path.join(root, "packages", "components");
    const repo = loadRepo(packageRoot, undefined, "vue");
    const entry = repo.project.getSourceFileOrThrow(path.join(packageRoot, "src/comp.ts"));
    const closure = resolveClosure(repo, [entry]);
    assert.deepEqual(
      closure.files.map((file) => path.relative(packageRoot, file.getFilePath())).sort(),
      ["../utils/helper.ts", "../utils/index.ts", "src/comp.ts"],
    );
    assert.deepEqual([...closure.unresolved], []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
