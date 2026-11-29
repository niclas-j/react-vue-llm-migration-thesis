import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { lockedPackage } from "./lockfile-peers.js";
import {
  staticGateRulesSha256,
  STATIC_GATE_RULES,
  type PeerSnapshot,
} from "./static-gate-rules.js";
import {
  changedLines,
  classifyBaselineRedKind,
  classifyCollectionDiagnostic,
  configSetupFiles,
  createStaticGateContext,
  createTreeReader,
  evaluateStaticGates,
  isFrameworkOnlyLine,
  majorVersion,
  optionBlockLines,
  packageDiffIssues,
  rangeAdmitsMajor,
  removedPackageCoupling,
  s1SymbolText,
  sizeGateIssues,
  withoutTestInfra,
  type StaticGateResult,
  type StaticGateSymbol,
} from "./static-gates.js";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "static-gates", "vue-app.json");

function materialize(extra: { after?: Record<string, string> } = {}): {
  beforeDir: string;
  afterDir: string;
} {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as {
    before: Record<string, string>;
    after: Record<string, string>;
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "static-gates-"));
  const write = (tree: string, files: Record<string, string>): string => {
    const dir = path.join(root, tree);
    // The extractor's alias reader walks up to the nearest .git; mark each tree as a repo root.
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    return dir;
  };
  return {
    beforeDir: write("before", fixture.before),
    afterDir: write("after", { ...fixture.after, ...extra.after }),
  };
}

function context(extra?: { after?: Record<string, string> }) {
  const { beforeDir, afterDir } = materialize(extra);
  return createStaticGateContext({
    direction: "vue-2-to-3",
    beforeDir,
    afterDir,
    beforeSha: null,
    afterSha: null,
    renames: new Map([["tests/Old.spec.ts", "tests/old/Old.spec.ts"]]),
  });
}

function symbol(id: string, files: string[], testFiles: string[]): StaticGateSymbol {
  return {
    id,
    afterFiles: files,
    beforeFiles: files,
    filePairs: files.map((file) => ({
      after: file,
      before: file,
      matchMethod: "exact-path",
      ambiguous: false,
    })),
    testFiles,
  };
}

const hello = symbol(
  "S2:src/components/Hello.vue#Hello",
  ["src/components/Hello.vue", "src/utils/greet.ts"],
  ["tests/Hello.spec.ts"],
);

function nonPass(result: StaticGateResult) {
  return result.checks
    .filter((check) => check.result !== "pass")
    .map((check) => `${check.gate}:${check.result}:${check.reason}`)
    .sort();
}

function check(result: StaticGateResult, reason: string) {
  const found = result.checks.find((entry) => entry.reason === reason);
  assert.ok(found, `missing check ${reason}: ${JSON.stringify(result.checks)}`);
  return found;
}

test("Vue SFC with <script setup lang=ts>, tsconfig alias and framework-only test diff passes", () => {
  const result = evaluateStaticGates(hello, context());
  assert.deepEqual(nonPass(result), []);
  assert.equal(result.outcome, "pass");
  assert.equal(check(result, "test-framework-only").result, "pass");
  assert.equal(result.rulesSha256, staticGateRulesSha256());
});

test("G0 rejects ambiguous or unpaired closure files", () => {
  const ambiguous: StaticGateSymbol = {
    ...hello,
    filePairs: hello.filePairs.map((pair, index) =>
      index === 1 ? { ...pair, ambiguous: true } : pair,
    ),
  };
  const result = evaluateStaticGates(ambiguous, context());
  assert.equal(result.outcome, "reject");
  assert.deepEqual(check(result, "closure-unpaired").details, { files: ["src/utils/greet.ts"] });
  const unpaired = evaluateStaticGates(
    { ...hello, filePairs: [{ ...hello.filePairs[0] }, { ...hello.filePairs[1], before: null }] },
    context(),
  );
  assert.equal(unpaired.outcome, "reject");
});

test("G1 drops config-named and pattern-matched test infrastructure from the closure", () => {
  const ctx = context();
  assert.deepEqual([...ctx.configSetupFiles], ["tests/custom-setup.ts"]);
  const withInfra: StaticGateSymbol = {
    ...hello,
    afterFiles: [...hello.afterFiles, "src/setupTests.ts", "tests/custom-setup.ts"],
    filePairs: [
      ...hello.filePairs,
      { after: "src/setupTests.ts", before: null, ambiguous: false },
      { after: "tests/custom-setup.ts", before: null, ambiguous: false },
    ],
  };
  const result = evaluateStaticGates(withInfra, ctx);
  assert.equal(result.outcome, "pass");
  assert.equal(result.closureChangedByG1, true);
  assert.deepEqual(result.removedByG1, ["src/setupTests.ts", "tests/custom-setup.ts"]);
  assert.deepEqual(
    withoutTestInfra(
      ["src/a.ts", "jest.config.js", "src/__mocks__/x.ts", "vite.config.ts", "src/setupTests.ts"],
      new Set(),
      "src/setupTests.ts",
    ),
    ["src/a.ts", "src/setupTests.ts"],
  );

  const entry = evaluateStaticGates(
    symbol("S1:src/setupTests.ts#setup", ["src/setupTests.ts"], []),
    ctx,
  );
  assert.equal(entry.outcome, "reject");
  assert.equal(check(entry, "entry-is-test-infra").result, "reject");
});

test("G1 flags an eslint plugin that runs during transform", () => {
  const ctx = context({
    after: {
      "vite.config.ts":
        "import eslint from 'vite-plugin-eslint';\nexport default { plugins: [eslint()] };\n",
    },
  });
  assert.deepEqual(ctx.lintInTransform, ["vite-plugin-eslint"]);
  const result = evaluateStaticGates(hello, ctx);
  assert.equal(result.outcome, "flag");
  assert.deepEqual(nonPass(result), ["G1:flag:lint-in-transform"]);
});

test("G2 rejects an import whose target moved away (exact-path miss) and flags the rest", () => {
  const ctx = context();
  const moved = evaluateStaticGates(
    symbol("S1:src/widgets/Old.ts#old", ["src/widgets/Old.ts"], ["tests/Old.spec.ts"]),
    ctx,
  );
  assert.equal(moved.outcome, "reject");
  assert.deepEqual(check(moved, "import-target-removed").details, {
    file: "src/widgets/Old.ts",
    specifier: "./format",
    beforeTarget: "src/widgets/format.ts",
  });
  // The renamed test file is found through the rename map and is unchanged.
  assert.equal(check(moved, "test-unchanged").result, "pass");

  const misc = evaluateStaticGates(symbol("S1:src/misc.ts#misc", ["src/misc.ts"], []), ctx);
  assert.equal(misc.outcome, "reject");
  assert.deepEqual(nonPass(misc), [
    "G2:flag:asset-removed",
    "G2:flag:import-unresolved",
    "G7:reject:size-entry-loc",
  ]);
});

test("G3 follows export * and rejects a missing sibling import", () => {
  const result = evaluateStaticGates(
    symbol("S3:src/lib/index.ts#lib", ["src/lib/index.ts"], ["tests/consumer.spec.ts"]),
    context(),
  );
  assert.equal(result.outcome, "reject");
  assert.deepEqual(check(result, "sibling-import-missing").details, {
    importer: "src/consumer.ts",
    module: "src/lib/index.ts",
    specifier: "./lib",
    names: ["mul"],
  });
});

test("G4 rejects a missing test import and flags new test ids", () => {
  const result = evaluateStaticGates(
    symbol(
      "S1:src/components/Badge.ts#badge",
      ["src/components/Badge.ts"],
      ["tests/Badge.spec.ts"],
    ),
    context(),
  );
  assert.equal(result.outcome, "reject");
  assert.deepEqual(nonPass(result), [
    "G4:flag:test-id-new",
    "G4:reject:test-import-missing",
    "G5:flag:dependency-undeclared",
    "G6:flag:test-changed-beyond-framework",
    "G7:reject:size-entry-loc",
  ]);
  assert.deepEqual((check(result, "test-import-missing").details as any).names, ["badgeLabel"]);
  assert.deepEqual(check(result, "test-id-new").details, { ids: ["badge-label"] });
  const g6 = check(result, "test-changed-beyond-framework").details as any;
  assert.equal(g6.nonFrameworkLines > 0, true);
  assert.equal(g6.samples.length <= STATIC_GATE_RULES.g6SampleLines, true);
});

test("G5 flags upgrade-coupled removals, keeps successors and suffix variants, flags co-upgrades", () => {
  const result = evaluateStaticGates(
    symbol("S3:src/store/index.ts#store", ["src/store/index.ts"], ["tests/Store.spec.ts"]),
    context(),
  );
  const g5 = result.checks.filter((entry) => entry.gate === "G5");
  assert.deepEqual(
    g5.map((entry) => [entry.result, entry.reason, (entry.details as any).package]),
    [
      ["flag", "co-upgraded-dependency", "moment"],
      ["flag", "dependency-removed-coupled", "vuex"],
    ],
  );
  assert.equal(
    (check(result, "dependency-removed-coupled").details as any).coupledBy,
    "upgrade-coupled",
  );
  assert.equal(check(result, "test-added").result, "flag");
  assert.equal(result.outcome, "reject");
});

test("G5 successor and framework-suffix rules", () => {
  const after = new Map([
    ["react", "^18.2.0"],
    ["@testing-library/react", "^13.0.0"],
    ["codap-formulas", "^2.0.0"],
    ["formik", "^2.0.0"],
  ]);
  const before = new Map([
    ["react", "^17.0.2"],
    ["@testing-library/react-hooks", "^7.0.0"],
    ["codap-formulas-react17", "^1.0.0"],
    ["formik", "^1.0.0"],
    ["redux-saga", "^1.0.0"],
  ]);
  const issues = packageDiffIssues(
    "react-17-to-18",
    new Map([
      ["react", ["a.tsx"]],
      ["@testing-library/react-hooks", ["a.test.tsx"]],
      ["codap-formulas-react17", ["a.tsx"]],
      ["formik", ["a.tsx"]],
      ["redux-saga", ["a.tsx"]],
    ]),
    after,
    before,
  );
  assert.deepEqual(
    issues.map((issue) => [issue.reason, (issue.details as any).package]),
    [
      ["co-upgraded-dependency", "formik"],
      ["dependency-removed", "redux-saga"],
    ],
  );
  assert.equal(majorVersion("npm:@vue/compat@^3.1.0"), 3);
  assert.equal(majorVersion("workspace:*"), null);
  assert.equal(majorVersion(">=16.8 || ^17"), 16);
});

test("G6 line diff ignores whitespace and comments and recognises framework-only lines", () => {
  assert.deepEqual(changedLines(["a", "b", "c"], ["a", "x", "c"]), {
    removed: ["b"],
    added: ["x"],
  });
  assert.equal(
    isFrameworkOnlyLine("import { render } from '@testing-library/react';", "react-17-to-18"),
    true,
  );
  assert.equal(isFrameworkOnlyLine("act(() => root.render(<App />));", "react-17-to-18"), true);
  assert.equal(isFrameworkOnlyLine("expect(total).toBe(3);", "react-17-to-18"), false);
  assert.equal(isFrameworkOnlyLine("const wrapper = shallowMount(Foo)", "vue-2-to-3"), true);
  assert.equal(isFrameworkOnlyLine("mounted() {", "vue-2-to-3"), false);
});

test("config setup files resolve <rootDir> paths from package.json#jest", () => {
  const { afterDir } = materialize();
  assert.deepEqual(configSetupFiles(createTreeReader(afterDir), "."), ["tests/custom-setup.ts"]);
});

test("baseline red kind on real diagnostic lines", () => {
  const typecheck = [
    "/work/packages/zent/__tests__/breadcrumb.spec.jsx:   ● Test suite failed to run",
    "",
    "    src/breadcrumb/Breadcrumb.tsx:169:24 - error TS2339: Property 'children' does not exist on type 'Readonly<IBreadcrumbProps>'.",
    "",
    "    169     const { className, children = null, style } = this.props;",
  ].join("\n");
  assert.equal(classifyCollectionDiagnostic(typecheck), "collection-typecheck");
  assert.equal(
    classifyCollectionDiagnostic(
      "src/useFormState.ts:65:6 - error TS7006: Parameter 'value' implicitly has an 'any' type.",
    ),
    "collection-typecheck",
  );
  assert.equal(
    classifyCollectionDiagnostic(
      "Cannot find module './InfiniteLoader' from 'assets/components/LogEventSource.vue'",
    ),
    "collection-runtime",
  );
  assert.equal(
    classifyCollectionDiagnostic(
      "TypeError: Cannot read properties of undefined (reading 'extend')",
    ),
    "collection-runtime",
  );
  assert.equal(
    classifyCollectionDiagnostic(
      `${typecheck}\nTypeError: Cannot read properties of undefined (reading 'extend')`,
    ),
    "collection-runtime",
  );
  assert.equal(
    classifyBaselineRedKind({ pass: false, failureReason: "assertion-fail", diagnostic: null }),
    "assertion",
  );
  assert.equal(
    classifyBaselineRedKind({ pass: false, failureReason: "pretest-failed", diagnostic: null }),
    "pretest",
  );
  assert.equal(
    classifyBaselineRedKind({ pass: false, failureReason: "collection", diagnostic: typecheck }),
    "collection-typecheck",
  );
  assert.equal(classifyBaselineRedKind({ pass: true, failureReason: null }), null);
});

test("the rules hash changes with every rule", () => {
  const changed = {
    ...STATIC_GATE_RULES,
    rejectReasons: [...STATIC_GATE_RULES.rejectReasons, "x"],
  };
  assert.notEqual(staticGateRulesSha256(changed), staticGateRulesSha256());
  assert.equal(staticGateRulesSha256(), staticGateRulesSha256(STATIC_GATE_RULES));
});

const reader = (files: Record<string, string>) => ({ read: (rel: string) => files[rel] ?? null });

test("G5 coupled removal: peer dependencies from package-lock, pnpm and yarn berry lockfiles", () => {
  const npmLock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "node_modules/vue-clipboard-plus": {
        version: "1.2.0",
        peerDependencies: { vue: "^2.6.0" },
      },
      "node_modules/plain-lib": { version: "4.0.1" },
    },
  });
  const npm = lockedPackage(reader({ "package-lock.json": npmLock }), ".", "vue-clipboard-plus");
  assert.deepEqual(npm, {
    version: "1.2.0",
    peerDependencies: { vue: "^2.6.0" },
    source: "package-lock",
  });
  const coupled = removedPackageCoupling("vue-2-to-3", "vue-clipboard-plus", "^1.0.0", npm);
  assert.equal(coupled.coupled, true);
  assert.equal(coupled.peerSource, "lockfile");
  assert.deepEqual(coupled.excludingPeers, { vue: "^2.6.0" });
  const plain = lockedPackage(reader({ "package-lock.json": npmLock }), ".", "plain-lib");
  assert.equal(removedPackageCoupling("vue-2-to-3", "plain-lib", "^4.0.0", plain).coupled, false);

  const pnpm = [
    "lockfileVersion: '6.0'",
    "",
    "packages:",
    "",
    "  /react-sortable-hoc@1.11.0(react-dom@17.0.2)(react@17.0.2):",
    "    resolution: {integrity: sha512-x}",
    "    peerDependencies:",
    "      react: ^16.3.0 || ^17.0.0",
    "      react-dom: ^16.3.0 || ^17.0.0",
    "    dev: false",
    "",
  ].join("\n");
  const fromPnpm = lockedPackage(
    reader({ "pnpm-lock.yaml": pnpm }),
    ".",
    "react-sortable-hoc",
    "^1.11.0",
  );
  assert.equal(fromPnpm?.version, "1.11.0");
  assert.deepEqual(fromPnpm?.peerDependencies, {
    react: "^16.3.0 || ^17.0.0",
    "react-dom": "^16.3.0 || ^17.0.0",
  });
  assert.equal(
    removedPackageCoupling("react-17-to-18", "react-sortable-hoc", "^1.11.0", fromPnpm).coupled,
    true,
  );

  const berry = [
    "__metadata:",
    "  version: 6",
    "",
    '"vue-js-modal@npm:^1.3.31":',
    "  version: 1.3.35",
    "  peerDependencies:",
    "    vue: ^2.6.0",
    "  languageName: node",
    "",
  ].join("\n");
  const fromBerry = lockedPackage(reader({ "yarn.lock": berry }), ".", "vue-js-modal", "^1.3.31");
  assert.equal(fromBerry?.version, "1.3.35");
  assert.deepEqual(fromBerry?.peerDependencies, { vue: "^2.6.0" });

  const yarnV1 = [
    '"vue-js-modal@^1.3.31":',
    '  version "1.3.35"',
    '  resolved "https://registry.yarnpkg.com/x"',
    "",
  ].join("\n");
  const fromYarn = lockedPackage(reader({ "yarn.lock": yarnV1 }), ".", "vue-js-modal", "^1.3.31");
  assert.deepEqual(fromYarn, { version: "1.3.35", peerDependencies: null, source: "yarn" });
});

test("G5 coupled removal: snapshot fallback, missing entry and an admitting range stay rejects", () => {
  const snapshot: PeerSnapshot = {
    schemaVersion: "version-static-gate-peer-snapshot-v1",
    packages: {
      "vue-js-modal@1.3.35": { version: "1.3.35", peerDependencies: { vue: "^2.6.0" } },
      "vue-any@^2.0.0": { version: "2.1.0", peerDependencies: { vue: "^2.0.0 || ^3.0.0" } },
    },
  };
  const yarnOnly = { version: "1.3.35", peerDependencies: null, source: "yarn" as const };
  const fromSnapshot = removedPackageCoupling(
    "vue-2-to-3",
    "vue-js-modal",
    "^1.3.31",
    yarnOnly,
    snapshot,
  );
  assert.equal(fromSnapshot.coupled, true);
  assert.equal(fromSnapshot.peerSource, "snapshot");
  assert.equal(fromSnapshot.beforeVersion, "1.3.35");

  const byRange = removedPackageCoupling("vue-2-to-3", "vue-any", "^2.0.0", null, snapshot);
  assert.equal(byRange.peerSource, "snapshot");
  assert.equal(byRange.coupled, false);

  const missing = removedPackageCoupling("vue-2-to-3", "vue-unknown", "^1.0.0", null, snapshot);
  assert.deepEqual(missing, {
    coupled: false,
    basis: null,
    beforeVersion: null,
    peerSource: "none",
  });

  assert.equal(rangeAdmitsMajor("^2.6.0", 3), false);
  assert.equal(rangeAdmitsMajor("^2.0.0 || ^3.0.0-0", 3), true);
  assert.equal(rangeAdmitsMajor(">=16.8.0", 18), true);
  assert.equal(rangeAdmitsMajor("not a range", 18), true);

  const issues = packageDiffIssues(
    "vue-2-to-3",
    new Map([
      ["vue-any", ["a.ts"]],
      ["vue-class-component", ["a.ts"]],
    ]),
    new Map([["vue", "^3.2.0"]]),
    new Map([
      ["vue", "^2.6.0"],
      ["vue-any", "^2.0.0"],
      ["vue-class-component", "^7.2.0"],
    ]),
    () => ({ version: "2.1.0", peerDependencies: { vue: "^2.0.0 || ^3.0.0" }, source: "pnpm" }),
  );
  assert.deepEqual(
    issues.map((issue) => [issue.reason, (issue.details as any).package]),
    [
      ["dependency-removed", "vue-any"],
      ["dependency-removed-coupled", "vue-class-component"],
    ],
  );
  assert.equal((issues[0].details as any).beforeVersion, "2.1.0");
});

test("G5 rename rules: trailing source major and vue-i18n-composable successor", () => {
  const issues = packageDiffIssues(
    "vue-2-to-3",
    new Map([
      ["vue-clipboard2", ["a.ts"]],
      ["vue-qrcode2", ["a.ts"]],
      ["vue-i18n-composable", ["a.ts"]],
    ]),
    new Map([
      ["vue-clipboard3", "^2.0.0"],
      ["vue-qrcode", "^1.0.0"],
      ["vue-i18n", "^9.0.0"],
    ]),
    new Map([
      ["vue-clipboard2", "^0.3.1"],
      ["vue-qrcode2", "^1.0.0"],
      ["vue-i18n-composable", "^1.0.0"],
    ]),
  );
  assert.deepEqual(issues, []);
  const react = packageDiffIssues(
    "react-17-to-18",
    new Map([["enzyme-adapter-react-17", ["a.test.tsx"]]]),
    new Map([["enzyme-adapter-react-18", "^1.0.0"]]),
    new Map([["enzyme-adapter-react-17", "^1.0.0"]]),
  );
  assert.deepEqual(react, []);
});

test("G1 generic *.config.* matches only at the package root", () => {
  const files = ["src/theme/palette.config.ts", "app.config.ts", "web/site.config.js", "web/a.ts"];
  assert.deepEqual(withoutTestInfra(files, new Set(), "web/a.ts", "web"), [
    "src/theme/palette.config.ts",
    "app.config.ts",
    "web/a.ts",
  ]);
  assert.deepEqual(withoutTestInfra(files, new Set(), "web/a.ts"), [
    "src/theme/palette.config.ts",
    "web/site.config.js",
    "web/a.ts",
  ]);
  assert.deepEqual(
    withoutTestInfra(["src/eslint.config.js", "src/playwright.config.ts"], new Set(), "x"),
    [],
  );
});

test("G6 treats punctuation as neutral, option blocks as framework-only and weak tokens narrowly", () => {
  assert.equal(isFrameworkOnlyLine("});", "vue-2-to-3"), true);
  assert.equal(isFrameworkOnlyLine("new Vue({", "vue-2-to-3"), true);
  assert.equal(isFrameworkOnlyLine("const Ctor = Vue.extend(Foo)", "vue-2-to-3"), true);
  assert.equal(isFrameworkOnlyLine("hydrateRoot(container, <App />)", "react-17-to-18"), true);
  const before = [
    "const vm = new Vue({",
    "router,",
    "store,",
    "el: '#app',",
    "render: h => h(App)",
    "});",
    "router,",
  ];
  const blocks = optionBlockLines(before, "vue-2-to-3");
  assert.equal(blocks.has("router,"), true);
  assert.equal(blocks.has("el: '#app',"), true);
  assert.equal(isFrameworkOnlyLine("router,", "vue-2-to-3"), false);
  assert.equal(isFrameworkOnlyLine("router,", "vue-2-to-3", { inOptionBlock: true }), true);
  assert.equal(
    isFrameworkOnlyLine("expect(a).toBe(1)", "vue-2-to-3", { inOptionBlock: true }),
    false,
  );

  assert.equal(isFrameworkOnlyLine("render(<Foo total={3} />);", "react-17-to-18"), false);
  assert.equal(
    isFrameworkOnlyLine("render(<Foo total={3} />);", "react-17-to-18", {
      counterparts: new Set(["(<Foo total={3} />);"]),
    }),
    true,
  );
  assert.equal(
    isFrameworkOnlyLine("await waitFor(() => expect(x).toBe(2));", "react-17-to-18", {
      counterparts: new Set(["await (() => expect(x).toBe(1));"]),
    }),
    false,
  );
});

test("G7 size gate counts before entry LOC and closure plus test tokens", () => {
  const ctx = context();
  const small = sizeGateIssues(
    ctx,
    symbol("S1:src/misc.ts#misc", ["src/misc.ts"], ["tests/Hello.spec.ts"]),
  );
  assert.equal(small.values.entryLoc, 1);
  assert.deepEqual(
    small.issues.map((issue) => issue.reason),
    ["size-entry-loc"],
  );
  assert.equal(small.values.totalTokens, small.values.bundleTokens + small.values.testTokens);
  const program = sizeGateIssues(ctx, symbol("S4:src/misc.ts#misc", ["src/misc.ts"], []));
  assert.deepEqual(program.issues, []);
  const { beforeDir, afterDir } = materialize({ after: {} });
  fs.writeFileSync(
    path.join(beforeDir, "src/misc.ts"),
    "export const x = 'a b c d';\n".repeat(4000),
  );
  const large = sizeGateIssues(
    createStaticGateContext({
      direction: "vue-2-to-3",
      beforeDir,
      afterDir,
      beforeSha: null,
      afterSha: null,
      renames: new Map(),
    }),
    symbol("S2:src/misc.ts#misc", ["src/misc.ts"], []),
  );
  assert.deepEqual(
    large.issues.map((issue) => issue.reason),
    ["size-bundle-tokens"],
  );
});

test("G7 counts the LOC of an S1 hook's declaration, not of its whole entry file", () => {
  const hook = [
    "export function useCounter() {",
    "  const count = ref(0);",
    "  return { count };",
    "}",
  ].join("\n");
  const filler = Array.from({ length: 20 }, (_, i) => `export const value${i} = ${i};`);
  const file = [...filler, hook, "export default useCounter;"].join("\n");
  const { beforeDir, afterDir } = materialize({ after: {} });
  fs.writeFileSync(path.join(beforeDir, "src/misc.ts"), file);
  const ctx = createStaticGateContext({
    direction: "vue-2-to-3",
    beforeDir,
    afterDir,
    beforeSha: null,
    afterSha: null,
    renames: new Map(),
  });
  const s1 = sizeGateIssues(ctx, symbol("S1:src/misc.ts#useCounter", ["src/misc.ts"], []));
  assert.equal(s1.values.entryLoc, 4);
  assert.equal(s1.values.entryLocScope, "symbol");
  assert.deepEqual(
    s1.issues.map((issue) => issue.reason),
    ["size-entry-loc"],
  );
  const s2 = sizeGateIssues(ctx, symbol("S2:src/misc.ts#useCounter", ["src/misc.ts"], []));
  assert.equal(s2.values.entryLoc, 25);
  assert.equal(s2.values.entryLocScope, "file");
  assert.deepEqual(s2.issues, []);
  const missing = sizeGateIssues(ctx, symbol("S1:src/misc.ts#useOther", ["src/misc.ts"], []));
  assert.equal(missing.values.entryLocScope, "file");
  assert.equal(missing.values.entryLoc, 25);

  assert.equal(
    s1SymbolText(
      "src/useFetch.js",
      "const x = 1;\nexport const useFetch = (url) => {\n  return url;\n};\n",
      "useFetch",
    ),
    "export const useFetch = (url) => {\n  return url;\n};",
  );
  assert.equal(
    s1SymbolText("src/useFetch.ts", "export default function () {\n  return 1;\n}\n", "useFetch"),
    "export default function () {\n  return 1;\n}",
  );
});

test("peer snapshot lookups come from lockfile-less removals; npm view picks the highest version", async () => {
  const { wantedPeerLookups, snapshotEntryFromNpmView } = await import("./peer-snapshot.js");
  const row = (details: object) =>
    JSON.stringify({ checks: [{ gate: "G5", reason: "dependency-removed", details }] });
  assert.deepEqual(
    wantedPeerLookups([
      row({ package: "a", before: "^1.0.0", beforeVersion: "1.2.0", peerSource: "none" }),
      row({ package: "b", before: "^2.0.0", beforeVersion: null, peerSource: "none" }),
      row({ package: "c", before: "^1.0.0", beforeVersion: "1.0.0", peerSource: "lockfile" }),
    ]),
    [
      { name: "a", spec: "1.2.0" },
      { name: "b", spec: "^2.0.0" },
    ],
  );
  assert.deepEqual(
    snapshotEntryFromNpmView(
      JSON.stringify([
        { version: "2.0.1", peerDependencies: { vue: "^2.6.0" } },
        { version: "2.1.0", peerDependencies: { vue: "^2.0.0 || ^3.0.0" } },
      ]),
    ),
    { version: "2.1.0", peerDependencies: { vue: "^2.0.0 || ^3.0.0" } },
  );
  assert.deepEqual(snapshotEntryFromNpmView(JSON.stringify("2.0.8")), {
    version: "2.0.8",
    peerDependencies: {},
  });
  assert.deepEqual(snapshotEntryFromNpmView(JSON.stringify({ version: "1.0.0" })), {
    version: "1.0.0",
    peerDependencies: {},
  });
});
