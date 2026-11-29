import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  ambientTypePackages,
  bundleRelPath,
  workspaceAliases,
  missingFrozenTestImports,
  pnpmLockVersion,
  scaffoldPackageJson,
  yarnLockVersion,
} from "./materialize.js";

const lock = [
  '"@scope/pkg@^1.0.0", "@scope/pkg@~1.2.0":',
  '  version "1.2.3"',
  '  resolved "https://registry.invalid/pkg.tgz"',
  "",
  "plain@^4.0.0:",
  "  version 4.5.6",
  "",
].join("\n");

test("yarnLockVersion liest gequotete Mehrfachselektoren und unquoted Versionen", () => {
  assert.equal(yarnLockVersion(lock, "@scope/pkg"), "1.2.3");
  assert.equal(yarnLockVersion(lock, "plain"), "4.5.6");
});

const berryLock = [
  "__metadata:",
  "  version: 8",
  "  cacheKey: 10c0",
  "",
  '"@scope/pkg@npm:^1, @scope/pkg@npm:^1.2.0":',
  "  version: 1.2.3",
  '  resolution: "@scope/pkg@npm:1.2.3"',
  "",
  '"vitest-mock@npm:^2.0.0":',
  "  version: 2.0.1",
  '  resolution: "vitest-mock@npm:2.0.1"',
  "",
  '"vitest@npm:^4.1.11":',
  "  version: 4.1.11",
  '  resolution: "vitest@npm:4.1.11"',
  "",
].join("\n");

test("yarnLockVersion liest Yarn-Berry-Blöcke mit Doppelpunkt-Versionen", () => {
  assert.equal(yarnLockVersion(berryLock, "@scope/pkg"), "1.2.3");
  assert.equal(yarnLockVersion(berryLock, "vitest"), "4.1.11");
  assert.equal(yarnLockVersion(berryLock, "vitest-mock"), "2.0.1");
});

test("yarnLockVersion liefert für fehlende Pakete linear undefined", () => {
  assert.equal(yarnLockVersion(lock.repeat(10_000), "missing"), undefined);
});

test("pnpmLockVersion verwechselt ein Paket nicht mit seinem @types-Paket", () => {
  const pnpmLock = [
    "packages:",
    "  '@types/lodash@4.17.24':",
    "    resolution: {}",
    "  lodash@4.18.1:",
    "    resolution: {}",
    "  '@scope/pkg@2.3.4':",
    "    resolution: {}",
  ].join("\n");
  assert.equal(pnpmLockVersion(pnpmLock, "lodash"), "4.18.1");
  assert.equal(pnpmLockVersion(pnpmLock, "@scope/pkg"), "2.3.4");
  assert.equal(pnpmLockVersion(pnpmLock, "missing"), undefined);
});

test("missingFrozenTestImports erkennt eine existierende, aber nicht gebundene Fixture", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "materialize-test-import-"));
  try {
    fs.mkdirSync(path.join(root, "__tests__/__fixtures__"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "__tests__/navigation.spec.tsx"),
      'import { nodes } from "./__fixtures__/nodes";\n',
    );
    fs.writeFileSync(
      path.join(root, "__tests__/__fixtures__/nodes.tsx"),
      "export const nodes = [];\n",
    );

    assert.deepEqual(
      missingFrozenTestImports(
        root,
        ["__tests__/navigation.spec.tsx"],
        ["__tests__/navigation.spec.tsx"],
      ),
      ["__tests__/navigation.spec.tsx: ./__fixtures__/nodes"],
    );
    assert.deepEqual(
      missingFrozenTestImports(
        root,
        ["__tests__/navigation.spec.tsx"],
        ["__tests__/navigation.spec.tsx", "__tests__/__fixtures__/nodes.tsx"],
      ),
      [],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const declaredMitAmbient: Record<string, string> = {
  "@dcloudio/types": "^3.4.8",
  "mini-types": "^0.1.7",
  "@uni-helper/uni-types": "^1.0.0",
  "miniprogram-api-typings": "^3.12.0",
  "@types/node": "^20.0.0",
  "vue-tsc": "^2.0.0",
  vitest: "^2.1.8",
};

function tsconfigRepo(text: string | null): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "materialize-test-tsconfig-"));
  if (text !== null) fs.writeFileSync(path.join(root, "tsconfig.json"), text);
  return root;
}

test("ambientTypePackages nimmt nur deklarierte, framework-agnostische Ambient-Pakete", () => {
  const root = tsconfigRepo(
    [
      "{",
      "  // Kommentar im tsconfig",
      '  "compilerOptions": {',
      '    "types": [',
      '      "node",',
      '      "@dcloudio/types",',
      '      "mini-types",',
      '      "@uni-helper/uni-types",',
      '      "@types/node",',
      '      "vue-tsc",',
      '      "vitest/jsdom",',
      "    ],",
      "  },",
      "}",
    ].join("\n"),
  );
  assert.deepEqual(ambientTypePackages(root, declaredMitAmbient), [
    "@dcloudio/types",
    "mini-types",
  ]);
});

test("ambientTypePackages liefert ohne tsconfig und bei kaputter tsconfig eine leere Liste", () => {
  assert.deepEqual(ambientTypePackages(tsconfigRepo(null), declaredMitAmbient), []);
  assert.deepEqual(
    ambientTypePackages(tsconfigRepo("{ dies ist kein json"), declaredMitAmbient),
    [],
  );
});

test("scaffoldPackageJson trägt Ambient-Typpakete mit der deklarierten Version ein", () => {
  const pkg = scaffoldPackageJson(
    "react",
    "S1",
    declaredMitAmbient,
    [],
    ["@dcloudio/types", "mini-types"],
    () => {},
  ) as { devDependencies: Record<string, string>; dependencies: Record<string, string> };
  assert.equal(pkg.devDependencies["@dcloudio/types"], "^3.4.8");
  assert.equal(pkg.devDependencies["mini-types"], "^0.1.7");
  assert.equal(pkg.devDependencies["@types/node"], "^20.0.0");
  assert.equal(pkg.dependencies["@dcloudio/types"], undefined);
});

test("missingFrozenTestImports löst .js-Specifier auf die .ts-Datei auf", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-materialize-test-"));
  try {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/helper.ts"), "export const helper = 1;\n");
    fs.writeFileSync(
      path.join(root, "src/a.test.ts"),
      'import { helper } from "./helper.js";\nexport const t = helper;\n',
    );
    assert.deepEqual(
      missingFrozenTestImports(root, ["src/a.test.ts"], ["src/helper.ts", "src/a.test.ts"]),
      [],
    );
    assert.deepEqual(missingFrozenTestImports(root, ["src/a.test.ts"], ["src/a.test.ts"]), [
      "src/a.test.ts: ./helper.js",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ambientTypePackages installiert für types: ["node"] nie die Node-Binary', () => {
  const root = tsconfigRepo(JSON.stringify({ compilerOptions: { types: ["node", "jest"] } }));
  assert.deepEqual(ambientTypePackages(root, { node: "^18.12.1", jest: "^29.7.0" }), ["jest"]);
});

test("bundleRelPath legt Workspace-Dateien außerhalb der Paketwurzel unter __workspace__ ab", () => {
  const repo = path.join(os.tmpdir(), "ws-repo");
  const pkg = path.join(repo, "packages", "components");
  assert.equal(bundleRelPath(repo, pkg, "switch/src/switch.ts"), "switch/src/switch.ts");
  assert.equal(
    bundleRelPath(repo, pkg, "../utils/index.ts"),
    "__workspace__/packages/utils/index.ts",
  );
  assert.equal(bundleRelPath(repo, pkg, "../.."), "__workspace__");
  assert.equal(bundleRelPath(repo, pkg, "../../"), "__workspace__");
  assert.throws(() => bundleRelPath(repo, pkg, "../../../outside.ts"), /verlässt das Repository/);
});

test("workspaceAliases bindet das eigene Paket an die Paketwurzel und Geschwister an __workspace__", () => {
  const repo = path.join(os.tmpdir(), "ws-repo");
  const pkg = path.join(repo, "packages", "components");
  assert.deepEqual(
    workspaceAliases(repo, pkg, [
      { prefix: "@onionl-ui/", target: ".." },
      { prefix: "onionl-ui", target: "" },
      { prefix: "@element-plus/utils", target: "../utils" },
      { prefix: "@/", target: "src" },
      { prefix: "@shell/", target: "../.." },
    ]),
    [
      { prefix: "@onionl-ui/components", target: "" },
      { prefix: "@onionl-ui/", target: "__workspace__/packages" },
      { prefix: "onionl-ui", target: "" },
      { prefix: "@element-plus/utils", target: "__workspace__/packages/utils" },
      { prefix: "@/", target: "src" },
      { prefix: "@shell/packages/components", target: "" },
      { prefix: "@shell/", target: "__workspace__" },
    ],
  );
});
