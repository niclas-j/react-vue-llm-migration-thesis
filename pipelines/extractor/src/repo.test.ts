import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  aliasMatches,
  baseUrlSegmentAliases,
  detectFramework,
  displayPath,
  loadRepo,
  readBaseUrls,
  resolveSpecifier,
} from "./repo.js";

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-repo-test-"));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function resolved(root: string, fromFile: string, spec: string): string | undefined {
  const repo = loadRepo(root, undefined, "vue");
  const target = resolveSpecifier(repo, path.join(root, fromFile), spec);
  return target && displayPath(repo, target);
}

const PACKAGE_JSON = JSON.stringify({ dependencies: { vue: "3.5.13" } });

const TSCONFIG = JSON.stringify({
  compilerOptions: { paths: { "@pkg/*": ["shell/pkg/*"] } },
});

test("bevorzugt in Testdateien den Jest-moduleNameMapper vor den tsconfig-Pfaden", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "tsconfig.json": TSCONFIG,
    "jest.config.js": [
      "module.exports = {",
      "  moduleNameMapper: {",
      "    '@pkg/(.*)': '<rootDir>/pkg/$1',",
      "  },",
      "};",
    ].join("\n"),
    "pkg/foo.ts": "export const foo = 1;\n",
    "shell/pkg/foo.ts": "export const foo = 2;\n",
    "src/consumer.ts": "export const consumer = 1;\n",
    "tests/foo.test.ts": "test('foo', () => undefined);\n",
  });
  try {
    assert.equal(resolved(root, "tests/foo.test.ts", "@pkg/foo"), path.join("pkg", "foo.ts"));
    assert.equal(
      resolved(root, "src/consumer.ts", "@pkg/foo"),
      path.join("shell", "pkg", "foo.ts"),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ignoriert nicht statisch auswertbare und nicht präfixförmige moduleNameMapper-Einträge", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "tsconfig.json": TSCONFIG,
    "jest.config.js": [
      "const shared = { '@shared/(.*)': '<rootDir>/shared/$1' };",
      "const assetMock = '<rootDir>/svgTransform.js';",
      "module.exports = {",
      "  moduleNameMapper: {",
      "    ...shared,",
      "    '@dyn/(.*)': assetMock,",
      "    '\\\\.(svg|png)$': '<rootDir>/svgTransform.js',",
      "    '@pkg/(.*)': '<rootDir>/pkg/$1',",
      "  },",
      "};",
    ].join("\n"),
    "pkg/foo.ts": "export const foo = 1;\n",
    "shared/foo.ts": "export const foo = 2;\n",
    "shell/pkg/foo.ts": "export const foo = 3;\n",
    "tests/foo.test.ts": "test('foo', () => undefined);\n",
  });
  try {
    const repo = loadRepo(root, undefined, "vue");
    assert.deepEqual(
      repo.testAliases.map((alias) => alias.prefix),
      ["@pkg/"],
    );
    assert.equal(resolved(root, "tests/foo.test.ts", "@pkg/foo"), path.join("pkg", "foo.ts"));
    assert.equal(resolved(root, "tests/foo.test.ts", "@shared/foo"), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("löst ein Verzeichnis über dessen index.vue auf", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/App.ts": "export const app = 1;\n",
    "src/components/foo/index.vue": "<template><div /></template>\n",
  });
  try {
    assert.equal(
      resolved(root, "src/App.ts", "./components/foo"),
      path.join("src", "components", "foo", "index.vue"),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("detectFramework wertet peerDependencies als Laufzeitsignal", () => {
  const root = fixture({
    ".git/HEAD": "ref: refs/heads/main\n",
    "package.json": JSON.stringify({ name: "monorepo" }),
    "packages/lib/package.json": JSON.stringify({
      peerDependencies: { vue: "^3.5.0" },
      devDependencies: { react: "18.3.1" },
    }),
  });
  try {
    assert.equal(detectFramework(path.join(root, "packages", "lib")), "vue");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("detectFramework faellt auf die Root-package.json zurueck", () => {
  for (const [framework, dep] of [
    ["vue", "vue"],
    ["react", "react"],
  ] as const) {
    const root = fixture({
      ".git/HEAD": "ref: refs/heads/main\n",
      "package.json": JSON.stringify({ dependencies: { [dep]: "1.0.0" } }),
      "packages/lib/package.json": JSON.stringify({
        dependencies: { lodash: "4" },
      }),
    });
    try {
      assert.equal(detectFramework(path.join(root, "packages", "lib")), framework);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("liest Alias-Pfade aus der Repo-Root-tsconfig eines Monorepos, inklusive `*` im Ziel", () => {
  const root = fixture({
    ".git/HEAD": "ref: refs/heads/main\n",
    "package.json": JSON.stringify({
      name: "monorepo",
      dependencies: { vue: "3.5.13" },
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { paths: { "@/*": ["packages/*/src"] } },
    }),
    "packages/lib/package.json": JSON.stringify({ name: "@scope/lib" }),
    "packages/lib/src/index.ts": "export { useThing } from './useThing';\n",
    "packages/lib/src/useThing.ts": "export const useThing = () => 1;\n",
    "packages/lib/tests/useThing.spec.ts": "import { useThing } from '@/lib';\n",
  });
  try {
    const pkg = path.join(root, "packages", "lib");
    const repo = loadRepo(pkg, undefined, "vue");
    const target = resolveSpecifier(repo, path.join(pkg, "tests", "useThing.spec.ts"), "@/lib");
    assert.equal(target && displayPath(repo, target), path.join("src", "index.ts"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Paket-eigene tsconfig-Pfade gehen den Aliasen der Repo-Root-tsconfig vor", () => {
  const root = fixture({
    ".git/HEAD": "ref: refs/heads/main\n",
    "package.json": JSON.stringify({
      name: "monorepo",
      dependencies: { vue: "3.5.13" },
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { paths: { "@/*": ["packages/*/src"] } },
    }),
    "packages/lib/package.json": JSON.stringify({ name: "@scope/lib" }),
    "packages/lib/tsconfig.json": JSON.stringify({
      compilerOptions: { paths: { "@/*": ["./src/*"] } },
    }),
    "packages/lib/src/index.ts": "export { useThing } from './useThing';\n",
    "packages/lib/src/useThing.ts": "export const useThing = () => 1;\n",
    "packages/lib/tests/useThing.spec.ts": "import { useThing } from '@/useThing';\n",
  });
  try {
    const pkg = path.join(root, "packages", "lib");
    const repo = loadRepo(pkg, undefined, "vue");
    const target = resolveSpecifier(
      repo,
      path.join(pkg, "tests", "useThing.spec.ts"),
      "@/useThing",
    );
    assert.equal(target && displayPath(repo, target), path.join("src", "useThing.ts"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("löst einen .js-Specifier auf die gleichnamige .ts-Datei auf", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/App.ts": 'import { x } from "./x.js";\nexport const app = x;\n',
    "src/x.ts": "export const x = 1;\n",
  });
  try {
    assert.equal(resolved(root, "src/App.ts", "./x.js"), path.join("src", "x.ts"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("schneidet Vite-Query-Suffixe vor der Auflösung ab", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "src/App.ts": 'import w from "./w?worker";\nexport const app = w;\n',
    "src/w.ts": "export default 1;\n",
  });
  try {
    assert.equal(resolved(root, "src/App.ts", "./w?worker"), path.join("src", "w.ts"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ignoriert tsconfig-Pfade, deren Ziel unter node_modules liegt", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        paths: {
          react: ["node_modules/@types/react-18"],
          vue: ["./node_modules/@vue/runtime-core-3.3/dist/runtime-core.d.ts"],
          "@utils/*": ["src/utils/*"],
        },
      },
    }),
    "src/utils/a.ts": "export const a = 1;\n",
  });
  try {
    const repo = loadRepo(root, undefined, "vue");
    assert.deepEqual(
      repo.aliases.filter((alias) => ["react", "vue"].includes(alias.prefix)),
      [],
    );
    assert.ok(repo.aliases.some((alias) => alias.prefix === "@utils/"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ignoriert tsconfig-Pfade, deren Ziel im Repo nicht existiert", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "tsconfig.docgen.json": JSON.stringify({
      compilerOptions: {
        paths: {
          "@uirouter/core": ["./includes/@uirouter/core/src"],
          "@fehlt/*": ["./fehlt/*"],
        },
      },
    }),
    "src/index.ts": "export const index = 1;\n",
  });
  try {
    const repo = loadRepo(root, undefined, "vue");
    assert.deepEqual(
      repo.aliases.filter((alias) => ["@uirouter/core", "@fehlt/"].includes(alias.prefix)),
      [],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält Alias-Ziele, die als Verzeichnis oder erst über eine Endung existieren", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        paths: {
          "@components": ["./src/components"],
          "@utils": ["./src/utils"],
          "@helpers": ["./src/helpers"],
        },
      },
    }),
    "src/App.ts": "export const app = 1;\n",
    "src/components/Button.ts": "export const Button = 1;\n",
    "src/utils.ts": "export const utils = 1;\n",
    "src/helpers/index.ts": "export const helpers = 1;\n",
  });
  try {
    const repo = loadRepo(root, undefined, "vue");
    assert.deepEqual(
      repo.aliases
        .map((alias) => alias.prefix)
        .filter((prefix) => prefix.startsWith("@") && prefix !== "@/")
        .sort(),
      ["@components", "@helpers", "@utils"],
    );
    assert.equal(resolved(root, "src/App.ts", "@utils"), path.join("src", "utils.ts"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält ein Template mit `*` in der Mitte, dessen Präfixverzeichnis existiert", () => {
  const root = fixture({
    ".git/HEAD": "ref: refs/heads/main\n",
    "package.json": JSON.stringify({ name: "monorepo", dependencies: { vue: "3.5.13" } }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { paths: { "@/*": ["packages/*/src"], "@weg/*": ["verschwunden/*/src"] } },
    }),
    "packages/lib/package.json": JSON.stringify({ name: "@scope/lib" }),
    "packages/lib/src/index.ts": "export const index = 1;\n",
  });
  try {
    const repo = loadRepo(path.join(root, "packages", "lib"), undefined, "vue");
    assert.ok(repo.aliases.some((alias) => alias.prefix === "@/"));
    assert.deepEqual(
      repo.aliases.filter((alias) => alias.prefix === "@weg/"),
      [],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("aliasMatches bindet Präfixe ohne Schrägstrich nur an Segmentgrenzen", () => {
  const cases: [string, string, boolean][] = [
    ["", "@testing-library/react", true],
    ["@", "@testing-library/react", false],
    ["@", "@", true],
    ["@utils", "@utils", true],
    ["@utils", "@utils/x", true],
    ["@utils", "@utilsx", false],
    ["@/", "@/types", true],
    ["tdesign-mobile-vue", "tdesign-mobile-vue/es/locale/x", true],
  ];
  for (const [prefix, spec, expected] of cases) {
    assert.equal(aliasMatches({ prefix }, spec), expected, `${prefix} | ${spec}`);
  }
});

test("liest resolve.alias aus der Vite-Config in Objekt- und Array-Form", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "vite.config.ts": [
      "import { fileURLToPath, URL } from 'node:url';",
      "import path from 'node:path';",
      "export default defineConfig({",
      "  resolve: {",
      "    alias: {",
      "      '@': fileURLToPath(new URL('./app', import.meta.url)),",
      "      '~lib': path.resolve(__dirname, 'lib'),",
      "      vendor: path.resolve(__dirname, 'node_modules/vendor'),",
      "    },",
      "  },",
      "});",
    ].join("\n"),
    "vitest.config.mts": [
      "export default {",
      "  test: { alias: [{ find: '@shared', replacement: `${__dirname}/shared` }] },",
      "};",
    ].join("\n"),
    "app/components/Button.ts": "export const Button = {};\n",
    "lib/format.ts": "export const format = () => '';\n",
    "node_modules/vendor/x.ts": "export const x = 1;\n",
    "shared/index.ts": "export const shared = 1;\n",
    "tests/Button.spec.ts": "",
  });
  try {
    assert.equal(
      resolved(root, "tests/Button.spec.ts", "@/components/Button"),
      path.join("app", "components", "Button.ts"),
    );
    assert.equal(
      resolved(root, "tests/Button.spec.ts", "~lib/format"),
      path.join("lib", "format.ts"),
    );
    assert.equal(
      resolved(root, "tests/Button.spec.ts", "@shared/index"),
      path.join("shared", "index.ts"),
    );
    assert.equal(resolved(root, "tests/Button.spec.ts", "vendor/x"), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tsconfig-Pfade gehen Vite-Aliasen mit demselben Präfix vor", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
    "vite.config.js": [
      "const { resolve } = require('path');",
      "module.exports = { resolve: { alias: { '@': resolve(__dirname, 'legacy') } } };",
    ].join("\n"),
    "src/util.ts": "export const current = 1;\n",
    "legacy/util.ts": "export const legacy = 1;\n",
    "tests/util.spec.ts": "",
  });
  try {
    assert.equal(resolved(root, "tests/util.spec.ts", "@/util"), path.join("src", "util.ts"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ignoriert nicht statisch auswertbare Vite-Aliase", () => {
  const root = fixture({
    "package.json": PACKAGE_JSON,
    "vite.config.ts": [
      "const base = process.env.BASE;",
      "export default { resolve: { alias: [",
      "  { find: /^~(.*)$/, replacement: 'lib/$1' },",
      "  { find: 'dyn', replacement: base },",
      "] } };",
    ].join("\n"),
    "lib/x.ts": "export const x = 1;\n",
    "tests/x.spec.ts": "",
  });
  try {
    assert.equal(resolved(root, "tests/x.spec.ts", "dyn/x"), undefined);
    assert.equal(resolved(root, "tests/x.spec.ts", "~x"), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("baseUrl-Importe werden über die Verzeichnissegmente der Bündeldateien als Präfixe abgebildet", () => {
  const root = fixture({
    ".git/HEAD": "ref: refs/heads/main\n",
    "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "src" } }),
    "src/Apps/Order/Order.tsx": "export {};\n",
  });
  try {
    assert.deepEqual(readBaseUrls(root), ["src"]);
    const aliases = baseUrlSegmentAliases(
      readBaseUrls(root),
      [
        "src/Apps/Order/Order.tsx",
        "src/Components/Button.tsx",
        "src/Components/Link.tsx",
        "src/index.ts",
        "src/lodash/debounce.ts",
        "src/fs/read.ts",
        "src/@/x.ts",
        "lib/Other/y.ts",
      ],
      { prefixes: ["@/", "Components/"], packages: ["lodash"] },
    );
    assert.deepEqual(aliases, [{ prefix: "Apps/", target: "src/Apps" }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ohne baseUrl entstehen keine Segment-Aliase", () => {
  assert.deepEqual(
    baseUrlSegmentAliases([], ["src/Apps/a.ts"], { prefixes: [], packages: [] }),
    [],
  );
  assert.deepEqual(
    baseUrlSegmentAliases(["."], ["Apps/a.ts", "b.ts"], { prefixes: [], packages: [] }),
    [{ prefix: "Apps/", target: "Apps" }],
  );
});
