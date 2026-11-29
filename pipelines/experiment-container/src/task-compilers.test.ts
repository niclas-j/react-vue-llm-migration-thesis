import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  MIGRATION_TASK_SCHEMA,
  hashFile,
  parseMigrationTask,
  renderMigrationPromptTemplate,
  sha256,
} from "../../experiment-core/src/index.js";
import {
  compileFrameworkTask,
  compileVersionTask,
  packageDiff,
  resolveFrozenEligibilityArtifact,
} from "./task-compilers.js";
import { loadMigrationPromptProfile } from "../../experiment-core/src/experiment-config.js";
import { loadVersionMigrationPromptTemplate } from "../../version-harness/src/migration-prompt.js";
import { testsOnlyStub } from "./tests-only-stub.js";
import {
  FRAMEWORK_MIGRATION_PROMPT_TEMPLATE,
  migratedFilesBlock,
} from "../../harness/shared/migrate.js";
import type { TestVisibility } from "../../experiment-core/src/test-visibility.js";

const roots: string[] = [];
const versionPrompt = loadVersionMigrationPromptTemplate(
  path.resolve(
    import.meta.dirname,
    "../../experiment-configs/_archiv/version-migration-baseline-v1/prompt.json",
  ),
);

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  roots.push(root);
  return root;
}

function write(root: string, relative: string, content: string): string {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function readTask(bundleRoot: string, taskPath: string) {
  return parseMigrationTask(JSON.parse(fs.readFileSync(path.join(bundleRoot, taskPath), "utf8")));
}

/** The compiled round-based task as the agent solver would read it: tool loop, no repair templates. */
function asAgentTask(task: ReturnType<typeof readTask>): unknown {
  return {
    ...task,
    prompt: { system: task.prompt.system, initial: task.prompt.initial },
    response: { ...task.response, solverMode: "tool-loop", agentToolOutputMaxChars: 20_000 },
  };
}

function frameworkSeal(
  options: {
    closure?: boolean;
    aliases?: { prefix: string; target: string }[];
    jestDomMatcher?: boolean;
    coupledDeps?: boolean;
  } = {},
): string {
  const root = temporary("framework-seal");
  if (options.coupledDeps) {
    const api = (importedName: string, usedIn: string[]) => ({
      importedName,
      kind: "function",
      signature: `${importedName}(): void`,
      usedIn,
    });
    write(
      root,
      "thirdparty.json",
      `${JSON.stringify({
        deps: [
          {
            name: "vue-router",
            version: "4.0.0",
            source: "lockfile",
            frameworkCoupled: true,
            usedApi: [
              api("useRoute", ["closure/src/useCounter.ts"]),
              api("useRouter", ["closure/src/useCounter.ts", "closure/src/inner.ts"]),
              api("onBeforeRouteLeave", ["closure/src/inner.ts"]),
            ],
          },
          {
            name: "pinia",
            version: "2.0.0",
            source: "lockfile",
            frameworkCoupled: true,
            usedApi: [api("defineStore", ["closure/src/useCounter.ts"])],
          },
          { name: "vuex", version: "4.0.0", source: "lockfile", frameworkCoupled: true },
        ],
      })}\n`,
    );
  }
  const assertion = options.jestDomMatcher
    ? "expect(document.body).toBeInTheDocument()"
    : "expect(true).toBe(true)";
  if (options.closure) {
    write(
      root,
      "closure/src/inner.ts",
      'import { computed } from "vue";\nexport const inner = () => computed(() => 1);\n',
    );
    write(root, "closure/src/plain.ts", "export const plain = () => 1;\n");
  }
  write(
    root,
    "meta.json",
    `${JSON.stringify({
      artifactId: "acme__counter__useCounter",
      sourceFramework: "vue",
      targetFramework: "react",
      direction: "vue-to-react",
      stufe: "S1",
      aliases: options.aliases ?? [{ prefix: "@/", target: "src" }],
      provenance: { repo: "acme/counter", repoCommit: "a".repeat(40) },
      features: {},
    })}\n`,
  );
  write(root, "entry.json", '{"file":"src/useCounter.ts","symbol":"useCounter"}\n');
  write(
    root,
    "closure/src/useCounter.ts",
    'import { ref } from "vue";\n' +
      (options.closure
        ? `import { inner } from "./inner";\nimport { plain } from "./plain";\n`
        : "") +
      "export const useCounter = () => ref(0);\n",
  );
  write(
    root,
    "tests/tests/unit/useCounter.spec.ts",
    `import { describe, expect, it } from "vitest";\ndescribe("counter", () => it("works", () => ${assertion}));\n`,
  );
  write(
    root,
    "target_scaffold/package.json",
    `{"scripts":{"typecheck":"tsc --noEmit","test":"vitest run"},"dependencies":{},"devDependencies":{${options.jestDomMatcher ? '"@testing-library/jest-dom":"^6.6.3"' : ""}}}\n`,
  );
  write(
    root,
    "target_scaffold/package-lock.json",
    '{"name":"fixture","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture"}}}\n',
  );
  const testFile = write(
    root,
    "target_scaffold/tests/unit/useCounter.spec.tsx",
    `import { describe, expect, it } from "vitest";\ndescribe("counter", () => it("works", () => ${assertion}));\n`,
  );
  write(
    root,
    "freeze.json",
    `${JSON.stringify({
      sealId: "acme__counter__useCounter__vue-to-react",
      sealedAt: "2026-07-29T12:00:00.000Z",
      testsFrozenHashes: {
        "tests/unit/useCounter.spec.tsx": sha256(fs.readFileSync(testFile, "utf8")),
      },
      gateResults: { c2: { ok: true }, c3: { ok: true } },
    })}\n`,
  );
  return root;
}

function versionFixture(options: { closure?: boolean } = {}): {
  task: any;
  workRoot: string;
  repoRoot: string;
} {
  const root = temporary("version-fixture");
  const workRoot = path.join(root, "work");
  const repository = path.join(workRoot, "acme__counter");
  const before = path.join(repository, "before");
  const after = path.join(repository, "after");
  write(before, "package.json", '{"dependencies":{"vue":"2.7.16"}}\n');
  write(after, "package.json", '{"dependencies":{"vue":"3.5.0"}}\n');
  write(
    after,
    "package-lock.json",
    '{"name":"counter","lockfileVersion":3,"requires":true,"packages":{"":{"dependencies":{"vue":"3.5.0"}}}}\n',
  );
  write(before, "src/useCounter.ts", "export const useCounter = () => 1;\n");
  write(after, "src/useCounter.ts", "export const useCounter = () => 2;\n");
  if (options.closure) {
    write(before, "src/helper.ts", "export const helper = () => 1;\n");
    write(after, "src/helper.ts", "export const helper = () => 2;\n");
  }
  const testFile = write(
    after,
    "src/useCounter.test.ts",
    'import { expect, test } from "vitest";\ntest("counter", () => expect(true).toBe(true));\n',
  );
  write(after, "node_modules/vitest/package.json", '{"name":"vitest"}\n');
  write(after, ".vh-installed", '{"node":"node@20 (npx)"}\n');
  const inputFingerprintSha256 = "b".repeat(64);
  const eligibilityPath = path.join(root, "eligibility.json");
  write(
    root,
    "eligibility.json",
    `${JSON.stringify({
      schemaVersion: "version-symbol-eligibility-v2",
      task: {
        framework: "vue",
        repo: "acme/counter",
        symbolId: "S1:src/useCounter.ts#useCounter",
      },
      status: "eligible",
      eligibility: { eligible: true, reason: "baseline-failed" },
      input: {
        fingerprintSha256: inputFingerprintSha256,
        testPlan: { runner: "vitest", directScoped: true },
        timeoutMs: 60_000,
      },
      goldCanary: { pass: true, execError: false },
      baseline: { pass: false, execError: false, numFailed: 1 },
    })}\n`,
  );
  return {
    workRoot,
    repoRoot: root,
    task: {
      framework: "vue",
      repo: "acme/counter",
      symbolId: "S1:src/useCounter.ts#useCounter",
      stufe: "S1",
      before: { sha: "1".repeat(40), version: "2.7.16" },
      after: { sha: "2".repeat(40), version: "3.5.0" },
      beforeFiles: options.closure ? ["src/useCounter.ts", "src/helper.ts"] : ["src/useCounter.ts"],
      afterFiles: options.closure ? ["src/useCounter.ts", "src/helper.ts"] : ["src/useCounter.ts"],
      filePairs: [
        { before: "src/useCounter.ts", after: "src/useCounter.ts" },
        ...(options.closure ? [{ before: "src/helper.ts", after: "src/helper.ts" }] : []),
      ],
      testFiles: [path.relative(after, testFile)],
      eligibility: {
        status: "eligible",
        artifactPath: eligibilityPath,
        artifactSha256: hashFile(eligibilityPath),
        inputFingerprintSha256,
        qualifiedAt: "2026-07-29T12:00:00.000Z",
      },
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("löst ein ersetztes Eligibility-Artefakt über den content-addressed Store auf", () => {
  const root = temporary("eligibility-store");
  const configured = write(root, "eligibility.json", '{"generation":"current"}\n');
  const frozenContent = '{"generation":"frozen"}\n';
  const frozenSha256 = sha256(frozenContent);
  const storeRoot = path.join(root, "artifacts", "sha256");
  const stored = write(
    storeRoot,
    `${frozenSha256.slice(0, 2)}/${frozenSha256.slice(2, 4)}/${frozenSha256}`,
    frozenContent,
  );

  assert.equal(
    resolveFrozenEligibilityArtifact({
      repoRoot: root,
      artifactPath: configured,
      artifactSha256: frozenSha256,
      artifactStoreRoot: storeRoot,
    }),
    stored,
  );
});

test("weist ein ersetztes Eligibility-Artefakt ohne Store-Treffer fail-closed zurück", () => {
  const root = temporary("eligibility-store-missing");
  const configured = write(root, "eligibility.json", '{"generation":"current"}\n');
  assert.throws(
    () =>
      resolveFrozenEligibilityArtifact({
        repoRoot: root,
        artifactPath: configured,
        artifactSha256: "a".repeat(64),
        artifactStoreRoot: path.join(root, "artifacts", "sha256"),
      }),
    /Eingefrorenes Eligibility-Artefakt/,
  );
});

test("Framework- und Versionsquellen kompilieren in denselben Taskvertrag", () => {
  const frameworkBundle = temporary("framework-bundle");
  const framework = compileFrameworkTask({
    sealedDir: frameworkSeal(),
    bundleRoot: frameworkBundle,
  });
  const frameworkTask = readTask(frameworkBundle, framework.taskPath);

  const versionBundle = temporary("version-bundle");
  const versionFixtureData = versionFixture();
  const version = compileVersionTask({
    task: versionFixtureData.task,
    workRoot: versionFixtureData.workRoot,
    bundleRoot: versionBundle,
    repoRoot: versionFixtureData.repoRoot,
    promptTemplate: versionPrompt,
  });
  const versionTask = readTask(versionBundle, version.taskPath);

  assert.equal(frameworkTask.schemaVersion, MIGRATION_TASK_SCHEMA);
  assert.equal(versionTask.schemaVersion, MIGRATION_TASK_SCHEMA);
  assert.deepEqual(Object.keys(frameworkTask).sort(), Object.keys(versionTask).sort());
  assert.equal("kind" in frameworkTask.provenance, false);
  assert.equal("kind" in versionTask.provenance, false);
  assert.equal(frameworkTask.response.format, "full-files");
  assert.equal(versionTask.response.format, "search-replace");
  assert.deepEqual(frameworkTask.tests.files, ["tests/unit/useCounter.spec.tsx"]);
  assert.deepEqual(version.dependency.runtimeVersions, ["20"]);
  assert.equal(version.dependency.mode, "locked-install");
  assert.equal(version.dependency.packageManager, "npm-ci");
  assert.equal(version.dependency.lockfilePath, "package-lock.json");
  assert.equal(version.dependency.workspaceLayerPath, version.workspaceLayerPath);
});

test("eingefrorene Seals mit jest-dom-Matchern ohne Registrierung erhalten das Setup im Workspace", () => {
  const bundleRoot = temporary("framework-jest-dom-bundle");
  const sealedDir = frameworkSeal({ jestDomMatcher: true });
  compileFrameworkTask({ sealedDir, bundleRoot });
  const tree = fs
    .readdirSync(path.join(bundleRoot, "workspaces"))
    .map((layer) => path.join(bundleRoot, "workspaces", layer, "tree"))[0];

  assert.equal(
    fs.readFileSync(path.join(tree, "src/__harness__/jest-dom-setup.ts"), "utf8"),
    "import '@testing-library/jest-dom/vitest';\n",
  );
  assert.ok(
    fs
      .readFileSync(path.join(tree, "vite.config.ts"), "utf8")
      .includes("./src/__harness__/jest-dom-setup.ts"),
  );
  assert.equal(fs.existsSync(path.join(sealedDir, "target_scaffold/src/__harness__")), false);

  const ohneMatcher = temporary("framework-ohne-jest-dom-bundle");
  compileFrameworkTask({ sealedDir: frameworkSeal(), bundleRoot: ohneMatcher });
  const ohneTree = fs
    .readdirSync(path.join(ohneMatcher, "workspaces"))
    .map((layer) => path.join(ohneMatcher, "workspaces", layer, "tree"))[0];
  assert.equal(fs.existsSync(path.join(ohneTree, "src/__harness__/jest-dom-setup.ts")), false);
});

test("Dependency-Diff nennt geänderte, entfernte und neue Pakete", () => {
  const before = temporary("diff-before");
  const after = temporary("diff-after");
  write(
    before,
    "package.json",
    JSON.stringify({
      dependencies: { vue: "^2.7.0", "@radial-color-picker/color-wheel": "^2.0.0" },
      devDependencies: { vitest: "^0.25.2" },
    }),
  );
  write(
    after,
    "package.json",
    JSON.stringify({
      dependencies: { vue: "^3.5.0" },
      devDependencies: { vitest: "^0.25.2", "@vue/compat": "^3.5.0" },
    }),
  );
  assert.deepEqual(packageDiff(before, after), [
    "@radial-color-picker/color-wheel: ^2.0.0 -> entfernt",
    "@vue/compat: neu -> ^3.5.0",
    "vue: ^2.7.0 -> ^3.5.0",
  ]);
});

const testsOnlyPrompt = loadVersionMigrationPromptTemplate(
  path.resolve(import.meta.dirname, "../../experiments/vue20-qwen27b-testsonly-15/prompt.json"),
);

function compileVersion(
  testVisibility?: TestVisibility,
  closure = false,
  overrides: Partial<Parameters<typeof compileVersionTask>[0]> = {},
) {
  const fixture = versionFixture({ closure });
  const bundleRoot = temporary("version-visibility-bundle");
  const compiled = compileVersionTask({
    task: fixture.task,
    workRoot: fixture.workRoot,
    bundleRoot,
    repoRoot: fixture.repoRoot,
    promptTemplate: testsOnlyPrompt,
    ...(testVisibility ? { testVisibility } : {}),
    ...overrides,
  });
  return { bundleRoot, task: readTask(bundleRoot, compiled.taskPath) };
}

test("die geteilten Faktoren erreichen die task.json des Versionsstrangs", () => {
  const referenz = compileVersion();
  assert.deepEqual(referenz.task.response, {
    format: "search-replace",
    allowFullFileFallback: true,
    allowAdditionalStyleFiles: false,
    importRewrite: null,
  });

  const explizitStandard = compileVersion(undefined, false, {
    editMatching: "exact",
    degenerationReroll: "off",
    staticErrorScope: "full",
    testfileStallTermination: "off",
    moduleClosureFeedback: "off",
    postPassWorkspace: "shared",
    closureImportContext: "off",
    snapshotFeedback: "message",
  });
  assert.deepEqual(explizitStandard.task.response, referenz.task.response);

  const gesetzt = compileVersion(undefined, false, {
    editMatching: "tolerant",
    degenerationReroll: "once",
    staticErrorScope: "first-file",
    testfileStallTermination: "on",
    moduleClosureFeedback: "on",
    postPassWorkspace: "fresh",
    closureImportContext: "on",
    snapshotFeedback: "diff",
  });
  assert.deepEqual(gesetzt.task.response, {
    format: "search-replace",
    allowFullFileFallback: true,
    allowAdditionalStyleFiles: false,
    importRewrite: null,
    editMatching: "tolerant",
    degenerationReroll: "once",
    staticErrorScope: "first-file",
    testfileStallTermination: "on",
    moduleClosureFeedback: "on",
    postPassWorkspace: "fresh",
    closureImportContext: "on",
    snapshotFeedback: "diff",
  });
});

test("versionTypecheck=per-round writes the typecheck plan, the default leaves the tests block unchanged", () => {
  const compileWith = (
    prepare: (after: string) => void,
    versionTypecheck?: "per-round" | "post-pass",
  ) => {
    const fixture = versionFixture();
    prepare(path.join(fixture.workRoot, "acme__counter", "after"));
    const bundleRoot = temporary("version-typecheck-bundle");
    const compiled = compileVersionTask({
      task: fixture.task,
      workRoot: fixture.workRoot,
      bundleRoot,
      repoRoot: fixture.repoRoot,
      promptTemplate: testsOnlyPrompt,
      ...(versionTypecheck ? { versionTypecheck } : {}),
    });
    return readTask(bundleRoot, compiled.taskPath).tests;
  };
  const typed = (after: string) => {
    write(
      after,
      "package.json",
      '{"dependencies":{"vue":"3.5.0"},"devDependencies":{"typescript":"^5.4.0"}}\n',
    );
    write(after, "tsconfig.json", "{}\n");
  };

  const reference = compileWith(typed);
  assert.deepEqual(reference.preScripts, []);
  for (const key of ["typecheck", "languageClass", "typecheckSkipped"]) {
    assert.equal(key in reference, false, key);
  }
  assert.deepEqual(compileWith(typed, "post-pass"), reference);

  const planned = compileWith(typed, "per-round");
  assert.deepEqual(planned.preScripts, ["typecheck"]);
  assert.equal(planned.languageClass, "ts");
  assert.deepEqual(planned.typecheck, {
    checker: "tsc",
    tsconfig: "tsconfig.json",
    command: ["tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
  });
  assert.equal("typecheckSkipped" in planned, false);

  const skipped = compileWith(() => {}, "per-round");
  assert.deepEqual(skipped.preScripts, []);
  assert.equal(skipped.languageClass, "ts");
  assert.equal(skipped.typecheckSkipped, "no-tsconfig");
  assert.equal("typecheck" in skipped, false);
});

test("tests-only zeigt im ENTRY-Block nur den Stub, die Closure unverändert", () => {
  const { bundleRoot, task } = compileVersion("tests-only", true);
  const stub = testsOnlyStub("src/useCounter.ts");

  assert.ok(task.prompt.initial.includes(`### ENTRY: src/useCounter.ts\n\`\`\`\n${stub}\n\`\`\``));
  assert.equal(task.prompt.initial.includes("export const useCounter = () => 1;"), false);
  assert.ok(
    task.prompt.initial.includes(
      "### CLOSURE: src/helper.ts\n```\nexport const helper = () => 1;\n\n```",
    ),
  );
  assert.ok(task.prompt.initial.includes("{{VISIBLE_TESTS_BLOCK}}"));
  // Die Before-Datei im Bundle bleibt vollständig: sie initialisiert den qualifizierten Arbeitsbaum.
  const entry = task.sourceFiles.find((source) => source.role === "entry")!;
  assert.equal(
    fs.readFileSync(path.join(bundleRoot, entry.path), "utf8"),
    "export const useCounter = () => 1;\n",
  );
});

function compileFramework(
  overrides: Partial<Parameters<typeof compileFrameworkTask>[0]> = {},
  sealedDir = frameworkSeal({ closure: true }),
) {
  const bundleRoot = temporary("framework-staged-bundle");
  const compiled = compileFrameworkTask({ sealedDir, bundleRoot, ...overrides });
  return readTask(bundleRoot, compiled.taskPath);
}

function stagedOptions() {
  const profile = JSON.parse(
    fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../harness/migration/prompts/framework-baseline-vis-retry-repair-edits-gespraech-v2-gestuft.json",
      ),
      "utf8",
    ),
  ) as { stagedInitial: string };
  return {
    ...CONVERSATION_OPTIONS,
    migrationStrategy: "staged",
    stagedMaxStages: 4,
    stagedInitialTemplate: profile.stagedInitial,
  } as const;
}

test("single-pass erzeugt exakt den bisherigen Task ohne staging-Block", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({}, sealedDir);
  const explizit = compileFramework({ migrationStrategy: "single-pass" }, sealedDir);
  const mitStufenfeldern = compileFramework(
    { stagedMaxStages: 3, stagedInitialTemplate: stagedOptions().stagedInitialTemplate },
    sealedDir,
  );

  assert.equal("staging" in referenz, false);
  assert.deepEqual(explizit, { ...referenz, taskId: explizit.taskId });
  assert.deepEqual(mitStufenfeldern, { ...referenz, taskId: mitStufenfeldern.taskId });
});

test("staged leaves target paths, allowed files, workspace and tests of single-pass untouched", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const singleBundle = temporary("framework-single-bundle");
  const stagedBundle = temporary("framework-staged-bundle");
  const singlePass = compileFrameworkTask({
    sealedDir,
    bundleRoot: singleBundle,
    ...CONVERSATION_OPTIONS,
  });
  const staged = compileFrameworkTask({ sealedDir, bundleRoot: stagedBundle, ...stagedOptions() });
  const single = readTask(singleBundle, singlePass.taskPath);
  const task = readTask(stagedBundle, staged.taskPath);

  const { staging, taskId: _taskId, ...rest } = task;
  const { taskId: _singleTaskId, ...singleRest } = single;
  assert.ok(staging);
  assert.deepEqual(rest, singleRest);
  assert.deepEqual(
    readTree(path.join(stagedBundle, staged.workspaceLayerPath)),
    readTree(path.join(singleBundle, singlePass.workspaceLayerPath)),
  );
});

function reactToVueSeal(): string {
  const root = temporary("framework-seal-react");
  write(
    root,
    "meta.json",
    `${JSON.stringify({
      artifactId: "acme__counter__useCounter",
      sourceFramework: "react",
      targetFramework: "vue",
      direction: "react-to-vue",
      stufe: "S1",
      aliases: [{ prefix: "@/", target: "src" }],
      provenance: { repo: "acme/counter", repoCommit: "b".repeat(40) },
      features: {},
    })}\n`,
  );
  write(root, "entry.json", '{"file":"src/useCounter.tsx","symbol":"useCounter"}\n');
  write(
    root,
    "closure/src/useCounter.tsx",
    'import { useState } from "react";\nexport const useCounter = () => useState(0);\n',
  );
  write(
    root,
    "closure/src/barrel.ts",
    'import { useCounter } from "./useCounter";\nexport const alle = { useCounter };\n',
  );
  write(
    root,
    "tests/tests/unit/useCounter.spec.tsx",
    'import { describe, expect, it } from "vitest";\ndescribe("counter", () => it("works", () => expect(true).toBe(true)));\n',
  );
  write(
    root,
    "target_scaffold/package.json",
    '{"scripts":{"typecheck":"tsc --noEmit","test":"vitest run"},"dependencies":{},"devDependencies":{}}\n',
  );
  write(
    root,
    "target_scaffold/package-lock.json",
    '{"name":"fixture","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture"}}}\n',
  );
  // Die Scaffold-Fassung der agnostischen Datei (writeAgnostic) mit umgeschriebenem Import.
  write(
    root,
    "target_scaffold/src/barrel.ts",
    '// scaffold-fassung\nimport { useCounter } from "./useCounter.vue";\nexport const alle = { useCounter };\n',
  );
  const testFile = write(
    root,
    "target_scaffold/tests/unit/useCounter.spec.ts",
    'import { describe, expect, it } from "vitest";\ndescribe("counter", () => it("works", () => expect(true).toBe(true)));\n',
  );
  write(
    root,
    "freeze.json",
    `${JSON.stringify({
      sealId: "acme__counter__useCounter__react-to-vue",
      sealedAt: "2026-07-29T12:00:00.000Z",
      testsFrozenHashes: {
        "tests/unit/useCounter.spec.ts": sha256(fs.readFileSync(testFile, "utf8")),
      },
      gateResults: { c2: { ok: true }, c3: { ok: true } },
    })}\n`,
  );
  return root;
}

test("Initialisierung nutzt die Scaffold-Fassung, sourceFiles bleibt die Rohquelle", () => {
  const bundleRoot = temporary("framework-init-bundle");
  const compiled = compileFrameworkTask({ sealedDir: reactToVueSeal(), bundleRoot });
  const task = readTask(bundleRoot, compiled.taskPath);

  const eintrag = task.workspace.initialization.find(
    (entry: { targetPath: string }) => entry.targetPath === "src/barrel.ts",
  )!;
  const initialisiert = fs.readFileSync(path.join(bundleRoot, eintrag.sourcePath), "utf8");
  assert.ok(initialisiert.includes('from "./useCounter.vue"'));
  assert.ok(initialisiert.includes("// scaffold-fassung"));

  const quelle = task.sourceFiles.find(
    (file: { targetPath: string }) => file.targetPath === "src/barrel.ts",
  )!;
  assert.notEqual(quelle.path, eintrag.sourcePath);
  assert.equal(
    fs.readFileSync(path.join(bundleRoot, quelle.path), "utf8"),
    'import { useCounter } from "./useCounter";\nexport const alle = { useCounter };\n',
  );
});

test("Initialisierung schreibt die umgeschriebene Fassung, wenn das Scaffold sie nicht enthält", () => {
  const sealedDir = reactToVueSeal();
  fs.rmSync(path.join(sealedDir, "target_scaffold/src/barrel.ts"));
  const bundleRoot = temporary("framework-init-fallback");
  const compiled = compileFrameworkTask({ sealedDir, bundleRoot });
  const task = readTask(bundleRoot, compiled.taskPath);

  const eintrag = task.workspace.initialization.find(
    (entry: { targetPath: string }) => entry.targetPath === "src/barrel.ts",
  )!;
  assert.ok(
    fs
      .readFileSync(path.join(bundleRoot, eintrag.sourcePath), "utf8")
      .includes('from "./useCounter.vue"'),
  );
});

test("staged plans stages along the import graph with the entry last", () => {
  const task = compileFramework(stagedOptions());
  const staging = parseMigrationTask(task).staging!;

  assert.equal(staging.strategy, "staged");
  assert.equal(staging.maxStages, 4);
  assert.deepEqual(
    staging.stages.map((stage) => [stage.index, stage.sourceFiles]),
    [
      [1, ["src/inner.ts"]],
      [2, ["src/useCounter.ts"]],
    ],
  );
  assert.deepEqual(staging.stages.flatMap((stage) => stage.files).sort(), task.allowedFiles);
  assert.deepEqual(
    staging.stages.map((stage) => stage.migratedFiles),
    [[], staging.stages[0].files],
  );
  assert.deepEqual(
    staging.stages.map((stage) => stage.userFiles),
    [["src/useCounter.ts"], []],
  );

  const [first, last] = staging.stages;
  assert.ok(first.initial!.includes(`Stufe 1: ${first.files.join(", ")}`));
  assert.ok(first.initial!.includes(`Stufe 2: ${last.files.join(", ")}`));
  assert.ok(first.initial!.includes(`// === FILE: ${first.files[0]} ===`));
  assert.equal(first.initial!.includes(`// === FILE: ${last.files[0]} ===`), false);
  assert.ok(first.initial!.includes("export const inner = () => computed(() => 1);"));
  // The entry is the direct user of the stage file and is shown as a not yet migrated source.
  assert.ok(first.initial!.includes("export const useCounter = () => ref(0);"));
  assert.ok(last.initial!.includes("export const useCounter = () => ref(0);"));
  assert.equal(last.initial!.includes("export const inner = () => computed(() => 1);"), false);
  for (const stage of staging.stages) {
    assert.ok(stage.initial!.includes("{{MIGRATED_FILES_BLOCK}}"));
    assert.ok(stage.initial!.includes("{{VISIBLE_TESTS_BLOCK}}"));
    assert.ok(stage.initial!.includes("export const plain = () => 1;"));
  }
});

test("staged counts an import through an agnostic helper as a dependency of the entry", () => {
  const sealedDir = frameworkSeal({ closure: true });
  write(
    sealedDir,
    "closure/src/useCounter.ts",
    'import { ref } from "vue";\nimport { plain } from "./plain";\n' +
      "export const useCounter = () => ref(plain());\n",
  );
  write(
    sealedDir,
    "closure/src/plain.ts",
    'import { inner } from "./inner";\nexport const plain = () => inner().value;\n',
  );
  const staging = parseMigrationTask(compileFramework(stagedOptions(), sealedDir)).staging!;

  assert.deepEqual(
    staging.stages.map((stage) => stage.sourceFiles),
    [["src/inner.ts"], ["src/useCounter.ts"]],
  );
  assert.deepEqual(
    staging.stages.map((stage) => stage.migratedFiles),
    [[], staging.stages[0].files],
  );
  assert.deepEqual(
    staging.stages.map((stage) => stage.userFiles),
    [["src/useCounter.ts"], []],
  );
});

test("staged with one stage carries the plan without a stage prompt", () => {
  const task = compileFramework(stagedOptions(), frameworkSeal());
  const staging = parseMigrationTask(task).staging!;

  assert.equal(staging.stages.length, 1);
  assert.equal("initial" in staging.stages[0], false);
  assert.deepEqual(staging.stages[0].files, task.allowedFiles);
});

const EARLIER_SOURCES_INTRO =
  "Quelldateien der früheren Stufen (Grundlage der oben gezeigten, bereits migrierten " +
  "Zieldateien; maßgeblich für deren Verhalten und Signaturen, nur bei einer Korrektur neu " +
  "auszugeben):";
const DEEP_SOURCE =
  'import { ref } from "vue";\nexport const deep = () => ref("{{STAGE_INDEX}} {{ label }}");\n';
const INNER_SOURCE =
  'import { computed } from "vue";\nimport { deep } from "./deep";\n' +
  "export const inner = () => computed(() => deep().value);\n";
const SIDE_SOURCE = 'import { ref } from "vue";\nexport const side = () => ref(2);\n';

function threeStageSeal(): string {
  const sealedDir = frameworkSeal({ closure: true });
  write(sealedDir, "closure/src/deep.ts", DEEP_SOURCE);
  write(sealedDir, "closure/src/inner.ts", INNER_SOURCE);
  write(sealedDir, "closure/src/side.ts", SIDE_SOURCE);
  write(
    sealedDir,
    "closure/src/useCounter.ts",
    'import { ref } from "vue";\nimport { inner } from "./inner";\nimport { side } from "./side";\n' +
      "export const useCounter = () => ref(inner().value + side().value);\n",
  );
  return sealedDir;
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

test("stagedRepairContext none leaves the staged task and the migrated-files block untouched", () => {
  const sealedDir = threeStageSeal();
  const standard = compileFramework(stagedOptions(), sealedDir);
  const explicit = compileFramework({ ...stagedOptions(), stagedRepairContext: "none" }, sealedDir);

  assert.deepEqual(explicit, { ...standard, taskId: explicit.taskId });
  assert.equal("stagedRepairContext" in standard.response, false);
  const stages = parseMigrationTask(standard).staging!.stages;
  assert.equal(stages.length, 3);
  for (const stage of stages) assert.equal(stage.initial!.includes(EARLIER_SOURCES_INTRO), false);
  const last = stages.at(-1)!.initial!;
  assert.equal(last.includes(DEEP_SOURCE.trimEnd()), false);
  assert.equal(last.includes(INNER_SOURCE.trimEnd()), false);
  assert.equal(last.includes(SIDE_SOURCE.trimEnd()), false);

  const files = [{ path: "src/inner.ts", content: "export const inner = 1;" }];
  const block =
    "Bereits migrierte Zieldateien früherer Stufen — sie sind vorhanden; ändere sie nur, wenn " +
    "deine Dateien oder die Tests es verlangen:\n" +
    "### src/inner.ts\n```tsx\nexport const inner = 1;\n```\n\n";
  assert.equal(migratedFilesBlock(files), block);
  assert.equal(migratedFilesBlock(files, "none"), block);
  assert.equal(migratedFilesBlock([], "earlier-sources"), "");
});

test("stagedRepairContext earlier-sources shows a stage the sources of its migrated files", () => {
  const sealedDir = threeStageSeal();
  const standard = parseMigrationTask(compileFramework(stagedOptions(), sealedDir));
  const task = parseMigrationTask(
    compileFramework({ ...stagedOptions(), stagedRepairContext: "earlier-sources" }, sealedDir),
  );
  assert.equal(task.response.stagedRepairContext, "earlier-sources");
  const [first, middle, last] = task.staging!.stages;
  const [standardFirst, standardMiddle, standardLast] = standard.staging!.stages;

  assert.deepEqual(
    task.staging!.stages.map((stage) => stage.sourceFiles),
    [["src/deep.ts", "src/side.ts"], ["src/inner.ts"], ["src/useCounter.ts"]],
  );
  assert.deepEqual(
    task.staging!.stages.map((stage) => stage.migratedFiles),
    [[], [first.files[0]], [first.files[0], middle.files[0], first.files[1]]],
  );
  assert.equal(first.initial, standardFirst.initial);
  assert.equal(first.initial!.includes(EARLIER_SOURCES_INTRO), false);

  const deepBlock = `### src/deep.ts  ->  ${first.files[0]}\n\`\`\`tsx\n${DEEP_SOURCE}\n\`\`\``;
  const middleOwn = `### src/inner.ts  ->  ${middle.files[0]}\n\`\`\`tsx\n${INNER_SOURCE}\n\`\`\``;
  assert.ok(
    middle.initial!.includes(`${middleOwn}\n\n${EARLIER_SOURCES_INTRO}\n${deepBlock}\n\nErhalte`),
  );
  assert.equal(occurrences(middle.initial!, EARLIER_SOURCES_INTRO), 1);
  assert.equal(occurrences(middle.initial!, DEEP_SOURCE), 1);
  assert.equal(occurrences(middle.initial!, INNER_SOURCE), 1);
  // The stage is not shown the migrated side file, so it does not get its source either.
  assert.equal(middle.initial!.includes(SIDE_SOURCE), false);
  // Apart from the appended block the stage prompt is the default one.
  assert.equal(
    middle.initial!.replace(`\n\n${EARLIER_SOURCES_INTRO}\n${deepBlock}`, ""),
    standardMiddle.initial,
  );

  const ownBlock = `### src/useCounter.ts  ->  ${last.files[0]}\n\`\`\`tsx\n`;
  const sideBlock = `### src/side.ts  ->  ${first.files[1]}\n\`\`\`tsx\n${SIDE_SOURCE}\n\`\`\``;
  const earlierBlock = `${EARLIER_SOURCES_INTRO}\n${deepBlock}\n\n${middleOwn}\n\n${sideBlock}`;
  assert.equal(occurrences(last.initial!, earlierBlock), 1);
  assert.ok(last.initial!.indexOf(ownBlock) < last.initial!.indexOf(EARLIER_SOURCES_INTRO));
  assert.ok(last.initial!.includes(`\`\`\`\n\n${EARLIER_SOURCES_INTRO}\n`));
  assert.equal(occurrences(last.initial!, DEEP_SOURCE), 1);
  assert.equal(occurrences(last.initial!, INNER_SOURCE), 1);
  assert.equal(occurrences(last.initial!, SIDE_SOURCE), 1);
  // Inserted source text is not searched for placeholders again.
  assert.ok(last.initial!.includes("{{STAGE_INDEX}} {{ label }}"));
  const { initial: _initial, ...lastRest } = last;
  const { initial: _standardInitial, ...standardLastRest } = standardLast;
  assert.deepEqual(lastRest, standardLastRest);
});

test("stagedRepairContext earlier-sources changes the heading of the migrated-files block", () => {
  assert.equal(
    migratedFilesBlock(
      [{ path: "src/inner.ts", content: "export const inner = 1;" }],
      "earlier-sources",
    ),
    "Bereits migrierte Zieldateien früherer Stufen — sie sind vorhanden und gehören zu dieser " +
      "Migration; liegt die Ursache eines Fehlers in einer dieser Dateien, korrigierst du sie dort:\n" +
      "### src/inner.ts\n```tsx\nexport const inner = 1;\n```\n\n",
  );
});

test("stagedRepairContext needs the staged strategy and leaves a one-stage plan untouched", () => {
  assert.throws(
    () => compileFramework({ stagedRepairContext: "earlier-sources" }),
    /stagedRepairContext requires migrationStrategy=staged/,
  );
  const staged = compileFramework({ ...stagedOptions(), stagedRepairContext: "earlier-sources" });
  const { staging: _staging, ...withoutStaging } = staged;
  assert.throws(
    () =>
      parseMigrationTask({
        ...withoutStaging,
        response: { ...staged.response, stagedRepairContext: "earlier-sources" },
      }),
    /stagedRepairContext requires staging/,
  );
  assert.throws(
    () =>
      parseMigrationTask({ ...staged, response: { ...staged.response, stagedRepairContext: "x" } }),
    /stagedRepairContext is invalid/,
  );

  const single = parseMigrationTask(
    compileFramework(
      { ...stagedOptions(), stagedRepairContext: "earlier-sources" },
      frameworkSeal(),
    ),
  ).staging!;
  assert.equal(single.stages.length, 1);
  assert.equal("initial" in single.stages[0], false);
});

test("staged needs the conversation, the stage template and no pre-analysis", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const { stagedInitialTemplate, ...withoutTemplate } = stagedOptions();
  assert.throws(() => compileFramework(withoutTemplate, sealedDir), /stagedInitial/);
  assert.throws(
    () => compileFramework({ migrationStrategy: "staged", stagedInitialTemplate }, sealedDir),
    /repairContext=conversation/,
  );
  assert.throws(
    () => compileFramework({ ...stagedOptions(), preAnalysis: "brief" }, sealedDir),
    /preAnalysis/,
  );
});

test("importExtensionRewrite landet additiv im Task und fehlt im Default", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const standard = compileFramework({}, sealedDir);
  assert.equal("importExtensionRewrite" in standard.response, false);
  assert.deepEqual(
    standard.response,
    compileFramework({ importExtensionRewrite: "off" }, sealedDir).response,
  );

  const eingeschaltet = compileFramework({ importExtensionRewrite: "on" }, sealedDir);
  assert.equal(eingeschaltet.response.importExtensionRewrite, "on");

  // Gilt auch für die gestufte Migration.
  const gestuft = compileFramework({ ...stagedOptions(), importExtensionRewrite: "on" }, sealedDir);
  assert.equal(gestuft.response.importExtensionRewrite, "on");
});

test("leere und äußere Aliasziele fallen aus dem Import-Rewrite", () => {
  const sealedDir = frameworkSeal({
    closure: true,
    aliases: [
      { prefix: "@acme/devtools", target: "src/index.ts" },
      { prefix: "@acme/core", target: "../src/index.ts" },
      { prefix: "~/", target: "" },
      { prefix: "@/", target: "src" },
      { prefix: "@shell/", target: "__workspace__/" },
      { prefix: "@pkg/", target: "__workspace__/pkg//" },
      { prefix: "./", target: "./" },
    ],
  });
  const task = compileFramework({}, sealedDir);
  assert.deepEqual(task.response.importRewrite?.aliases, [
    { prefix: "@acme/devtools", target: "src/index.ts" },
    { prefix: "@/", target: "src" },
    { prefix: "@shell/", target: "__workspace__" },
    { prefix: "@pkg/", target: "__workspace__/pkg" },
    { prefix: "./", target: "." },
  ]);
});

test("editMatching landet additiv im Task und fehlt im Default", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const standard = compileFramework({}, sealedDir);
  assert.equal("editMatching" in standard.response, false);
  assert.deepEqual(
    standard.response,
    compileFramework({ editMatching: "exact" }, sealedDir).response,
  );

  const tolerant = compileFramework({ editMatching: "tolerant" }, sealedDir);
  assert.equal(tolerant.response.editMatching, "tolerant");
});

test("die bestehenden Sichtbarkeitsstufen lassen den Prompt unverändert", () => {
  const referenz = compileVersion(undefined, true).task.prompt;

  for (const testVisibility of ["none", "on-failure", "always"] as const) {
    const prompt = compileVersion(testVisibility, true).task.prompt;
    assert.deepEqual(prompt, referenz);
    assert.ok(prompt.initial.includes("export const useCounter = () => 1;"));
  }
});

test("degenerationReroll und staticErrorScope landen additiv im Task", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const standard = compileFramework({}, sealedDir);
  assert.equal("degenerationReroll" in standard.response, false);
  assert.equal("staticErrorScope" in standard.response, false);
  assert.deepEqual(
    standard.response,
    compileFramework({ degenerationReroll: "off", staticErrorScope: "full" }, sealedDir).response,
  );

  const eingeschaltet = compileFramework(
    { degenerationReroll: "once", staticErrorScope: "first-file" },
    sealedDir,
  );
  assert.equal(eingeschaltet.response.degenerationReroll, "once");
  assert.equal(eingeschaltet.response.staticErrorScope, "first-file");

  // Gilt auch für die gestufte Migration.
  const gestuft = compileFramework(
    { ...stagedOptions(), degenerationReroll: "once", staticErrorScope: "first-file" },
    sealedDir,
  );
  assert.equal(gestuft.response.degenerationReroll, "once");
  assert.equal(gestuft.response.staticErrorScope, "first-file");
});

test("typecheckScope landet additiv im Task, im Default nicht", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const standard = compileFramework({}, sealedDir);
  assert.equal("typecheckScope" in standard.response, false);
  assert.deepEqual(
    standard.response,
    compileFramework({ typecheckScope: "all" }, sealedDir).response,
  );
  const geloest = compileFramework({ typecheckScope: "solution-files" }, sealedDir);
  assert.equal(geloest.response.typecheckScope, "solution-files");
  assert.throws(
    () =>
      parseMigrationTask({ ...geloest, response: { ...geloest.response, typecheckScope: "x" } }),
    /response\.typecheckScope ist ungültig/,
  );
});

test("typecheckScope solution-linked landet additiv im Task", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const verknuepft = compileFramework({ typecheckScope: "solution-linked" }, sealedDir);
  assert.equal(verknuepft.response.typecheckScope, "solution-linked");
  assert.equal(parseMigrationTask(verknuepft).response.typecheckScope, "solution-linked");
});

test("workspaceFidelity=on zeigt Hilfsmodule im Prompt in der Arbeitsbaumfassung, Default unverändert", () => {
  const sealedDir = reactToVueSeal();
  const standard = compileFramework({}, sealedDir);
  assert.equal("workspaceFidelity" in standard.response, false);
  assert.deepEqual(standard, {
    ...compileFramework({ workspaceFidelity: "off" }, sealedDir),
    taskId: standard.taskId,
  });
  assert.ok(standard.prompt.initial.includes('import { useCounter } from "./useCounter";'));
  assert.equal(standard.prompt.initial.includes("scaffold-fassung"), false);

  const treu = compileFramework({ workspaceFidelity: "on" }, sealedDir);
  assert.equal(treu.response.workspaceFidelity, "on");
  assert.ok(
    treu.prompt.initial.includes(
      '### src/barrel.ts\n```ts\n// scaffold-fassung\nimport { useCounter } from "./useCounter.vue";',
    ),
  );
  assert.equal(treu.prompt.initial.includes('from "./useCounter";'), false);
  assert.equal(treu.prompt.retryStatic.includes('from "./useCounter";'), false);
  assert.throws(
    () => parseMigrationTask({ ...treu, response: { ...treu.response, workspaceFidelity: "ja" } }),
    /response\.workspaceFidelity ist ungültig/,
  );
});

test("failureStackFrames=workspace is additive in the task, default and off leave it unchanged", () => {
  const sealedDir = reactToVueSeal();
  const standard = compileFramework({}, sealedDir);
  assert.equal("failureStackFrames" in standard.response, false);
  assert.deepEqual(standard, {
    ...compileFramework({ failureStackFrames: "off" }, sealedDir),
    taskId: standard.taskId,
  });

  const frames = compileFramework({ failureStackFrames: "workspace" }, sealedDir);
  assert.equal(frames.response.failureStackFrames, "workspace");
  assert.deepEqual(frames.prompt, standard.prompt);
  assert.equal(parseMigrationTask(frames).response.failureStackFrames, "workspace");
  assert.equal("failureStackFrames" in parseMigrationTask(standard).response, false);
  assert.throws(
    () =>
      parseMigrationTask({
        ...frames,
        response: { ...frames.response, failureStackFrames: "all" },
      }),
    /response\.failureStackFrames is invalid/,
  );
  assert.equal(parseMigrationTask(asAgentTask(frames)).response.failureStackFrames, "workspace");
});

const FIXPACK_KEYS = [
  "testfileStallTermination",
  "moduleClosureFeedback",
  "jsxExtensionRename",
] as const;

test("die Fixpack-Parameter lassen Manifest und Prompt im Default byteidentisch", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({}, sealedDir);
  const explizitAus = compileFramework(
    Object.fromEntries(FIXPACK_KEYS.map((key) => [key, "off"])),
    sealedDir,
  );

  // Byte-Identität zum Stand vor dem Fixpack: gleiche Serialisierung, keine neuen Schlüssel.
  assert.equal(JSON.stringify(explizitAus), JSON.stringify(referenz));
  for (const key of FIXPACK_KEYS) assert.equal(key in referenz.response, false);
});

test("die Fixpack-Parameter landen additiv im Task und lassen den Prompt unberührt", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({}, sealedDir);
  const eingeschaltet = compileFramework(
    Object.fromEntries(FIXPACK_KEYS.map((key) => [key, "on"])),
    sealedDir,
  );

  for (const key of FIXPACK_KEYS) assert.equal(eingeschaltet.response[key], "on");
  // Prompt und Ausgabevertrag bleiben unverändert: die Mechanismen greifen erst zur Laufzeit.
  assert.deepEqual(eingeschaltet.prompt, referenz.prompt);
  assert.deepEqual(eingeschaltet.allowedFiles, referenz.allowedFiles);

  const gestuft = compileFramework(
    { ...stagedOptions(), ...Object.fromEntries(FIXPACK_KEYS.map((k) => [k, "on"])) },
    sealedDir,
  );
  for (const key of FIXPACK_KEYS) assert.equal(gestuft.response[key], "on");
});

const GATE_KEYS = [
  { key: "postPassWorkspace", standard: "shared", gesetzt: "fresh" },
  { key: "closureImportContext", standard: "off", gesetzt: "on" },
  { key: "snapshotFeedback", standard: "message", gesetzt: "diff" },
] as const;

test("die Gate-Parameter lassen Manifest und Prompt im Default byteidentisch", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({}, sealedDir);
  const explizitAus = compileFramework(
    Object.fromEntries(GATE_KEYS.map(({ key, standard }) => [key, standard])),
    sealedDir,
  );

  assert.equal(JSON.stringify(explizitAus), JSON.stringify(referenz));
  for (const { key } of GATE_KEYS) assert.equal(key in referenz.response, false);
});

test("die Gate-Parameter landen additiv im Task und lassen den Prompt unberührt", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({}, sealedDir);
  const eingeschaltet = compileFramework(
    Object.fromEntries(GATE_KEYS.map(({ key, gesetzt }) => [key, gesetzt])),
    sealedDir,
  );

  for (const { key, gesetzt } of GATE_KEYS) {
    assert.equal(eingeschaltet.response[key], gesetzt);
  }
  assert.deepEqual(eingeschaltet.prompt, referenz.prompt);
  assert.deepEqual(eingeschaltet.allowedFiles, referenz.allowedFiles);

  const fehlendeExporte = compileFramework({ closureImportContext: "missing-exports" }, sealedDir);
  assert.equal(fehlendeExporte.response.closureImportContext, "missing-exports");
  assert.deepEqual(fehlendeExporte.prompt, referenz.prompt);
});

const EDIT_MARKER_TEXT =
  "// === EDIT: <pfad> ===, <<<<<<< SEARCH, =======, >>>>>>> REPLACE; neue Dateien als // === FILE: <pfad> ===";
const REPAIR_EDIT_TEMPLATE = {
  ...FRAMEWORK_MIGRATION_PROMPT_TEMPLATE,
  name: "framework-repair-edits-fixture",
  retrySystem: `Reparatur {{SOURCE_FRAMEWORK}} nach {{TARGET_FRAMEWORK}}.{{TARGET_IMPORT_NOTE}} ${EDIT_MARKER_TEXT}`,
  retryStatic: "EDIT-STATIC {{ERROR_KIND}}\n{{ERROR}}\n{{CURRENT_FILES}}\n{{SOURCE_MODULES_BLOCK}}",
  retryAssertion: "EDIT-ASSERT\n{{FAILURES}}\n{{CURRENT_FILES}}\n{{SOURCE_MODULES_BLOCK}}",
};

test("repairResponseFormat lässt Manifest und Prompt im Default byteidentisch", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({}, sealedDir);
  const explizit = compileFramework({ repairResponseFormat: "full-files" }, sealedDir);

  assert.equal(JSON.stringify(explizit), JSON.stringify(referenz));
  assert.equal("repairResponseFormat" in referenz.response, false);
  assert.equal("retrySystem" in referenz.prompt, false);
});

test("repairResponseFormat=search-replace landet additiv im Task, Runde 1 bleibt unverändert", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({}, sealedDir);
  const edits = compileFramework(
    { promptTemplate: REPAIR_EDIT_TEMPLATE, repairResponseFormat: "search-replace" },
    sealedDir,
  );

  assert.equal(edits.response.format, "full-files");
  assert.equal(edits.response.repairResponseFormat, "search-replace");
  const { repairResponseFormat: _format, ...response } = edits.response;
  assert.deepEqual(response, referenz.response);
  assert.equal(edits.prompt.system, referenz.prompt.system);
  assert.equal(edits.prompt.initial, referenz.prompt.initial);
  assert.deepEqual(edits.allowedFiles, referenz.allowedFiles);
  // Wie `system`: die Framework-Mustaches sind zur Kompilierzeit ersetzt.
  assert.ok(edits.prompt.retrySystem?.startsWith("Reparatur vue nach react."));
  assert.ok(edits.prompt.retrySystem?.endsWith(EDIT_MARKER_TEXT));
  assert.ok(edits.prompt.retryStatic.startsWith("EDIT-STATIC {{ERROR_KIND}}"));
  assert.ok(edits.prompt.retryAssertion.startsWith("EDIT-ASSERT"));
});

test("repairResponseFormat und Promptvorlage müssen zusammenpassen", () => {
  const sealedDir = frameworkSeal({ closure: true });

  assert.throws(
    () => compileFramework({ repairResponseFormat: "search-replace" }, sealedDir),
    /repairResponseFormat=search-replace benötigt eine Promptvorlage mit retrySystem/,
  );
  assert.throws(
    () => compileFramework({ promptTemplate: REPAIR_EDIT_TEMPLATE }, sealedDir),
    /Promptvorlage mit retrySystem benötigt repairResponseFormat=search-replace/,
  );
});

const PRE_ANALYSIS_TEMPLATE = {
  ...FRAMEWORK_MIGRATION_PROMPT_TEMPLATE,
  initial: `${FRAMEWORK_MIGRATION_PROMPT_TEMPLATE.initial}\n\n{{PRE_ANALYSIS_BLOCK}}`,
  preAnalysisSystem:
    "Du bist ein erfahrener {{TARGET_FRAMEWORK}}-Entwickler und planst die Migration einer " +
    "{{SOURCE_FRAMEWORK}}-Einheit nach {{TARGET_FRAMEWORK}}.",
  preAnalysisInstruction:
    "Ordne die Konzepte von {{SOURCE_FRAMEWORK}} nach {{TARGET_FRAMEWORK}} zu.",
  preAnalysisPlacebo:
    "Allgemeiner Leitfaden für die Migration von {{SOURCE_FRAMEWORK}} nach {{TARGET_FRAMEWORK}}.",
};

test("preAnalysis lässt Manifest und Prompt im Default byteidentisch", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({ promptTemplate: PRE_ANALYSIS_TEMPLATE }, sealedDir);
  const explizitAus = compileFramework(
    {
      promptTemplate: PRE_ANALYSIS_TEMPLATE,
      preAnalysis: "off",
      preAnalysisTestVisibility: "none",
    },
    sealedDir,
  );

  assert.equal(JSON.stringify(explizitAus), JSON.stringify(referenz));
  for (const key of ["preAnalysis", "preAnalysisTestVisibility"]) {
    assert.equal(key in referenz.response, false);
  }
  for (const key of ["preAnalysisSystem", "preAnalysisInstruction", "preAnalysisPlacebo"]) {
    assert.equal(key in referenz.prompt, false);
  }
});

test("preAnalysis schreibt die kompilierten Promptfelder additiv in den Task", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const referenz = compileFramework({ promptTemplate: PRE_ANALYSIS_TEMPLATE }, sealedDir);
  const brief = compileFramework(
    {
      promptTemplate: PRE_ANALYSIS_TEMPLATE,
      preAnalysis: "brief",
      preAnalysisTestVisibility: "always",
    },
    sealedDir,
  );

  assert.equal(brief.response.preAnalysis, "brief");
  assert.equal(brief.response.preAnalysisTestVisibility, "always");
  // Wie `system`: die Framework-Mustaches sind zur Kompilierzeit ersetzt.
  assert.equal(
    brief.prompt.preAnalysisSystem,
    "Du bist ein erfahrener react-Entwickler und planst die Migration einer vue-Einheit nach react.",
  );
  assert.equal(brief.prompt.preAnalysisInstruction, "Ordne die Konzepte von vue nach react zu.");
  assert.equal(
    brief.prompt.preAnalysisPlacebo,
    "Allgemeiner Leitfaden für die Migration von vue nach react.",
  );
  assert.equal(brief.prompt.initial, referenz.prompt.initial);
  assert.deepEqual(brief.allowedFiles, referenz.allowedFiles);

  const placebo = compileFramework(
    { promptTemplate: PRE_ANALYSIS_TEMPLATE, preAnalysis: "placebo" },
    sealedDir,
  );
  assert.equal(placebo.response.preAnalysis, "placebo");
  assert.equal("preAnalysisTestVisibility" in placebo.response, false);
});

const experimentPrompt = (experiment: string) =>
  JSON.parse(
    fs.readFileSync(
      path.resolve(import.meta.dirname, "../../experiments", experiment, "prompt.json"),
      "utf8",
    ),
  );
const TESTS_ONLY_PROMPT = experimentPrompt("framework50x2-qwen27b-always-15");
const TESTS_ONLY_EDIT_PROMPT = experimentPrompt(
  "framework130x2v43s65x2-qwen36-27b-edits-testsonly-05",
);
const FRAMEWORK_PROMPT_FIELDS = ["initial", "retryStatic", "retryAssertion"] as const;
const ENTRY_SOURCE_LINE = "export const useCounter = () => ref(0);";

test("tests-only ersetzt im Framework-Strang den Entry-Quelltext in Initial- und Retry-Prompts", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const bundleRoot = temporary("framework-testsonly-bundle");
  const compiled = compileFrameworkTask({
    sealedDir,
    bundleRoot,
    promptTemplate: TESTS_ONLY_PROMPT,
    testVisibility: "tests-only",
  });
  const task = readTask(bundleRoot, compiled.taskPath);
  const stubBlock = `### src/useCounter.ts  ->  src/useCounter.ts\n\`\`\`tsx\n${testsOnlyStub("src/useCounter.ts")}\n\`\`\``;

  for (const field of FRAMEWORK_PROMPT_FIELDS) {
    const prompt = task.prompt[field];
    assert.ok(prompt.includes(stubBlock), field);
    assert.equal(prompt.includes(ENTRY_SOURCE_LINE), false, field);
    // Die gekoppelte Closure-Datei bleibt Quelle, die Dateiliste vollständig.
    assert.ok(prompt.includes("export const inner = () => computed(() => 1);"), field);
    assert.ok(prompt.includes("// === FILE: src/useCounter.ts ==="), field);
    assert.ok(prompt.includes("// === FILE: src/inner.ts ==="), field);
    assert.ok(prompt.includes("{{VISIBLE_TESTS_BLOCK}}"), field);
  }
  assert.ok(task.prompt.initial.includes("export const plain = () => 1;"));
  assert.equal(task.prompt.system.includes(ENTRY_SOURCE_LINE), false);
  assert.deepEqual(task.allowedFiles, ["src/inner.ts", "src/useCounter.ts"]);

  // Das Bundle bleibt unberührt: die Rohquelle liegt weiter unter sources/. Der Workspace-Layer
  // trägt die Entry-Quelle in keinem Arm, deshalb braucht der Runner dort keinen Stub.
  const entry = task.sourceFiles.find((source) => source.role === "entry")!;
  assert.ok(fs.readFileSync(path.join(bundleRoot, entry.path), "utf8").includes(ENTRY_SOURCE_LINE));
  for (const [file, content] of readTree(path.join(bundleRoot, compiled.workspaceLayerPath))) {
    assert.equal(content.includes(ENTRY_SOURCE_LINE), false, file);
  }
});

test("die übrigen Sichtbarkeitsstufen lassen die Framework-task.json byteidentisch", () => {
  const sealedDir = frameworkSeal({ closure: true, coupledDeps: true });
  const referenz = JSON.stringify(
    compileFramework({ promptTemplate: TESTS_ONLY_PROMPT }, sealedDir),
  );

  for (const testVisibility of ["none", "on-failure", "always"] as const) {
    const task = compileFramework({ promptTemplate: TESTS_ONLY_PROMPT, testVisibility }, sealedDir);
    assert.equal(JSON.stringify(task), referenz);
    assert.ok(task.prompt.initial.includes(ENTRY_SOURCE_LINE));
    assert.ok(task.prompt.initial.includes("    - useRoute: useRoute(): void"));
  }
  const nurTests = compileFramework(
    { promptTemplate: TESTS_ONLY_PROMPT, testVisibility: "tests-only" },
    sealedDir,
  );
  const { prompt: _prompt, ...ohnePrompt } = nurTests;
  const { prompt: _referenzPrompt, ...referenzOhnePrompt } = JSON.parse(referenz);
  assert.equal(JSON.stringify(ohnePrompt), JSON.stringify(referenzOhnePrompt));
  assert.equal(nurTests.prompt.system, JSON.parse(referenz).prompt.system);
});

test("tests-only streicht aus dem Block gekoppelter Bibliotheken, was allein die Entry-Datei nutzt", () => {
  const sealedDir = frameworkSeal({ closure: true, coupledDeps: true });
  const initial = compileFramework(
    { promptTemplate: TESTS_ONLY_PROMPT, testVisibility: "tests-only" },
    sealedDir,
  ).prompt.initial;

  assert.equal(initial.includes("useRoute:"), false);
  assert.equal(initial.includes("pinia"), false);
  assert.ok(
    initial.includes("    - useRouter: useRouter(): void  (genutzt in: closure/src/inner.ts)"),
  );
  assert.ok(initial.includes("    - onBeforeRouteLeave: onBeforeRouteLeave(): void"));
  assert.equal(initial.includes("closure/src/useCounter.ts"), false);
  // Ohne usedApi ist keine Zuordnung zu einer Datei möglich; die Bibliothek bleibt genannt.
  assert.ok(initial.includes("- vuex@4.0.0"));
});

test("tests-only trägt Edit-Reparaturrunden und lehnt gestufte Migration und Voranalyse ab", () => {
  const sealedDir = frameworkSeal({ closure: true });
  const edits = compileFramework(
    {
      promptTemplate: TESTS_ONLY_EDIT_PROMPT,
      repairResponseFormat: "search-replace",
      testVisibility: "tests-only",
    },
    sealedDir,
  );
  assert.equal(edits.response.format, "full-files");
  assert.equal(edits.response.repairResponseFormat, "search-replace");
  assert.ok(edits.prompt.retrySystem?.includes("// === EDIT: <pfad> ==="));
  for (const field of FRAMEWORK_PROMPT_FIELDS) {
    assert.equal(edits.prompt[field].includes(ENTRY_SOURCE_LINE), false, field);
    assert.ok(edits.prompt[field].includes(testsOnlyStub("src/useCounter.ts")), field);
    assert.ok(edits.prompt[field].includes("{{VISIBLE_TESTS_BLOCK}}"), field);
    assert.ok(edits.prompt[field].includes("export const inner = () => computed(() => 1);"), field);
  }
  assert.ok(edits.prompt.retryStatic.includes("SEARCH/REPLACE-Edit"));
  assert.ok(edits.prompt.retryAssertion.includes("SEARCH/REPLACE-Edit"));

  assert.throws(
    () => compileFramework({ ...stagedOptions(), testVisibility: "tests-only" }, sealedDir),
    /migrationStrategy=staged is not available with harness.testVisibility=tests-only/,
  );
  assert.throws(
    () => compileFramework({ preAnalysis: "brief", testVisibility: "tests-only" }, sealedDir),
    /preAnalysis=brief mit harness.testVisibility=tests-only ist noch nicht implementiert/,
  );
});

const REAL_DATASET_BUNDLE = path.join(
  process.env.MA_DATA_ROOT ?? path.join(os.homedir(), "ma-data", "masterarbeit"),
  "outbox",
  "dataset-bundles",
  "framework-130x2-20260930-v4.3",
);
const REAL_TASKS = [
  "4Catalyzer__found__Link__react-to-vue",
  "hrynko__vue-pdf-embed__VuePdfEmbed__vue-to-react",
  "wagtail__draftail__DraftailEditor__react-to-vue",
  "FortAwesome__vue-fontawesome__FontAwesomeLayersText__vue-to-react",
  "kqito__use-tus__useTus__react-to-vue",
  "vueuse__vueuse__useCounter__vue-to-react",
];

function readTree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") visit(absolute);
      } else if (entry.isFile()) {
        files.set(path.relative(root, absolute), fs.readFileSync(absolute, "utf8"));
      }
    }
  };
  visit(root);
  return files;
}

// Nur dort, wo das Datensatz-Bundle liegt: belegt an realen Tasks, dass keine markante Zeile des
// Entry-Quelltexts einen tests-only-Prompt oder den Arbeitsbaum erreicht.
test.skipIf(!fs.existsSync(path.join(REAL_DATASET_BUNDLE, "seals")))(
  "tests-only-Prompts realer Tasks enthalten keine markante Zeile des Entry-Quelltexts",
  () => {
    for (const taskId of REAL_TASKS) {
      const sealedDir = path.join(REAL_DATASET_BUNDLE, "seals", taskId);
      const compile = (testVisibility: TestVisibility) => {
        const bundleRoot = temporary("framework-testsonly-real");
        const compiled = compileFrameworkTask({
          sealedDir,
          bundleRoot,
          promptTemplate: TESTS_ONLY_EDIT_PROMPT,
          repairResponseFormat: "search-replace",
          testVisibility,
          importExtensionRewrite: "on",
          jsxExtensionRename: "on",
        });
        return { bundleRoot, compiled, task: readTask(bundleRoot, compiled.taskPath) };
      };
      const sichtbar = compile("always");
      const verdeckt = compile("tests-only");
      const { task, bundleRoot, compiled } = verdeckt;
      const entry = task.sourceFiles.find((source) => source.role === "entry")!;
      const workspace = readTree(path.join(bundleRoot, compiled.workspaceLayerPath));
      const tests = task.tests.files.map((file) => workspace.get(file) ?? "");
      const uebrigeTexte = [
        ...task.sourceFiles
          .filter((source) => source.role !== "entry")
          .map((source) => fs.readFileSync(path.join(bundleRoot, source.path), "utf8")),
        ...tests,
      ].join("\n");
      const markant = fs
        .readFileSync(path.join(bundleRoot, entry.path), "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length >= 30 && !uebrigeTexte.includes(line));
      assert.ok(markant.length > 0, taskId);

      const visibleTests = `Zieltests:\n${tests.join("\n")}`;
      for (const field of FRAMEWORK_PROMPT_FIELDS) {
        const render = (template: string): string =>
          renderMigrationPromptTemplate(template, {
            error: "fehler",
            failures: ["a: 1 vs. 2"],
            currentFiles: "aktuell",
            visibleTests,
          });
        const prompt = render(verdeckt.task.prompt[field]);
        assert.deepEqual(
          markant.filter((line) => prompt.includes(line)),
          [],
          `${taskId} ${field}`,
        );
        assert.ok(prompt.includes(visibleTests), `${taskId} ${field}`);
        assert.ok(prompt.includes(testsOnlyStub(entry.path)), `${taskId} ${field}`);
        // Gegenprobe: mit sichtbarer Quelle trägt derselbe Prompt die markanten Zeilen.
        assert.ok(
          markant.every((line) => render(sichtbar.task.prompt[field]).includes(line)),
          `${taskId} ${field}`,
        );
      }
      assert.equal(verdeckt.task.prompt.system, sichtbar.task.prompt.system);
      const testFiles = new Set(task.tests.files);
      for (const [file, content] of workspace) {
        if (testFiles.has(file)) continue;
        assert.deepEqual(
          markant.filter((line) => content.includes(line)),
          [],
          `${taskId} Arbeitsbaum ${file}`,
        );
      }
    }
  },
);

const CONVERSATION_EDIT_TEMPLATE = {
  ...REPAIR_EDIT_TEMPLATE,
  name: "framework-conversation-fixture",
  retryConversationStatic:
    "{{EDIT_FORMAT_BLOCK}}{{ERROR_SUMMARY}}\n{{ERROR}}\n{{CONTEXT_FILES_BLOCK}}{{CHANGED_FILES_BLOCK}}",
  retryConversationAssertion:
    "{{EDIT_FORMAT_BLOCK}}{{FAILURES}}\n{{FAILING_TEST_SOURCES}}{{CONTEXT_FILES_BLOCK}}{{CHANGED_FILES_BLOCK}}",
  conversationEditFormat: EDIT_MARKER_TEXT,
};
const CONVERSATION_OPTIONS = {
  promptTemplate: CONVERSATION_EDIT_TEMPLATE,
  repairResponseFormat: "search-replace",
  repairContext: "conversation",
} as const;
const PACKAGES_TEMPLATE = {
  ...FRAMEWORK_MIGRATION_PROMPT_TEMPLATE,
  name: "framework-packages-fixture",
  initial: `{{INSTALLED_PACKAGES_BLOCK}}${FRAMEWORK_MIGRATION_PROMPT_TEMPLATE.initial}`,
};

test("stagnationTermination=off is additive in the task, default and on leave it unchanged", () => {
  const sealedDir = reactToVueSeal();
  const standard = compileFramework({}, sealedDir);
  assert.equal("stagnationTermination" in standard.response, false);
  assert.deepEqual(standard, {
    ...compileFramework({ stagnationTermination: "on" }, sealedDir),
    taskId: standard.taskId,
  });

  const off = compileFramework({ stagnationTermination: "off" }, sealedDir);
  assert.deepEqual(off, {
    ...standard,
    taskId: off.taskId,
    response: { ...standard.response, stagnationTermination: "off" },
  });
  assert.equal(parseMigrationTask(off).response.stagnationTermination, "off");
  assert.equal("stagnationTermination" in parseMigrationTask(standard).response, false);
  assert.throws(
    () =>
      parseMigrationTask({ ...off, response: { ...off.response, stagnationTermination: "nie" } }),
    /response\.stagnationTermination is invalid/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...off,
        response: { ...off.response, solverMode: "tool-loop", agentToolOutputMaxChars: 20_000 },
      }),
    /response\.stagnationTermination requires solverMode=single-shot/,
  );
});

test("testRunTimeoutMs is additive in the task of both strands, absent leaves it unchanged", () => {
  const sealedDir = reactToVueSeal();
  const standard = compileFramework({}, sealedDir);
  assert.equal("testRunTimeoutMs" in standard.response, false);
  assert.equal(
    JSON.stringify(compileFramework({ testRunTimeoutMs: undefined }, sealedDir).response),
    JSON.stringify(standard.response),
  );

  // Larger than `tests.timeoutMs` is not clamped: the key is an override.
  for (const value of [120_000, 600_000]) {
    const limited = compileFramework({ testRunTimeoutMs: value }, sealedDir);
    assert.deepEqual(limited, {
      ...standard,
      taskId: limited.taskId,
      response: { ...standard.response, testRunTimeoutMs: value },
    });
    assert.equal(limited.tests.timeoutMs, standard.tests.timeoutMs);
    assert.equal(parseMigrationTask(limited).response.testRunTimeoutMs, value);
  }
  assert.equal("testRunTimeoutMs" in parseMigrationTask(standard).response, false);

  const version = compileVersion().task;
  assert.equal("testRunTimeoutMs" in version.response, false);
  const versionLimited = compileVersion(undefined, false, { testRunTimeoutMs: 120_000 }).task;
  assert.deepEqual(versionLimited.response, { ...version.response, testRunTimeoutMs: 120_000 });
  assert.deepEqual(versionLimited.tests, version.tests);
  assert.deepEqual(versionLimited.prompt, version.prompt);

  const limited = compileFramework({ testRunTimeoutMs: 120_000 }, sealedDir);
  for (const value of [999, 600_001, 0, 1_500.5, "120000"]) {
    assert.throws(
      () =>
        parseMigrationTask({
          ...limited,
          response: { ...limited.response, testRunTimeoutMs: value },
        }),
      /response\.testRunTimeoutMs must be an integer between 1000 and 600000 \(milliseconds\)/,
      String(value),
    );
  }
  assert.equal(
    parseMigrationTask(asAgentTask(limited)).response.testRunTimeoutMs,
    limited.response.testRunTimeoutMs,
  );
});

test("testRunStallMs is additive in the task of both strands, absent leaves it unchanged", () => {
  const sealedDir = reactToVueSeal();
  const standard = compileFramework({}, sealedDir);
  assert.equal("testRunStallMs" in standard.response, false);
  assert.equal(
    JSON.stringify(compileFramework({ testRunStallMs: undefined }, sealedDir).response),
    JSON.stringify(standard.response),
  );

  for (const value of [5_000, 30_000, 600_000]) {
    const watched = compileFramework({ testRunStallMs: value }, sealedDir);
    assert.deepEqual(watched, {
      ...standard,
      taskId: watched.taskId,
      response: { ...standard.response, testRunStallMs: value },
    });
    assert.equal(parseMigrationTask(watched).response.testRunStallMs, value);
  }
  assert.equal("testRunStallMs" in parseMigrationTask(standard).response, false);

  const both = compileFramework({ testRunTimeoutMs: 120_000, testRunStallMs: 30_000 }, sealedDir);
  assert.deepEqual(both.response, {
    ...standard.response,
    testRunTimeoutMs: 120_000,
    testRunStallMs: 30_000,
  });

  const version = compileVersion().task;
  assert.equal("testRunStallMs" in version.response, false);
  const versionWatched = compileVersion(undefined, false, { testRunStallMs: 30_000 }).task;
  assert.deepEqual(versionWatched.response, { ...version.response, testRunStallMs: 30_000 });
  assert.deepEqual(versionWatched.tests, version.tests);
  assert.deepEqual(versionWatched.prompt, version.prompt);

  const watched = compileFramework({ testRunStallMs: 30_000 }, sealedDir);
  for (const value of [4_999, 600_001, 0, 5_000.5, "30000"]) {
    assert.throws(
      () =>
        parseMigrationTask({
          ...watched,
          response: { ...watched.response, testRunStallMs: value },
        }),
      /response\.testRunStallMs must be an integer between 5000 and 600000 \(milliseconds\)/,
      String(value),
    );
  }
  assert.equal(
    parseMigrationTask(asAgentTask(watched)).response.testRunStallMs,
    watched.response.testRunStallMs,
  );
});

test("editErrorFeedback=detailed is additive in the conversation task and needs the conversation", () => {
  const sealedDir = reactToVueSeal();
  const standard = compileFramework(CONVERSATION_OPTIONS, sealedDir);
  assert.equal("editErrorFeedback" in standard.response, false);
  assert.deepEqual(standard, {
    ...compileFramework({ ...CONVERSATION_OPTIONS, editErrorFeedback: "minimal" }, sealedDir),
    taskId: standard.taskId,
  });

  const detailed = compileFramework(
    { ...CONVERSATION_OPTIONS, editErrorFeedback: "detailed" },
    sealedDir,
  );
  assert.equal(detailed.response.editErrorFeedback, "detailed");
  const { editErrorFeedback: _feedback, ...response } = detailed.response;
  assert.deepEqual(response, standard.response);
  assert.deepEqual(detailed.prompt, standard.prompt);
  assert.equal(parseMigrationTask(detailed).response.editErrorFeedback, "detailed");
  assert.equal("editErrorFeedback" in parseMigrationTask(standard).response, false);

  assert.throws(
    () => compileFramework({ editErrorFeedback: "detailed" }, sealedDir),
    /editErrorFeedback=detailed requires repairContext=conversation/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...detailed,
        response: { ...detailed.response, editErrorFeedback: "voll" },
      }),
    /response\.editErrorFeedback is invalid/,
  );
  const plain = compileFramework({}, sealedDir);
  assert.throws(
    () =>
      parseMigrationTask({
        ...plain,
        response: { ...plain.response, editErrorFeedback: "detailed" },
      }),
    /response\.editErrorFeedback=detailed requires repairContext=conversation/,
  );
});

test("noEditFeedback and collectionErrorLocation are additive in the task, defaults leave it unchanged", () => {
  const sealedDir = reactToVueSeal();
  const standard = compileFramework(CONVERSATION_OPTIONS, sealedDir);
  assert.equal("noEditFeedback" in standard.response, false);
  assert.equal("collectionErrorLocation" in standard.response, false);
  assert.deepEqual(standard, {
    ...compileFramework(
      { ...CONVERSATION_OPTIONS, noEditFeedback: "off", collectionErrorLocation: "off" },
      sealedDir,
    ),
    taskId: standard.taskId,
  });

  const set = compileFramework(
    { ...CONVERSATION_OPTIONS, noEditFeedback: "nudge", collectionErrorLocation: "on" },
    sealedDir,
  );
  const { noEditFeedback, collectionErrorLocation, ...response } = set.response;
  assert.equal(noEditFeedback, "nudge");
  assert.equal(collectionErrorLocation, "on");
  assert.deepEqual(response, standard.response);
  assert.deepEqual(set.prompt, standard.prompt);
  const parsed = parseMigrationTask(set).response;
  assert.equal(parsed.noEditFeedback, "nudge");
  assert.equal(parsed.collectionErrorLocation, "on");
  const parsedStandard = parseMigrationTask(standard).response;
  assert.equal("noEditFeedback" in parsedStandard, false);
  assert.equal("collectionErrorLocation" in parsedStandard, false);

  for (const [key, value] of [
    ["noEditFeedback", "immer"],
    ["collectionErrorLocation", "ja"],
  ] as const) {
    assert.throws(
      () => parseMigrationTask({ ...set, response: { ...set.response, [key]: value } }),
      new RegExp(`response\\.${key} is invalid`),
    );
  }
  const plain = compileFramework({}, sealedDir);
  assert.throws(
    () =>
      parseMigrationTask({ ...plain, response: { ...plain.response, noEditFeedback: "nudge" } }),
    /response\.noEditFeedback=nudge requires repairContext=conversation/,
  );
  const located = compileFramework({ collectionErrorLocation: "on" }, sealedDir);
  assert.equal(parseMigrationTask(asAgentTask(located)).response.collectionErrorLocation, "on");
});

test("installedPackages=prompt is additive in the task and needs the placeholder", () => {
  const sealedDir = reactToVueSeal();
  const standard = compileFramework({ promptTemplate: PACKAGES_TEMPLATE }, sealedDir);
  assert.equal("installedPackages" in standard.response, false);
  assert.ok(standard.prompt.initial.startsWith("{{INSTALLED_PACKAGES_BLOCK}}"));
  assert.deepEqual(standard, {
    ...compileFramework({ promptTemplate: PACKAGES_TEMPLATE, installedPackages: "off" }, sealedDir),
    taskId: standard.taskId,
  });

  const packages = compileFramework(
    { promptTemplate: PACKAGES_TEMPLATE, installedPackages: "prompt" },
    sealedDir,
  );
  assert.deepEqual(packages, {
    ...standard,
    taskId: packages.taskId,
    response: { ...standard.response, installedPackages: "prompt" },
  });
  assert.equal(parseMigrationTask(packages).response.installedPackages, "prompt");

  assert.throws(
    () => compileFramework({ installedPackages: "prompt" }, sealedDir),
    /installedPackages=prompt requires the placeholder \{\{INSTALLED_PACKAGES_BLOCK\}\} in the initial prompt/,
  );
  const stagedTemplate = stagedOptions().stagedInitialTemplate;
  assert.throws(
    () =>
      compileFramework(
        {
          ...stagedOptions(),
          promptTemplate: {
            ...CONVERSATION_EDIT_TEMPLATE,
            initial: PACKAGES_TEMPLATE.initial,
          },
          installedPackages: "prompt",
          stagedInitialTemplate: stagedTemplate.replace("{{INSTALLED_PACKAGES_BLOCK}}", ""),
        },
        frameworkSeal({ closure: true }),
      ),
    /INSTALLED_PACKAGES_BLOCK/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...packages,
        response: { ...packages.response, installedPackages: "immer" },
      }),
    /response\.installedPackages is invalid/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...packages,
        prompt: { ...packages.prompt, initial: "ohne Block" },
      }),
    /response\.installedPackages=prompt requires \{\{INSTALLED_PACKAGES_BLOCK\}\} in prompt\.initial/,
  );
  assert.equal(parseMigrationTask(asAgentTask(packages)).response.installedPackages, "prompt");
});

test("agent profile v2: the compiled tool-loop task keeps the packages placeholder and carries the environment factors", () => {
  const sealedDir = reactToVueSeal();
  const prompts = path.resolve(import.meta.dirname, "../../harness/migration/prompts");
  const options = { solverMode: "tool-loop", agentToolOutputMaxChars: 20_000 } as const;
  const v1 = compileFramework(
    {
      ...options,
      promptTemplate: loadMigrationPromptProfile(
        path.join(prompts, "framework-agent-tool-loop.json"),
      ),
    },
    sealedDir,
  );
  const environment = {
    testRunTimeoutMs: 120_000,
    testRunStallMs: 30_000,
    failureStackFrames: "workspace",
    workspaceFidelity: "on",
    installedPackages: "prompt",
    environmentStubs: "prompt",
    importExtensionRewrite: "on",
    jsxExtensionRename: "on",
    moduleClosureFeedback: "on",
  } as const;
  const v2 = compileFramework(
    {
      ...options,
      ...environment,
      promptTemplate: loadMigrationPromptProfile(
        path.join(prompts, "framework-agent-tool-loop-v2.json"),
      ),
    },
    sealedDir,
  );
  assert.equal(v2.prompt.system, v1.prompt.system);
  assert.equal(v2.prompt.initial.split("{{INSTALLED_PACKAGES_BLOCK}}").length, 2);
  // workspaceFidelity=on shows the given helper modules as they lie in the working tree.
  assert.ok(v2.prompt.initial.includes("// scaffold-fassung"));
  assert.equal(v1.prompt.initial.includes("// scaffold-fassung"), false);
  const rawHelpers = compileFramework(
    {
      ...options,
      ...environment,
      workspaceFidelity: "off",
      promptTemplate: loadMigrationPromptProfile(
        path.join(prompts, "framework-agent-tool-loop-v2.json"),
      ),
    },
    sealedDir,
  );
  assert.equal(
    rawHelpers.prompt.initial.replace("{{INSTALLED_PACKAGES_BLOCK}}", ""),
    v1.prompt.initial,
  );
  assert.ok(v2.prompt.initial.includes("{{AGENT_ENVIRONMENT_BLOCK}}"));
  for (const [key, value] of Object.entries(environment)) {
    assert.equal(v2.response[key as keyof typeof environment], value, key);
    assert.equal(key in v1.response, false, key);
  }
  assert.throws(
    () =>
      compileFramework(
        {
          ...options,
          installedPackages: "prompt",
          promptTemplate: loadMigrationPromptProfile(
            path.join(prompts, "framework-agent-tool-loop.json"),
          ),
        },
        sealedDir,
      ),
    /INSTALLED_PACKAGES_BLOCK/,
  );
});

/** A seal whose scaffold replaces packages by stubs and whose closure imports modules that do
 *  not exist in the bundle (the workspace repair writes placeholder modules for them). */
function stubbedSeal(): string {
  const sealedDir = reactToVueSeal();
  const metaPath = path.join(sealedDir, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  write(
    sealedDir,
    "meta.json",
    `${JSON.stringify({
      ...meta,
      scaffoldRepair: {
        runtimeStubs: ["virtual:icons", "*.less", "@mantine/core"],
        packageStubs: ["@mantine/core", "@acme/ui"],
      },
    })}\n`,
  );
  const missing =
    'export const zeta = () => import("./zeta");\nexport const alpha = () => import("./alpha");\n';
  for (const file of ["closure/src/barrel.ts", "target_scaffold/src/barrel.ts"]) {
    fs.appendFileSync(path.join(sealedDir, file), missing);
  }
  return sealedDir;
}

test("environmentStubs=prompt records stubbed packages and placeholder modules in the task", () => {
  const sealedDir = stubbedSeal();
  const options = { promptTemplate: PACKAGES_TEMPLATE, installedPackages: "prompt" } as const;
  const standard = compileFramework(options, sealedDir);
  assert.equal("environmentStubs" in standard.response, false);
  assert.equal("environmentStubs" in standard.workspace, false);
  const off = compileFramework({ ...options, environmentStubs: "off" }, sealedDir);
  assert.equal(JSON.stringify({ ...off, taskId: standard.taskId }), JSON.stringify(standard));

  const stubs = compileFramework({ ...options, environmentStubs: "prompt" }, sealedDir);
  assert.deepEqual(stubs, {
    ...standard,
    taskId: stubs.taskId,
    workspace: {
      ...standard.workspace,
      environmentStubs: {
        packages: ["*.less", "@acme/ui", "@mantine/core", "virtual:icons"],
        modules: ["src/alpha.ts", "src/zeta.ts"],
      },
    },
    response: { ...standard.response, environmentStubs: "prompt" },
  });
  assert.deepEqual(Object.keys(stubs.response).slice(-2), [
    "installedPackages",
    "environmentStubs",
  ]);
  assert.deepEqual(parseMigrationTask(stubs).workspace.environmentStubs, {
    packages: ["*.less", "@acme/ui", "@mantine/core", "virtual:icons"],
    modules: ["src/alpha.ts", "src/zeta.ts"],
  });

  // A seal without stubs still carries the record, with empty lists.
  const plain = compileFramework({ ...options, environmentStubs: "prompt" }, reactToVueSeal());
  assert.deepEqual(plain.workspace.environmentStubs, { packages: [], modules: [] });

  assert.throws(
    () =>
      compileFramework(
        { promptTemplate: PACKAGES_TEMPLATE, environmentStubs: "prompt" },
        sealedDir,
      ),
    /environmentStubs=prompt requires installedPackages=prompt/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...stubs,
        response: { ...standard.response, installedPackages: "off", environmentStubs: "prompt" },
      }),
    /response\.environmentStubs=prompt requires installedPackages=prompt/,
  );
  assert.throws(
    () => parseMigrationTask({ ...stubs, response: standard.response }),
    /workspace\.environmentStubs requires response\.environmentStubs=prompt/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...stubs,
        response: { ...stubs.response, environmentStubs: "immer" },
      }),
    /response\.environmentStubs is invalid/,
  );
});

const conversationVersionPrompt = loadVersionMigrationPromptTemplate(
  path.resolve(
    import.meta.dirname,
    "../../harness/migration/prompts/version-baseline-vis-repair-edits-gespraech.json",
  ),
);

function compileWithContext(
  contextFiles: unknown,
  prepare: (after: string) => void = () => {},
  promptTemplate = conversationVersionPrompt,
) {
  const fixture = versionFixture({ closure: true });
  const after = path.join(fixture.workRoot, "acme__counter", "after");
  write(after, "src/theme.ts", "export const theme = 'after';\n");
  prepare(after);
  const bundleRoot = temporary("version-context-bundle");
  const compiled = compileVersionTask({
    task: { ...fixture.task, ...(contextFiles === undefined ? {} : { contextFiles }) },
    workRoot: fixture.workRoot,
    bundleRoot,
    repoRoot: fixture.repoRoot,
    promptTemplate,
    repairResponseFormat: "search-replace",
    repairContext: "conversation",
  });
  return { bundleRoot, compiled, task: readTask(bundleRoot, compiled.taskPath) };
}

test("context files show their after-state content read-only and stay out of the editable set", () => {
  const plain = compileWithContext(undefined);
  const empty = compileWithContext([]);
  assert.equal(empty.task.prompt.initial, plain.task.prompt.initial);
  assert.equal("contextFiles" in plain.task.provenance, false);
  assert.equal("contextFiles" in empty.task.provenance, false);
  assert.equal(plain.task.prompt.initial.includes("KONTEXT"), false);

  const { bundleRoot, task } = compileWithContext(["src/theme.ts", "src/theme.ts"]);
  assert.ok(
    task.prompt.initial.includes(
      "### KONTEXT: src/theme.ts\n```\nexport const theme = 'after';\n\n```\n\n",
    ),
  );
  assert.equal(task.prompt.initial.split("### KONTEXT:").length, 2);
  assert.deepEqual(task.provenance.contextFiles, ["src/theme.ts"]);
  assert.deepEqual(task.allowedFiles, ["src/useCounter.ts", "src/helper.ts"]);
  assert.equal(
    task.sourceFiles.some((file) => file.targetPath === "src/theme.ts"),
    false,
  );
  assert.equal(
    task.workspace.initialization.some((file) => file.targetPath === "src/theme.ts"),
    false,
  );
  assert.equal(
    fs.readFileSync(path.join(bundleRoot, task.workspace.layerPath, "src/theme.ts"), "utf8"),
    "export const theme = 'after';\n",
  );
  assert.equal(fs.existsSync(path.join(bundleRoot, "sources", task.taskId, "src/theme.ts")), false);
});

test("invalid context files fail at compile time", () => {
  assert.throws(
    () => compileWithContext(["src/missing.ts"]),
    /context file missing in the after tree: src\/missing\.ts/,
  );
  assert.throws(
    () => compileWithContext(["src/helper.ts"]),
    /context file is a target file: src\/helper\.ts/,
  );
  assert.throws(
    () => compileWithContext(["src/useCounter.test.ts"]),
    /context file is a test file: src\/useCounter\.test\.ts/,
  );
  for (const unsafe of [
    "../outside.ts",
    "/etc/passwd",
    "src/../src/theme.ts",
    "src\\theme.ts",
    "",
  ]) {
    assert.throws(
      () => compileWithContext([unsafe]),
      /sicherer relativer Pfad|safe relative path|nichtleere Zeichenkette/,
      unsafe,
    );
  }
  assert.throws(() => compileWithContext("src/theme.ts"), /contextFiles must be a list of paths/);
  assert.throws(
    () =>
      compileWithContext(["src"], (after) =>
        fs.mkdirSync(path.join(after, "src"), { recursive: true }),
      ),
    /context file missing in the after tree: src/,
  );
  assert.throws(
    () =>
      compileWithContext(["src/theme.ts"], () => {}, {
        ...conversationVersionPrompt,
        initial: conversationVersionPrompt.initial.replace("{{READONLY_FILES_BLOCK}}", ""),
      }),
    /lacks \{\{READONLY_FILES_BLOCK\}\}/,
  );
});

const advisorVersionPrompt = loadVersionMigrationPromptTemplate(
  path.resolve(
    import.meta.dirname,
    "../../harness/migration/prompts/version-baseline-vis-repair-edits-gespraech-advisor.json",
  ),
);

function compileAdvisorVersion(
  overrides: Partial<Parameters<typeof compileVersionTask>[0]> = {},
  promptTemplate = advisorVersionPrompt,
) {
  const fixture = versionFixture({ closure: true });
  const bundleRoot = temporary("version-advisor-bundle");
  const compiled = compileVersionTask({
    task: fixture.task,
    workRoot: fixture.workRoot,
    bundleRoot,
    repoRoot: fixture.repoRoot,
    promptTemplate,
    repairResponseFormat: "search-replace",
    repairContext: "conversation",
    ...overrides,
  });
  return {
    raw: fs.readFileSync(path.join(bundleRoot, compiled.taskPath), "utf8"),
    task: readTask(bundleRoot, compiled.taskPath),
  };
}

test("advisorModel puts the rendered advisor prompts and the response fields into the version task", () => {
  const { task } = compileAdvisorVersion({ advisorModel: "gpt-6-luna", advisorTrigger: 3 });
  assert.equal(task.response.advisorModel, "gpt-6-luna");
  assert.equal(task.response.advisorTrigger, 3);
  assert.equal(
    task.prompt.advisorSystem,
    "Du bist ein erfahrener vue-Entwickler und begutachtest eine laufende Migration einer vue-2-Einheit auf vue 3. Ein anderer Entwickler hat die Dateien migriert und kommt bei der Reparatur nicht weiter. Du änderst selbst nichts: Du lieferst eine Diagnose, nach der er die Reparatur fortsetzt. Verhalten und öffentliche API (Props/Events, gerenderte DOM-Struktur, CSS-Klassen, Export-Namen) müssen erhalten bleiben; die Tests werden nicht geändert.",
  );
  const request = task.prompt.advisorRequest!;
  assert.ok(request.startsWith("Relevanter package.json-Diff"), request.slice(0, 300));
  assert.ok(request.includes("vue: 2.7.16 -> 3.5.0"), request.slice(0, 300));
  assert.ok(
    request.includes(
      "(maßgeblich für Verhalten und Signaturen):\n### ENTRY: src/useCounter.ts\n```\nexport const useCounter = () => 1;\n\n```\n\n### CLOSURE: src/helper.ts\n```\nexport const helper = () => 1;\n\n```\n\n",
    ),
  );
  for (const runtime of [
    "INSTALLED_PACKAGES_BLOCK",
    "REPEAT_COUNT",
    "CHECK_OUTPUT",
    "VISIBLE_TESTS_BLOCK",
    "CURRENT_FILES",
    "ATTEMPTS_BLOCK",
  ]) {
    assert.ok(request.includes(`{{${runtime}}}`), runtime);
  }
  for (const compiled of ["SOURCE_MODULES_BLOCK", "DEPENDENCY_BLOCK", "READONLY_FILES_BLOCK"]) {
    assert.equal(request.includes(`{{${compiled}}}`), false, compiled);
  }
  assert.equal(task.prompt.advisorHandover, advisorVersionPrompt.advisorHandover);
  assert.ok(task.prompt.advisorHandover!.includes("{{ADVICE}}"));

  const untriggered = compileAdvisorVersion({ advisorModel: "gpt-6-luna" }).task;
  assert.equal(untriggered.response.advisorModel, "gpt-6-luna");
  assert.equal("advisorTrigger" in untriggered.response, false);

  const testsOnly = compileAdvisorVersion({
    advisorModel: "gpt-6-luna",
    testVisibility: "tests-only",
  }).task;
  assert.ok(
    testsOnly.prompt.advisorRequest!.includes(
      `### ENTRY: src/useCounter.ts\n\`\`\`\n${testsOnlyStub("src/useCounter.ts")}\n\`\`\``,
    ),
  );
  assert.equal(
    testsOnly.prompt.advisorRequest!.includes("export const useCounter = () => 1;"),
    false,
  );
});

test("an advisor profile without advisorModel compiles the same version task.json as the base profile", () => {
  const advisorProfile = compileAdvisorVersion();
  const baseProfile = compileAdvisorVersion({}, conversationVersionPrompt);
  assert.equal(advisorProfile.raw, baseProfile.raw);
  for (const field of ["advisorSystem", "advisorRequest", "advisorHandover"]) {
    assert.equal(field in advisorProfile.task.prompt, false, field);
  }
  assert.equal("advisorModel" in advisorProfile.task.response, false);
});

test("the version advisor needs the conversation, the model and the three templates", () => {
  assert.throws(
    () => compileAdvisorVersion({ advisorTrigger: 3 }),
    /advisorTrigger requires advisorModel/,
  );
  assert.throws(
    () =>
      compileAdvisorVersion(
        {
          advisorModel: "gpt-6-luna",
          repairResponseFormat: "full-files",
          repairContext: "stateless",
        },
        {
          ...testsOnlyPrompt,
          advisorSystem: advisorVersionPrompt.advisorSystem,
          advisorRequest: advisorVersionPrompt.advisorRequest,
          advisorHandover: advisorVersionPrompt.advisorHandover,
        },
      ),
    /advisorModel requires repairContext=conversation/,
  );
  assert.throws(
    () => compileAdvisorVersion({ advisorModel: "gpt-6-luna" }, conversationVersionPrompt),
    /advisorModel requires the prompt field advisorSystem/,
  );
  assert.throws(
    () =>
      compileAdvisorVersion(
        { advisorModel: "gpt-6-luna" },
        {
          ...advisorVersionPrompt,
          advisorRequest: `${advisorVersionPrompt.advisorRequest}{{ERROR}}`,
        },
      ),
    /Prompt advisorRequest enthält unbekannte Platzhalter: ERROR/,
  );
  assert.throws(
    () =>
      compileAdvisorVersion(
        { advisorModel: "gpt-6-luna" },
        { ...advisorVersionPrompt, advisorSystem: "{{CHECK_OUTPUT}}" },
      ),
    /Prompt advisorSystem enthält unbekannte Platzhalter: CHECK_OUTPUT/,
  );
});
